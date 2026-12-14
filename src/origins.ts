// The addresses Print Farm may contact. Peckboard's guard checks every
// brokered `http_request` against the grant: the origins listed in the
// `printer_addresses` setting (`network.origin_list_settings`), the
// `bridge_url` origin and the fixed `127.0.0.1:7781` (print-bridge's
// default). `curl` runs as a program with `exec-network`, which the guard
// does not see, so the plugin applies the same list itself before running
// it: a curl target is rebuilt from the granted origin it matched, and any
// other target is refused (`curlTarget`).

import { getSetting } from "./host";
import { DEFAULT_BRIDGE_URL } from "./config";

export interface Origin {
  scheme: "http" | "https";
  /// Lower-case, no trailing dot, IPv6 without brackets.
  host: string;
  port: number;
}

function normalizeHost(h: string): string {
  let s = h.toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  return s.replace(/\.$/, "");
}

/// `scheme://host[:port]` (a path after it is ignored), as Peckboard's
/// origin settings are read. Null when it is not an http(s) origin. Pure.
export function parseOrigin(raw: string): Origin | null {
  const m = /^(https?):\/\/([^/?#]*)/i.exec(String(raw ?? "").trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase() as Origin["scheme"];
  const authority = m[2];
  if (!authority || authority.includes("@") || /[\s\\]/.test(authority))
    return null;
  let host: string;
  let port: number | undefined;
  const v6 = /^(\[[0-9a-fA-F:.]+\])(?::(\d{1,5}))?$/.exec(authority);
  if (v6) {
    host = v6[1];
    if (v6[2] !== undefined) port = Number(v6[2]);
  } else {
    const hp = /^([^:\[\]]+)(?::(\d{1,5}))?$/.exec(authority);
    if (!hp) return null;
    host = hp[1];
    if (hp[2] !== undefined) port = Number(hp[2]);
  }
  host = normalizeHost(host);
  if (!host || !/^[a-z0-9.:_-]+$/.test(host)) return null;
  const p = port ?? (scheme === "https" ? 443 : 80);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  return { scheme, host, port: p };
}

export function originString(o: Origin): string {
  const host = o.host.includes(":") ? `[${o.host}]` : o.host;
  return `${o.scheme}://${host}:${o.port}`;
}

function sameOrigin(a: Origin, b: Origin): boolean {
  return a.scheme === b.scheme && a.host === b.host && a.port === b.port;
}

/// Entries of a list setting's value: a `string_list` array, a
/// `key_value_list` array (`value`s) or an object form. Pure.
export function listEntries(v: unknown): string[] {
  const items: unknown[] = Array.isArray(v)
    ? v
    : v && typeof v === "object"
      ? Object.values(v as object)
      : [];
  return items
    .map((i) =>
      typeof i === "string"
        ? i
        : i && typeof i === "object"
          ? (i as any).value
          : undefined,
    )
    .filter((s): s is string => typeof s === "string")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function settingOrNull(key: string): unknown {
  try {
    return getSetting(key);
  } catch (_e) {
    return null;
  }
}

/// The printer addresses the operator listed (Settings → Printer addresses).
export function printerAddresses(): Origin[] {
  return listEntries(settingOrNull("printer_addresses"))
    .map(parseOrigin)
    .filter((o): o is Origin => o !== null);
}

/// Every origin Print Farm may contact: the printer addresses, the
/// print-bridge origin and print-bridge's default address.
export function grantedOrigins(): Origin[] {
  const out = printerAddresses();
  const bridge = settingOrNull("bridge_url");
  for (const raw of [
    typeof bridge === "string" ? bridge : "",
    DEFAULT_BRIDGE_URL,
  ]) {
    const o = parseOrigin(raw);
    if (o && !out.some((x) => sameOrigin(x, o))) out.push(o);
  }
  return out;
}

/// The address the operator must list for a URL (for messages). Pure.
export function originOf(url: string): string | null {
  const o = parseOrigin(url);
  return o ? originString(o) : null;
}

/// The URL curl may be given for `url`: the granted origin it matches plus
/// the URL's path and query. Throws (before any program runs) when the URL
/// carries credentials or odd characters, or its origin is not granted.
/// Pure (origins injected) — tested.
export function curlTarget(url: string, granted: Origin[]): string {
  const s = String(url ?? "");
  if (/[^\x21-\x7e]/.test(s))
    throw new Error("printer URL contains spaces or non-ASCII characters");
  const m = /^(https?):\/\/([^/?#]*)([^#]*)/i.exec(s);
  const o = parseOrigin(s);
  if (!m || !o)
    throw new Error(`not an http(s) URL with a plain host: ${s.slice(0, 120)}`);
  const rest = m[3];
  if (rest && !rest.startsWith("/") && !rest.startsWith("?"))
    throw new Error("malformed printer URL");
  const hit = granted.find((g) => sameOrigin(g, o));
  if (!hit) {
    throw new Error(
      `${originString(o)} is not one of Print Farm's printer addresses: add it in Settings → Plugins → Print Farm → Printer addresses (curl was not run)`,
    );
  }
  return originString(hit) + (rest || "/");
}
