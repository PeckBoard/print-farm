// On-disk storage for uploaded models, sliced G-code, materialised profiles
// and slice-job dirs.
//
// WHY DISK: models and G-code run to tens of MB, far past the store's 256 KiB
// document cap, and the printer uploads stream them with curl straight from
// disk. The directory is a granted path (capability `paths`, read-write
// prefix `~/.local/share/peckboard-print-farm`): the plugin writes chunks with
// `write-path`, lists with `list-path`, reads small files with `read-path`
// (1 MiB cap, no offset), and uses plain programs for what the path
// functions cannot do (`rm`, `cp`, `mv`, `dd` for ranged reads, `head` /
// `tail`). Peckboard lets the plugin write inside the granted directory but
// not create it: it must exist (the page and tools say so). The `storage_dir`
// setting can point elsewhere only inside a granted prefix.
//
// Metadata lives in the store ("files").

import { storeGet, storePut, storeList, storeDelete, runOk, readPath, writePath, listPath } from "./host";
import { storageDirSetting } from "./config";
import { nextSeq } from "./counter";
import { utf8ToBase64 } from "./b64";
import type { GcodeEstimate } from "./gcode";
import type { Filament } from "./ams";

/// The storage root the manifest's path grant covers.
export const DEFAULT_STORAGE_DIR = "~/.local/share/peckboard-print-farm";
const SUBDIRS = ["files", "jobs", "snapshots", "captures", "tmp"];

/// The storage dir is missing or outside the grant.
export class StorageError extends Error {
  code = "storage_unavailable";
}

// ── storage dir ─────────────────────────────────────────────────────────────

let cachedDir: string | null = null;

/// The absolute storage dir with its subdirs created. Cached per instance.
export function storageDir(): string {
  if (cachedDir) return cachedDir;
  const root = storageDirSetting() || DEFAULT_STORAGE_DIR;
  let abs: string;
  try {
    abs = listPath(root).path;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/unavailable|No such file/i.test(msg)) {
      throw new StorageError(
        `the storage directory ${root} does not exist. Create it once (mkdir -p ${root}): Peckboard lets Print Farm write inside it but not create it.`,
      );
    }
    throw new StorageError(`the storage directory ${root} is not usable: ${msg}. It must lie inside the path Print Farm is granted (${DEFAULT_STORAGE_DIR}).`);
  }
  if (!abs.startsWith("/")) throw new StorageError("could not resolve the storage dir");
  const have = new Set(listPath(abs).entries.filter((e) => e.kind === "dir").map((e) => e.name));
  for (const d of SUBDIRS) if (!have.has(d)) writePath(`${abs}/${d}/.keep`, { content: "" }, { createDirs: true });
  cachedDir = abs;
  return abs;
}

/// Forget the cached dir (tests; a changed setting).
export function invalidateStorageDir(): void {
  cachedDir = null;
}

// ── pure helpers ────────────────────────────────────────────────────────────

/// Keep a file name safe for disk, curl -F, and printer file systems.
export function safeName(name: string): string {
  const base = String(name || "file").split(/[\\/]/).pop() || "file";
  const cleaned = base.replace(/[^A-Za-z0-9._ +()-]/g, "_").replace(/^\.+/, "").trim();
  return (cleaned || "file").slice(0, 120);
}

export type FileKind = "model" | "gcode" | "gcode.3mf" | "bgcode" | "image" | "other";

export function kindOf(name: string): FileKind {
  const n = name.toLowerCase();
  if (n.endsWith(".gcode.3mf")) return "gcode.3mf";
  if (n.endsWith(".gcode") || n.endsWith(".gco") || n.endsWith(".g")) return "gcode";
  if (n.endsWith(".bgcode")) return "bgcode";
  if (/\.(stl|3mf|step|stp|obj|amf)$/.test(n)) return "model";
  if (/\.(jpe?g|png)$/.test(n)) return "image";
  return "other";
}

/// Split base64 into pieces on 4-char boundaries (validates the length).
export function splitB64(b64: string, piece = 96 * 1024): string[] {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length % 4 !== 0) throw new Error("data_base64 is not valid base64 (length)");
  const out: string[] = [];
  for (let i = 0; i < clean.length; i += piece) out.push(clean.slice(i, i + piece));
  return out;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "/";
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

// ── raw file I/O ────────────────────────────────────────────────────────────

export const MAX_CHUNK_B64 = 1024 * 1024; // per call; the UI request body is ≤2 MiB

/// A file's size in bytes, or -1 when it does not exist.
export function fileSize(path: string): number {
  const name = baseOf(path);
  const e = listPath(dirOf(path)).entries.find((x) => x.name === name);
  return e && e.kind === "file" ? e.size : -1;
}

/// Append (or, with truncate, create) base64 data to an absolute path.
/// Returns the file size afterwards (`prevSize` = the size before an
/// append, when the caller knows it).
export function writeB64(path: string, b64: string, truncate: boolean, prevSize?: number): number {
  if (b64.length > MAX_CHUNK_B64 * 2) throw new Error("chunk too large; send ≤1 MiB of base64 per call");
  const clean = splitB64(b64).join("");
  const before = truncate ? 0 : (prevSize ?? Math.max(0, fileSize(path)));
  const r = writePath(path, { content_base64: clean }, { append: !truncate, createDirs: true });
  return before + (Number(r?.bytes_written) || 0);
}

export function writeText(path: string, text: string): void {
  writeB64(path, utf8ToBase64(text), true);
}

export const MAX_READ = 768 * 1024;

/// Read `length` bytes at `offset` as base64, plus the total size. A whole
/// small file comes straight from `read-path`; a range of a larger one is
/// cut with `dd` into the storage tmp dir first (read-path has no offset).
export function readB64(path: string, offset: number, length: number): { size: number; data_base64: string } {
  const len = Math.max(0, Math.min(length, MAX_READ));
  const off = Math.max(0, Math.floor(offset));
  const size = fileSize(path);
  if (size < 0) throw new Error(`file not found: ${baseOf(path)}`);
  if (off >= size || len === 0) return { size, data_base64: "" };
  if (off === 0 && size <= len) {
    return { size, data_base64: readPath(path, "base64").base64 ?? "" };
  }
  const tmp = `${storageDir()}/tmp/range-${crypto.randomUUID()}`;
  try {
    runOk("dd", [`if=${path}`, `of=${tmp}`, "bs=65536", "iflag=skip_bytes,count_bytes", `skip=${off}`, `count=${len}`, "status=none"], 60);
    return { size, data_base64: readPath(tmp, "base64").base64 ?? "" };
  } finally {
    removePath(tmp);
  }
}

/// First and last `n` bytes of a text file (G-code header/footer comments).
export function headTail(path: string, n = 64 * 1024): string {
  const head = runOk("head", ["-c", String(n), "--", path], 60);
  const tail = runOk("tail", ["-c", String(n), "--", path], 60);
  return `${head}\n; ---PF-TAIL---\n${tail}`;
}

export function removePath(path: string): void {
  runOk("rm", ["-rf", "--", path], 60);
}

/// Move a file inside the storage dir; returns its size.
export function moveFile(src: string, dst: string): number {
  runOk("mv", ["--", src, dst], 60);
  return Math.max(0, fileSize(dst));
}

// ── file registry ───────────────────────────────────────────────────────────

const FILES = "files";

export interface FileRecord {
  id: string;
  name: string;
  kind: FileKind;
  path: string;
  size: number;
  complete: boolean;
  source: "upload" | "slice" | "project" | "snapshot";
  /// Slice jobs: what produced it.
  slice_job?: string;
  /// G-code estimates (see gcode.ts).
  estimate?: GcodeEstimate;
  /// .gcode.3mf: filaments used per plate (key = plate index), from
  /// Metadata/slice_info.config or the slice's filament preset (spools.ts).
  filaments?: Record<string, Filament[]>;
}

export function newFileRecord(name: string, source: FileRecord["source"]): FileRecord {
  const id = "f" + nextSeq("file_seq");
  const safe = safeName(name);
  return { id, name: safe, kind: kindOf(safe), path: `${storageDir()}/files/${id}-${safe}`, size: 0, complete: false, source };
}

export function putFile(f: FileRecord): void {
  storePut(FILES, f.id, f);
}

export function getFile(id: string): FileRecord | null {
  return (storeGet(FILES, id) as FileRecord) ?? null;
}

export function requireFile(id: unknown): FileRecord {
  const f = typeof id === "string" ? getFile(id.trim()) : null;
  if (!f) throw new Error(`unknown file '${String(id)}'`);
  return f;
}

export function listFiles(): FileRecord[] {
  return storeList(FILES)
    .map((i) => i.value as FileRecord)
    .filter((f) => f && f.id)
    .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
}

export function deleteFile(id: string): void {
  const f = getFile(id);
  if (f) removePath(f.path);
  storeDelete(FILES, id);
}

/// Chunked upload: create (offset 0) or continue a file. Idempotent per
/// offset: a retried chunk whose offset doesn't match the current size fails
/// with the expected offset so the client can resume.
export function uploadChunk(file: FileRecord, offset: number, dataB64: string, done: boolean): FileRecord {
  if (file.complete) throw new Error("file upload already finished");
  if (offset !== file.size) throw new Error(`offset mismatch: expected ${file.size}`);
  const size = dataB64 ? writeB64(file.path, dataB64, offset === 0, file.size) : file.size;
  const next: FileRecord = { ...file, size, complete: done };
  putFile(next);
  return next;
}

/// Copy a file from the caller's project folder (MCP calls run programs with
/// the project folder as cwd) into storage.
export function importProjectFile(relPath: string): FileRecord {
  const p = String(relPath || "").trim();
  if (!p || p.startsWith("/") || p.split(/[\\/]/).includes("..")) {
    throw new Error("path must be relative to the project folder, without '..'");
  }
  const rec = newFileRecord(p, "project");
  runOk("cp", ["--", p, rec.path], 120);
  const done: FileRecord = { ...rec, size: Math.max(0, fileSize(rec.path)), complete: true };
  putFile(done);
  return done;
}
