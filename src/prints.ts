// Print jobs: upload a stored file to a printer and (optionally) start it.
//
// Starting a print moves physical hardware, so an AGENT can never start one
// on its own say-so. The MCP `print_start` tool uploads the file and queues a
// print in "awaiting_confirmation"; it then asks the user through core's
// ask_user flow (a question in the agent's session). The print only starts
// when the agent calls print_start again with the confirmation token AND core's
// event log shows the user picked "Start print" (peckboard_get_answer — the
// agent cannot forge it). Without a live session (or if the user prefers),
// the queued print is started from the Print Farm page (a human click).

import { storeGet, storePut, storeList, storePutIfAbsent, storeDelete } from "./host";
import { nextSeq } from "./counter";
import { requireFile, listFiles, FileRecord, FileKind } from "./storage";
import { withSpools } from "./spools";
import { PrinterRecord, PrinterStatus, PrinterType, StartOptions } from "./drivers/types";
import { driverFor } from "./drivers";
import { defaultTransport } from "./transport";
import { bridgeConfig } from "./config";
import { randomHex } from "./transport";

export const CONFIRM_LABEL = "Start print";
export const DECLINE_LABEL = "Don't start";

export type PrintStatus = "uploaded" | "awaiting_confirmation" | "started" | "declined" | "failed";

export interface PrintJob {
  id: string;
  printer_id: string;
  file_id: string;
  remote_name: string;
  status: PrintStatus;
  requested_by: "ui" | "agent";
  options?: StartOptions;
  /// Bambu: which spool each filament prints from (spools.ts summary).
  spools?: string;
  /// Agent confirmations: the ask_user token (never shown to the UI).
  token?: string;
  error?: string;
  /// The last start attempt failed (timeout / no confirmation) — the print
  /// stays queued and a retry checks whether it started after all.
  start_error?: string;
}

// ── pure ────────────────────────────────────────────────────────────────────

const ACCEPTS: Record<PrinterType, FileKind[]> = {
  moonraker: ["gcode"],
  octoprint: ["gcode"],
  prusalink: ["gcode", "bgcode"],
  bambu: ["gcode.3mf"],
};

/// Throw unless the printer type can take this file kind. Pure — tested.
export function checkCompatible(type: PrinterType, kind: FileKind): void {
  if (!ACCEPTS[type].includes(kind)) {
    throw new Error(
      `a ${type} printer takes ${ACCEPTS[type].map((k) => "." + k).join(" / ")} files, not ${kind}` +
        (type === "bambu" ? " — slice for a Bambu printer profile to get a .gcode.3mf" : ""),
    );
  }
}

/// Decide what an ask_user answer means for a queued print (or, with
/// `confirm`, any confirmed action). Pure — tested.
export function confirmationVerdict(
  ans: { status: string; answer?: string; rejected?: boolean },
  confirm: string = CONFIRM_LABEL,
): "start" | "pending" | "declined" | "unknown" {
  if (ans.status === "pending") return "pending";
  if (ans.status !== "answered") return "unknown";
  if (ans.rejected) return "declined";
  return (ans.answer ?? "").trim() === confirm ? "start" : "declined";
}

export function publicJob(j: PrintJob): Omit<PrintJob, "token"> {
  const { token: _t, ...rest } = j;
  return rest;
}

// ── store ───────────────────────────────────────────────────────────────────

const PRINTS = "prints";

export function getPrint(id: string): PrintJob | null {
  return (storeGet(PRINTS, id) as PrintJob) ?? null;
}

export function putPrint(j: PrintJob): void {
  storePut(PRINTS, j.id, j);
}

export function listPrints(): PrintJob[] {
  return storeList(PRINTS)
    .map((i) => i.value as PrintJob)
    .filter((j) => j && j.id)
    .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
}

// ── actions ─────────────────────────────────────────────────────────────────

function remoteName(f: FileRecord): string {
  return f.name;
}

/// Upload a stored file to a printer and record a print job.
export function uploadForPrint(printer: PrinterRecord, fileId: string, by: "ui" | "agent", options?: StartOptions, spools?: string): PrintJob {
  const f = requireFile(fileId);
  if (!f.complete) throw new Error(`file ${f.id} is still uploading`);
  checkCompatible(printer.type, f.kind);
  const job: PrintJob = {
    id: "r" + nextSeq("print_seq"),
    printer_id: printer.id,
    file_id: f.id,
    remote_name: remoteName(f),
    status: "uploaded",
    requested_by: by,
  };
  if (options) job.options = options;
  if (spools) job.spools = spools;
  try {
    driverFor(printer, defaultTransport, bridgeConfig()).upload(job.remote_name, { path: f.path });
  } catch (e) {
    job.status = "failed";
    job.error = (e as Error).message;
    putPrint(job);
    throw e;
  }
  putPrint(job);
  return job;
}

/// Is the printer already running this file? (A start that timed out may have
/// gone through.) Matches by base name, ignoring case and the G-code
/// extension. Pure — tested.
export function alreadyRunning(st: PrinterStatus, remoteName: string): boolean {
  if ((st.state !== "printing" && st.state !== "paused") || !st.file) return false;
  const norm = (s: string) =>
    (s.split("/").pop() ?? "").toLowerCase().replace(/\.(gcode\.3mf|bgcode|gcode|gco|3mf)$/, "");
  return norm(st.file) === norm(remoteName);
}

function markStarted(job: PrintJob): PrintJob {
  const started: PrintJob = { ...job, status: "started" };
  delete started.token;
  delete started.error;
  delete started.start_error;
  putPrint(started);
  return started;
}

/// Start an uploaded print. Callers must have established human intent: a UI
/// request (user authority) or a verified ask_user answer. A failed start
/// (a timeout, an unconfirmed answer) leaves the print queued with its
/// confirmation token and `error` set, so the same confirmation can retry;
/// a retry first checks whether the earlier attempt started it after all.
///
/// Up to four calls run at once (the page's Start and an agent's confirmed
/// print_start can race): the start holds the lease `print_start_locks/<id>`
/// and re-reads the print under it, so a print is sent to the printer once.
export function startPrint(printer: PrinterRecord, job: PrintJob): PrintJob {
  if (!storePutIfAbsent(START_LEASE, job.id, Date.now(), START_LEASE_SECS)) {
    throw new Error(`print ${job.id} is already being started by another request`);
  }
  try {
    const cur = getPrint(job.id) ?? job;
    if (cur.status === "started") throw new Error(`print ${cur.id} was already started`);
    if (cur.status === "failed" || cur.status === "declined") throw new Error(`print ${cur.id} is ${cur.status}; queue a new one`);
    const d = driverFor(printer, defaultTransport, bridgeConfig());
    if (cur.start_error && alreadyRunning(d.status(), cur.remote_name)) return markStarted(cur);
    try {
      d.start(cur.remote_name, cur.options);
    } catch (e) {
      const msg = (e as Error).message;
      putPrint({ ...cur, error: msg, start_error: msg });
      throw e;
    }
    return markStarted(cur);
  } finally {
    storeDelete(START_LEASE, job.id);
  }
}

const START_LEASE = "print_start_locks";
/// A start that outlives this (its call was killed) no longer blocks a retry.
const START_LEASE_SECS = 120;

/// The user chose not to start a queued print (page "Dismiss"). The file stays
/// on the printer; the record leaves the queue as `declined`.
export function dismissPrint(job: PrintJob): PrintJob {
  if (job.status !== "uploaded" && job.status !== "awaiting_confirmation") {
    throw new Error(`print ${job.id} is ${job.status}, not queued`);
  }
  const next: PrintJob = { ...job, status: "declined" };
  delete next.token;
  putPrint(next);
  return next;
}

export function newToken(): string {
  return "pf-" + randomHex(16);
}

/// Start a file that is already on the printer's storage (a UI click). Bambu
/// spool matching needs the file's filament list, which comes from a stored
/// copy with the same name (auto-match, or explicit `spools`). Without one,
/// explicit `spools` are applied in order; with neither, the print uses the
/// AMS when trays are loaded and the external spool isn't the active one,
/// else the external spool. `note` says which.
export function startPrinterFile(
  printer: PrinterRecord,
  name: string,
  plate: number,
  choices: unknown[] | null,
): { print: PrintJob; note: string | null } {
  const local = listFiles().find((f) => f.complete && f.name === name && (printer.type !== "bambu" || f.kind === "gcode.3mf")) ?? null;
  let options: StartOptions | undefined = printer.type === "bambu" ? { plate } : undefined;
  let summary: string | undefined;
  let note: string | null = null;
  if (printer.type === "bambu") {
    if (local || choices?.length) {
      const f: FileRecord = local ?? {
        id: "",
        name,
        kind: "other",
        path: "",
        size: 0,
        complete: true,
        source: "upload",
        filaments: { [String(plate)]: (choices ?? []).map((_c, i) => ({ id: i + 1, type: "", color: "" })) },
      };
      const r = withSpools(printer, f, options, choices);
      options = r.options;
      summary = r.plan?.summary;
      if (!local) note = "No stored copy of this file, so its filaments are unknown: the chosen spools are used in order.";
      else if (summary) note = `Spools ${choices?.length ? "chosen" : "auto-matched"}: ${summary}.`;
    } else {
      const ams = driverFor(printer, defaultTransport, bridgeConfig()).status().ams ?? null;
      const useAms = !!ams && ams.trays.length > 0 && ams.active !== "external";
      options = { plate, use_ams: useAms };
      note = useAms
        ? "No stored copy of this file, so spools couldn't be matched: printing from the AMS in the printer's own filament order."
        : "No stored copy of this file, so spools couldn't be matched: printing from the external spool.";
    }
  }
  const job: PrintJob = {
    id: "r" + nextSeq("print_seq"),
    printer_id: printer.id,
    file_id: local?.id ?? "",
    remote_name: name,
    status: "uploaded",
    requested_by: "ui",
  };
  if (options) job.options = options;
  if (summary) job.spools = summary;
  putPrint(job);
  return { print: startPrint(printer, job), note };
}
