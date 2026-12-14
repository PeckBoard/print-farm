// Setup check: what Print Farm needs on this host, and whether it is there.
//
//   - OrcaSlicer (for slicing AND its bundled vendor profiles): an
//     `orca-slicer` program on the server's PATH plus a profile tree.
//   - print-bridge (the Bambu sidecar) when a Bambu printer exists: answering
//     on the default URL and not older than MIN_BRIDGE_VERSION.
//   - The storage directory (granted path; the plugin can't create it).
//
// The plugin installs nothing itself: under the component runtime it can't
// run detached jobs, create missing granted prefixes, write to the server's
// PATH, or set up systemd units. A missing or outdated component is reported
// as `failed` with an error telling the user to install / update it with App
// Manager (catalog apps `orca-slicer`, `print-bridge`); the page links there.
// The store collections the old installer used (`setup_jobs`, `setup_locks`)
// are no longer written.

import { storageDir, StorageError } from "./storage";
import { detectRoots, invalidateRoots } from "./profiles";
import { orcaProfilesDir, bridgeConfig, invalidateBridgeToken, DEFAULT_BRIDGE_URL } from "./config";
import { findOrca } from "./slice";
import { listPrinters, putPrinter, withCorrectedSerial } from "./printers";
import { bridgeHealth, fetchBridgePrinters, serialFixes, registerWithBridge, BridgeHealth } from "./drivers/bambu";
import { defaultTransport } from "./transport";
import { PrinterRecord } from "./drivers/types";

export const MIN_BRIDGE_VERSION = "0.1.7";

export type SetupName = "orca" | "bridge";

/// The App Manager catalog app that provides each component.
export const SETUP_APPS: Record<SetupName, string> = { orca: "orca-slicer", bridge: "print-bridge" };

export interface SetupView {
  /// `running` is never reported any more (nothing installs in the
  /// background); kept in the type for older callers.
  status: "ok" | "running" | "failed";
  reason?: string;
  /// Never set any more (see `status`); kept for older callers.
  phase?: string;
  error?: string;
  version?: string;
  /// The App Manager catalog app that fixes a `failed` component.
  app?: string;
  /// What the user does with that app.
  action?: "install" | "update";
}

export interface SetupState {
  orca: SetupView;
  /// null when there's no Bambu printer (no bridge needed).
  bridge: SetupView | null;
  /// The storage directory (`failed` with the StorageError message when it
  /// is missing or outside the grant).
  storage: SetupView;
  /// Things fixed automatically during this call (e.g. a corrected serial).
  notices: string[];
}

// ── pure ────────────────────────────────────────────────────────────────────

/// Is version `a` older than `b`? Leading `v` and pre-release suffixes are
/// ignored; an unparseable `a` counts as older. Pure — tested.
export function versionLt(a: string, b: string): boolean {
  const parse = (s: string) => {
    const m = /(\d+(?:\.\d+)*)/.exec(String(s ?? ""));
    return m ? m[1].split(".").map(Number) : null;
  };
  const pa = parse(a);
  const pb = parse(b) ?? [0];
  if (!pa) return true;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/// Why print-bridge must be installed / updated, or null. Only for the
/// default loopback URL — a bridge the user runs elsewhere is theirs to
/// manage. Pure.
export function bridgeNeed(health: BridgeHealth, url: string): { kind: "missing" | "upgrade"; reason: string; target?: string } | null {
  if (url.replace(/\/+$/, "") !== DEFAULT_BRIDGE_URL) return null;
  if (health.reachable) {
    return versionLt(health.version ?? "", MIN_BRIDGE_VERSION)
      ? { kind: "upgrade", reason: `print-bridge ${health.version ?? "(unknown version)"} is older than ${MIN_BRIDGE_VERSION}`, target: MIN_BRIDGE_VERSION }
      : null;
  }
  if (health.auth_failed) return null; // running; a token problem isn't fixed by reinstalling
  return { kind: "missing", reason: "print-bridge isn't running on 127.0.0.1:7781" };
}

/// The `failed` view for a component App Manager provides. Pure — tested.
export function appManagerView(name: SetupName, action: "install" | "update", reason: string): SetupView {
  const what = name === "orca" ? "OrcaSlicer" : "print-bridge";
  const app = SETUP_APPS[name];
  const verb = action === "install" ? "Install" : "Update";
  return { status: "failed", reason, app, action, error: `${reason}. ${verb} ${what} with App Manager (app "${app}"), then check again.` };
}

// ── detection ───────────────────────────────────────────────────────────────

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function orcaView(): SetupView {
  let bin: unknown = null;
  try {
    bin = findOrca();
  } catch (_e) {
    bin = null;
  }
  let profiles = !!orcaProfilesDir();
  if (!profiles) {
    try {
      profiles = detectRoots().some((r) => r.kind === "system");
    } catch (_e) {
      profiles = false;
    }
  }
  if (bin && profiles) return { status: "ok" };
  return appManagerView(
    "orca",
    "install",
    bin ? "no OrcaSlicer printer profiles were found on this host" : "OrcaSlicer isn't installed (no orca-slicer program on the server's PATH)",
  );
}

function storageView(): SetupView {
  try {
    storageDir();
    return { status: "ok" };
  } catch (e) {
    return { status: "failed", reason: e instanceof StorageError ? e.code : "storage", error: errText(e) };
  }
}

/// Correct stored Bambu serials from the bridge's `detected_serial`.
export function syncSerials(printers: PrinterRecord[] = listPrinters()): string[] {
  const bambu = printers.filter((p) => p.type === "bambu");
  if (!bambu.length) return [];
  const cfg = bridgeConfig();
  let body: any;
  try {
    body = fetchBridgePrinters(defaultTransport, cfg);
  } catch (_e) {
    return [];
  }
  const notices: string[] = [];
  for (const fix of serialFixes(bambu, body)) {
    const p = bambu.find((x) => x.id === fix.id)!;
    const next = withCorrectedSerial(p, fix.to);
    putPrinter(next);
    try {
      registerWithBridge(next, defaultTransport, cfg);
    } catch (_e) {
      /* the next status poll re-registers */
    }
    notices.push(`${p.name}: serial corrected from ${fix.from} to ${fix.to} (read from the printer)`);
  }
  return notices;
}

// ── entry point ─────────────────────────────────────────────────────────────

// OrcaSlicer detection runs a program; a found install is remembered a while.
let orcaOkAt = 0;
const OK_TTL_MS = 60_000;

/// Forget the remembered results (a Bambu printer was just added, etc.).
export function invalidateSetup(): void {
  orcaOkAt = 0;
}

/// Check what's missing or outdated. `force` = the page's "Check again" for
/// that component: re-detects instead of trusting a remembered result.
/// Never installs anything.
export function ensureSetup(force?: SetupName): SetupState {
  const now = Date.now();
  if (force === "orca") {
    orcaOkAt = 0;
    invalidateRoots();
  }
  if (force === "bridge") invalidateBridgeToken();

  let orca: SetupView;
  if (orcaOkAt && now - orcaOkAt < OK_TTL_MS) orca = { status: "ok" };
  else {
    orca = orcaView();
    orcaOkAt = orca.status === "ok" ? now : 0;
  }

  let bridge: SetupView | null = null;
  const notices: string[] = [];
  const printers = listPrinters();
  if (printers.some((p) => p.type === "bambu")) {
    const cfg = bridgeConfig();
    const health = bridgeHealth(defaultTransport, cfg, cfg.token_source);
    const need = bridgeNeed(health, cfg.url);
    bridge = need ? appManagerView("bridge", need.kind === "upgrade" ? "update" : "install", need.reason) : { status: "ok" };
    if (health.version) bridge.version = health.version;
    if (health.reachable) notices.push(...syncSerials(printers));
  }
  return { orca, bridge, storage: storageView(), notices };
}

/// For tool calls: the setup state (never throws).
export function ensureSetupQuiet(): SetupState | null {
  try {
    return ensureSetup();
  } catch (_e) {
    return null;
  }
}
