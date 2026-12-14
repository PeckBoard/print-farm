// The real component entry (`handle`) against test/realHost.ts: hooks the
// manifest declares, the schedule, the page, and calls a narrower grant
// refuses.
import { describe, it, expect, beforeEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { installRealHost, RealHost } from "./realHost";
import { handle } from "../src/index";
import { invalidateStorageDir } from "../src/storage";
import { invalidateBridgeToken } from "../src/config";

const ROOT = resolve(__dirname, ".tmp-shell", "component");
const HOME = join(ROOT, "home");
let host: RealHost;

const call = (hook: string, payload: unknown) => JSON.parse(handle(hook, JSON.stringify(payload)));
const invoke = (tool: string, args: unknown = {}) => call("mcp.tool.invoke", { tool, arguments: args });
const authed = (method: string, path: string, body?: unknown) => {
  const [p, query = ""] = path.split("?");
  return call("http.request.authed", { method, path: `/api/plugin-ui/print-farm/${p}`, query, body: body === undefined ? "" : JSON.stringify(body) });
};

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(join(HOME, ".local/share/peckboard-print-farm"), { recursive: true });
  mkdirSync(join(HOME, ".config/print-bridge"), { recursive: true });
  writeFileSync(join(HOME, ".config/print-bridge/token"), "file-token\n");
  host = installRealHost({
    home: HOME,
    settings: { bridge_url: "http://127.0.0.1:7781" },
    http: (req) => {
      if (req.url.endsWith("/health")) {
        return req.headers?.Authorization === "Bearer file-token" ? { status: 200, body: JSON.stringify({ ok: true, version: "0.1.7" }) } : { status: 401, body: "{}" };
      }
      return { status: 404, body: "{}" };
    },
  });
  invalidateStorageDir();
  invalidateBridgeToken();
});

describe("component entry", () => {
  it("serves the page without a host call", () => {
    const v = call("http.request.before", { method: "GET", path: "/plugin-api/v1/print-farm" });
    expect(v.payload.status).toBe(200);
    expect(v.payload.body).toMatch(/<!doctype html>/i);
    expect(host.calls).toEqual([]);
  });

  it("stores an upload in the granted storage dir", () => {
    const v = authed("POST", "uploads", { name: "a.gcode", data_base64: Buffer.from("G28\n").toString("base64"), done: true });
    expect(v.payload.status).toBe(200);
    const file = JSON.parse(v.payload.body).file;
    expect(file).toMatchObject({ kind: "gcode", size: 4, complete: true });
    expect(file.path.startsWith(join(HOME, ".local/share/peckboard-print-farm/files/"))).toBe(true);
    expect(host.calls.some((c) => c.fn === "write_path")).toBe(true);
  });

  it("reads the bridge token from the granted token file when the secret is unset", () => {
    const v = authed("GET", "diagnostics?bridge=1");
    expect(JSON.parse(v.payload.body).bridge).toMatchObject({ reachable: true, token_source: "file" });
    expect(host.calls.some((c) => c.fn === "read_path" && /print-bridge\/token$/.test(c.input.path))).toBe(true);
  });

  it("runs the slice schedule (nothing queued: no program runs)", () => {
    expect(call("schedule.fire", { name: "slice-jobs" })).toEqual({ verdict: "skip" });
    expect(host.calls.filter((c) => c.fn === "exec")).toEqual([]);
  });

  it("reports a storage dir that does not exist instead of creating it", () => {
    rmSync(join(HOME, ".local/share/peckboard-print-farm"), { recursive: true, force: true });
    invalidateStorageDir();
    const v = authed("POST", "uploads", { name: "a.gcode", data_base64: "", done: false });
    expect(v.payload.status).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(v.payload.body).error).toMatch(/does not exist\. Create it once/);
  });

  const webcamHost = (programs?: string[], settings: Record<string, unknown> = {}, grantNetwork?: ((full: Record<string, any>) => Record<string, any>) | null) =>
    installRealHost({
      home: HOME,
      programs,
      settings,
      grantNetwork,
      http: (req) =>
        req.url.includes("/server/webcams/list")
          ? { status: 200, body: JSON.stringify({ result: { webcams: [{ name: "c", enabled: true, snapshot_url: "http://127.0.0.1:9/snap" }] } }) }
          : { status: 404, body: "{}" },
    });
  const cameraOf = (): any => {
    invalidateStorageDir();
    authed("POST", "printers", { name: "M", type: "moonraker", host: "127.0.0.1", port: 9 });
    const id = JSON.parse(authed("GET", "printers").payload.body).printers[0].id;
    return invoke("camera_capture", { printer: id });
  };

  it("a program the grant does not name is refused (curl dropped)", () => {
    const h = webcamHost(["orca-slicer"], { printer_addresses: ["http://127.0.0.1:9"] });
    const v = cameraOf();
    expect(v.verdict).toBe("allow");
    expect(JSON.stringify(v.payload)).toMatch(/does not let curl reach the network/);
    expect(h.calls.some((c) => c.fn === "exec" && c.input.command === "curl")).toBe(false);
  });

  it("a camera outside the printer addresses is refused before curl runs", () => {
    const h = webcamHost(undefined, { printer_addresses: ["http://192.168.1.50:7125"] });
    const v = cameraOf();
    expect(JSON.stringify(v.payload)).toMatch(/http:\/\/127\.0\.0\.1:9 is not one of Print Farm's printer addresses/);
    expect(h.calls.some((c) => c.fn === "exec" && c.input.command === "curl")).toBe(false);
  });

  it("a listed address the operator left out of the grant is refused before curl runs", () => {
    // The setting still lists the camera's address; the grant does not
    // (printer addresses unticked at consent).
    const h = webcamHost(undefined, { printer_addresses: ["http://127.0.0.1:9"] }, (full) => ({ ...full, origins: [] }));
    const v = cameraOf();
    expect(JSON.stringify(v.payload)).toMatch(/http:\/\/127\.0\.0\.1:9 is listed in Printer addresses but not in Print Farm's grant/);
    expect(h.calls.some((c) => c.fn === "exec" && c.input.command === "curl")).toBe(false);
  });

  it("a Peckboard that cannot report the grant runs no curl (fails closed)", () => {
    const h = webcamHost(undefined, { printer_addresses: ["http://127.0.0.1:9"] }, null);
    const v = cameraOf();
    expect(JSON.stringify(v.payload)).toMatch(/cannot read Print Farm's network grant/);
    expect(h.calls.some((c) => c.fn === "exec" && c.input.command === "curl")).toBe(false);
  });

  it("refuses an unknown tool", () => {
    expect(invoke("nope")).toEqual({ verdict: "cancel", reason: "print-farm does not provide tool 'nope'" });
  });
});
