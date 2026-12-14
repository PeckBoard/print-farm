// Profile roots, scanning, resolution and User presets against real files
// through the host path functions and the real `grep` (test/realHost.ts).
// The vendor tree lives in `~/.config/OrcaSlicer/system`, a granted prefix;
// only the manifest's home-relative prefixes are granted so a slicer
// installed on the test machine (/usr/share/OrcaSlicer, …) stays out.

import { describe, it, expect, beforeAll } from "vitest";
import { mkdirSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import manifest from "../manifest.json";
import { installRealHost as installRealHostRaw, RealHostOptions } from "./realHost";
import { detectRoots, invalidateRoots, listVendors, scanProfiles, resolveProfile, grepByName, listMachineFiles } from "../src/profiles";
import { createProfile, updateProfile, deleteProfile, getProfile, findProfile, ORCA_CONFIG_MISSING } from "../src/userpresets";

const BASE = resolve(__dirname, ".tmp-shell/profiles-host");
const HOME = join(BASE, "home");
const SYS = join(HOME, ".config/OrcaSlicer/system");
const USER = join(HOME, ".config/OrcaSlicer/user");
const PREFIXES = ((manifest as any).paths as Array<{ prefix: string; mode: "read" | "write" | "read-write" }>).filter((p) => p.prefix.startsWith("~"));

function writeJson(path: string, v: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(v, null, 4));
}
// Workaround: realHost's write_path hands an object to its call recorder,
// which JSON.parses it ("[object Object]" is not valid JSON) before writing.
// Only that failure falls through to an equivalent write here (same rw
// prefix check); once realHost is fixed the original runs.
function installRealHost(o: RealHostOptions) {
  const host = installRealHostRaw(o);
  const table = (globalThis as any)[Symbol.for("peckboard.plugin.host-table")];
  const orig = table.write_path as (i: string) => string;
  const rw = (o.prefixes ?? []).filter((g) => g.mode !== "read").map((g) => resolve(g.prefix.replace(/^~(?=\/|$)/, o.home)));
  table.write_path = (i: string) => {
    try {
      return orig(i);
    } catch (e) {
      if (!String(e).includes("[object Object]")) throw e;
      const v = JSON.parse(i);
      const p = resolve(String(v.path).replace(/^~(?=\/|$)/, o.home));
      const g = rw.find((x) => p === x || p.startsWith(x + "/"));
      if (!g) throw `denied: path '${p}' is outside the granted prefixes`;
      if (!existsSync(g)) throw `granted prefix '${g}' unavailable`;
      if (v.create_dirs) mkdirSync(dirname(p), { recursive: true });
      const data = v.content_base64 !== undefined ? Buffer.from(v.content_base64, "base64") : Buffer.from(v.content ?? "", "utf8");
      if (v.append) appendFileSync(p, data);
      else writeFileSync(p, data);
      return JSON.stringify({ ok: true, path: p, bytes_written: data.length });
    }
  };
  return host;
}

beforeAll(() => {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(SYS, { recursive: true });
  writeFileSync(join(SYS, "Acme.json"), "{}");
  writeJson(join(SYS, "Acme/machine/fdm_machine_common.json"), { type: "machine", name: "fdm_machine_common", instantiation: "false", nozzle_diameter: ["0.4"], gcode_flavor: "marlin" });
  // Same base name under other vendors, with different values.
  for (const v of ["Aardvark", "Mango", "Zebra"]) {
    writeJson(join(SYS, `${v}/machine/fdm_machine_common.json`), { type: "machine", name: "fdm_machine_common", instantiation: "false", gcode_flavor: "klipper" });
  }
  writeJson(join(SYS, "Acme/machine/Acme One 0.4 nozzle.json"), {
    type: "machine",
    name: "Acme One 0.4 nozzle",
    inherits: "fdm_machine_common",
    from: "system",
    instantiation: "true",
    printer_model: "Acme One",
    setting_id: "GM001",
  });
  writeJson(join(SYS, "Acme/machine/Acme One.json"), { type: "machine_model", name: "Acme One" });
  writeJson(join(SYS, "Acme/process/0.20mm Standard @Acme.json"), { type: "process", name: "0.20mm Standard @Acme", instantiation: "true", layer_height: "0.2" });
  writeJson(join(SYS, "Acme/filament/base/fdm_filament_pla.json"), { type: "filament", name: "fdm_filament_pla", instantiation: "false", nozzle_temperature: ["210"] });
  writeJson(join(SYS, "Acme/filament/Acme PLA.json"), { type: "filament", name: "Acme PLA", inherits: "fdm_filament_pla", instantiation: "true" });
  // Not a vendor (no machine/filament/process), and a hidden dir.
  mkdirSync(join(SYS, "Empty/other"), { recursive: true });
  mkdirSync(join(SYS, ".hidden/machine"), { recursive: true });
  mkdirSync(join(HOME, ".local/share/orca-slicer"), { recursive: true });
  writeFileSync(join(HOME, ".local/share/orca-slicer/VERSION"), "2.4.2\n");
});

function scanAll() {
  const roots = detectRoots();
  return {
    roots,
    vendors: listVendors(roots),
    printers: scanProfiles(roots, "Acme", "printer", true),
    filaments: scanProfiles(roots, "Acme", "filament", true),
    process: scanProfiles(roots, "Acme", "process", true),
  };
}

describe("profiles through the host (grep)", () => {
  let grepScan: ReturnType<typeof scanAll>;
  beforeAll(() => {
    installRealHost({ home: HOME, prefixes: PREFIXES });
    invalidateRoots();
    grepScan = scanAll();
  });

  it("detects the granted system root as an absolute path", () => {
    expect(grepScan.roots).toEqual([{ kind: "system", path: SYS }]);
  });

  it("lists vendors and scans presets per kind", () => {
    expect(grepScan.vendors).toEqual(["Aardvark", "Acme", "Mango", "Zebra"]);
    expect(grepScan.printers.map((p) => p.name).sort()).toEqual(["Acme One 0.4 nozzle", "fdm_machine_common"]); // machine_model filtered
    expect(grepScan.printers.find((p) => p.name === "Acme One 0.4 nozzle")).toEqual({
      name: "Acme One 0.4 nozzle",
      vendor: "Acme",
      type: "machine",
      inherits: "fdm_machine_common",
      instantiable: true,
      path: join(SYS, "Acme/machine/Acme One 0.4 nozzle.json"),
      source: "system",
    });
    expect(grepScan.printers.find((p) => p.name === "fdm_machine_common")?.instantiable).toBe(false);
    expect(grepScan.filaments.find((f) => f.name === "Acme PLA")).toMatchObject({ inherits: "fdm_filament_pla", instantiable: true });
    expect(grepScan.filaments.find((f) => f.name === "fdm_filament_pla")?.path).toBe(join(SYS, "Acme/filament/base/fdm_filament_pla.json"));
    expect(grepScan.process.map((p) => p.name)).toEqual(["0.20mm Standard @Acme"]);
    expect(scanProfiles(grepScan.roots, "Nobody", "printer", true)).toEqual([]);
  });

  it("lists machine files by vendor", () => {
    const m = listMachineFiles(grepScan.roots);
    expect(m).toContainEqual({ vendor: "Acme", name: "Acme One 0.4 nozzle" });
    expect(m).toContainEqual({ vendor: "Zebra", name: "fdm_machine_common" });
    expect(m).toHaveLength(6);
  });

  it("resolves a parent in the child's own vendor, not another vendor's same-named base", () => {
    const r = resolveProfile("Acme One 0.4 nozzle", "printer");
    expect(r.profile).toMatchObject({ name: "Acme One 0.4 nozzle", gcode_flavor: "marlin", nozzle_diameter: ["0.4"], from: "system" });
    expect(r.vendor).toBe("Acme");
    const f = resolveProfile("Acme PLA", "filament", "Acme");
    expect(f.profile).toMatchObject({ name: "Acme PLA", nozzle_temperature: ["210"], type: "filament" });
  });

  it("finds a preset by name with grep, limited to the kind's dirs", () => {
    const hit = grepByName(grepScan.roots, "Acme PLA", "filament");
    expect(hit).toMatchObject({ name: "Acme PLA", vendor: "Acme", source: "system", path: join(SYS, "Acme/filament/Acme PLA.json") });
    expect(grepByName(grepScan.roots, "Acme PLA", "printer")).toBeNull();
    expect(grepByName(grepScan.roots, "No Such Preset", "printer")).toBeNull();
  });

  it("saves, lists, renames and deletes a User preset", () => {
    const created = createProfile("printer", { name: "My Acme", inherits: "Acme One 0.4 nozzle", own: { gcode_flavor: "reprap", nozzle_diameter: "0.6" } });
    const file = join(USER, "default/machine/My Acme.json");
    expect(created).toMatchObject({ name: "My Acme", user: true, vendor: "User", inherits: "Acme One 0.4 nozzle", path: file });
    expect(created.own).toEqual({ gcode_flavor: "reprap", nozzle_diameter: ["0.6"] });
    expect(created.resolved).toMatchObject({ gcode_flavor: "reprap", nozzle_diameter: ["0.6"], printer_model: "Acme One", from: "User", inherits: "Acme One 0.4 nozzle" });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    expect(doc).toMatchObject({ from: "User", inherits: "Acme One 0.4 nozzle", version: "2.4.2.0", printer_settings_id: "My Acme" });
    expect(readFileSync(join(USER, "default/machine/My Acme.info"), "utf8")).toContain("base_id = GM001");

    const roots = detectRoots();
    expect(roots).toContainEqual({ kind: "user", path: USER });
    expect(listVendors(roots)[0]).toBe("User");
    expect(scanProfiles(roots, "User", "printer", true).map((e) => e.name)).toEqual(["My Acme"]);
    expect(getProfile("printer", "My Acme").own).toMatchObject({ gcode_flavor: "reprap" });
    expect(() => createProfile("printer", { name: "My Acme", inherits: "Acme One 0.4 nozzle" })).toThrow("exists");
    expect(() => deleteProfile("printer", "Acme One 0.4 nozzle")).toThrow("read_only");

    const renamed = updateProfile("printer", "My Acme", { name: "My Acme 2" });
    expect(renamed.path).toBe(join(USER, "default/machine/My Acme 2.json"));
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(USER, "default/machine/My Acme.info"))).toBe(false);

    expect(deleteProfile("printer", "My Acme 2")).toEqual({ ok: true });
    expect(existsSync(join(USER, "default/machine/My Acme 2.json"))).toBe(false);
    expect(existsSync(join(USER, "default/machine/My Acme 2.info"))).toBe(false);
    expect(findProfile("printer", "My Acme 2")).toBeNull();
    expect(scanProfiles(detectRoots(), "User", "printer", true)).toEqual([]);
  });
});

describe("profiles through the host without grep (per-file fallback)", () => {
  it("scans the same entries", () => {
    installRealHost({ home: HOME, prefixes: PREFIXES });
    invalidateRoots();
    const withGrep = scanAll();
    installRealHost({ home: HOME, prefixes: PREFIXES, programs: ["rm"] });
    invalidateRoots();
    const without = scanAll();
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(without.vendors).toEqual(withGrep.vendors);
    expect([...without.printers].sort(byName)).toEqual([...withGrep.printers].sort(byName));
    expect([...without.filaments].sort(byName)).toEqual([...withGrep.filaments].sort(byName));
    expect(without.process).toEqual(withGrep.process);
    expect(resolveProfile("Acme One 0.4 nozzle", "printer", "Acme").profile).toMatchObject({ gcode_flavor: "marlin" });
  });
});

describe("User presets without OrcaSlicer's config dir", () => {
  it("fails with a clear message", () => {
    const home = join(BASE, "bare-home");
    mkdirSync(home, { recursive: true });
    installRealHost({ home, prefixes: PREFIXES });
    invalidateRoots();
    expect(detectRoots()).toEqual([]);
    expect(() => resolveProfile("Acme PLA", "filament")).toThrow(/App Manager/);
    expect(() => createProfile("process", { name: "Mine", own: { layer_height: "0.2" } })).toThrow(ORCA_CONFIG_MISSING);
    expect(existsSync(join(home, ".config"))).toBe(false);
  });
});
