// The Peckboard host functions this plugin calls, through the component SDK.
// `hostCall` throws `HostError` on a denial (`denied: …`), a failed operation
// or an `{"error": …}` reply. Calls stay inside functions so the pure modules
// load under vitest (tests install fakes with `setHostFunctionsForTesting`,
// see test/realHost.ts).

import {
  getSetting as sdkGetSetting,
  hostCall,
  httpRequest as sdkHttpRequest,
  callerScope as sdkCallerScope,
  networkGrant as sdkNetworkGrant,
} from "peckboard-plugin-sdk";

export { hostCall };

// ── Settings (capability `settings`; `bridge_token` also needs `secrets`) ──

export function getSetting(key: string): any {
  return sdkGetSetting(key);
}

// ── Plugin document store (capability `store`; 256 KiB per document) ───────

export function storePut(collection: string, key: string, data: unknown): void {
  hostCall("store_put", { collection, key, data });
}

export function storeGet(collection: string, key: string): any {
  const result = hostCall("store_get", { collection, key });
  return result?.value ?? null;
}

/// Atomic create: true when this call wrote the row, false when it existed.
/// `ttlSecs` > 0 lets a call steal a row older than that (a stale lock).
export function storePutIfAbsent(collection: string, key: string, data: unknown, ttlSecs = 0): boolean {
  return hostCall("store_put_if_absent", { collection, key, data, ttl_secs: ttlSecs })?.acquired === true;
}

export function storeList(collection: string): Array<{ key: string; value: any }> {
  const result = hostCall("store_list", { collection });
  return result?.items ?? [];
}

export function storeDelete(collection: string, key: string): void {
  hostCall("store_delete", { collection, key });
}

// ── Programs (capability `exec`: only the programs the manifest names) ─────
// One-shot argv (no shell), no stdin, 1 MiB per output stream decoded as
// lossy UTF-8, timeout clamped to 600 s. The program runs confined: the
// storage dir and granted paths are its only writable places outside its
// private temp dir; it ends with the call (its process group is killed).
// cwd = the caller's folder (MCP tools), else the temp dir.

export interface ExecResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  timed_out: boolean;
  message?: string;
}

/// `files`: in-memory files (name → text) Peckboard writes 0600 into the
/// call's private temp dir; `{{file:NAME}}` in an argument becomes the path.
/// Credentials go there, never in argv (which other programs can read from
/// /proc and the audit log would otherwise count).
export function run(program: string, args: string[], timeoutSecs?: number, files?: Record<string, string>): ExecResult {
  const input: any = { command: program, args };
  if (typeof timeoutSecs === "number") input.timeout_secs = timeoutSecs;
  if (files && Object.keys(files).length) input.files = files;
  return hostCall("exec", input) as ExecResult;
}

/// Run a program; throw with the last lines of its output on a non-zero
/// exit or a timeout. Returns stdout.
export function runOk(program: string, args: string[], timeoutSecs = 60): string {
  const r = run(program, args, timeoutSecs);
  if (r.timed_out) throw new Error(`${program} timed out after ${timeoutSecs}s`);
  if (r.exit_code !== 0) {
    const msg = (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" | ");
    throw new Error(msg || `${program} failed (exit ${r.exit_code})`);
  }
  return r.stdout;
}

// ── Granted paths (capability `paths`) ─────────────────────────────────────
// `~` expands to the home directory; every path must lie under a prefix the
// manifest requests and the operator granted. Replies carry the resolved
// absolute `path`.

export interface PathEntry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number;
}

/// Up to 1 MiB of a file, as text (`utf8`) or base64.
export function readPath(path: string, encoding: "utf8" | "base64" = "utf8"): { path: string; content?: string; base64?: string; size: number; truncated: boolean } {
  return hostCall("read_path", { path, encoding });
}

/// Write (or append) up to 8 MiB; `create_dirs` makes missing parents below
/// the granted prefix (the prefix itself must exist).
export function writePath(
  path: string,
  data: { content?: string; content_base64?: string },
  opts: { append?: boolean; createDirs?: boolean } = {},
): { path: string; bytes_written: number } {
  return hostCall("write_path", { path, ...data, append: opts.append === true, create_dirs: opts.createDirs === true });
}

/// A directory's entries (`recursive`: files only, names relative to `path`).
export function listPath(path: string, recursive = false): { path: string; entries: PathEntry[]; truncated: boolean } {
  return hostCall("list_path", { path, recursive });
}

// ── Outbound HTTP (capability `http`) ───────────────────────────────────────
// String bodies only (request and response — the response is lossy UTF-8),
// 5 MiB response cap, redirects returned, TLS verified (no self-signed),
// timeout 1..300 s (default 30).

export interface HostHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

export function httpRequest(input: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_secs?: number;
}): HostHttpResponse {
  return sdkHttpRequest(input) as HostHttpResponse;
}

// ── Ask the user (capability `questions`) ───────────────────────────────────

export function askUser(question: string, options: string[], token: string): void {
  hostCall("ask_user", { question, options, token });
}

export function getAnswer(token: string): { status: string; answer?: string; rejected?: boolean } {
  return hostCall("get_answer", { token });
}

/// The trusted scope core resolved for this call; `authority` is true for an
/// authenticated plugin-UI request, false for an MCP tool invocation.
export function callerScope(): { folder_id: string | null; session_id: string | null; authority: boolean } {
  const r = sdkCallerScope();
  return {
    folder_id: r?.folder_id ?? null,
    session_id: r?.session_id ?? null,
    authority: r?.authority === true,
  };
}

/// Print Farm's own effective network grant (`granted_network`, no
/// capability): what the operator granted at consent, with the origins of
/// the granted address settings resolved. Raw reply; see `parseNetGrant`.
export function networkGrant(): unknown {
  return sdkNetworkGrant();
}