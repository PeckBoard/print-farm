// OrcaSlicer profile catalog.
//
// Layout on disk (both Orca's bundled `resources/profiles` and the per-user
// copy `~/.config/OrcaSlicer/system`):
//   <root>/<Vendor>.json                       vendor index
//   <root>/<Vendor>/{machine,filament,process}/**.json
// User presets: `~/.config/OrcaSlicer/user/<user-id>/{machine,filament,process}/*.json`.
//
// Each profile JSON names its parent with `inherits` (by preset NAME, usually
// within the same vendor; filaments also inherit from `OrcaFilamentLibrary`,
// user presets from any system preset). The CLI's `--load-settings` /
// `--load-filaments` want a self-contained file, so we flatten the chain
// (root → leaf, later keys win). The CLI still reads `from` / `inherits` to
// name the printer's and process's *system* preset, and only slices when the
// process's `compatible_printers` lists that system name — see
// cliSystemName and makeCliCompatible.
//
// No shell under the component runtime: roots are probed with `listPath`
// (only the granted prefixes in manifest.json are reachable), profile fields
// are pulled out with the `grep` program (per-file `readPath` as fallback),
// and preset files are read with `readPath`.

import { orcaPath, orcaProfilesDir } from "./config";
import { storeGet, storePut, storeDelete, listPath, readPath, run, PathEntry } from "./host";

export type ProfileKind = "printer" | "filament" | "process";
export const KIND_DIR: Record<ProfileKind, string> = { printer: "machine", filament: "filament", process: "process" };
const KIND_TYPE: Record<ProfileKind, string> = { printer: "machine", filament: "filament", process: "process" };

export interface ProfileRoot {
  kind: "system" | "user";
  path: string;
}

export interface ProfileEntry {
  name: string;
  vendor: string;
  type: string;
  inherits: string;
  instantiable: boolean;
  /// Absolute path of the JSON file.
  path: string;
  source: "system" | "user";
}

// ── pure ────────────────────────────────────────────────────────────────────

export function parseKind(v: unknown): ProfileKind {
  const s = String(v ?? "").toLowerCase();
  if (s === "printer" || s === "machine") return "printer";
  if (s === "filament") return "filament";
  if (s === "process" || s === "print") return "process";
  throw new Error("kind must be printer, filament, or process");
}

/// Parse the root-detection script output ("system\t/path" lines), deduped.
export function parseRoots(out: string): ProfileRoot[] {
  const seen = new Set<string>();
  const roots: ProfileRoot[] = [];
  for (const line of out.split("\n")) {
    const [kind, path] = line.split("\t");
    if ((kind !== "system" && kind !== "user") || !path || seen.has(path)) continue;
    seen.add(path);
    roots.push({ kind, path });
  }
  return roots;
}

/// Parse the scan script's TSV (relpath, type, name, inherits, instantiation).
export function parseScan(out: string, root: string, vendor: string, source: "system" | "user"): ProfileEntry[] {
  const entries: ProfileEntry[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const [rel, type, name, inherits, inst] = line.split("\t");
    if (!rel || !name) continue;
    entries.push({
      name,
      vendor,
      type: type || "",
      inherits: inherits || "",
      instantiable: inst !== "false",
      path: rel.startsWith("/") ? rel : `${root}/${rel.replace(/^\.\//, "")}`,
      source,
    });
  }
  return entries;
}

/// Which chain members (root → leaf) are instantiable vendor (system)
/// presets. `from` is inherited when a file omits it; `instantiation` is not
/// (base presets say "false", a missing value means instantiable).
function systemFlags(chain: Record<string, unknown>[]): boolean[] {
  let from = "";
  return chain.map((obj) => {
    if (typeof obj.from === "string") from = obj.from.toLowerCase();
    return from === "system" && String(obj.instantiation ?? "true") !== "false";
  });
}

/// Flatten an `inherits` chain into one self-contained profile. `lookup`
/// returns a parsed profile by preset name (null = not found). Pure — tested.
///
/// The result keeps the identity OrcaSlicer's CLI compares by (src/
/// OrcaSlicer.cpp, "process not compatible with printer"): a system preset
/// stays `from: "system"` (its system name is its own name); a user preset
/// becomes `from: "User"` with `inherits` = its nearest system ancestor. A
/// flattened copy with `inherits` dropped reads as system name "", which no
/// `compatible_printers` list contains → CLI_PROCESS_NOT_COMPATIBLE (239).
export function flattenProfile(leaf: string, lookup: (name: string) => Record<string, unknown> | null): Record<string, unknown> {
  const chain: Record<string, unknown>[] = [];
  const names: string[] = [];
  const seen = new Set<string>();
  let name = leaf;
  while (name) {
    if (seen.has(name)) throw new Error(`inherits cycle at '${name}'`);
    if (chain.length >= 16) throw new Error(`inherits chain too deep at '${name}'`);
    seen.add(name);
    const obj = lookup(name);
    if (!obj) {
      throw new Error(chain.length === 0 ? `profile '${name}' not found` : `parent profile '${name}' not found (inherited by '${leaf}')`);
    }
    chain.unshift(obj);
    names.unshift(name);
    name = typeof obj.inherits === "string" ? obj.inherits.trim() : "";
  }
  const merged: Record<string, unknown> = {};
  for (const obj of chain) Object.assign(merged, obj);
  merged.name = leaf;
  const system = systemFlags(chain);
  const leafAt = chain.length - 1;
  if (system[leafAt]) {
    merged.from = "system";
    delete merged.inherits;
  } else {
    merged.from = "User";
    let parent = "";
    for (let i = leafAt - 1; i >= 0 && !parent; i--) if (system[i]) parent = names[i];
    if (parent) merged.inherits = parent;
    else delete merged.inherits;
  }
  return merged;
}

/// The system preset name OrcaSlicer's CLI matches a flattened preset by. Pure.
export function cliSystemName(profile: Record<string, unknown>): string {
  if (String(profile.from ?? "").toLowerCase() === "system") return String(profile.name ?? "");
  return String(profile.inherits ?? "");
}

/// Make the chosen process (and filament) acceptable to the CLI for the chosen
/// printer: its `compatible_printers` must contain the printer's system name
/// (an empty list does NOT mean "any" on the CLI). The user picked these
/// presets together, so the pairing is theirs to make. Returns new objects.
/// Pure — tested.
export function makeCliCompatible(
  machine: Record<string, unknown>,
  process: Record<string, unknown>,
  filament: Record<string, unknown>,
): { machine: Record<string, unknown>; process: Record<string, unknown>; filament: Record<string, unknown> } {
  const printer = cliSystemName(machine) || String(machine.name ?? "");
  const withPrinter = (p: Record<string, unknown>, always: boolean) => {
    const list = Array.isArray(p.compatible_printers) ? (p.compatible_printers as unknown[]).map(String) : [];
    if (list.includes(printer) || (!always && !list.length)) return { ...p };
    return { ...p, compatible_printers: [...list, printer], compatible_printers_condition: "" };
  };
  return {
    machine: { ...machine },
    process: withPrinter(process, true),
    filament: withPrinter(filament, false),
  };
}

/// Is this machine profile a Bambu Lab printer (→ slice to .gcode.3mf)?
export function isBambuMachine(profile: Record<string, unknown>, vendor?: string): boolean {
  const model = String(profile.printer_model ?? "");
  return vendor === "BBL" || /^Bambu Lab/i.test(model) || /@BBL/.test(String(profile.name ?? ""));
}

// ── root detection ──────────────────────────────────────────────────────────

/// The program a wrapper script hands off to: the first `exec <path> …` line
/// (App Manager's `~/.local/bin/orca-slicer` is `exec "$HOME/.local/share/
/// orca-slicer/AppRun" "$@"`), with `$HOME` / `${HOME}` / `~` expanded.
/// Null when there's no such line or the path still has unexpanded `$`. Pure.
export function parseWrapperExec(text: string, home: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = /^exec\s+(.+)$/.exec(line);
    if (!m) continue;
    const rest = m[1].trim();
    let p: string;
    if (rest[0] === '"' || rest[0] === "'") {
      const end = rest.indexOf(rest[0], 1);
      if (end < 0) return null;
      p = rest.slice(1, end);
    } else {
      p = rest.split(/\s+/)[0];
    }
    p = p.replace(/\$\{HOME\}|\$HOME\b/g, home);
    if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
    if (!p || p.includes("$") || !p.startsWith("/")) return null;
    return p;
  }
  return null;
}

/// Parse the old binary probe's output (`home=…`, `bin=…`, then `@@WRAPPER`
/// and the wrapper's text) into the binary and (for a wrapper) its target.
/// Kept for callers that probe a binary themselves. Pure.
export function parseBinProbe(out: string): { bin: string; target: string } {
  const at = out.indexOf("@@WRAPPER\n");
  const head = at >= 0 ? out.slice(0, at) : out;
  const kv: Record<string, string> = {};
  for (const line of head.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  const target = at >= 0 && kv.home ? parseWrapperExec(out.slice(at + 10), kv.home) ?? "" : "";
  return { bin: kv.bin ?? "", target };
}

const FLATPAK_IDS = ["com.orcaslicer.OrcaSlicer", "io.github.softfever.OrcaSlicer"];

/// Every place a profile root may live, in priority order: the explicit
/// `orca_profiles_dir` setting (colon-separated), the bundled resources of
/// the known install locations, Orca's per-user `system` copy, then the user
/// preset dirs. Each lies under a path prefix the manifest requests (a probe
/// outside the grant is refused and audited). Binary-relative roots of other
/// install locations are not probed (no shell to resolve the binary). Pure.
export function rootCandidates(explicit: string): ProfileRoot[] {
  const out: ProfileRoot[] = [];
  for (const d of explicit.split(":")) if (d.trim()) out.push({ kind: "system", path: d.trim() });
  const sys = [
    "~/.local/share/orca-slicer/resources/profiles",
    "~/.local/share/orca-slicer/usr/share/OrcaSlicer/resources/profiles",
    "~/Applications/squashfs-root/resources/profiles",
    "/usr/share/OrcaSlicer/resources/profiles",
    "/usr/local/share/OrcaSlicer/resources/profiles",
    "/opt/OrcaSlicer/resources/profiles",
    "/opt/orca-slicer/resources/profiles",
  ];
  for (const id of FLATPAK_IDS) {
    sys.push(`/var/lib/flatpak/app/${id}/current/active/files/share/OrcaSlicer/resources/profiles`);
    sys.push(`~/.local/share/flatpak/app/${id}/current/active/files/share/OrcaSlicer/resources/profiles`);
  }
  sys.push("~/.config/OrcaSlicer/system", ...FLATPAK_IDS.map((id) => `~/.var/app/${id}/config/OrcaSlicer/system`));
  for (const p of sys) out.push({ kind: "system", path: p });
  for (const p of ["~/.config/OrcaSlicer/user", ...FLATPAK_IDS.map((id) => `~/.var/app/${id}/config/OrcaSlicer/user`)]) {
    out.push({ kind: "user", path: p });
  }
  return out;
}

/// A directory's listing, or null when it is missing, not a directory, or
/// outside the granted prefixes.
function tryList(path: string, recursive = false): { path: string; entries: PathEntry[]; truncated: boolean } | null {
  try {
    return listPath(path, recursive);
  } catch (_e) {
    return null;
  }
}

const isDirLike = (e: PathEntry) => e.kind === "dir" || e.kind === "symlink";

// Detection lists a dozen paths; status polls and tool calls hit it often,
// and code that adds a root (a user preset dir) calls invalidateRoots().
const ROOTS_TTL_MS = 20_000;
let rootsMemo: { key: string; at: number; roots: ProfileRoot[] } | null = null;

export function invalidateRoots(): void {
  rootsMemo = null;
}

export function detectRoots(): ProfileRoot[] {
  const key = orcaProfilesDir() + "\n" + orcaPath();
  const now = Date.now();
  if (rootsMemo && rootsMemo.key === key && now - rootsMemo.at < ROOTS_TTL_MS) return rootsMemo.roots;
  const seen = new Set<string>();
  const roots: ProfileRoot[] = [];
  for (const c of rootCandidates(orcaProfilesDir())) {
    const l = tryList(c.path);
    if (!l || seen.has(l.path)) continue;
    seen.add(l.path);
    roots.push({ kind: c.kind, path: l.path });
  }
  rootsMemo = { key, at: now, roots };
  return roots;
}

/// Identity of the current roots — cache keys change when an install adds one.
export function rootsSig(roots: ProfileRoot[]): string {
  return roots.map((r) => r.path).join(":");
}

// ── scanning ────────────────────────────────────────────────────────────────────────

// A top-level type/name/inherits/instantiation string field of a
// (pretty-printed) profile JSON line. Same pattern for grep -E (the tab is a
// literal tab character in argv) and for the TS fallback.
const FIELD_PATTERN = '^[ \t]*"(type|name|inherits|instantiation)"[ \t]*:[ \t]*"';
const FIELD_RE = new RegExp(FIELD_PATTERN);

interface Fields {
  type: string;
  name: string;
  inherits: string;
  instantiation: string;
}

/// Fold one line into a file's fields: the first non-empty value of each key
/// wins (the old AWK's semantics). Pure.
function foldField(f: Fields, line: string): void {
  const m = FIELD_RE.exec(line);
  if (!m) return;
  const k = m[1] as keyof Fields;
  const v = line.replace(/^[^:]*:[ \t]*"/, "").replace(/"[\s\S]*$/, "");
  if (f[k] === "") f[k] = v;
}

const tsvLine = (path: string, f: Fields) => `${path}\t${f.type}\t${f.name}\t${f.inherits}\t${f.instantiation}`;

/// A profile file's text → one scan TSV line (path, type, name, inherits,
/// instantiation), as the old AWK printed it. Pure.
export function scanText(path: string, text: string): string {
  const f: Fields = { type: "", name: "", inherits: "", instantiation: "" };
  for (const line of text.split("\n")) foldField(f, line);
  return tsvLine(path, f);
}

/// `grep -H -Z` output (`<file>\0<line>` per match) → scan TSV, one line per
/// file in first-seen order. Pure.
export function parseGrepFields(out: string): string {
  const files = new Map<string, Fields>();
  for (const line of out.split("\n")) {
    const z = line.indexOf("\0");
    if (z <= 0) continue;
    const path = line.slice(0, z);
    let f = files.get(path);
    if (!f) files.set(path, (f = { type: "", name: "", inherits: "", instantiation: "" }));
    foldField(f, line.slice(z + 1));
  }
  return [...files.entries()].map(([p, f]) => tsvLine(p, f)).join("\n");
}

const GREP_ARGS = ["-a", "-H", "-Z", "-E", "--include=*.json", "-e", FIELD_PATTERN];
const GREP_BATCH = 200;

/// grep's output, or null when it could not give a complete answer
/// (not runnable, timed out, output truncated, or failed with nothing).
function grepFields(args: string[], timeoutSecs: number): string | null {
  try {
    const r = run("grep", [...GREP_ARGS, ...args], timeoutSecs);
    if (r.timed_out || r.stdout_truncated) return null;
    if (r.exit_code === 0 || r.exit_code === 1) return r.stdout;
    return r.stdout ? r.stdout : null;
  } catch (_e) {
    return null;
  }
}

/// Scan TSV for every `*.json` under `dir` (absolute paths). One recursive
/// grep; when its output is cut, grep the listed files in batches; a batch
/// that still fails is read file by file.
function scanDir(dir: string): string {
  const all = grepFields(["-r", "--", dir], 120);
  if (all !== null) return parseGrepFields(all);
  const l = tryList(dir, true);
  if (!l) return "";
  const files = l.entries.filter((e) => e.kind === "file" && e.name.endsWith(".json")).map((e) => `${l.path}/${e.name}`);
  const lines: string[] = [];
  for (let i = 0; i < files.length; i += GREP_BATCH) {
    const batch = files.slice(i, i + GREP_BATCH);
    const out = grepFields(["--", ...batch], 60);
    if (out !== null) {
      const tsv = parseGrepFields(out);
      if (tsv) lines.push(tsv);
      continue;
    }
    for (const f of batch) {
      try {
        lines.push(scanText(f, readPath(f).content ?? ""));
      } catch (_e) {
        // unreadable file: skipped, as the old `find -exec awk` did
      }
    }
  }
  return lines.join("\n");
}

/// Is `abs` (under `root`) inside a `<kind dir>` directory at any depth?
const underKindDir = (abs: string, root: string, kind: ProfileKind) => abs.slice(root.length).includes(`/${KIND_DIR[kind]}/`);

/// Vendors present in the system roots (dirs holding machine/filament/process).
export function listVendors(roots: ProfileRoot[]): string[] {
  const vendors = new Set<string>();
  for (const r of roots.filter((x) => x.kind === "system")) for (const v of vendorDirs(r.path)) vendors.add(v);
  const list = [...vendors].sort((a, b) => a.localeCompare(b));
  if (roots.some((r) => r.kind === "user")) list.unshift("User");
  return list;
}

/// The vendor dirs of one system root, sorted.
function vendorDirs(root: string): string[] {
  const l = tryList(root);
  if (!l) return [];
  const out: string[] = [];
  for (const e of l.entries) {
    if (!isDirLike(e) || e.name.startsWith(".")) continue;
    const sub = tryList(`${l.path}/${e.name}`);
    if (sub?.entries.some((s) => isDirLike(s) && (s.name === "machine" || s.name === "filament" || s.name === "process"))) out.push(e.name);
  }
  return out.sort();
}

function scanSystem(root: string, vendor: string, kind: ProfileKind): ProfileEntry[] {
  const dir = `${root}/${vendor}/${KIND_DIR[kind]}`;
  if (!tryList(dir)) return [];
  return parseScan(scanDir(dir), root, vendor, "system");
}

function scanUser(root: string, kind: ProfileKind): ProfileEntry[] {
  const tsv = scanDir(root)
    .split("\n")
    .filter((line) => underKindDir(line.split("\t")[0], root, kind))
    .join("\n");
  return parseScan(tsv, root, "User", "user");
}

const INDEX = "profile_index";
const CACHE_MAX = 200 * 1024;

/// All profiles of `kind` for `vendor` ("User" = user presets). Cached in
/// data_store per (vendor, kind) when small enough; `refresh` rescans.
export function scanProfiles(roots: ProfileRoot[], vendor: string, kind: ProfileKind, refresh = false): ProfileEntry[] {
  const key = `${vendor}|${kind}`;
  if (!refresh) {
    const hit = storeGet(INDEX, key);
    if (hit && Array.isArray(hit.entries) && hit.entries.length && hit.roots === rootsSig(roots)) return hit.entries;
  }
  let entries: ProfileEntry[] = [];
  if (vendor === "User") {
    for (const r of roots.filter((x) => x.kind === "user")) entries = entries.concat(scanUser(r.path, kind));
  } else {
    // First system root that carries this vendor wins (bundled resources
    // before the ~/.config copy only if listed first; both are equivalent).
    for (const r of roots.filter((x) => x.kind === "system")) {
      const found = scanSystem(r.path, vendor, kind);
      if (found.length) {
        entries = found;
        break;
      }
    }
  }
  entries = entries.filter((e) => !e.type || e.type === KIND_TYPE[kind]);
  // Never cache an empty scan: it would outlive the install that fills it
  // (and drop a cached one: the last user preset of a kind was deleted).
  const doc = { roots: rootsSig(roots), entries };
  if (entries.length && JSON.stringify(doc).length < CACHE_MAX) storePut(INDEX, key, doc);
  else if (!entries.length) storeDelete(INDEX, key);
  return entries;
}

/// Parse `<Vendor>/machine/<Name>.json` lines. Pure.
export function parseMachineFiles(out: string): { vendor: string; name: string }[] {
  const res: { vendor: string; name: string }[] = [];
  for (const line of out.split("\n")) {
    const m = /^([^/]+)\/machine\/(.+)\.json$/.exec(line.trim());
    if (m) res.push({ vendor: m[1], name: m[2] });
  }
  return res;
}

/// Every vendor machine preset by file name (Orca names files after the
/// preset), across the system roots; the first root carrying a vendor wins.
export function listMachineFiles(roots: ProfileRoot[]): { vendor: string; name: string }[] {
  const seen = new Set<string>();
  const out: { vendor: string; name: string }[] = [];
  for (const r of roots.filter((x) => x.kind === "system")) {
    const lines: string[] = [];
    for (const v of tryList(r.path)?.entries ?? []) {
      if (!isDirLike(v) || v.name.startsWith(".")) continue;
      const m = tryList(`${r.path}/${v.name}/machine`);
      for (const e of m?.entries ?? []) {
        if ((e.kind === "file" || e.kind === "symlink") && !e.name.startsWith(".") && e.name.endsWith(".json")) lines.push(`${v.name}/machine/${e.name}`);
      }
    }
    const files = parseMachineFiles(lines.sort().join("\n"));
    const vendors = new Set(files.map((f) => f.vendor));
    for (const f of files) if (!seen.has(f.vendor)) out.push(f);
    vendors.forEach((v) => seen.add(v));
  }
  return out;
}

export function readJson(path: string): Record<string, unknown> {
  const r = readPath(path, "utf8");
  if (r.truncated) throw new Error(`profile ${path} is too large to read (over 1 MiB)`);
  try {
    return JSON.parse(r.content ?? "");
  } catch (_e) {
    throw new Error(`profile ${path} is not valid JSON`);
  }
}

/// Find a preset file by name anywhere in the roots (slow path for a parent
/// we didn't find in the likely vendors).
export function grepByName(roots: ProfileRoot[], name: string, kind: ProfileKind): ProfileEntry | null {
  for (const r of roots) {
    let out: string;
    try {
      const res = run("grep", ["-rlZF", "--include=*.json", "-e", `"${name}"`, "--", r.path], 120);
      // exit 1 = no match; 2 = some file unreadable (matches still listed)
      if (res.timed_out) continue;
      out = res.stdout;
    } catch (_e) {
      continue;
    }
    for (const file of out.split("\0")) {
      const f = file.replace(/^\n+|\n+$/g, "");
      if (!f || !underKindDir(f, r.path, kind)) continue;
      let text: string;
      try {
        text = readPath(f).content ?? "";
      } catch (_e) {
        continue;
      }
      const hit = parseScan(scanText(f, text), r.path, "?", r.kind).find((e) => e.name === name);
      if (hit) {
        hit.vendor = r.kind === "user" ? "User" : hit.path.slice(r.path.length + 1).split("/")[0];
        return hit;
      }
    }
  }
  return null;
}

/// Resolve and flatten a named preset. `vendor` is where to look first
/// (the UI passes the vendor the user picked the preset from).
export function resolveProfile(name: string, kind: ProfileKind, vendor?: string): { profile: Record<string, unknown>; vendor: string } {
  const roots = detectRoots();
  if (!roots.length) {
    throw new Error("no OrcaSlicer profiles on this host yet: install OrcaSlicer with App Manager (catalog app `orca-slicer`)");
  }
  const search: string[] = [];
  if (vendor) search.push(vendor);
  search.push("User");
  if (kind === "filament") search.push("OrcaFilamentLibrary");
  const indexes = new Map<string, ProfileEntry[]>();
  const indexFor = (v: string) => {
    if (!indexes.has(v)) indexes.set(v, scanProfiles(roots, v, kind));
    return indexes.get(v)!;
  };
  const cache = new Map<string, Record<string, unknown> | null>();
  let leafVendor = vendor ?? "";
  // A parent resolves in the vendor its child came from first: base presets
  // (fdm_machine_common, fdm_filament_common, …) exist under every vendor
  // with different values — another vendor's copy gave a Bambu P1S
  // `gcode_flavor: klipper`.
  let near = "";
  const lookup = (n: string): Record<string, unknown> | null => {
    if (cache.has(n)) return cache.get(n)!;
    const order = near && near !== "User" && near !== "?" ? [near, ...search.filter((v) => v !== near)] : search;
    let entry: ProfileEntry | null = null;
    for (let i = 0; i < order.length && !entry; i++) entry = indexFor(order[i]).find((e) => e.name === n) ?? null;
    if (!entry) entry = grepByName(roots, n, kind);
    const obj = entry ? readJson(entry.path) : null;
    if (obj && n === name && entry) leafVendor = entry.vendor;
    if (entry) near = entry.vendor;
    cache.set(n, obj);
    return obj;
  };
  const profile = flattenProfile(name, lookup);
  return { profile, vendor: leafVendor };
}
