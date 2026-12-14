// Runs the plugin's real file and program paths (storage I/O through the path
// functions and `dd`, the profile scan, a queued slice run by the schedule,
// the curl transport) against test/realHost.ts: host functions backed by
// node's fs / child_process with the manifest's programs and path prefixes
// enforced. A fake `orca-slicer` writes Orca-style output.

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { spawn, ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installRealHost, RealHost } from "./realHost";
import { storageDir, invalidateStorageDir, newFileRecord, putFile, uploadChunk, readB64, StorageError, headTail } from "../src/storage";
import { detectRoots, listVendors, scanProfiles, resolveProfile, invalidateRoots } from "../src/profiles";
import { startSlice, pollSlice, runSliceJobs, invalidateOrca } from "../src/slice";
import { bytesToBase64, base64ToBytes } from "../src/b64";
import { defaultTransport } from "../src/transport";

const ROOT = resolve(__dirname, ".tmp-shell", "main");
const HOME = join(ROOT, "home");
const BIN = join(ROOT, "bin");
const STORE = join(HOME, ".local/share/peckboard-print-farm");
const PROF = join(HOME, ".config/OrcaSlicer/system");
let host: RealHost;

function writeJson(path: string, v: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(v, null, 4));
}

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(STORE, { recursive: true });
  mkdirSync(BIN, { recursive: true });
  // A tiny vendor tree with an inherits chain per kind.
  mkdirSync(PROF, { recursive: true });
  writeFileSync(join(PROF, "Acme.json"), "{}");
  writeJson(join(PROF, "Acme/machine/fdm_machine_common.json"), { type: "machine", name: "fdm_machine_common", instantiation: "false", nozzle_diameter: ["0.4"], gcode_flavor: "marlin" });
  // Same base name under other vendors, with different values.
  for (const v of ["Aardvark", "Mango", "Zebra"]) {
    writeJson(join(PROF, `${v}/machine/fdm_machine_common.json`), { type: "machine", name: "fdm_machine_common", instantiation: "false", gcode_flavor: "klipper" });
  }
  writeJson(join(PROF, "Acme/machine/Acme One 0.4 nozzle.json"), { type: "machine", name: "Acme One 0.4 nozzle", inherits: "fdm_machine_common", instantiation: "true", printer_model: "Acme One" });
  writeJson(join(PROF, "Acme/machine/Acme One.json"), { type: "machine_model", name: "Acme One" });
  writeJson(join(PROF, "Acme/process/0.20mm Standard @Acme.json"), { type: "process", name: "0.20mm Standard @Acme", instantiation: "true", layer_height: "0.2" });
  writeJson(join(PROF, "Acme/filament/base/fdm_filament_pla.json"), { type: "filament", name: "fdm_filament_pla", instantiation: "false", nozzle_temperature: ["210"] });
  writeJson(join(PROF, "Acme/filament/Acme PLA.json"), { type: "filament", name: "Acme PLA", inherits: "fdm_filament_pla", instantiation: "true" });
  // Fake orca-slicer: --help answers; a slice checks its args and writes
  // plate_1.gcode with Orca comments and heater commands.
  const fake = join(BIN, "orca-slicer");
  writeFileSync(
    fake,
    `#!/bin/sh
[ "$1" = --help ] && { echo "OrcaSlicer-test: Usage"; exit 0; }
out=""; prev=""
for a in "$@"; do [ "$prev" = --outputdir ] && out=$a; prev=$a; done
[ -n "$out" ] || { echo "no outputdir" >&2; exit 2; }
grep -q '"nozzle_diameter"' "$(dirname "$out")/printer.json" || { echo "printer.json not flattened" >&2; exit 3; }
printf '; total estimated time: 1h 2m 3s\\nM140 S60\\nM104 S215\\nG28\\n;LAYER_CHANGE\\nG1 X1\\n;LAYER_CHANGE\\nM104 S205\\nM140 S55\\n;LAYER_CHANGE\\n; filament used [g] = 12.5\\n; total layers count = 99\\n; curr_bed_type = "Textured PEI Plate"\\n; printer_settings_id = "Acme One 0.4 nozzle"\\n' > "$out/plate_1.gcode"
echo "sliced"
`,
  );
  chmodSync(fake, 0o755);
  host = installRealHost({ home: HOME, binDirs: [BIN], settings: {} });
  invalidateStorageDir();
  invalidateRoots();
  invalidateOrca();
});

describe("storage", () => {
  it("writes chunked base64 and reads ranges back byte-exact", () => {
    expect(storageDir()).toBe(STORE);
    const bytes = Array.from({ length: 300_000 }, (_, i) => (i * 7) & 0xff);
    const rec = newFileRecord("part.stl", "upload");
    putFile(rec);
    const a = uploadChunk(rec, 0, bytesToBase64(bytes.slice(0, 200_001)), false);
    expect(a.size).toBe(200_001);
    expect(() => uploadChunk(a, 5, "AAAA", false)).toThrow(/expected 200001/);
    const b = uploadChunk(a, 200_001, bytesToBase64(bytes.slice(200_001)), true);
    expect(b).toMatchObject({ size: 300_000, complete: true, kind: "model" });
    const r = readB64(b.path, 199_990, 20);
    expect(r.size).toBe(300_000);
    expect(base64ToBytes(r.data_base64)).toEqual(bytes.slice(199_990, 200_010));
    const whole = readB64(b.path, 0, 768 * 1024);
    expect(base64ToBytes(whole.data_base64)).toEqual(bytes);
    // the ranged read cut a temp file and removed it again
    expect(host.calls.some((c) => c.fn === "exec" && c.input.command === "dd")).toBe(true);
    expect(readFileSync(b.path).length).toBe(300_000);
  });

  it("reads G-code head and tail with head / tail", () => {
    const rec = newFileRecord("x.gcode", "upload");
    const g = uploadChunk(rec, 0, bytesToBase64([...Buffer.from("; HEAD\n" + "G1 X1\n".repeat(50) + "; TAIL\n")]), true);
    const t = headTail(g.path, 16);
    expect(t.startsWith("; HEAD")).toBe(true);
    expect(t).toContain("; ---PF-TAIL---");
    expect(t.trim().endsWith("; TAIL")).toBe(true);
  });

  it("explains a storage dir that does not exist", () => {
    host.settings.storage_dir = join(HOME, ".local/share/peckboard-print-farm/missing");
    invalidateStorageDir();
    try {
      expect(() => storageDir()).toThrow(StorageError);
      expect(() => storageDir()).toThrow(/does not exist\. Create it once/);
    } finally {
      delete host.settings.storage_dir;
      invalidateStorageDir();
    }
  });
});

describe("profile scan + resolve", () => {
  it("lists vendors and instantiable presets, resolving inherits from disk", () => {
    const roots = detectRoots();
    const sys = roots.find((r) => r.kind === "system" && r.path === PROF)!;
    expect(sys).toBeTruthy();
    expect(listVendors([sys])).toEqual(["Aardvark", "Acme", "Mango", "Zebra"]);
    const printers = scanProfiles([sys], "Acme", "printer", true);
    expect(printers.map((p) => p.name).sort()).toEqual(["Acme One 0.4 nozzle", "fdm_machine_common"]); // machine_model filtered
    const fil = scanProfiles([sys], "Acme", "filament", true);
    expect(fil.find((f) => f.name === "Acme PLA")).toMatchObject({ inherits: "fdm_filament_pla", instantiable: true });
    const r = resolveProfile("Acme PLA", "filament", "Acme");
    expect(r.profile).toMatchObject({ name: "Acme PLA", nozzle_temperature: ["210"], type: "filament" });
    expect(r.vendor).toBe("Acme");
  });
  it("resolves a parent in the child's own vendor, not another vendor's same-named base", () => {
    const r = resolveProfile("Acme One 0.4 nozzle", "printer");
    expect(r.profile).toMatchObject({ gcode_flavor: "marlin", nozzle_diameter: ["0.4"] });
    expect(r.vendor).toBe("Acme");
  });
});

describe("slice job", () => {
  it("queues, runs from the schedule, then registers the G-code with estimates and effective settings", () => {
    const model = newFileRecord("cube.stl", "upload");
    putFile(model);
    const m = uploadChunk(model, 0, bytesToBase64([1, 2, 3]), true);
    const job = startSlice({
      file_id: m.id,
      printer_profile: "Acme One 0.4 nozzle",
      filament_profile: "Acme PLA",
      process_profile: "0.20mm Standard @Acme",
      vendor: "Acme",
    });
    expect(job).toMatchObject({ status: "running", phase: "queued", target: "gcode", pid: 0 });
    expect(job.command[0]).toBe("orca-slicer");
    expect(pollSlice(job.id).phase).toBe("queued");
    const ran = runSliceJobs();
    expect(ran?.id).toBe(job.id);
    const cur = pollSlice(job.id);
    expect(cur.status, cur.error).toBe("succeeded");
    expect(cur.phase).toBeUndefined();
    expect(cur.estimate).toMatchObject({ print_time_s: 3723, filament_g: 12.5, layers: 99 });
    expect(cur.effective).toMatchObject({
      source: "gcode",
      bed_type: "Textured PEI Plate",
      bed_temp_first_layer: 60,
      nozzle_temp_first_layer: 215,
      printer_preset: "Acme One 0.4 nozzle",
    });
    const out = host.store.get(`files/${cur.result_file_id}`) as any;
    expect(out).toMatchObject({ name: "cube.gcode", kind: "gcode", complete: true, source: "slice" });
    expect(readFileSync(out.path, "utf8")).toContain("G28");
    // nothing left to run; the run lease was released
    expect(runSliceJobs()).toBeNull();
    expect(host.store.has(`slice_run/${job.id}`)).toBe(false);
  });

  it("fails a 0.x detached job instead of running it", () => {
    host.store.set("slice_jobs/j900", { id: "j900", status: "running", pid: 4242, model_file_id: "f1", profiles: {}, target: "gcode", dir: "/x", command: ["sh"] });
    runSliceJobs();
    expect(pollSlice("j900")).toMatchObject({ status: "failed", error: expect.stringMatching(/1\.0 upgrade/) });
  });

  it("refuses orca_headless always and a non-program orca_path", () => {
    const model = newFileRecord("c2.stl", "upload");
    putFile(model);
    const m = uploadChunk(model, 0, bytesToBase64([1]), true);
    host.settings.orca_headless = "always";
    expect(() => startSlice({ file_id: m.id, printer_profile: "Acme One 0.4 nozzle" })).toThrow(/xvfb-run cannot run/);
    delete host.settings.orca_headless;
    host.settings.orca_path = "/opt/Orca.AppImage";
    invalidateOrca();
    expect(() => startSlice({ file_id: m.id, printer_profile: "Acme One 0.4 nozzle" })).toThrow(/App Manager/);
    delete host.settings.orca_path;
    invalidateOrca();
  });
});

describe("curl transport", () => {
  // A real HTTP server in a child process (spawnSync would block one in this
  // process): /blob answers binary bytes, /echo the request headers.
  const SERVER = `const http = require("node:http");
const s = http.createServer((q, r) => {
  if (q.url === "/blob") { r.writeHead(200, { "content-type": "image/jpeg" }); r.end(Buffer.from([0xff, 0xd8, 0x00, 0x10, 0x80])); return; }
  r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify(q.headers));
});
s.listen(0, "127.0.0.1", () => console.log(s.address().port));`;
  let srv: ChildProcess;
  let origin = "";

  beforeAll(async () => {
    srv = spawn(process.execPath, ["-e", SERVER], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<number>((res) => srv.stdout!.once("data", (d) => res(Number(String(d).trim()))));
    origin = `http://127.0.0.1:${port}`;
  });
  afterAll(() => {
    srv?.kill();
  });
  afterEach(() => {
    delete host.settings.printer_addresses;
  });

  it("returns a binary body as base64 from a listed printer address and surfaces curl failures", () => {
    host.settings.printer_addresses = [origin, "http://127.0.0.1:1"];
    const r = defaultTransport.request({ method: "GET", url: `${origin}/blob`, binaryResponse: true });
    expect(base64ToBytes(r.bodyBase64!)).toEqual([0xff, 0xd8, 0x00, 0x10, 0x80]);
    expect(() => defaultTransport.request({ method: "GET", url: "http://127.0.0.1:1/x", binaryResponse: true, timeoutSecs: 3 })).toThrow(/failed/);
  });

  it("sends headers and Digest credentials through the config file, not argv", () => {
    host.settings.printer_addresses = [origin];
    const before = host.calls.length;
    const r = defaultTransport.request({ method: "GET", url: `${origin}/echo`, headers: { "X-Api-Key": "s3cret-key" }, digest: { user: "maker", pass: "pw-secret" }, binaryResponse: true });
    const seen = JSON.parse(Buffer.from(r.bodyBase64!, "base64").toString("utf8"));
    expect(seen["x-api-key"]).toBe("s3cret-key");
    const exec = host.calls.slice(before).find((c) => c.fn === "exec" && c.input.command === "curl")!;
    expect(exec.input.args[0]).toBe("-q");
    expect(JSON.stringify(exec.input.args)).not.toMatch(/s3cret-key|pw-secret|maker/);
    expect(exec.input.files.cfg).toContain('header = "X-Api-Key: s3cret-key"');
    expect(exec.input.files.cfg).toContain('user = "maker:pw-secret"');
  });

  it("refuses an address that is not listed (or a file: URL) without running curl", () => {
    host.settings.printer_addresses = ["http://192.168.1.50:7125"];
    const before = host.calls.length;
    expect(() => defaultTransport.request({ method: "GET", url: `${origin}/blob`, binaryResponse: true })).toThrow(/not one of Print Farm's printer addresses/);
    expect(() => defaultTransport.request({ method: "GET", url: "file:///etc/passwd", binaryResponse: true })).toThrow(/not an http\(s\) URL/);
    expect(() => defaultTransport.request({ method: "GET", url: "http://127.0.0.1:3344/api/plugins", binaryResponse: true })).toThrow(/not one of/);
    expect(host.calls.slice(before).some((c) => c.fn === "exec")).toBe(false);
  });

  it("allows the print-bridge origin without a listed address", () => {
    host.settings.bridge_url = origin;
    try {
      const r = defaultTransport.request({ method: "GET", url: `${origin}/blob`, binaryResponse: true });
      expect(r.status).toBe(200);
    } finally {
      delete host.settings.bridge_url;
    }
  });
  it("refuses a program the grant does not name", () => {
    installRealHost({ home: HOME, binDirs: [BIN], programs: ["orca-slicer"], settings: { printer_addresses: ["http://127.0.0.1:1"] } });
    invalidateStorageDir();
    try {
      expect(() => defaultTransport.request({ method: "GET", url: "http://127.0.0.1:1/x", binaryResponse: true })).toThrow(/does not let curl reach the network/);
    } finally {
      host = installRealHost({ home: HOME, binDirs: [BIN] });
      invalidateStorageDir();
    }
  });

  it("follows the grant, not the setting: a listed address left out of the grant is refused without running curl", () => {
    // The operator unticked "Printer addresses" at consent; the setting
    // still lists the (reachable) address.
    const h = installRealHost({ home: HOME, binDirs: [BIN], settings: { printer_addresses: [origin] }, grantNetwork: (full) => ({ ...full, origins: [] }) });
    invalidateStorageDir();
    try {
      expect(() => defaultTransport.request({ method: "GET", url: `${origin}/blob`, binaryResponse: true })).toThrow(
        /is listed in Printer addresses but not in Print Farm's grant/,
      );
      expect(h.calls.some((c) => c.fn === "exec")).toBe(false);
    } finally {
      host = installRealHost({ home: HOME, binDirs: [BIN] });
      invalidateStorageDir();
    }
  });
});
