// Captures for real: camera_capture writes the still through the storage
// path functions, capture_list lists it, capture_view / readCapture read it
// back (ranges past one read go through the real `dd`), and deleteCapture
// removes it with the real `rm`. Stored stills come back as an MCP image
// (`_image_base64` + `_image_mime`, which core turns into an image block).

import { describe, it, expect, vi, beforeAll } from "vitest";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { installRealHost, RealHost } from "./realHost";

// The camera: whatever `snap` holds (the drivers' own tests cover fetching).
const cam: { snap: { content_type: string; data_base64: string } | null } = { snap: null };
vi.mock("../src/drivers", () => ({ driverFor: () => ({ snapshot: () => cam.snap }) }));

import { storageDir, invalidateStorageDir } from "../src/storage";
import { TOOLS } from "../src/tools";
import { readCapture, requireCapture, deleteCapture, isoSeconds, MAX_VIEW_BYTES } from "../src/captures";

const ROOT = resolve(__dirname, ".tmp-shell/captures");
const HOME = join(ROOT, "home");

let host: RealHost;
let dir: string;
let jpg: Buffer;
let big: Buffer;

beforeAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(join(HOME, ".local/share/peckboard-print-farm"), { recursive: true });
  host = installRealHost({ home: HOME });
  invalidateStorageDir();
  dir = storageDir();
  jpg = readFileSync(join(__dirname, "fixtures/snapshot.jpg"));
  big = randomBytes(1_000_003); // > MAX_READ (768 KiB), not a multiple of 3
  host.store.set("printers/p1", { id: "p1", name: "Voron", type: "moonraker", host: "voron" });
  host.store.set("printers/p2", { id: "p2", name: "Prusa", type: "prusalink", host: "prusa" });
  writeFileSync(join(dir, "files/f9-snap.jpg"), jpg);
  host.store.set("files/f9", { id: "f9", name: "snap.jpg", kind: "image", path: join(dir, "files/f9-snap.jpg"), size: jpg.length, complete: true, source: "snapshot" });
  host.store.set("files/f8", { id: "f8", name: "part.stl", kind: "model", path: join(dir, "files/nope"), size: 1, complete: true, source: "upload" });
});

describe("capture tools", () => {
  it("camera_capture keeps the still on disk with a UTC timestamp", () => {
    cam.snap = { content_type: "image/jpeg", data_base64: jpg.toString("base64") };
    const r = TOOLS.camera_capture({ printer: "p1" }) as any;
    expect(r.capture).toMatchObject({ id: "c1", printer_id: "p1", size: jpg.length, content_type: "image/jpeg", url: "captures/c1" });
    expect(r.capture.taken_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(Math.abs(Date.parse(r.capture.taken_at) - Date.now())).toBeLessThan(60_000);
    expect(r._image_base64).toBe(jpg.toString("base64"));
    expect(readFileSync(join(dir, "captures/c1.jpg")).equals(jpg)).toBe(true);

    cam.snap = { content_type: "image/png", data_base64: big.toString("base64") };
    const r2 = TOOLS.camera_capture({ printer: "Prusa" }) as any;
    expect(r2.capture).toMatchObject({ id: "c2", printer_id: "p2", size: big.length, content_type: "image/png" });
    expect(readFileSync(join(dir, "captures/c2.png")).equals(big)).toBe(true);

    cam.snap = null;
    expect(() => TOOLS.camera_capture({ printer: "p1" })).toThrow(/no camera/);
  });

  it("capture_list lists newest first, without paths", () => {
    const r = TOOLS.capture_list({}) as any;
    expect(r.captures.map((c: any) => c.id)).toEqual(["c2", "c1"]);
    expect(r.captures[0].path).toBeUndefined();
    expect((TOOLS.capture_list({ printer: "p1" }) as any).captures.map((c: any) => c.id)).toEqual(["c1"]);
  });

  it("capture_view returns a kept capture as an image block", () => {
    const r = TOOLS.capture_view({ capture_id: "c1" }) as any;
    expect(r._image_mime).toBe("image/jpeg");
    expect(r._image_base64).toBe(jpg.toString("base64"));
    expect(r.capture).toMatchObject({ id: "c1", printer_id: "p1", url: "captures/c1" });
    expect(r.data_base64).toBeUndefined();
    // No id: the printer's newest.
    expect((TOOLS.capture_view({ printer: "p2" }) as any).capture.id).toBe("c2");
  });

  it("reads images larger than one storage read intact (ranged reads via dd)", () => {
    const r = TOOLS.capture_view({ capture_id: "c2" }) as any;
    expect(r._image_mime).toBe("image/png");
    expect(Buffer.from(r._image_base64, "base64").equals(big)).toBe(true);
    expect(host.calls.some((c) => c.fn === "exec" && c.input.command === "dd")).toBe(true);
    expect(big.length).toBeLessThan(MAX_VIEW_BYTES);
  });

  it("serves ranged reads like GET captures/:id", () => {
    const c = requireCapture("c2");
    const a = readCapture(c, 0, 1000);
    expect(a).toMatchObject({ offset: 0, length: 1000, size: big.length, eof: false, content_type: "image/png" });
    expect(Buffer.from(a.data_base64, "base64").equals(big.subarray(0, 1000))).toBe(true);
    const b = readCapture(c, big.length - 10, 1000);
    expect(b).toMatchObject({ length: 10, eof: true });
    expect(Buffer.from(b.data_base64, "base64").equals(big.subarray(big.length - 10))).toBe(true);
    expect(readCapture(c, big.length, 1000)).toMatchObject({ length: 0, eof: true, data_base64: "" });
    // The range scratch files are cleaned up.
    expect(readdirSync(join(dir, "tmp")).filter((n: string) => n.startsWith("range-"))).toEqual([]);
  });
  it("views image files (print_snapshot output) and refuses non-images", () => {
    const r = TOOLS.capture_view({ file_id: "f9" }) as any;
    expect(r._image_base64).toBe(jpg.toString("base64"));
    expect(r._image_mime).toBe("image/jpeg");
    expect(() => TOOLS.capture_view({ file_id: "f8" })).toThrow(/not an image/);
    expect(() => TOOLS.capture_view({ capture_id: "c404" })).toThrow(/unknown capture/);
    expect(() => TOOLS.capture_view({})).toThrow(/capture_id/);
  });

  it("deletes the file and the record", () => {
    deleteCapture("c1");
    expect(existsSync(join(dir, "captures/c1.jpg"))).toBe(false);
    expect(host.store.has("captures/c1")).toBe(false);
    expect((TOOLS.capture_list({}) as any).captures.map((c: any) => c.id)).toEqual(["c2"]);
    expect(() => deleteCapture("c1")).toThrow(/unknown capture/);
  });
});

describe("isoSeconds", () => {
  it("formats UTC to whole seconds", () => {
    expect(isoSeconds(new Date(Date.UTC(2026, 9, 23, 10, 0, 5, 987)))).toBe("2026-10-23T10:00:05Z");
  });
});
