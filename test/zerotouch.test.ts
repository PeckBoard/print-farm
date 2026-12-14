// Setup detection (the plugin installs nothing; App Manager does) plus the
// pure pieces around it: wrapper resolution, model → profile mapping,
// version comparison, and serial sync.

import { describe, it, expect, vi, beforeAll } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { installRealHost, RealHost } from "./realHost";

// OrcaSlicer detection: the program probe and the profile roots are other
// modules' business; here they are switches.
const orca: { bin: unknown; roots: Array<{ kind: "system" | "user"; path: string }> } = { bin: null, roots: [] };
vi.mock("../src/slice", () => ({ findOrca: () => orca.bin }));
vi.mock("../src/profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/profiles")>()),
  detectRoots: () => orca.roots,
  invalidateRoots: () => {},
}));

import { parseWrapperExec, parseBinProbe, parseMachineFiles } from "../src/profiles";
import { bambuMachineName, matchMachine, presetDefaults } from "../src/autoprofiles";
import { versionLt, bridgeNeed, appManagerView, ensureSetup, ensureSetupQuiet, invalidateSetup, MIN_BRIDGE_VERSION } from "../src/setup";
import { invalidateStorageDir } from "../src/storage";
import { serialFixes } from "../src/drivers/bambu";
import { withCorrectedSerial, buildPrinter } from "../src/printers";
import { PrinterRecord } from "../src/drivers/types";

describe("wrapper resolution", () => {
  it("follows App Manager's orca-slicer wrapper with $HOME expanded", () => {
    const text = '#!/bin/sh\nexec "$HOME/.local/share/orca-slicer/AppRun" "$@"\n';
    expect(parseWrapperExec(text, "/home/u")).toBe("/home/u/.local/share/orca-slicer/AppRun");
  });
  it("skips the wrapper's LD_LIBRARY_PATH export line", () => {
    const text =
      '#!/bin/sh\nexport LD_LIBRARY_PATH="$HOME/.local/share/orca-slicer/extra-lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\nexec "$HOME/.local/share/orca-slicer/AppRun" "$@"\n';
    expect(parseWrapperExec(text, "/home/u")).toBe("/home/u/.local/share/orca-slicer/AppRun");
  });
  it("handles ${HOME}, ~, single quotes and bare paths", () => {
    expect(parseWrapperExec("exec '${HOME}/x/AppRun' \"$@\"", "/h")).toBe("/h/x/AppRun");
    expect(parseWrapperExec("#!/bin/sh\nset -e\n  exec ~/apps/orca/AppRun \"$@\"", "/h")).toBe("/h/apps/orca/AppRun");
    expect(parseWrapperExec("exec /opt/orca/bin/orca-slicer", "/h")).toBe("/opt/orca/bin/orca-slicer");
  });
  it("gives up on no exec line, relative or unexpandable paths", () => {
    expect(parseWrapperExec("#!/bin/sh\necho hi\n", "/h")).toBeNull();
    expect(parseWrapperExec('exec "$APPDIR/AppRun"', "/h")).toBeNull();
    expect(parseWrapperExec("exec orca-slicer", "/h")).toBeNull();
  });
  it("parses the probe output", () => {
    const out = 'home=/home/u\nbin=/home/u/.local/bin/orca-slicer\n@@WRAPPER\n#!/bin/sh\nexec "$HOME/.local/share/orca-slicer/AppRun" "$@"\n';
    expect(parseBinProbe(out)).toEqual({ bin: "/home/u/.local/bin/orca-slicer", target: "/home/u/.local/share/orca-slicer/AppRun" });
    expect(parseBinProbe("home=/h\nbin=/usr/bin/orca-slicer\n")).toEqual({ bin: "/usr/bin/orca-slicer", target: "" });
    expect(parseBinProbe("home=/h\n")).toEqual({ bin: "", target: "" });
  });
  it("parses machine file listings", () => {
    expect(parseMachineFiles("BBL/machine/Bambu Lab P1S 0.4 nozzle.json\nnoise\nPrusa/machine/Prusa MK4 0.4 nozzle.json\n")).toEqual([
      { vendor: "BBL", name: "Bambu Lab P1S 0.4 nozzle" },
      { vendor: "Prusa", name: "Prusa MK4 0.4 nozzle" },
    ]);
  });
});

describe("model → profile mapping", () => {
  it("maps Bambu models (and aliases) to Orca machine presets", () => {
    expect(bambuMachineName("P1S", "")).toBe("Bambu Lab P1S 0.4 nozzle");
    expect(bambuMachineName("X1C", "")).toBe("Bambu Lab X1 Carbon 0.4 nozzle");
    expect(bambuMachineName("A1 mini", "")).toBe("Bambu Lab A1 mini 0.4 nozzle");
    expect(bambuMachineName("Bambu Lab P1P", "")).toBe("Bambu Lab P1P 0.4 nozzle");
    expect(bambuMachineName("Q9", "")).toBeNull();
  });
  it("falls back to the serial's model prefix", () => {
    expect(bambuMachineName(undefined, "01P00A431400749")).toBe("Bambu Lab P1S 0.4 nozzle");
    expect(bambuMachineName("", "00M09A123456789")).toBe("Bambu Lab X1 Carbon 0.4 nozzle");
    expect(bambuMachineName("", "ZZZ")).toBeNull();
  });
  it("matches other printers by name, longest model wins", () => {
    const machines = [
      { vendor: "Prusa", name: "Prusa MK4 0.4 nozzle" },
      { vendor: "Prusa", name: "Prusa MK4S 0.4 nozzle" },
      { vendor: "Prusa", name: "Prusa MK4S 0.6 nozzle" },
      { vendor: "Voron", name: "Voron 2.4 350 0.4 nozzle" },
      { vendor: "Creality", name: "Creality Ender-3 V2 0.4 nozzle" },
    ];
    expect(matchMachine("Prusa MK4S", machines)).toEqual({ vendor: "Prusa", name: "Prusa MK4S 0.4 nozzle" });
    expect(matchMachine("Workshop Ender 3 V2", machines)).toEqual({ vendor: "Creality", name: "Creality Ender-3 V2 0.4 nozzle" });
    expect(matchMachine("Voron 2.4 350", machines)).toEqual({ vendor: "Voron", name: "Voron 2.4 350 0.4 nozzle" });
    expect(matchMachine("Garage printer", machines)).toBeNull();
  });
  it("reads a machine preset's default process and filament", () => {
    expect(presetDefaults({ default_print_profile: "0.20mm Standard @BBL X1C", default_filament_profile: ["Bambu PLA Basic @BBL X1C"] })).toEqual({
      process: "0.20mm Standard @BBL X1C",
      filament: "Bambu PLA Basic @BBL X1C",
    });
    expect(presetDefaults({ default_filament_profile: "A;B" })).toEqual({ process: "", filament: "A" });
  });
});

describe("version comparison", () => {
  it("compares dotted versions, ignoring v and suffixes", () => {
    expect(versionLt("0.1.2", "0.1.3")).toBe(true);
    expect(versionLt("v0.1.3", "0.1.3")).toBe(false);
    expect(versionLt("0.1.10", "0.1.3")).toBe(false);
    expect(versionLt("0.2", "0.1.3")).toBe(false);
    expect(versionLt("0.1.3-rc1", "0.1.3")).toBe(false);
    expect(versionLt("", "0.1.3")).toBe(true);
  });
  it("decides when the bridge needs an install", () => {
    const url = "http://127.0.0.1:7781";
    expect(bridgeNeed({ reachable: true, version: "0.1.6", token_source: "file" }, url)?.kind).toBe("upgrade");
    expect(bridgeNeed({ reachable: true, version: MIN_BRIDGE_VERSION, token_source: "file" }, url)).toBeNull();
    expect(bridgeNeed({ reachable: false, token_source: "none" }, url)?.kind).toBe("missing");
    expect(bridgeNeed({ reachable: false, auth_failed: true, token_source: "file" }, url)).toBeNull();
    expect(bridgeNeed({ reachable: false, token_source: "none" }, "http://10.0.0.5:7781")).toBeNull();
  });
});

describe("App Manager hand-off", () => {
  it("names the catalog app and what to do with it", () => {
    expect(appManagerView("orca", "install", "OrcaSlicer isn't installed")).toEqual({
      status: "failed",
      reason: "OrcaSlicer isn't installed",
      app: "orca-slicer",
      action: "install",
      error: 'OrcaSlicer isn\'t installed. Install OrcaSlicer with App Manager (app "orca-slicer"), then check again.',
    });
    expect(appManagerView("bridge", "update", "old")).toMatchObject({ app: "print-bridge", action: "update", error: expect.stringContaining("Update print-bridge with App Manager") });
  });
});

describe("setup detection", () => {
  const ROOT = resolve(__dirname, ".tmp-shell/zerotouch");
  const HOME = join(ROOT, "home");
  const STORE = join(HOME, ".local/share/peckboard-print-farm");
  let host: RealHost;
  // The bridge on 127.0.0.1:7781: null = not running.
  let bridge: { version: string; printers: unknown[] } | null = null;

  beforeAll(() => {
    rmSync(ROOT, { recursive: true, force: true });
    mkdirSync(HOME, { recursive: true });
    host = installRealHost({
      home: HOME,
      http: (req) => {
        if (!bridge) throw "connection refused";
        if (req.url.endsWith("/health")) return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ version: bridge.version }) };
        if (req.url.endsWith("/printers") && (req.method ?? "GET") === "GET") return { status: 200, body: JSON.stringify({ printers: bridge.printers }) };
        return { status: 200, body: "{}" };
      },
    });
  });

  const reset = () => {
    invalidateSetup();
    invalidateStorageDir();
  };

  it("reports a missing storage dir readably and a missing OrcaSlicer, installing nothing", () => {
    reset();
    const s = ensureSetup();
    expect(s.storage.status).toBe("failed");
    expect(s.storage.reason).toBe("storage_unavailable");
    expect(s.storage.error).toMatch(/the storage directory ~\/\.local\/share\/peckboard-print-farm does not exist\. Create it once \(mkdir -p /);
    expect(s.orca).toMatchObject({ status: "failed", app: "orca-slicer", action: "install" });
    expect(s.orca.error).toContain("OrcaSlicer isn't installed");
    expect(s.orca.error).toContain('Install OrcaSlicer with App Manager (app "orca-slicer")');
    expect(s.bridge).toBeNull();
    // Nothing ran and no job bookkeeping was written.
    expect(host.calls.filter((c) => c.fn === "exec")).toEqual([]);
    expect([...host.store.keys()].filter((k) => k.startsWith("setup_"))).toEqual([]);

    mkdirSync(STORE, { recursive: true });
    reset();
    expect(ensureSetup().storage).toEqual({ status: "ok" });
  });

  it("needs both the program and profiles; remembers ok until Check again", () => {
    reset();
    orca.bin = { argv: ["orca-slicer"], resolved: "/usr/bin/orca-slicer", via: "path" };
    orca.roots = [];
    expect(ensureSetup().orca.error).toContain("no OrcaSlicer printer profiles were found");
    orca.roots = [{ kind: "system", path: "/usr/share/OrcaSlicer/resources/profiles" }];
    expect(ensureSetup().orca).toEqual({ status: "ok" });
    orca.bin = null;
    expect(ensureSetup().orca.status).toBe("ok"); // remembered
    expect(ensureSetup("orca").orca.status).toBe("failed"); // Check again re-detects
    expect(ensureSetup().orca.status).toBe("failed");
    orca.bin = { argv: ["orca-slicer"], resolved: "/usr/bin/orca-slicer", via: "path" };
    expect(ensureSetup().orca.status).toBe("ok"); // a failure is never remembered
  });

  it("checks print-bridge only with a Bambu printer: missing, outdated, ok + serial fix", () => {
    reset();
    const p: PrinterRecord = { id: "p1", name: "Shop P1S", type: "bambu", host: "10.0.0.9", bambu: { serial: "01R00A431706531", access_code: "x" } };
    host.store.set("printers/p1", p);
    bridge = null;
    let s = ensureSetup();
    expect(s.bridge).toMatchObject({ status: "failed", app: "print-bridge", action: "install" });
    expect(s.bridge!.error).toContain("print-bridge isn't running");
    expect(s.bridge!.error).toContain('Install print-bridge with App Manager (app "print-bridge")');

    bridge = { version: "0.1.6", printers: [] };
    s = ensureSetup("bridge");
    expect(s.bridge).toMatchObject({ status: "failed", action: "update", version: "0.1.6" });
    expect(s.bridge!.error).toContain(`print-bridge 0.1.6 is older than ${MIN_BRIDGE_VERSION}`);
    expect(s.bridge!.error).toContain("Update print-bridge with App Manager");

    bridge = { version: MIN_BRIDGE_VERSION, printers: [{ id: "p1", serial: "01R00A431706531", detected_serial: "01P00A431400749" }] };
    s = ensureSetup();
    expect(s.bridge).toEqual({ status: "ok", version: MIN_BRIDGE_VERSION });
    expect(s.notices).toEqual(["Shop P1S: serial corrected from 01R00A431706531 to 01P00A431400749 (read from the printer)"]);
    expect((host.store.get("printers/p1") as PrinterRecord).bambu?.serial).toBe("01P00A431400749");
  });

  it("leaves a bridge on a custom URL to the user", () => {
    reset();
    host.settings.bridge_url = "http://10.0.0.5:7781";
    bridge = null;
    expect(ensureSetupQuiet()?.bridge).toEqual({ status: "ok" });
    delete host.settings.bridge_url;
  });
});

describe("serial sync", () => {
  const p1: PrinterRecord = { id: "p1", name: "P1S", type: "bambu", host: "10.0.0.9", bambu: { serial: "01R00A431706531", access_code: "x" } };
  const p2: PrinterRecord = { id: "p2", name: "Voron", type: "moonraker", host: "voron" };
  it("finds detected serials that differ from the stored one", () => {
    const body = { printers: [{ id: "p1", serial: "01R00A431706531", detected_serial: "01P00A431400749" }, { id: "p2", detected_serial: "01P00A431400749" }] };
    expect(serialFixes([p1, p2], body)).toEqual([{ id: "p1", from: "01R00A431706531", to: "01P00A431400749" }]);
    expect(serialFixes([p1], [{ id: "p1", detected_serial: null }])).toEqual([]);
    expect(serialFixes([p1], [{ id: "p1", detected_serial: "01R00A431706531" }])).toEqual([]);
    expect(serialFixes([p1], [{ id: "p1", detected_serial: "bad serial!" }])).toEqual([]);
  });
  it("switches the serial and remembers the typed one until the user edits it", () => {
    const fixed = withCorrectedSerial(p1, "01P00A431400749");
    expect(fixed.bambu).toMatchObject({ serial: "01P00A431400749", serial_corrected_from: "01R00A431706531", access_code: "x" });
    // A save that keeps the serial keeps the note; typing a new one drops it.
    expect(buildPrinter({ name: "P1S" }, fixed, () => "x").bambu?.serial_corrected_from).toBe("01R00A431706531");
    expect(buildPrinter({ bambu: { serial: "01P00A000000001" } }, fixed, () => "x").bambu?.serial_corrected_from).toBeUndefined();
  });
});
