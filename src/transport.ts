// HTTP transport for the printer drivers. Two back ends behind one interface:
//
//   * host  — core's brokered `http_request` (capability `http`). No
//             subprocess; used for plain JSON calls. Limits: string bodies
//             only (request AND response, the response is lossy UTF-8),
//             TLS always verified, no digest auth (we add Digest ourselves,
//             see digest.ts), 5 MiB cap. Peckboard's guard checks the URL
//             against the grant (printer addresses, print-bridge).
//   * curl  — the `curl` program (capability `exec`, with `exec-network`).
//             Used whenever the request needs something the host function
//             can't do: a body streamed from a file on disk, multipart
//             upload, a binary response (snapshots), or a self-signed TLS
//             printer. curl writes the body to a file in the storage tmp
//             dir (program output is lossy UTF-8), which is read back with
//             the path functions and removed. The guard does not see curl's
//             connections, so the plugin checks the target itself first
//             against its own grant as Peckboard reports it (`curlTarget`:
//             only the granted origins and hosts, rebuilt from the origin
//             it matched; a printer address the operator left out of the
//             grant is refused) and passes headers, Digest credentials and
//             text bodies in an in-memory config file (`-K`), never in argv.
//
// Drivers only see `Transport`; tests inject a fake.

import { httpRequest, run } from "./host";
import { parseDigestChallenge, digestAuthorization } from "./digest";
import { storageDir, readB64, removePath } from "./storage";
import { base64ToUtf8 } from "./b64";
import { curlTarget, currentGrant, originOf, printerAddresses } from "./origins";

export interface MultipartForm {
  /// Plain string fields (sent with curl --form-string: no @/< magic).
  fields?: Record<string, string>;
  /// The file part.
  file?: { field: string; path: string; filename: string };
}

export interface HttpReq {
  method: string;
  url: string;
  headers?: Record<string, string>;
  /// Text body (JSON etc.).
  body?: string;
  /// Absolute path of a file on disk to send as the raw body.
  bodyFile?: string;
  /// Multipart/form-data body.
  form?: MultipartForm;
  /// Return the body base64-encoded in `bodyBase64` (binary-safe).
  binaryResponse?: boolean;
  /// Accept a self-signed / invalid TLS certificate.
  insecure?: boolean;
  /// HTTP Digest credentials.
  digest?: { user: string; pass: string };
  timeoutSecs?: number;
}

export interface HttpRes {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBase64?: string;
  contentType?: string;
}

export interface Transport {
  request(req: HttpReq): HttpRes;
}

/// Does this request need the curl back end?
export function needsCurl(req: HttpReq): boolean {
  return !!(req.bodyFile || req.form || req.binaryResponse || req.insecure);
}

/// curl config-file string: `"..."` with `\\` and `\"` escaped. Pure.
export function curlQuote(v: string): string {
  if (/[\r\n\0]/.test(v)) throw new Error("header or credential contains a line break");
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/// Build curl's argv (after `curl`) and its in-memory files for a request
/// whose URL is already checked (`target`). Pure — tested. Headers, Digest
/// credentials and a text body go into the files (config `cfg`, body
/// `body`): argv carries no secret, so neither /proc nor the audit log can
/// show one.
export function curlArgs(req: HttpReq, target: string): { args: string[]; files: Record<string, string> } {
  // -q first: never read a ~/.curlrc.
  const a: string[] = ["-q", "-sS", "-X", req.method.toUpperCase(), "-m", String(req.timeoutSecs ?? 30)];
  if (req.insecure) a.push("-k");
  const cfg: string[] = [];
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) throw new Error(`invalid header name: ${k}`);
    cfg.push(`header = ${curlQuote(`${k}: ${v}`)}`);
  }
  if (req.digest) {
    cfg.push("digest");
    cfg.push(`user = ${curlQuote(`${req.digest.user}:${req.digest.pass}`)}`);
  }
  const files: Record<string, string> = {};
  if (req.form) {
    for (const [k, v] of Object.entries(req.form.fields ?? {})) a.push("--form-string", `${k}=${v}`);
    if (req.form.file) {
      const f = req.form.file;
      a.push("-F", `${f.field}=@${f.path};filename=${safeFormFilename(f.filename)}`);
    }
  } else if (req.bodyFile) {
    a.push("--data-binary", "@" + req.bodyFile);
  } else if (typeof req.body === "string") {
    files.body = req.body;
    a.push("--data-binary", "@{{file:body}}");
  }
  if (cfg.length) {
    files.cfg = cfg.join("\n") + "\n";
    a.push("-K", "{{file:cfg}}");
  }
  a.push("--url", target);
  return { args: a, files };
}

/// curl's -F value syntax treats `;` and `"` specially; strip them.
function safeFormFilename(name: string): string {
  return name.replace(/[;"\\\r\n]/g, "_");
}

/// Parse the `-w` line curl prints (`PFMETA <status> <content type>`). Pure — tested.
export function parseCurlMeta(stdout: string): { status: number; contentType?: string } {
  const m = /PFMETA (\d{3})?[ \t]*([^\n]*)\s*$/.exec(stdout);
  if (!m) throw new Error("unexpected curl output");
  return { status: m[1] ? Number(m[1]) : 0, contentType: (m[2] || "").trim() || undefined };
}

/// The whole file as base64, in read-sized pieces.
function readAllB64(path: string): string {
  let off = 0;
  let out = "";
  for (;;) {
    const r = readB64(path, off, 768 * 1024);
    out += r.data_base64;
    off += Math.floor((r.data_base64.length * 3) / 4) - (r.data_base64.endsWith("==") ? 2 : r.data_base64.endsWith("=") ? 1 : 0);
    if (!r.data_base64 || off >= r.size) return out;
    if (off > 32 * 1024 * 1024) throw new Error("response larger than 32 MiB");
  }
}

function curlRequest(req: HttpReq): HttpRes {
  const binary = !!req.binaryResponse;
  const timeout = Math.min((req.timeoutSecs ?? 30) + 15, 600);
  // Refused here, before curl runs, unless Print Farm's grant covers it.
  const target = curlTarget(req.url, currentGrant(), printerAddresses());
  const { args, files } = curlArgs(req, target);
  const out = `${storageDir()}/tmp/curl-${crypto.randomUUID()}`;
  try {
    const r = run("curl", [...args.slice(0, 1), "-o", out, "-w", "PFMETA %{http_code} %{content_type}", ...args.slice(1)], timeout, files);
    if (r.timed_out) throw new Error(`request to ${redactUrl(req.url)} timed out`);
    if (r.exit_code !== 0) {
      const msg = (r.stderr || "").trim().split("\n").pop() || `curl exit ${r.exit_code}`;
      throw new Error(`request to ${redactUrl(req.url)} failed: ${msg}`);
    }
    const { status, contentType } = parseCurlMeta(r.stdout);
    const headers: Record<string, string> = {};
    if (contentType) headers["content-type"] = contentType;
    let b64 = "";
    try {
      b64 = readAllB64(out);
    } catch (_e) {
      b64 = ""; // no body written (HEAD, 204)
    }
    const res: HttpRes = { status, headers, body: binary ? "" : base64ToUtf8(b64), contentType };
    if (binary) res.bodyBase64 = b64;
    return res;
  } finally {
    try {
      removePath(out);
    } catch (_e) {
      /* best effort */
    }
  }
}

function hostRequest(req: HttpReq): HttpRes {
  const send = (extra: Record<string, string>) => {
    try {
      return httpRequest({
        url: req.url,
        method: req.method,
        headers: { ...(req.headers ?? {}), ...extra },
        body: req.body,
        timeout_secs: req.timeoutSecs ?? 30,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const origin = originOf(req.url);
      if (origin && /not in the network grant/.test(msg)) {
        throw new Error(`${msg}. Add ${origin} in Settings → Plugins → Print Farm → Printer addresses`);
      }
      throw e;
    }
  };
  let r = send({});
  if (r.status === 401 && req.digest) {
    const ch = parseDigestChallenge(headerOf(r.headers, "www-authenticate"));
    if (ch) {
      const uri = pathOf(req.url);
      r = send({ Authorization: digestAuthorization(ch, req.digest.user, req.digest.pass, req.method, uri, randomHex(16)) });
    }
  }
  return { status: r.status, headers: r.headers ?? {}, body: r.body ?? "", contentType: headerOf(r.headers, "content-type") };
}

export const defaultTransport: Transport = {
  request(req: HttpReq): HttpRes {
    return needsCurl(req) ? curlRequest(req) : hostRequest(req);
  },
};

// ── small helpers ───────────────────────────────────────────────────────────

export function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

/// Path + query of a URL (the Digest `uri`).
export function pathOf(url: string): string {
  const m = /^[a-z]+:\/\/[^/]+(\/.*)?$/i.exec(url);
  return m && m[1] ? m[1] : "/";
}

/// Hex of `bytes` random bytes from the host's CSPRNG (Digest `cnonce`).
export function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  let s = "";
  for (const b of a) s += b.toString(16).padStart(2, "0");
  return s;
}

function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]*@/, "//***@");
}

/// Parse a JSON body, with a helpful error on non-JSON.
export function jsonBody(res: HttpRes, what: string): any {
  try {
    return res.body ? JSON.parse(res.body) : {};
  } catch (_e) {
    throw new Error(`${what}: expected JSON, got HTTP ${res.status} ${res.body.slice(0, 120)}`);
  }
}

/// Throw unless the status is 2xx.
export function expectOk(res: HttpRes, what: string): HttpRes {
  if (res.status < 200 || res.status >= 300) {
    const detail = res.body ? `: ${res.body.slice(0, 200)}` : "";
    throw new Error(`${what} failed: HTTP ${res.status}${detail}`);
  }
  return res;
}
