import { describe, it, expect } from "vitest";
import { buildOrcaArgs, settle, orcaProgramProblem, PollResult } from "../src/slice";

describe("orca command line", () => {
  it("builds a plain G-code slice", () => {
    expect(buildOrcaArgs({ orca: "orca-slicer", modelPath: "/s/files/f1-cube.stl", jobDir: "/s/jobs/j1", target: "gcode" })).toEqual([
      "orca-slicer",
      "--arrange", "1",
      "--slice", "0",
      "--load-settings", "/s/jobs/j1/printer.json;/s/jobs/j1/process.json",
      "--load-filaments", "/s/jobs/j1/filament.json",
      "--outputdir", "/s/jobs/j1/out",
      "/s/files/f1-cube.stl",
    ]);
  });

  it("exports a .gcode.3mf for Bambu and honours orient/arrange", () => {
    const a = buildOrcaArgs({ orca: "/opt/Orca.AppImage", modelPath: "/m.3mf", jobDir: "/j", target: "gcode.3mf", orient: true, arrange: false });
    expect(a.slice(0, 5)).toEqual(["/opt/Orca.AppImage", "--arrange", "0", "--orient", "1"]);
    expect(a).toContain("--export-3mf");
    expect(a[a.indexOf("--export-3mf") + 1]).toBe("result.gcode.3mf");
    expect(a[a.length - 1]).toBe("/m.3mf");
  });
});
describe("orca program", () => {
  it("accepts only the granted program name", () => {
    expect(orcaProgramProblem("orca-slicer")).toBeNull();
    expect(orcaProgramProblem("/opt/Orca.AppImage")).toMatch(/not a program name/);
    expect(orcaProgramProblem("flatpak run x")).toMatch(/not a program name/);
    expect(orcaProgramProblem("OrcaSlicer")).toMatch(/not a program Print Farm is allowed to run/);
  });
});

describe("settling a run", () => {
  const run = (exitCode: number | null, outFiles: string[], logTail = "", result: any = null): PollResult => ({
    exited: exitCode !== null,
    exitCode,
    alive: false,
    outFiles,
    logTail,
    resultJson: result,
  });

  it("succeeds with plate_1.gcode / result.gcode.3mf", () => {
    expect(settle(run(0, ["plate_1.gcode", "result.json"]), "gcode")).toEqual({ status: "succeeded", output: "plate_1.gcode" });
    expect(settle(run(0, ["result.gcode.3mf"]), "gcode.3mf")).toEqual({ status: "succeeded", output: "result.gcode.3mf" });
  });

  it("fails with result.json's error verbatim (plus Orca's code), else the log tail", () => {
    expect(settle(run(1, ["result.json"], "x", { return_code: -5, error_string: "Nothing to be sliced" }), "gcode")).toEqual({
      status: "failed",
      error: "Nothing to be sliced (OrcaSlicer error -5)",
    });
    const compat = { return_code: 239, error_string: "The selected printer is not compatible with the process preset in the 3mf." };
    expect(settle(run(239, ["result.json"], "", compat), "gcode").error).toBe(
      "The selected printer is not compatible with the process preset in the 3mf. (OrcaSlicer error 239)",
    );
    expect(settle(run(134, [], "loading...\nerror: profile mismatch\n"), "gcode").error).toMatch(/profile mismatch/);
    // A "Success." result with no output file isn't the reason — the log is.
    expect(settle(run(0, ["result.json"], "no plates\n", { return_code: 0, error_string: "Success." }), "gcode").error).toBe("no plates");
  });

  it("fails when the process died without an exit code", () => {
    expect(settle(run(null, []), "gcode").status).toBe("failed");
  });
});
