// The addresses Print Farm may contact. Peckboard's guard checks every
// brokered `http_request` against the grant: the origins listed in the
// `printer_addresses` setting (`network.origin_list_settings`), the
// `bridge_url` origin and the fixed host `127.0.0.1:7781` (print-bridge's
// default), each only when the operator granted it. `curl` runs as a
// program with `exec-network`, which the guard does not see, so the plugin
// applies the same grant itself before running it: it reads its own
// effective grant from Peckboard (`granted_network`), rebuilds a curl
// target from the granted origin it matched, and refuses any other target
// (`curlTarget`). A printer address still in the setting but unticked in
// the grant is refused too.

import { getSetting, networkGrant } from "./host";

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

/// Print Farm's own effective network grant (`granted_network` reply).
export interface NetGrant {
  /// Granted host patterns (`127.0.0.1:7781`, `*.example.org`, `*`).
  hosts: string[];
  /// Granted origins: the granted origin settings' current values and the
  /// entries of the granted origin list settings.
  origins: Origin[];
  loopback: boolean;
  lan: boolean;
  /// `exec-network` granted.
  exec_network: boolean;
  /// Granted programs that may open connections.
  network_programs: string[];
  /// Every program may.
  all_programs_network: boolean;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

/// Read a `granted_network` reply; anything missing counts as not granted. Pure.
export function parseNetGrant(raw: unknown): NetGrant {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    hosts: strings(r.hosts),
    origins: strings(r.origins)
      .map(parseOrigin)
      .filter((o): o is Origin => o !== null),
    loopback: r.loopback === true,
    lan: r.lan === true,
    exec_network: r.exec_network === true,
    network_programs: strings(r.network_programs),
    all_programs_network: r.all_programs_network === true,
  };
}

/// The grant in force, read from Peckboard. Fails closed: when it cannot
/// be read (a Peckboard without `granted_network`) curl is not run.
export function currentGrant(): NetGrant {
  let raw: unknown;
  try {
    raw = networkGrant();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`cannot read Print Farm's network grant (${msg}); update Peckboard (curl was not run)`);
  }
  return parseNetGrant(raw);
}

/// Whether a granted host pattern (`host[:port]`, `*.suffix[:port]`, `*`,
/// `[v6][:port]`) covers `host` (normalized) on `port`, as Peckboard's
/// guard matches it. Pure.
export function hostPatternMatches(pattern: string, host: string, port: number): boolean {
  const p = String(pattern ?? "").trim();
  if (p === "*") return true;
  let h: string;
  let pp: number | undefined;
  const v6 = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(p);
  if (v6) {
    h = v6[1];
    if (v6[2] !== undefined) pp = Number(v6[2]);
  } else {
    const hp = /^([^:\[\]]+)(?::(\d{1,5}))?$/.exec(p);
    if (!hp) return false;
    h = hp[1];
    if (hp[2] !== undefined) pp = Number(hp[2]);
  }
  if (pp !== undefined && pp !== port) return false;
  h = normalizeHost(h);
  if (h.startsWith("*.")) {
    const s = h.slice(2);
    return host.length > s.length + 1 && host.endsWith(`.${s}`);
  }
  return h === host;
}

/// Address class of an IP-literal host, as Peckboard's guard classes it
/// (`loopback`, `lan`); `null` for a DNS name or a public address. Pure.
export function addressClass(host: string): "loopback" | "lan" | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)) return "lan";
    return null;
  }
  if (!host.includes(":")) return null;
  const h = host.toLowerCase();
  if (h === "::1") return "loopback";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (mapped) return addressClass(mapped[1]);
  if (/^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h)) return "lan";
  return null;
}

/// Whether the grant lets `curl` open network connections.
export function curlHasNetwork(g: NetGrant): boolean {
  return g.exec_network && (g.all_programs_network || g.network_programs.includes("curl"));
}

/// The address the operator must list for a URL (for messages). Pure.
export function originOf(url: string): string | null {
  const o = parseOrigin(url);
  return o ? originString(o) : null;
}

const SETTINGS_HINT = "Settings → Plugins → Print Farm";

/// The URL curl may be given for `url`: the granted origin it matches plus
/// the URL's path and query. Throws (before any program runs) when the URL
/// carries credentials or odd characters, its origin is not in the grant
/// (`grant`: Print Farm's own grant; `listed`: the printer addresses the
/// setting holds, only to say why), its address class is not granted, or
/// curl has no network grant. Pure (grant injected) — tested.
export function curlTarget(url: string, grant: NetGrant, listed: Origin[] = []): string {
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
  const granted = grant.origins.some((g) => sameOrigin(g, o)) || grant.hosts.some((p) => hostPatternMatches(p, o.host, o.port));
  if (!granted) {
    if (listed.some((l) => sameOrigin(l, o))) {
      throw new Error(
        `${originString(o)} is listed in Printer addresses but not in Print Farm's grant (the operator left the printer addresses out at consent): allow them under "Change access…" in ${SETTINGS_HINT} (curl was not run)`,
      );
    }
    throw new Error(
      `${originString(o)} is not one of Print Farm's printer addresses: add it in ${SETTINGS_HINT} → Printer addresses (curl was not run)`,
    );
  }
  const cls = addressClass(o.host);
  if (cls === "loopback" && !grant.loopback)
    throw new Error(`${originString(o)} is a loopback address and Print Farm's grant does not include loopback (curl was not run)`);
  if (cls === "lan" && !grant.lan)
    throw new Error(`${originString(o)} is on the local network and Print Farm's grant does not include LAN access (curl was not run)`);
  if (!curlHasNetwork(grant))
    throw new Error(`Print Farm's grant does not let curl reach the network (program curl or exec-network not granted): allow it under "Change access…" in ${SETTINGS_HINT} (curl was not run)`);
  return originString(o) + (rest || "/");
}
