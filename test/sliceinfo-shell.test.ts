// The slice_info reader (src/spools.ts: the `unzip` program) on a synthetic
// .gcode.3mf through test/realHost.ts, then parsed.

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { zipSync } from "three/examples/jsm/libs/fflate.module.js";
import { installRealHost } from "./realHost";
import { readSliceInfo, readFilaments } from "../src/spools";
import { parseSliceInfo } from "../src/ams";

const DIR = resolve(__dirname, ".tmp-shell", "sliceinfo");
const hasUnzip = spawnSync("unzip", ["-v"]).status === 0;

const SLICE_INFO = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <filament id="1" tray_info_idx="GFB99" type="ASA" color="#FFFFFF" used_m="2.1" used_g="6.4" />
  </plate>
</config>`;

function file(files: Record<string, string>): string {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  installRealHost({ home: join(DIR, "home") });
  const f = join(DIR, "a.gcode.3mf");
  writeFileSync(f, zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)]))));
  return f;
}

describe.skipIf(!hasUnzip)("slice_info reader", () => {
  it("extracts the filament list from a .gcode.3mf", () => {
    const f = file({ "Metadata/slice_info.config": SLICE_INFO, "Metadata/plate_1.gcode": "G28\n" });
    expect(parseSliceInfo(readSliceInfo(f)).get(1)).toEqual([{ id: 1, type: "ASA", color: "FFFFFF", used_g: 6.4 }]);
    expect(readFilaments(f)).toEqual({ "1": [{ id: 1, type: "ASA", color: "FFFFFF", used_g: 6.4 }] });
  });

  it("reads nothing when the entry is missing", () => {
    expect(readSliceInfo(file({ "Metadata/plate_1.gcode": "G28\n" }))).toBe("");
  });
});
