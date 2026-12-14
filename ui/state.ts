// Shared page state + API types (see README "UI API").

import { get } from "./api";
import { FarmSettings, ProfileListItem, SliceEffective, withFarmDefaults } from "./settingsModel";

export interface Temp {
  actual: number;
  target: number | null;
}
export interface Status {
  state: string;
  progress: number;
  file: string | null;
  elapsed_s: number | null;
  eta_s: number | null;
  layer: number | null;
  total_layers: number | null;
  temps: { nozzle?: Temp; bed?: Temp; chamber?: Temp };
  message: string | null;
}
export interface Printer {
  id: string;
  name: string;
  type: string;
  host: string;
  port?: number;
  username?: string;
  has_api_key: boolean;
  has_password: boolean;
  tls_insecure: boolean;
  storage?: string;
  bambu?: { serial: string; model?: string; has_access_code: boolean; serial_corrected_from?: string };
  orca_printer_profile?: string;
  orca_filament_profile?: string;
  orca_process_profile?: string;
}
export interface Estimate {
  print_time_s: number | null;
  filament_mm: number | null;
  filament_g: number | null;
  filament_cm3: number | null;
  filament_cost: number | null;
  layers: number | null;
}
export interface FileRec {
  id: string;
  name: string;
  kind: string;
  size: number;
  complete: boolean;
  source: string;
  slice_job?: string;
  estimate?: Estimate;
}
export interface SliceJob {
  id: string;
  status: "running" | "succeeded" | "failed";
  model_file_id: string;
  printer_id?: string;
  profiles: { printer: string; filament: string; process: string; vendor?: string };
  target: string;
  result_file_id?: string;
  estimate?: Estimate;
  error?: string;
  log_tail?: string;
  /// What actually reached the printer (read back from the G-code).
  effective?: SliceEffective;
}
export interface Print {
  id: string;
  printer_id: string;
  file_id: string;
  remote_name: string;
  requested_by: "ui" | "agent";
  status: string;
  error?: string;
  /// Bambu: which spool each filament prints from.
  spools?: string;
}
/// GET printers/:id/spools/:file — Bambu spool pickers (src/spools.ts).
export interface SpoolInfo {
  applicable: boolean;
  filaments?: { id: number; type: string; color: string; used_g?: number }[];
  matches?: { filament_id: number; spool: string; warning: string | null }[];
  choices?: { value: string; label: string; type: string; color: string | null }[];
}
export interface Diagnostics {
  orca: {
    orca_path: string;
    orca_found: boolean;
    orca_resolved: string | null;
    orca_via: "path" | "local" | "flatpak" | null;
    display: boolean;
    xvfb_run: string | null;
    headless_mode: string;
    curl_found: boolean;
  };
  bridge_url: string;
  /// null when not probed (no Bambu printer and `?bridge=1` not asked).
  bridge: { reachable: boolean; version?: string; token_source: "setting" | "file" | "none"; error?: string; auth_failed?: boolean } | null;
  profile_roots: { kind: string; path: string }[];
}

export const state = {
  printers: [] as Printer[],
  printersLoaded: false,
  status: new Map<string, Status>(),
  statusLoaded: false,
  prints: [] as Print[],
  files: [] as FileRec[],
  filesLoaded: false,
  jobs: [] as SliceJob[],
  diagnostics: null as Diagnostics | null,
  setup: null as Setup | null,
};

export function printerById(id: string | undefined): Printer | undefined {
  return state.printers.find((p) => p.id === id);
}

export async function loadPrinters(): Promise<Printer[]> {
  const r = await get<{ printers: Printer[] }>("printers");
  state.printers = r.printers;
  state.printersLoaded = true;
  return r.printers;
}

// ── Orca profiles (cached per kind+vendor) ─────────────────────────────────

/// Drop cached vendor/profile lists (an install just added profiles).
export function resetProfileCache(): void {
  vendorsP = null;
  profileCache.clear();
}

/// Setup check (GET setup): what's missing; installs go through App Manager.
/// See src/setup.ts.
export interface SetupItem {
  status: "ok" | "running" | "failed";
  reason?: string;
  phase?: string;
  bytes?: number;
  total?: number;
  error?: string;
  log_tail?: string;
  no_systemd?: boolean;
  version?: string;
}
export interface Setup {
  orca: SetupItem;
  bridge: SetupItem | null;
  notices: string[];
}

/// Fired on window when a setup component turns ok (e.g. installed with App Manager).
export const SETUP_DONE = "pf-setup-done";
/// Fired on window whenever the setup state was (re)loaded.
export const SETUP_CHANGED = "pf-setup-changed";
/// Fired on window to open a printer's control panel: `detail: { id }`.
export const OPEN_PRINTER = "pf-open-printer";

export function openPrinter(id: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PRINTER, { detail: { id } }));
}

/// Why slicing / profile picking waits on OrcaSlicer, or null when it's
/// ready. One wording for every surface (picker, Slice button).
export function orcaSetupMessage(): string | null {
  const s = state.setup?.orca;
  if (s?.status === "running") return "Checking OrcaSlicer…";
  if (s?.status === "failed") return "OrcaSlicer isn't set up — install it with App Manager (see above).";
  return null;
}

let vendorsP: Promise<string[]> | null = null;
const profileCache = new Map<string, Promise<ProfileListItem[]>>();

export function loadVendors(force = false): Promise<string[]> {
  if (!vendorsP || force) {
    vendorsP = get<{ vendors: string[] }>("profiles").then((r) => r.vendors || []);
    vendorsP.catch(() => (vendorsP = null));
  }
  return vendorsP;
}

export function loadProfiles(kind: "printer" | "filament" | "process", vendor: string): Promise<string[]> {
  return loadProfileItems(kind, vendor).then((items) => items.map((x) => x.name));
}

/// Full list items (name, vendor, user, inherits, …) for a kind + vendor.
/// User presets change under us (Profiles tab), so their list is rescanned.
export function loadProfileItems(kind: "printer" | "filament" | "process", vendor: string): Promise<ProfileListItem[]> {
  const key = kind + "|" + vendor;
  let p = profileCache.get(key);
  if (!p) {
    const refresh = vendor === "User" ? "&refresh=1" : "";
    p = get<{ profiles: ProfileListItem[] }>(`profiles?kind=${kind}&vendor=${encodeURIComponent(vendor)}${refresh}`).then((r) => r.profiles || []);
    p.catch(() => profileCache.delete(key));
    profileCache.set(key, p);
  }
  return p;
}

/// Drop the cached User preset lists (one was created / renamed / deleted).
export function resetUserProfiles(): void {
  for (const k of Array.from(profileCache.keys())) if (k.endsWith("|User")) profileCache.delete(k);
}

// ── farm settings (GET farm-settings) ──────────────────────────────────────

let farmP: Promise<FarmSettings> | null = null;

/// Farm-wide defaults, cached; `force` refetches.
export function loadFarmSettings(force = false): Promise<FarmSettings> {
  if (!farmP || force) {
    farmP = get<Partial<FarmSettings>>("farm-settings").then(withFarmDefaults);
    farmP.catch(() => (farmP = null));
  }
  return farmP;
}

/// The Settings tab saved: later readers see the new values.
export function setFarmSettings(s: FarmSettings): void {
  farmP = Promise.resolve(s);
}
