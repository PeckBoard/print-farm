// Slicing with the OrcaSlicer CLI, as a queued job run in the background.
//
// A program a component plugin runs ends with its call (Peckboard kills its
// process group), so 0.x's detached `nohup` job is gone. `startSlice`
// prepares the job dir and queues the job; the plugin's schedule
// `slice-jobs` (hook `schedule.fire`, every 5 s, one firing at a time) runs
// the oldest queued job synchronously within its call deadline (600 s; the
// CLI gets SLICE_TIMEOUT_SECS) and settles it. `pollSlice` just reads the
// job. The CLI line (see buildOrcaArgs):
//
//   orca-slicer --arrange 1 [--orient 1] --slice 0
//     --load-settings "<job>/printer.json;<job>/process.json"
//     --load-filaments "<job>/filament.json"
//     --outputdir <job>/out [--export-3mf result.gcode.3mf] <model>
//
// `--slice 0` slices every plate; plain targets get `<out>/plate_1.gcode`,
// Bambu targets get `<out>/result.gcode.3mf` (G-code embedded). The CLI runs
// without a display inside Peckboard's sandbox; xvfb-run cannot start there
// (no writable /tmp), so the `orca_headless: always` setting fails the job
// with that reason.
//
// Before the run: the presets are flattened and paired the way the CLI
// checks them (profiles.ts makeCliCompatible) and a project 3MF is reduced to
// its geometry (threemf.ts).

import { storeGet, storePut, storeList, storePutIfAbsent, storeDelete, run, readPath, listPath, writePath } from "./host";
import { nextSeq } from "./counter";
import { orcaPath, orcaHeadless, DEFAULT_ORCA_PATH } from "./config";
import { storageDir, requireFile, newFileRecord, putFile, FileRecord, writeText, moveFile, headTail, removePath } from "./storage";
import {
  parseGcodeEstimate,
  GcodeEstimate,
  parseEffective,
  EffectiveSettings,
  EFFECTIVE_LAYER_RE,
  EFFECTIVE_LAYER_LINES,
  EFFECTIVE_CONFIG_RE,
  effectiveLines,
} from "./gcode";
import { resolveProfile, isBambuMachine, makeCliCompatible } from "./profiles";
import { sliceableModel } from "./threemf";
import { getPrinter } from "./printers";
import { readFilaments } from "./spools";
import { normColor } from "./ams";
import { presetDefaults } from "./autoprofiles";
import {
  getFarmSettings,
  resolveSlice,
  withNozzle,
  farmPresetCandidates,
  PLATE_TEMP_KEY,
  ResolvedSlice,
  SliceOptions,
  PresetValue,
} from "./farmsettings";

/// First element of a preset value (`["PLA"]` or `"PLA"`), trimmed.
function first(v: unknown): string {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === "string" ? x.trim() : "";
}

export type SliceTarget = "gcode" | "gcode.3mf";

export interface SliceJob {
  id: string;
  status: "running" | "succeeded" | "failed";
  /// While `status` is "running": waiting for the schedule, or slicing.
  phase?: "queued" | "slicing";
  /// When the schedule started the CLI (ms).
  started_at?: number;
  model_file_id: string;
  printer_id?: string;
  profiles: { printer: string; filament: string; process: string; vendor?: string };
  target: SliceTarget;
  dir: string;
  /// 0.x: the detached job's pid. Always 0 since 1.0.
  pid: number;
  command: string[];
  result_file_id?: string;
  estimate?: GcodeEstimate;
  /// The filament preset's type/colour: the spool-matching fallback when the
  /// result's slice_info can't be read.
  filament?: { type: string; color: string };
  error?: string;
  log_tail?: string;
  /// What was asked for after resolution (call → printer → farm).
  requested?: ResolvedSlice;
  /// What the produced G-code actually says (see effectiveBlock).
  effective?: SliceEffective;
}

export interface SliceEffective {
  bed_type: string | null;
  bed_temp_first_layer: number | null;
  bed_temp_other_layers: number | null;
  nozzle_temp_first_layer: number | null;
  nozzle_temp_other_layers: number | null;
  brim_width: number | null;
  brim_type: string | null;
  printer_preset: string;
  process_preset: string;
  filament_preset: string;
  /// "gcode" = read back from the output; "requested" = it couldn't be read.
  source: "gcode" | "requested";
}

// ── pure ────────────────────────────────────────────────────────────────────

export interface OrcaArgsInput {
  /// The program — a single name, or an argv prefix.
  orca: string | string[];
  modelPath: string;
  jobDir: string;
  target: SliceTarget;
  arrange?: boolean;
  orient?: boolean;
}

export const RESULT_3MF = "result.gcode.3mf";

/// The OrcaSlicer CLI argv (program first). Pure — tested.
export function buildOrcaArgs(i: OrcaArgsInput): string[] {
  const a = [...(Array.isArray(i.orca) ? i.orca : [i.orca]), "--arrange", i.arrange === false ? "0" : "1"];
  if (i.orient) a.push("--orient", "1");
  a.push(
    "--slice", "0",
    "--load-settings", `${i.jobDir}/printer.json;${i.jobDir}/process.json`,
    "--load-filaments", `${i.jobDir}/filament.json`,
    "--outputdir", `${i.jobDir}/out`,
  );
  if (i.target === "gcode.3mf") a.push("--export-3mf", RESULT_3MF);
  a.push(i.modelPath);
  return a;
}

export interface OrcaResolution {
  /// argv prefix that launches OrcaSlicer.
  argv: string[];
  /// What was found, for diagnostics.
  resolved: string;
  via: "path";
}

/// Is `orca_path` something a component plugin can run: a bare program name
/// (it may only run programs by name, and only the ones its grant names)?
/// Pure — tested.
export function orcaProgramProblem(setting: string): string | null {
  if (!setting || /[\/\\\s]/.test(setting)) {
    return `orca_path '${setting}' is not a program name: Print Farm can only run OrcaSlicer by name (${DEFAULT_ORCA_PATH}) from Peckboard's PATH`;
  }
  if (setting !== DEFAULT_ORCA_PATH) {
    return `orca_path '${setting}' is not a program Print Farm is allowed to run; use ${DEFAULT_ORCA_PATH}`;
  }
  return null;
}

export interface PollResult {
  exited: boolean;
  exitCode: number | null;
  alive: boolean;
  outFiles: string[];
  logTail: string;
  resultJson: any | null;
}

/// Decide a finished run's outcome. Pure — tested.
export function settle(p: PollResult, target: SliceTarget): { status: SliceJob["status"]; output?: string; error?: string } {
  if (!p.exited) {
    if (p.alive) return { status: "running" };
    return { status: "failed", error: "OrcaSlicer exited without reporting a result (crashed or killed)" };
  }
  const want = target === "gcode.3mf" ? RESULT_3MF : p.outFiles.find((f) => /^plate_\d+\.gcode$/.test(f)) ?? "";
  if (p.exitCode === 0 && want && p.outFiles.includes(want)) return { status: "succeeded", output: want };
  // OrcaSlicer's own reason, verbatim (out/result.json: return_code + error_string).
  const rj = p.resultJson;
  const rjErr = rj && (rj.error_string || rj.message) && !/^success\.?$/i.test(String(rj.error_string ?? "").trim())
    ? String(rj.error_string || rj.message).trim() + (rj.return_code ? ` (OrcaSlicer error ${rj.return_code})` : "")
    : "";
  const lastLog = p.logTail.trim().split("\n").filter(Boolean).slice(-3).join(" | ");
  return {
    status: "failed",
    error: rjErr || lastLog || `OrcaSlicer exited with code ${p.exitCode} and produced no output`,
  };
}

// ── OrcaSlicer on this host ─────────────────────────────────────────────────

// `orca-slicer --help` takes about a second; status polls hit this often.
const ORCA_TTL_MS = 20_000;
let orcaMemo: { key: string; at: number; found: OrcaResolution | null; error: string | null } | null = null;

/// How to launch OrcaSlicer on this host, or null when it isn't runnable.
export function findOrca(): OrcaResolution | null {
  return probeOrca().found;
}

function probeOrca(): { found: OrcaResolution | null; error: string | null } {
  const setting = orcaPath();
  const now = Date.now();
  if (orcaMemo && orcaMemo.key === setting && now - orcaMemo.at < ORCA_TTL_MS) return orcaMemo;
  let found: OrcaResolution | null = null;
  let error = orcaProgramProblem(setting);
  if (!error) {
    try {
      const r = run(setting, ["--help"], 30);
      if (r.exit_code === 0 || /OrcaSlicer/i.test(r.stdout)) found = { argv: [setting], resolved: setting, via: "path" };
      else error = (r.stderr || r.stdout || `exit ${r.exit_code}`).trim().split("\n").slice(-2).join(" | ");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  orcaMemo = { key: setting, at: now, found, error };
  return orcaMemo;
}

export function invalidateOrca(): void {
  orcaMemo = null;
}

// ── job store ───────────────────────────────────────────────────────────────

const JOBS = "slice_jobs";
/// Lease: the schedule firing that runs a job (TTL longer than a call).
const RUN_LEASE = "slice_run";
/// Lease: settles a job's output exactly once.
const SETTLE_LEASE = "slice_settle";
/// The CLI's own timeout, inside the 600 s call deadline (setup + settle).
export const SLICE_TIMEOUT_SECS = 560;
/// A job still "slicing" this long after it started lost its call.
const STALE_MS = 660_000;

export function getJob(id: string): SliceJob | null {
  return (storeGet(JOBS, id) as SliceJob) ?? null;
}

export function listJobs(): SliceJob[] {
  return storeList(JOBS)
    .map((i) => i.value as SliceJob)
    .filter((j) => j && j.id)
    .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
}

function putJob(j: SliceJob): void {
  storePut(JOBS, j.id, j);
}

export interface SliceRequest extends SliceOptions {
  file_id: string;
  printer_id?: string;
  printer_profile?: string;
  filament_profile?: string;
  process_profile?: string;
  vendor?: string;
  target?: SliceTarget;
}

type Presets = { machine: Record<string, unknown>; process: Record<string, unknown>; filament: Record<string, unknown> };

/// Write the resolved values into the flattened presets: `curr_bed_type` on
/// the process (the CLI reads it from --load-settings, and the filament's
/// per-plate bed temperature follows it), brim on the process, bed
/// temperature overrides on the filament's keys for that plate, and each
/// override on the preset that owns the key (process when none does), in
/// that preset's shape. Pure — tested.
export function applyResolved(p: Presets, r: ResolvedSlice): Presets {
  const out: Presets = { machine: { ...p.machine }, process: { ...p.process }, filament: { ...p.filament } };
  const shaped = (target: Record<string, unknown>, key: string, v: PresetValue) => {
    const cur = target[key];
    target[key] = Array.isArray(cur) && !Array.isArray(v) ? (cur.length > 1 ? cur.map(() => v) : [v]) : v;
  };
  out.process.curr_bed_type = r.bed_type;
  if (r.brim) {
    out.process.brim_type = r.brim.type;
    out.process.brim_width = String(r.brim.width);
  }
  const plate = PLATE_TEMP_KEY[r.bed_type];
  if (plate && r.bed_temp.first_layer !== null) shaped(out.filament, `${plate}_initial_layer`, String(r.bed_temp.first_layer));
  if (plate && r.bed_temp.other_layers !== null) shaped(out.filament, plate, String(r.bed_temp.other_layers));
  for (const [k, v] of Object.entries(r.overrides)) {
    const target = k in out.process ? out.process : k in out.filament ? out.filament : k in out.machine ? out.machine : out.process;
    shaped(target, k, v);
  }
  return out;
}

/// Resolve a preset from candidates (farm fallbacks): the first that exists.
function firstResolving(names: string[], kind: "process" | "filament", vendor?: string) {
  let err: unknown = null;
  for (const n of names) {
    try {
      return { name: n, ...resolveProfile(n, kind, vendor) };
    } catch (e) {
      err = err ?? e;
    }
  }
  throw err ?? new Error(`${kind}_profile is required (or set a default on the printer)`);
}

/// Prepare a slice and queue it; the schedule runs it (see runSliceJobs).
export function startSlice(req: SliceRequest): SliceJob {
  const model = requireFile(req.file_id);
  if (!model.complete) throw new Error(`file ${model.id} is still uploading`);
  if (model.kind !== "model") throw new Error(`file ${model.id} (${model.name}) is not a model (STL/3MF/STEP/OBJ)`);
  if (orcaHeadless() === "always") {
    throw new Error("orca_headless is \"always\", but xvfb-run cannot run inside Peckboard's sandbox (no writable /tmp); OrcaSlicer slices without a display — set it to \"auto\"");
  }
  const orca = probeOrca();
  if (!orca.found) {
    throw new Error(`OrcaSlicer isn't runnable here (${orca.error ?? "not found"}). Install it with App Manager (app "orca-slicer") so ${DEFAULT_ORCA_PATH} is on Peckboard's PATH.`);
  }

  const printer = req.printer_id ? getPrinter(req.printer_id) : null;
  if (req.printer_id && !printer) throw new Error(`unknown printer '${req.printer_id}'`);
  const farm = getFarmSettings();
  const resolved = resolveSlice(req, printer, farm);
  const names = {
    printer: req.printer_profile || withNozzle(printer?.orca_printer_profile ?? "", printer?.settings?.nozzle_mm),
    filament: req.filament_profile || printer?.orca_filament_profile || "",
    process: req.process_profile || printer?.orca_process_profile || "",
  };
  if (!names.printer) throw new Error("printer_profile is required (or set a default on the printer)");

  const machine = resolveProfile(names.printer, "printer", req.vendor);
  const vendor = req.vendor || machine.vendor || undefined;
  // Neither the call nor the printer names one: the farm's quality/material
  // applied to the machine preset's own defaults.
  const fallback = farmPresetCandidates(presetDefaults(machine.profile), farm);
  const process = firstResolving(names.process ? [names.process] : fallback.process, "process", vendor);
  const filament = firstResolving(names.filament ? [names.filament] : fallback.filament, "filament", vendor);
  names.process = process.name;
  names.filament = filament.name;
  const target: SliceTarget =
    req.target ?? (printer?.type === "bambu" || isBambuMachine(machine.profile, machine.vendor) ? "gcode.3mf" : "gcode");

  const id = "j" + nextSeq("slice_seq");
  const dir = `${storageDir()}/jobs/${id}`;
  writePath(`${dir}/out/.keep`, { content: "" }, { createDirs: true });
  const presets = applyResolved(makeCliCompatible(machine.profile, process.profile, filament.profile), resolved);
  writeText(`${dir}/printer.json`, JSON.stringify(presets.machine, null, 2));
  writeText(`${dir}/process.json`, JSON.stringify(presets.process, null, 2));
  writeText(`${dir}/filament.json`, JSON.stringify(presets.filament, null, 2));
  const modelPath = sliceableModel(model.path, `${dir}/model.3mf`).path;

  const command = buildOrcaArgs({ orca: orca.found.argv, modelPath, jobDir: dir, target, arrange: resolved.arrange, orient: resolved.orient });
  const job: SliceJob = {
    id,
    status: "running",
    phase: "queued",
    model_file_id: model.id,
    profiles: { ...names, vendor },
    target,
    dir,
    pid: 0,
    command,
    requested: resolved,
  };
  if (printer) job.printer_id = printer.id;
  const ft = first(presets.filament.filament_type);
  if (ft) job.filament = { type: ft, color: normColor(first(presets.filament.default_filament_colour)) };
  putJob(job);
  return job;
}

/// A job's current state (the schedule settles it; nothing runs here).
export function pollSlice(id: string): SliceJob {
  const job = getJob(id);
  if (!job) throw new Error(`unknown slice job '${id}'`);
  return job;
}

function failJob(job: SliceJob, error: string, logTail?: string): SliceJob {
  const next: SliceJob = { ...job, status: "failed", error };
  delete next.phase;
  if (logTail) next.log_tail = logTail.slice(-1500);
  putJob(next);
  storeDelete(RUN_LEASE, job.id);
  return next;
}

/// The schedule's work (hook `schedule.fire`): fail jobs whose call was lost,
/// then run the oldest queued job to the end. Returns the job it ran.
export function runSliceJobs(now = Date.now()): SliceJob | null {
  const running = listJobs().filter((j) => j.status === "running");
  for (const j of running) {
    // 0.x detached jobs died with the upgrade; a slicing job whose call hit
    // the deadline never settled.
    if ((j.pid > 0 && !j.phase) || (j.phase === "slicing" && now - (j.started_at ?? 0) > STALE_MS)) {
      failJob(j, j.pid > 0 && !j.phase ? "the slice was interrupted by the Print Farm 1.0 upgrade; slice again" : "the slice did not finish within the plugin's 600 s call budget");
    }
  }
  const queued = listJobs()
    .filter((j) => j.status === "running" && (j.phase ?? "queued") === "queued" && !(j.pid > 0))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  for (const candidate of queued) {
    if (!storePutIfAbsent(RUN_LEASE, candidate.id, now, Math.ceil(STALE_MS / 1000))) continue;
    const job = getJob(candidate.id);
    if (!job || job.status !== "running" || job.phase === "slicing") continue;
    return runJob({ ...job, phase: "slicing", started_at: now });
  }
  return null;
}

function runJob(job: SliceJob): SliceJob {
  putJob(job);
  let r;
  try {
    r = run(job.command[0], job.command.slice(1), SLICE_TIMEOUT_SECS);
  } catch (e) {
    return failJob(job, `OrcaSlicer could not be started: ${e instanceof Error ? e.message : String(e)}`);
  }
  const logTail = `${r.stdout ?? ""}${r.stderr ? "\n" + r.stderr : ""}`.slice(-3000);
  try {
    writeText(`${job.dir}/orca.log`, `${r.stdout ?? ""}${r.stderr ?? ""}`);
  } catch (_e) {
    /* the log is a convenience */
  }
  if (r.timed_out) return failJob(job, `OrcaSlicer did not finish within ${SLICE_TIMEOUT_SECS}s (Print Farm runs it inside one plugin call)`, logTail);
  let outFiles: string[] = [];
  try {
    outFiles = listPath(`${job.dir}/out`).entries.filter((e) => e.kind === "file").map((e) => e.name);
  } catch (_e) {
    outFiles = [];
  }
  let resultJson: any = null;
  if (outFiles.includes("result.json")) {
    try {
      resultJson = JSON.parse(readPath(`${job.dir}/out/result.json`).content ?? "");
    } catch (_e) {
      resultJson = null;
    }
  }
  const p: PollResult = { exited: r.exit_code !== null, exitCode: r.exit_code, alive: false, outFiles, logTail, resultJson };
  return settleJob(job, p);
}

/// Register a finished run's output (once: the settle lease).
function settleJob(job: SliceJob, p: PollResult): SliceJob {
  const outcome = settle(p, job.target);
  if (!storePutIfAbsent(SETTLE_LEASE, job.id, 1)) return getJob(job.id) ?? job;
  const next: SliceJob = { ...job, status: outcome.status === "running" ? "failed" : outcome.status, log_tail: p.logTail.slice(-1500) };
  delete next.phase;
  if (outcome.status !== "succeeded") {
    next.error = outcome.error ?? "OrcaSlicer produced no output";
  } else if (outcome.output) {
    const model = requireFile(job.model_file_id);
    const base = model.name.replace(/\.[^.]+$/, "");
    const rec: FileRecord = newFileRecord(`${base}.${job.target}`, "slice");
    const size = moveFile(`${job.dir}/out/${outcome.output}`, rec.path);
    const done: FileRecord = { ...rec, size, complete: true, slice_job: job.id };
    const back = readBack(done, `${job.dir}/out`);
    if (back.estimate) done.estimate = back.estimate;
    if (job.target === "gcode.3mf") {
      const fil = readFilaments(done.path);
      if (Object.keys(fil).length) done.filaments = fil;
      else if (job.filament) done.filaments = { "1": [{ id: 1, ...job.filament }] };
    }
    putFile(done);
    next.result_file_id = done.id;
    next.estimate = done.estimate;
    next.effective = effectiveBlock(back.effective, job);
  }
  putJob(next);
  storeDelete(RUN_LEASE, job.id);
  return next;
}

/// Estimate + effective settings from a finished slice's G-code (for a
/// .gcode.3mf, the plate G-code is extracted with `unzip` first).
function readBack(f: FileRecord, outDir: string): { estimate?: GcodeEstimate; effective?: EffectiveSettings } {
  let gcode = f.path;
  let tmp = "";
  try {
    if (f.kind === "gcode.3mf") {
      tmp = `${outDir}/plate`;
      const u = run("unzip", ["-o", "-j", f.path, "Metadata/plate_1.gcode", "-d", tmp], 120);
      if (u.exit_code !== 0) return {};
      gcode = `${tmp}/plate_1.gcode`;
    }
    const head = headTail(gcode, 65536);
    if (!head.replace("; ---PF-TAIL---", "").trim()) return {};
    const layers = run("grep", ["-m", String(EFFECTIVE_LAYER_LINES), "-E", EFFECTIVE_LAYER_RE, "--", gcode], 120);
    const config = run("grep", ["-E", EFFECTIVE_CONFIG_RE, "--", gcode], 120);
    const text = effectiveLines(layers.exit_code === 0 ? layers.stdout : "", config.exit_code === 0 ? config.stdout : "");
    return { estimate: parseGcodeEstimate(head), effective: text ? parseEffective(text) : undefined };
  } catch (_e) {
    return {};
  } finally {
    if (tmp) {
      try {
        removePath(tmp);
      } catch (_e) {
        /* best effort */
      }
    }
  }
}

/// The contract's `effective` block: read back from the G-code, with the
/// requested values where the G-code doesn't say. Pure — tested.
export function effectiveBlock(read: EffectiveSettings | undefined, job: Pick<SliceJob, "requested" | "profiles">): SliceEffective {
  const r = read;
  const req = job.requested;
  return {
    bed_type: r?.bed_type ?? req?.bed_type ?? null,
    bed_temp_first_layer: r?.bed_temp_first_layer ?? null,
    bed_temp_other_layers: r?.bed_temp_other_layers ?? null,
    nozzle_temp_first_layer: r?.nozzle_temp_first_layer ?? null,
    nozzle_temp_other_layers: r?.nozzle_temp_other_layers ?? null,
    brim_width: r?.brim_width ?? req?.brim?.width ?? null,
    brim_type: r?.brim_type ?? req?.brim?.type ?? null,
    printer_preset: r?.printer_preset ?? job.profiles.printer,
    process_preset: r?.process_preset ?? job.profiles.process,
    filament_preset: r?.filament_preset ?? job.profiles.filament,
    source: r ? "gcode" : "requested",
  };
}

/// Diagnostics for the UI: is the CLI reachable, is curl there?
export function orcaDiagnostics(): Record<string, unknown> {
  const orca = probeOrca();
  let curl = false;
  try {
    curl = run("curl", ["--version"], 15).exit_code === 0;
  } catch (_e) {
    curl = false;
  }
  return {
    orca_path: orcaPath(),
    orca_found: !!orca.found,
    orca_resolved: orca.found?.resolved ?? null,
    orca_via: orca.found?.via ?? null,
    orca_error: orca.error,
    display: false,
    xvfb_run: null,
    headless_mode: orcaHeadless(),
    curl_found: curl,
  };
}
