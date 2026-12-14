// The project-3MF settings stripper (src/threemf.ts) on a synthetic Bambu
// Studio project, with the real `unzip` and `dd` through the test host:
// Metadata/* gone, the Application / 3mfVersion stamps gone, geometry and
// components kept byte for byte, and the result a valid zip. No python3.

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { zipSync, unzipSync } from "three/examples/jsm/libs/fflate.module.js";
import {
  sliceableModel,
  parseUnzipVerbose,
  crc32,
  safeEntryName,
  stripStamps,
} from "../src/threemf";
import { invalidateStorageDir } from "../src/storage";
import { installRealHost, RealHost } from "./realHost";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const HOME = resolve(__dirname, ".tmp-strip3mf");
const STORE = join(HOME, ".local/share/peckboard-print-farm");
const hasUnzip = spawnSync("unzip", ["-v"]).status === 0;

const ROOT_MODEL = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
 <metadata name="Application">BambuStudio-02.08.04.57</metadata>
 <metadata name="BambuStudio:3mfVersion">1</metadata>
 <metadata name="Title">Lizard — Échelle</metadata>
 <resources>
  <object id="2" type="model"><components><component p:path="/3D/Objects/object_1.model" objectid="1"/></components></object>
 </resources>
 <build><item objectid="2"/></build>
</model>`;

// A binary-ish object part (every byte value) so a byte-exact copy is proven.
const OBJECT_BYTES = new Uint8Array(70_000).map((_, i) => (i * 7 + 3) & 0xff);

let host: RealHost;

function project(files: Record<string, Uint8Array | string>): string {
  const src = join(STORE, "files", "in.3mf");
  writeFileSync(
    src,
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([k, v]) => [
          k,
          typeof v === "string" ? enc(v) : v,
        ]),
      ),
    ),
  );
  return src;
}

beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(join(STORE, "files"), { recursive: true });
  mkdirSync(join(STORE, "jobs", "j1"), { recursive: true });
  invalidateStorageDir();
  host = installRealHost({ home: HOME });
});

afterAll(() => rmSync(HOME, { recursive: true, force: true }));

describe.skipIf(!hasUnzip)("project 3MF stripping", () => {
  it("drops Metadata/* and the version stamps, keeps geometry byte for byte", () => {
    const src = project({
      "[Content_Types].xml": "<Types/>",
      "_rels/.rels": "<Relationships/>",
      "3D/3dmodel.model": ROOT_MODEL,
      "3D/_rels/3dmodel.model.rels": "<Relationships/>",
      "3D/Objects/object_1.model": OBJECT_BYTES,
      "Metadata/project_settings.config": "{}",
      "Metadata/model_settings.config": "<config/>",
      "Metadata/plate_1.png": "png",
    });
    const dst = join(STORE, "jobs", "j1", "model.3mf");
    const r = sliceableModel(src, dst);
    expect(r).toEqual({ path: dst, stripped: true });
    expect(spawnSync("unzip", ["-tqq", dst]).status).toBe(0);
    const z = unzipSync(new Uint8Array(readFileSync(dst)));
    expect(Object.keys(z).sort()).toEqual([
      "3D/3dmodel.model",
      "3D/Objects/object_1.model",
      "3D/_rels/3dmodel.model.rels",
      "[Content_Types].xml",
      "_rels/.rels",
    ]);
    const model = dec(z["3D/3dmodel.model"]);
    expect(model).not.toContain("Application");
    expect(model).not.toContain("3mfVersion");
    expect(model).toContain(
      '<metadata name="Title">Lizard — Échelle</metadata>',
    );
    expect(model).toContain('p:path="/3D/Objects/object_1.model"');
    expect(
      Buffer.from(z["3D/Objects/object_1.model"]).equals(
        Buffer.from(OBJECT_BYTES),
      ),
    ).toBe(true);
    // The work dir is gone; no python3 was asked for.
    expect(readdirSync(join(STORE, "jobs", "j1"))).toEqual(["model.3mf"]);
    expect(
      host.calls.filter((c) => c.fn === "exec").map((c) => c.input.command),
    ).not.toContain("python3");
  });

  it("leaves a plain 3MF alone", () => {
    const src = project({ "3D/3dmodel.model": ROOT_MODEL });
    const dst = join(STORE, "jobs", "j1", "model.3mf");
    expect(sliceableModel(src, dst)).toEqual({ path: src, stripped: false });
    expect(existsSync(dst)).toBe(false);
  });

  it("slices the original when unzip is not granted", () => {
    host = installRealHost({ home: HOME, programs: ["dd", "rm"] });
    const src = project({
      "3D/3dmodel.model": ROOT_MODEL,
      "Metadata/x.config": "{}",
    });
    const dst = join(STORE, "jobs", "j1", "model.3mf");
    expect(sliceableModel(src, dst)).toEqual({ path: src, stripped: false });
    expect(existsSync(dst)).toBe(false);
  });

  it("slices the original for a broken zip, leaving no partial copy", () => {
    const src = join(STORE, "files", "in.3mf");
    writeFileSync(src, "not a zip");
    const dst = join(STORE, "jobs", "j1", "model.3mf");
    expect(sliceableModel(src, dst)).toEqual({ path: src, stripped: false });
    expect(existsSync(dst)).toBe(false);
  });

  it("passes other files straight through", () => {
    expect(sliceableModel("/x/model.stl", "/x/out.3mf")).toEqual({
      path: "/x/model.stl",
      stripped: false,
    });
  });
});

describe("zip helpers", () => {
  it("parses unzip -v", () => {
    const out = [
      "Archive:  /s/in.3mf",
      " Length   Method    Size  Cmpr    Date    Time   CRC-32   Name",
      "--------  ------  ------- ---- ---------- ----- --------  ----",
      "       8  Defl:N       10 -25% 2024-01-01 00:00 1a2b3c4d  [Content_Types].xml",
      "   70000  Defl:N     1234  98% 2024-01-01 00:00 deadbeef  3D/Objects/object 1.model",
      "--------          -------  ---                            -------",
      "   70008             1244  98%                            2 files",
    ].join("\n");
    expect(parseUnzipVerbose(out)).toEqual([
      { name: "[Content_Types].xml", size: 8, crc: 0x1a2b3c4d },
      { name: "3D/Objects/object 1.model", size: 70000, crc: 0xdeadbeef },
    ]);
    expect(parseUnzipVerbose("garbage")).toBeNull();
  });

  it("computes CRC-32", () => {
    expect(crc32([...enc("123456789")])).toBe(0xcbf43926);
    expect(crc32([])).toBe(0);
  });

  it("refuses entry names that would extract elsewhere", () => {
    expect(safeEntryName("3D/Objects/a.model")).toBe(true);
    for (const bad of [
      "/etc/x",
      "../x",
      "a/../../x",
      "a\\b",
      "a/./b",
      "a\u0001b",
      "",
    ])
      expect(safeEntryName(bad)).toBe(false);
  });

  it("cuts only the stamps", () => {
    expect(stripStamps([...enc("<model><resources/></model>")])).toBeNull();
    const out = stripStamps([...enc(ROOT_MODEL)])!;
    expect(dec(new Uint8Array(out))).toBe(
      ROOT_MODEL.replace(
        / <metadata name="(Application|BambuStudio:3mfVersion)">[^<]*<\/metadata>\n/g,
        "",
      ),
    );
  });
});
