// A real-ish Peckboard host for tests: installs SDK host functions backed by
// node's fs / child_process and an in-memory store. Programs run for real
// (only names in `programs`, as the manifest's `exec.programs`, else
// refused like a narrower grant); the path functions resolve `~` to `home`
// and refuse anything outside `prefixes` (mode r / rw), as Peckboard's guard
// does. Use it for the code paths that run programs and touch files.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";
import manifest from "../manifest.json";

export interface RealHostOptions {
  /// Plugin settings (`get_plugin_setting`).
  settings?: Record<string, unknown>;
  /// The home directory `~` expands to.
  home: string;
  /// Granted path prefixes (`~` allowed); default: the manifest's.
  prefixes?: Array<{ prefix: string; mode: "read" | "write" | "read-write" }>;
  /// Granted programs; default: the manifest's `exec.programs`.
  programs?: string[];
  /// Extra directories searched for programs before PATH (fakes).
  binDirs?: string[];
  /// cwd for programs (the caller's folder); default: a temp dir under home.
  cwd?: string;
  /// Brokered HTTP handler.
  http?: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => { status: number; headers?: Record<string, string>; body?: string };
  /// Settings the grant does not cover (secret not granted).
  deniedSettings?: string[];
  /// Narrows the `granted_network` reply (default: the manifest's full
  /// network grant with the current setting values), as an operator's
  /// narrower consent would; `null`: the host has no such function.
  grantNetwork?: ((full: Record<string, any>) => Record<string, any>) | null;
}

export interface RealHost {
  store: Map<string, unknown>;
  calls: Array<{ fn: string; input: any }>;
  settings: Record<string, unknown>;
  questions: Array<{ question: string; options: string[]; token: string }>;
  answers: Map<string, { status: string; answer?: string }>;
}

const MAX_READ = 1024 * 1024;

export function installRealHost(o: RealHostOptions): RealHost {
  const state: RealHost = { store: new Map(), calls: [], settings: { ...(o.settings ?? {}) }, questions: [], answers: new Map() };
  const programs = new Set(o.programs ?? ((manifest as any).exec?.programs as string[]) ?? []);
  const expand = (p: string) => (p === "~" ? o.home : p.startsWith("~/") ? path.join(o.home, p.slice(2)) : p);
  const prefixes = (o.prefixes ?? ((manifest as any).paths as Array<{ prefix: string; mode: string }>)).map((g) => ({
    prefix: path.resolve(expand(g.prefix)),
    mode: g.mode,
  }));
  const check = (raw: string, need: "read" | "write"): string => {
    const p = path.resolve(expand(raw));
    const g = prefixes
      .filter((x) => (need === "read" ? x.mode !== "write" : x.mode !== "read"))
      .find((x) => p === x.prefix || p.startsWith(x.prefix + path.sep));
    if (!g) throw `denied: path '${p}' is outside the granted prefixes`;
    if (!fs.existsSync(g.prefix)) throw `granted prefix '${g.prefix}' unavailable: No such file or directory (os error 2)`;
    return p;
  };
  const cwd = o.cwd ?? path.join(o.home, ".cwd");
  fs.mkdirSync(cwd, { recursive: true });
  const key = (c: string, k: string) => `${c}/${k}`;
  const rec = (fn: string, input: string) => {
    const v = JSON.parse(input || "{}");
    state.calls.push({ fn, input: v });
    return v;
  };
  setHostFunctionsForTesting({
    log: () => "{}",
    get_plugin_setting: (i) => {
      const { key: k } = rec("get_plugin_setting", i);
      if (o.deniedSettings?.includes(k)) throw `denied: secret setting '${k}' is not granted`;
      return JSON.stringify({ value: state.settings[k] ?? null });
    },
    store_put: (i) => {
      const v = rec("store_put", i);
      state.store.set(key(v.collection, v.key), JSON.parse(JSON.stringify(v.data)));
      return "{}";
    },
    store_get: (i) => {
      const v = rec("store_get", i);
      return JSON.stringify({ value: state.store.get(key(v.collection, v.key)) ?? null });
    },
    store_delete: (i) => {
      const v = rec("store_delete", i);
      state.store.delete(key(v.collection, v.key));
      return "{}";
    },
    store_put_if_absent: (i) => {
      const v = rec("store_put_if_absent", i);
      const k = key(v.collection, v.key);
      if (state.store.has(k)) return JSON.stringify({ acquired: false });
      state.store.set(k, JSON.parse(JSON.stringify(v.data)));
      return JSON.stringify({ acquired: true });
    },
    store_list: (i) => {
      const v = rec("store_list", i);
      const items = [...state.store.entries()]
        .filter(([k]) => k.startsWith(v.collection + "/"))
        .map(([k, value]) => ({ key: k.slice(v.collection.length + 1), value }));
      return JSON.stringify({ items });
    },
    exec: (i) => {
      const v = rec("exec", i);
      if (!programs.has(v.command)) throw `denied: program '${v.command}' is not granted`;
      let exe = v.command;
      for (const d of o.binDirs ?? []) if (fs.existsSync(path.join(d, v.command))) exe = path.join(d, v.command);
      // In-memory files, as Peckboard's exec writes them: 0600 in a private
      // dir, `{{file:NAME}}` in an argument replaced by the path.
      let filesDir: string | null = null;
      let args: string[] = v.args ?? [];
      if (v.files && typeof v.files === "object") {
        filesDir = fs.mkdtempSync(path.join(cwd, ".files-"));
        for (const [name, text] of Object.entries(v.files as Record<string, string>)) {
          if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) throw `invalid file name '${name}'`;
          fs.writeFileSync(path.join(filesDir, name), String(text), { mode: 0o600 });
        }
        args = args.map((a) =>
          a.replace(/\{\{file:([^}]*)\}\}/g, (_m, n) => {
            if (!(n in v.files)) throw `argument references file '${n}', which the request does not carry`;
            return path.join(filesDir!, n);
          }),
        );
      }
      const r = spawnSync(exe, args, {
        cwd,
        encoding: "utf8",
        timeout: (v.timeout_secs ?? 120) * 1000,
        maxBuffer: 8 << 20,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(cwd, ".home"), LANG: "C.UTF-8" },
      });
      if (filesDir) fs.rmSync(filesDir, { recursive: true, force: true });
      if (r.error && (r.error as any).code === "ENOENT") throw `program '${v.command}' was not found on PATH`;
      const timedOut = !!r.error && (r.error as any).code === "ETIMEDOUT";
      return JSON.stringify({
        exit_code: r.status,
        stdout: (r.stdout ?? "").slice(0, MAX_READ),
        stderr: (r.stderr ?? "").slice(0, MAX_READ),
        stdout_truncated: false,
        stderr_truncated: false,
        timed_out: timedOut,
        sandbox: "test",
      });
    },
    read_path: (i) => {
      const v = rec("read_path", i);
      const p = check(v.path, "read");
      const buf = fs.readFileSync(p);
      const part = buf.subarray(0, MAX_READ);
      const out: any = { path: p, size: buf.length, truncated: buf.length > MAX_READ };
      if (v.encoding === "base64") out.base64 = part.toString("base64");
      else out.content = part.toString("utf8");
      return JSON.stringify(out);
    },
    write_path: (i) => {
      const full = JSON.parse(i);
      state.calls.push({ fn: "write_path", input: { path: full.path, append: full.append, create_dirs: full.create_dirs } });
      const p = check(full.path, "write");
      if (full.create_dirs) fs.mkdirSync(path.dirname(p), { recursive: true });
      const data = full.content_base64 !== undefined ? Buffer.from(full.content_base64, "base64") : Buffer.from(full.content ?? "", "utf8");
      if (full.append) fs.appendFileSync(p, data);
      else fs.writeFileSync(p, data);
      return JSON.stringify({ ok: true, path: p, bytes_written: data.length, appended: !!full.append });
    },
    list_path: (i) => {
      const v = rec("list_path", i);
      const p = check(v.path, "read");
      if (!fs.statSync(p).isDirectory()) throw `'${p}' is not a directory`;
      if (v.recursive) {
        const entries: any[] = [];
        const walk = (d: string) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const f = path.join(d, e.name);
            if (e.isDirectory()) walk(f);
            else if (e.isFile()) entries.push({ name: path.relative(p, f), kind: "file", size: fs.statSync(f).size });
          }
        };
        walk(p);
        return JSON.stringify({ path: p, entries, truncated: false });
      }
      const entries = fs
        .readdirSync(p, { withFileTypes: true })
        .map((e) => ({
          name: e.name,
          kind: e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "dir" : e.isFile() ? "file" : "other",
          size: e.isFile() ? fs.statSync(path.join(p, e.name)).size : 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return JSON.stringify({ path: p, entries, truncated: false });
    },
    http_request: (i) => {
      const v = rec("http_request", i);
      if (!o.http) throw "denied: no http in this test";
      const r = o.http(v);
      return JSON.stringify({ status: r.status, headers: r.headers ?? {}, body: r.body ?? "", truncated: false, final_url: v.url });
    },
    ask_user: (i) => {
      const v = rec("ask_user", i);
      state.questions.push(v);
      return "{}";
    },
    get_answer: (i) => {
      const v = rec("get_answer", i);
      return JSON.stringify(state.answers.get(v.token) ?? { status: "pending" });
    },
    caller_scope: () => JSON.stringify({ folder_id: null, project_id: null, session_id: null, authority: true }),
    // Peckboard answers from the grant and the current setting values (the
    // same values the guard checks `http_request` against).
    granted_network: () => {
      if (o.grantNetwork === null) throw "scope#granted-network is not available on this host";
      const net = (manifest as any).network ?? {};
      const values: unknown[] = [];
      for (const k of net.origin_settings ?? []) values.push(state.settings[k]);
      for (const k of net.origin_list_settings ?? []) {
        const v = state.settings[k];
        if (Array.isArray(v)) values.push(...v.map((e) => (e && typeof e === "object" ? (e as any).value : e)));
      }
      const origins: string[] = [];
      for (const v of values) {
        if (typeof v !== "string") continue;
        const m = /^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?/i.exec(v.trim());
        if (!m) continue;
        const s = `${m[1].toLowerCase()}://${m[2].toLowerCase()}:${m[3] ?? (m[1].toLowerCase() === "https" ? 443 : 80)}`;
        if (!origins.includes(s)) origins.push(s);
      }
      const netPrograms: string[] = (manifest as any).exec?.network_programs ?? [];
      const full = {
        http: true,
        hosts: net.hosts ?? [],
        origins,
        loopback: !!net.loopback,
        lan: !!net.lan,
        exec_network: true,
        network_programs: [...programs].filter((p) => netPrograms.includes(p)),
        all_programs_network: netPrograms.length === 0,
      };
      return JSON.stringify(o.grantNetwork ? o.grantNetwork(full) : full);
    },
  });
  return state;
}
