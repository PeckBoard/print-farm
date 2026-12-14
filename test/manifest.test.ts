import { describe, it, expect } from "vitest";
import manifest from "../manifest.json";
import { matchRoute, uiRoutes, PAGE_PATH } from "../src/http";
import { TOOLS } from "../src/tools";
import pkg from "../package.json";

const m: any = manifest;

describe("manifest.json", () => {
  it("keeps the id and matches the package version", () => {
    expect(m.id).toBe("print-farm");
    expect(m.version).toBe(pkg.version);
    expect(m.concurrency).toBe(4);
    expect(m.deadline_secs).toBe(600);
  });

  it("declares exactly the routes the code serves and every MCP tool", () => {
    const authed = m.routes.authed.map((r: any) => `${r.method} ${r.path}`);
    expect(authed).toEqual(uiRoutes());
    expect(authed).toContain("GET /api/plugin-ui/print-farm/printers");
    expect(authed).toContain("POST /api/plugin-ui/print-farm/printers/:id/control");
    expect(authed).toContain("POST /api/plugin-ui/print-farm/prints/:id/dismiss");
    expect(authed).toContain("GET /api/plugin-ui/print-farm/slice/:job");
    for (const r of [
      "GET printers/:id/capabilities",
      "GET printers/:id/detail",
      "GET printers/:id/files",
      "DELETE printers/:id/files",
      "POST printers/:id/files/print",
      "POST printers/:id/capture",
      "GET captures",
      "GET captures/:id",
      "DELETE captures/:id",
    ]) {
      const [method, path] = r.split(" ");
      expect(authed).toContain(`${method} /api/plugin-ui/print-farm/${path}`);
    }
    expect(m.routes.public).toEqual([{ method: "GET", path: PAGE_PATH }]);
    expect(m.ui.items).toEqual([expect.objectContaining({ kind: "sidebar", id: "print-farm", path: PAGE_PATH })]);
    // Every handler is declared, and nothing declared lacks a handler.
    expect(m.mcp_tools.map((t: any) => t.name).sort()).toEqual(Object.keys(TOOLS).sort());
    expect(m.mcp_tools).toHaveLength(33);
  });

  it("keeps the settings ids and states every grant it needs", () => {
    expect(m.settings.map((s: any) => s.id)).toEqual(["bridge_url", "printer_addresses", "bridge_token", "orca_path", "orca_profiles_dir", "orca_headless", "storage_dir"]);
    expect(m.settings.find((s: any) => s.id === "printer_addresses")).toMatchObject({ type: "string_list" });
    expect(m.secrets).toEqual(["bridge_token"]);
    expect(m.capabilities).toEqual(
      expect.arrayContaining(["store", "settings", "secrets", "http", "exec", "exec-network", "exec-real-home", "paths", "questions", "user-authority"]),
    );
    expect(m.capabilities).not.toContain("exec.any");
    expect(m.capabilities).not.toContain("exec-home-read");
    expect(m.exec.programs).not.toContain("python3");
    // Only curl gets the network (exec-network); orca-slicer, unzip, dd, …
    // run with it closed.
    expect(m.exec.network_programs).toEqual(["curl"]);
    expect(m.exec.programs).not.toContain("sh");
    expect(m.exec.programs).not.toContain("python3");
    expect(m.paths).toContainEqual({ prefix: "~/.local/share/peckboard-print-farm", mode: "read-write" });
    expect(m.paths).toContainEqual({ prefix: "~/.config/print-bridge", mode: "read" });
    expect(m.paths).toContainEqual({ prefix: "~/.local/share/orca-slicer", mode: "read" });
    // No `*`: printers come from the operator's list, the bridge from its setting / default.
    expect(m.network).toEqual({
      hosts: ["127.0.0.1:7781"],
      origin_settings: ["bridge_url"],
      origin_list_settings: ["printer_addresses"],
      lan: true,
      loopback: true,
    });
    expect(m.hooks).toContain("schedule.fire");
    expect(m.schedules).toEqual([{ name: "slice-jobs", every_secs: 5 }]);
  });

  it("matches routes with params", () => {
    expect(matchRoute("GET printers/:id/status", "GET", "printers/p1/status")).toEqual({ id: "p1" });
    expect(matchRoute("GET printers/:id/status", "POST", "printers/p1/status")).toBeNull();
    expect(matchRoute("GET slice", "GET", "slice/j1")).toBeNull();
  });
});
