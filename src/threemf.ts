// Project 3MFs (Bambu Studio / OrcaSlicer) carry the slicer settings they
// were saved with: Metadata/project_settings.config, model_settings.config
// (plates, per-object settings), slice_info, and an `Application` /
// `BambuStudio:3mfVersion` stamp in 3D/3dmodel.model. Print Farm slices with
// its OWN printer/filament/process presets, and the CLI rejects what it
// can't read — a file from a newer Bambu Studio fails with "Unsupported 3MF
// version", and `--allow-newer-file` only moves that to "Invalid parameter
// value(s) included in the 3mf file". So before slicing, the job gets a
// geometry-only copy: every `Metadata/*` entry dropped, the two stamps cut
// from the root model, `3D/Objects/*.model` components kept. A plain 3MF (no
// Metadata/) is used as is.
//
// The copy is built without a general interpreter (1.0.0 used python3) and
// without moving the model through the plugin:
//   1. `unzip -v` lists every entry with its size and CRC-32;
//   2. `unzip -x 'Metadata/*'` extracts the rest into a work dir;
//   3. the plugin writes a STORED (uncompressed) zip: each local header with
//      `write-path`, each entry's bytes appended by `dd oflag=append`, then
//      the central directory. Only the small root model is read and
//      rewritten here (stamps cut, CRC recomputed);
//   4. `unzip -tqq` checks every CRC of the result.
// Anything unexpected (unparsable listing, unsafe entry name, a root model
// over 1 MiB, zip64 sizes, a failed test) → the original is sliced and
// Orca's own error says why if that fails.

import { run, runOk, readPath, writePath } from "./host";
import { fileSize, removePath } from "./storage";
import { base64ToBytes, bytesToBase64, utf8Encode } from "./b64";

/// The two version stamps, as Bambu Studio writes them (one per line).
const STAMP =
  /[ \t]*<metadata name="(?:Application|BambuStudio:3mfVersion)"(?:\s*\/>|[^>]*>[\s\S]*?<\/metadata>)[ \t]*\r?\n?/g;

export interface ZipEntryInfo {
  name: string;
  size: number;
  crc: number;
}

/// Entries of `unzip -v <zip>`. Null when a row does not parse. Pure — tested.
export function parseUnzipVerbose(out: string): ZipEntryInfo[] | null {
  const lines = out.split("\n").map((l) => l.replace(/\r$/, ""));
  const seps = lines
    .map((l, i) => (/^-{6,}\s+-{4,}/.test(l) ? i : -1))
    .filter((i) => i >= 0);
  if (seps.length < 2) return null;
  const rows = lines.slice(seps[0] + 1, seps[1]);
  const out2: ZipEntryInfo[] = [];
  for (const row of rows) {
    const m =
      /^\s*(\d+)\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+([0-9a-fA-F]{8})  (.+)$/.exec(
        row,
      );
    if (!m) return null;
    out2.push({
      name: m[3],
      size: Number(m[1]),
      crc: parseInt(m[2], 16) >>> 0,
    });
  }
  return out2;
}

/// An entry name that extracts to exactly `<dir>/<name>`. Pure — tested.
export function safeEntryName(name: string): boolean {
  if (!name || name.startsWith("/") || name.includes("\\")) return false;
  if (/[\x00-\x1f\x7f]/.test(name)) return false;
  return !name.split("/").some((seg) => seg === ".." || seg === ".");
}

let crcTable: number[] | null = null;

/// CRC-32 (zip / IEEE). Pure — tested.
export function crc32(bytes: number[]): number {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable.push(c >>> 0);
    }
  }
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(a: number[], v: number): void {
  a.push(v & 0xff, (v >>> 8) & 0xff);
}

function u32(a: number[], v: number): void {
  a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

const DOS_DATE_1980_01_01 = 0x0021;
const FLAG_UTF8 = 0x0800;

/// Local file header of a stored entry. Pure.
export function localHeader(
  name: number[],
  crc: number,
  size: number,
): number[] {
  const a: number[] = [];
  u32(a, 0x04034b50);
  u16(a, 10); // version needed: stored
  u16(a, FLAG_UTF8);
  u16(a, 0); // method: stored
  u16(a, 0); // time
  u16(a, DOS_DATE_1980_01_01);
  u32(a, crc);
  u32(a, size);
  u32(a, size);
  u16(a, name.length);
  u16(a, 0);
  for (const b of name) a.push(b);
  return a;
}

/// Central directory header of a stored entry. Pure.
export function centralHeader(
  name: number[],
  crc: number,
  size: number,
  offset: number,
): number[] {
  const a: number[] = [];
  u32(a, 0x02014b50);
  u16(a, 20); // made by
  u16(a, 10);
  u16(a, FLAG_UTF8);
  u16(a, 0);
  u16(a, 0);
  u16(a, DOS_DATE_1980_01_01);
  u32(a, crc);
  u32(a, size);
  u32(a, size);
  u16(a, name.length);
  u16(a, 0); // extra
  u16(a, 0); // comment
  u16(a, 0); // disk
  u16(a, 0); // internal attributes
  u32(a, 0); // external attributes
  u32(a, offset);
  for (const b of name) a.push(b);
  return a;
}

/// End of central directory record. Pure.
export function endRecord(
  count: number,
  cdSize: number,
  cdOffset: number,
): number[] {
  const a: number[] = [];
  u32(a, 0x06054b50);
  u16(a, 0);
  u16(a, 0);
  u16(a, count);
  u16(a, count);
  u32(a, cdSize);
  u32(a, cdOffset);
  u16(a, 0);
  return a;
}

function bytesToLatin1(bytes: number[]): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.slice(i, i + 8192));
  return s;
}

function latin1ToBytes(s: string): number[] {
  const a: number[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}

/// The root model with the two stamps cut, byte-exact elsewhere (the regex
/// is ASCII, so a latin1 round trip keeps every other byte). Pure — tested.
export function stripStamps(bytes: number[]): number[] | null {
  const text = bytesToLatin1(bytes);
  const out = text.replace(STAMP, "");
  return out === text ? null : latin1ToBytes(out);
}

const ZIP32_MAX = 0xffffffff - 1;
const ROOT_MODEL = "3D/3dmodel.model";

/// Write the geometry-only copy of `src` to `dst`. Returns false when the
/// source is a plain 3MF (nothing to strip); throws when it cannot be built.
function writeStripped(src: string, dst: string, work: string): boolean {
  const listing = run("unzip", ["-v", src], 120);
  if (listing.exit_code !== 0) throw new Error("unzip -v failed");
  const entries = parseUnzipVerbose(listing.stdout ?? "");
  if (!entries) throw new Error("unexpected unzip -v output");
  if (!entries.some((e) => e.name.startsWith("Metadata/"))) return false;
  const keep = entries.filter(
    (e) => !e.name.startsWith("Metadata/") && !e.name.endsWith("/"),
  );
  if (!keep.length || keep.length > 65535)
    throw new Error("unexpected entry count");
  if (!keep.every((e) => safeEntryName(e.name)))
    throw new Error("unsafe entry name");

  runOk("unzip", ["-qq", "-o", src, "-x", "Metadata/*", "-d", work], 300);

  let offset = 0;
  const central: number[] = [];
  for (const e of keep) {
    const file = `${work}/${e.name}`;
    if (fileSize(file) !== e.size)
      throw new Error(`extracted size mismatch: ${e.name}`);
    let crc = e.crc;
    let size = e.size;
    let body: number[] | null = null;
    if (e.name === ROOT_MODEL) {
      const r = readPath(file, "base64");
      if (r.truncated) throw new Error("root model over 1 MiB");
      body = stripStamps(base64ToBytes(r.base64 ?? ""));
      if (body) {
        crc = crc32(body);
        size = body.length;
      }
    }
    const name = utf8Encode(e.name);
    const lh = localHeader(name, crc, size);
    if (offset + lh.length + size > ZIP32_MAX)
      throw new Error("too large for a zip without zip64");
    writePath(
      dst,
      { content_base64: bytesToBase64(lh) },
      { append: offset > 0 },
    );
    if (body)
      writePath(dst, { content_base64: bytesToBase64(body) }, { append: true });
    else if (size > 0)
      runOk(
        "dd",
        [
          `if=${file}`,
          `of=${dst}`,
          "bs=1M",
          "oflag=append",
          "conv=notrunc",
          "status=none",
        ],
        300,
      );
    const ch = centralHeader(name, crc, size, offset);
    for (const b of ch) central.push(b);
    offset += lh.length + size;
  }
  const end = endRecord(keep.length, central.length, offset);
  writePath(
    dst,
    { content_base64: bytesToBase64(central.concat(end)) },
    { append: true },
  );
  if (fileSize(dst) !== offset + central.length + end.length)
    throw new Error("stripped copy has the wrong size");
  runOk("unzip", ["-tqq", dst], 300);
  return true;
}

/// The model path to hand OrcaSlicer: a geometry-only copy at `dst` for a
/// project 3MF, else `src` unchanged (never throws).
export function sliceableModel(
  src: string,
  dst: string,
): { path: string; stripped: boolean } {
  if (!/\.3mf$/i.test(src)) return { path: src, stripped: false };
  const work = `${dst}.parts`;
  try {
    if (writeStripped(src, dst, work)) return { path: dst, stripped: true };
  } catch (_e) {
    try {
      removePath(dst);
    } catch (_e2) {
      /* best effort */
    }
  } finally {
    try {
      removePath(work);
    } catch (_e) {
      /* best effort */
    }
  }
  return { path: src, stripped: false };
}
