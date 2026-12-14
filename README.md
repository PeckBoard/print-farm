# Print Farm — Peckboard Plugin

Control a fleet of 3D printers from Peckboard and slice models with the
OrcaSlicer CLI.

- **Printers**: Klipper/Moonraker, OctoPrint, PrusaLink (v1 API), and Bambu Lab
  through the local **print-bridge** sidecar (MQTT/FTPS live there).
- **Slicing**: OrcaSlicer CLI with Orca's own printer / filament / process
  presets (bundled vendor profiles + the user's presets), `inherits` chains
  flattened for the CLI.
- **Agents** can list printers, read status, slice, upload, pause and cancel.
  **Starting** (or resuming) a print moves hardware, so it always needs a
  human (see [Print Confirmation](#print-confirmation)).

A Peckboard **component plugin** (TypeScript on the plugin SDK, QuickJS
backend): `manifest.json` declares what it may do, `peck-plugin-build` turns
`src/index.ts` into `dist/print-farm.wasm`. The page UI (`ui/`, three.js
included) is bundled by `scripts/bundle-page.mjs` into a git-ignored module
spliced into the served HTML.

```bash
npm ci            # also bundles the page (prepare)
npm test          # vitest (drivers vs fake HTTP, resolver, G-code, real programs and files through test/realHost.ts, UI helpers)
npm run build     # dist/print-farm.wasm (needs `peck-plugin` on PATH or PECK_PLUGIN)
npm run typecheck # plugin + ui/
```

**Before first use**: install OrcaSlicer and (for Bambu printers) print-bridge
with **App Manager**, and create the storage directory once:
`mkdir -p ~/.local/share/peckboard-print-farm` (Peckboard lets the plugin write
inside it, not create it). The page says so when something is missing. Then list
every OctoPrint / Moonraker / PrusaLink printer's address (and a camera on
another address) in **Settings → Plugins → Print Farm → Printer addresses**, as
`scheme://host[:port]` (`http://192.168.1.50:7125`): Print Farm may contact
only those and print-bridge. A printer whose address is not listed shows as
offline with the address to add.

## Capabilities

| Capability            | Why                                                                                                                                                                                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http`                | Printer and print-bridge JSON APIs: the origins listed in setting `printer_addresses` (`origin_list_settings`), the origin in setting `bridge_url`, and `127.0.0.1:7781` (print-bridge's default, used while `bridge_url` is unset); `lan` / `loopback` so listed printers on the LAN and the local bridge are reachable. No `*`              |
| `exec`                | Programs by name only: `curl` (binary / multipart / self-signed TLS printer requests), `orca-slicer`, `unzip`, `grep`, `head`, `tail`, `dd`, `rm`, `cp`, `mv` (file work the path functions lack; `unzip` + `dd` also build the geometry-only copy of a project 3MF), `sleep` (PrusaLink start polling). No interpreter                       |
| `exec-network`        | `curl` talks to printers, and only `curl` (`exec.network_programs`): `orca-slicer`, `unzip` and the other programs run with the network closed. The plugin also checks every curl target against its own grant (`granted_network`: the granted printer addresses, `bridge_url` and hosts) first and refuses any other (curl is never started) |
| `exec-real-home`      | App Manager's `orca-slicer` wrapper (older installs) runs `$HOME/.local/share/orca-slicer/AppRun`; with this `HOME` is the real home, while programs still read only the granted paths                                                                                                                                                        |
| `paths`               | Storage `~/.local/share/peckboard-print-farm` (read-write), `~/.config/print-bridge` (token, read), OrcaSlicer's profile and user-preset directories                                                                                                                                                                                          |
| `store`               | Printer registry, file + job metadata, profile index cache, leases                                                                                                                                                                                                                                                                            |
| `settings`, `secrets` | The settings below; `bridge_token` is secret                                                                                                                                                                                                                                                                                                  |
| `questions`           | Human confirmation before an agent-requested print starts                                                                                                                                                                                                                                                                                     |
| `user-authority`      | The authenticated page API                                                                                                                                                                                                                                                                                                                    |

Hook `schedule.fire` (schedule `slice-jobs`, every 5 s) runs queued slices.

## Settings

| Key                 | Default                               | Notes                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bridge_url`        | `http://127.0.0.1:7781`               | print-bridge sidecar; written only by an admin in Settings                                                                                                                                                               |
| `printer_addresses` | empty                                 | list of `scheme://host[:port]`: the only printer / camera addresses Print Farm may contact (brokered HTTP and curl); written only by an admin in Settings                                                                |
| `bridge_token`      | `~/.config/print-bridge/token`        | secret; sent as `Authorization: Bearer`. Empty (or not granted) = read `~/.config/print-bridge/token` (written by print-bridge's install; a custom `XDG_CONFIG_HOME` needs this setting); never logged or sent to the UI |
| `orca_path`         | `orca-slicer`                         | must stay `orca-slicer`: the plugin runs programs only by granted name from Peckboard's PATH                                                                                                                             |
| `orca_profiles_dir` | auto-detect                           | `:`-separated vendor roots (`<root>/<Vendor>/{machine,filament,process}`); only directories inside the granted paths are read                                                                                            |
| `orca_headless`     | `auto`                                | kept for compatibility: OrcaSlicer slices without a display; xvfb-run cannot run in Peckboard's sandbox, so `always` fails a slice with that reason                                                                      |
| `storage_dir`       | `~/.local/share/peckboard-print-farm` | see [Storage](#storage)                                                                                                                                                                                                  |

## Storage

Uploaded models, sliced G-code, snapshots and slice-job dirs live **on disk**,
not in the store (documents are capped at 256 KiB; models and G-code are MBs,
and printer uploads stream with curl straight from disk). The directory is the
plugin's granted path `~/.local/share/peckboard-print-farm` (`files/`,
`jobs/<id>/`, `snapshots/`, `captures/`, `tmp/`): chunks are written with
`write-path`, small files read with `read-path`, larger ranges cut with `dd`.
It must exist (create it once); a `storage_dir` override must lie inside a
granted path.

## UI API

All routes are authenticated (`/api/plugin-ui/print-farm/...`, JSON in/out).
Errors: `{error}` with status 400 (bad input / upstream failure) or 404.
Printers are always **redacted** (secrets → `has_*` flags).

Binary data travels as **base64 inside JSON** both ways: core's plugin HTTP
bridge only carries string bodies (requests are decoded lossy-UTF-8) and axum
caps request bodies at 2 MiB. So uploads are **chunked (≤1 MiB base64 per
request)** and file reads are **ranged (≤768 KiB per request)**.

### Types

```ts
type Status = {
  state: "idle" | "printing" | "paused" | "finished" | "error" | "offline";
  progress: number; // 0..1
  file: string | null;
  elapsed_s: number | null;
  eta_s: number | null;
  layer: number | null;
  total_layers: number | null;
  temps: {
    nozzle?: { actual: number; target: number };
    bed?: { actual: number; target: number };
    chamber?: { actual: number; target: number | null };
  };
  message: string | null;
};
type Printer = {
  id;
  name;
  type: "moonraker" | "octoprint" | "prusalink" | "bambu";
  host;
  port?;
  username?;
  has_api_key: boolean;
  has_password: boolean;
  tls_insecure: boolean;
  storage?;
  bambu?: { serial; model?; has_access_code: boolean };
  orca_printer_profile?;
  orca_filament_profile?;
  orca_process_profile?;
};
type File = {
  id;
  name;
  kind: "model" | "gcode" | "gcode.3mf" | "bgcode" | "image" | "other";
  size: number;
  complete: boolean;
  source: "upload" | "slice" | "project" | "snapshot";
  slice_job?;
  estimate?: Estimate;
  path; // path is server-side, informational
};
type Estimate = {
  print_time_s;
  filament_mm;
  filament_g;
  filament_cm3;
  filament_cost;
  layers;
}; // each number | null
type SliceJob = {
  id;
  status: "running" | "succeeded" | "failed";
  model_file_id;
  printer_id?;
  profiles: { printer; filament; process; vendor? };
  target: "gcode" | "gcode.3mf";
  result_file_id?;
  estimate?;
  error?;
  log_tail?;
  pid;
  dir;
  command: string[];
};
type Print = {
  id;
  printer_id;
  file_id;
  remote_name;
  requested_by: "ui" | "agent";
  options?;
  error?;
  status:
    | "uploaded"
    | "awaiting_confirmation"
    | "started"
    | "declined"
    | "failed";
};
```

### Routes

| Method + path                   | Request                                                                                                                                                                     | Response                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET printers`                  | —                                                                                                                                                                           | `{printers: Printer[]}`                                                                                                                                                                                                                                                                                                                                                     |
| `POST printers`                 | `{name?, type, host, port?, api_key?, username?, password?, tls_insecure?, storage?, bambu?: {serial, access_code, model?}, orca_*_profile?}`                               | `{printer, warning: string\|null}` (warning = bridge registration failed)                                                                                                                                                                                                                                                                                                   |
| `PUT printers/:id`              | same fields, partial. Secrets: omitted or `""` keeps, `null` clears                                                                                                         | `{printer, warning}`                                                                                                                                                                                                                                                                                                                                                        |
| `DELETE printers/:id`           | —                                                                                                                                                                           | `{removed}`                                                                                                                                                                                                                                                                                                                                                                 |
| `POST printers/:id/test`        | —                                                                                                                                                                           | `{ok, detail}`                                                                                                                                                                                                                                                                                                                                                              |
| `GET status`                    | —                                                                                                                                                                           | `{printers: [{id, name, type, status: Status}]}`                                                                                                                                                                                                                                                                                                                            |
| `GET printers/:id/status`       | —                                                                                                                                                                           | `{id, status: Status}`                                                                                                                                                                                                                                                                                                                                                      |
| `POST printers/:id/control`     | `{action: "pause" \| "resume" \| "cancel"}`                                                                                                                                 | `{ok, action}`                                                                                                                                                                                                                                                                                                                                                              |
| `GET printers/:id/snapshot`     | —                                                                                                                                                                           | `{content_type, data_base64}`; 404 `{error:"no camera"}`                                                                                                                                                                                                                                                                                                                    |
| `GET profiles`                  | no params                                                                                                                                                                   | `{roots: [{kind, path}], vendors: string[]}` (`"User"` first when user presets exist)                                                                                                                                                                                                                                                                                       |
| `GET profiles?kind=&vendor=`    | `kind` = printer\|filament\|process, `all=1` to include base (non-instantiable) presets, `refresh=1` to rescan                                                              | `{kind, vendor, profiles: [{name, vendor, inherits, instantiable, source}]}`                                                                                                                                                                                                                                                                                                |
| `GET files`                     | —                                                                                                                                                                           | `{files: File[]}` (newest first)                                                                                                                                                                                                                                                                                                                                            |
| `POST uploads`                  | `{name, data_base64?, done?}` — first chunk optional                                                                                                                        | `{file}`                                                                                                                                                                                                                                                                                                                                                                    |
| `POST uploads/:id/chunk`        | `{offset, data_base64, done?}` — `offset` must equal current `size` (else 400 `offset mismatch: expected N`)                                                                | `{file}`                                                                                                                                                                                                                                                                                                                                                                    |
| `GET files/:id?offset=&length=` | ranged read, `length` ≤ 786432                                                                                                                                              | `{file, offset, length, size, eof, data_base64}`                                                                                                                                                                                                                                                                                                                            |
| `DELETE files/:id`              | —                                                                                                                                                                           | `{removed}`                                                                                                                                                                                                                                                                                                                                                                 |
| `POST slice`                    | `{file_id, printer_id?, printer_profile?, filament_profile?, process_profile?, vendor?, target?, arrange?, orient?}` — missing profiles fall back to the printer's defaults | `{job: SliceJob}`                                                                                                                                                                                                                                                                                                                                                           |
| `GET slice`                     | —                                                                                                                                                                           | `{jobs: SliceJob[]}`                                                                                                                                                                                                                                                                                                                                                        |
| `GET slice/:job`                | polls the job (registers the result file when it finishes)                                                                                                                  | `{job: SliceJob}`                                                                                                                                                                                                                                                                                                                                                           |
| `POST print`                    | `{printer_id, file_id, start: boolean, options?: {plate?, use_ams?, bed_leveling?}}` — uploads, and starts when `start` (a UI click is the human confirmation)              | `{print: Print}`                                                                                                                                                                                                                                                                                                                                                            |
| `GET prints`                    | —                                                                                                                                                                           | `{prints: Print[]}`                                                                                                                                                                                                                                                                                                                                                         |
| `POST prints/:id/start`         | start a queued / agent-requested print                                                                                                                                      | `{print: Print}`                                                                                                                                                                                                                                                                                                                                                            |
| `POST prints/:id/dismiss`       | drop a queued print without starting it (file stays on the printer)                                                                                                         | `{print: Print}` (status `declined`)                                                                                                                                                                                                                                                                                                                                        |
| `GET diagnostics` (`?bridge=1`) | —                                                                                                                                                                           | `{orca: {orca_path, orca_found, orca_resolved, orca_via: "path"\|null, orca_error, display: false, xvfb_run: null, headless_mode, curl_found}, bridge_url, bridge: {reachable, version?, token_source: "setting"\|"file"\|"none", error?} \| null, profile_roots}` — `bridge` probes `GET {bridge_url}/health` only when a Bambu printer exists or `?bridge=1`, else `null` |

Upload flow: `POST uploads {name, data_base64: <first ≤1 MiB>}` → `file.id`,
then `POST uploads/:id/chunk {offset: file.size, data_base64}` repeatedly, the
last with `done: true`. Retry a failed chunk with the `size` the error reports.

## Page

`GET /plugin-api/v1/print-farm` (sidebar "Print Farm") — `ui/main.ts`:

- **Farm**: printer cards (state pill, progress, layer, elapsed / remaining,
  temps, camera snapshot every ~5s while on screen, Pause / Resume / Cancel
  with a confirm) and the prints waiting for a human Start (confirm dialog).
  Status polls every ~2s, only while the page is visible.
- **Slice**: chunked drag-drop upload, the file list, a three.js preview
  (STL / 3MF models; G-code and `.gcode.3mf` by layer, extrusion vs travel),
  the slice form (printer + Orca vendor / printer / filament / process
  comboboxes), job progress + estimate, and send (upload only, or upload &
  start after a confirm). 3MF goes through `ui/threemf.ts`, which follows
  3MF Production `p:path` components (Bambu Studio / OrcaSlicer projects keep
  meshes in `3D/Objects/*.model`), applies component + build-item transforms
  and units, and reads plates from `Metadata/model_settings.config` (a plate
  picker for multi-plate projects; `Metadata/plate_1.png` shows while the
  meshes build). With a single printer (or a single one with defaults) the
  slice form preselects it and its profiles. Slicer setup states (installing,
  failed + Retry) live only in the page-wide setup banner.
- **Printers**: add / edit / remove / test connection ("Connecting… (up to
  40 s)"), per-type fields, saved-secret state, default Orca profiles. Bambu
  rows show the print-bridge status and any serial Print Farm corrected.

### Setup

Print Farm no longer installs anything itself (since 1.0: programs a
component plugin runs end with their call, cannot create the directories they
would install into, and a systemd service written by a plugin would run
outside Peckboard's sandbox). Page load (`GET setup`) and the tools check
what's missing and say what to do; **Retry** probes again.

- **OrcaSlicer** — install it with App Manager (app `orca-slicer`: the
  AppImage extracted into `~/.local/share/orca-slicer` behind a
  `~/.local/bin/orca-slicer` wrapper). `~/.local/bin` must be on Peckboard's
  PATH: the plugin runs `orca-slicer` only by name.
- **print-bridge** — when a Bambu printer exists and the bridge on the default
  `127.0.0.1:7781` is missing, unreachable, or older than 0.1.7: install or
  update it with App Manager (app `print-bridge`).
- **Storage** — `~/.local/share/peckboard-print-farm` must exist.
  new one in `~/.config/print-bridge/token`), the systemd user unit written if
  missing, then `systemctl --user daemon-reload / enable / restart` and a
  best-effort `loginctl enable-linger`. Without a systemd user manager the
  banner says how to run it by hand.
- **Default profiles** — a printer saved (or listed) without defaults gets
  them: Bambu models (or the serial's model prefix) map to
  `Bambu Lab <model> 0.4 nozzle`; other printers match their name against the
  vendors' 0.4 nozzle machine presets. Process and filament come from that
  preset's `default_print_profile` / `default_filament_profile`.
- **Serials** — when print-bridge (>= 0.1.3) reports a `detected_serial` from
  the printer's certificate that differs from the stored one, Print Farm
  switches to it and the row says "corrected from …".

The printer must still be in LAN Only Mode (plus Developer Mode on recent
firmware). Print Farm reads the bridge token file when `bridge_token` is
empty (re-read every ~30s).
Manual check against a fake printer: `node test/fixtures/fake-moonraker.js
Manual check against a fake printer: `node test/fixtures/fake-moonraker.js
<port>`(serves a mid-print Moonraker + a JPEG webcam),`node
test/fixtures/make-samples.js <dir>`(sample STL + G-code), then`node test/e2e/page-shots.mjs <base> <user> <pass> <out> <stl> <gcode>`against a scratch Peckboard with the plugin installed and granted and the
printer added — it drives the flows and writes light / dark / phone
screenshots. Peckboard's plugin smoke scenario`scripts/plugin-smoke/print-farm.json`covers every capability against a fake
bridge, a fake Moonraker and a fake`orca-slicer`.

## MCP Tools

`printer_list`, `printer_status {printer?}`, `profile_list {kind?, vendor?, query?}`,
`slice_model {path | file_id, printer?, printer_profile?, filament_profile?, process_profile?, vendor?, bed_type?, brim_width?, bed_temp?, overrides?, arrange?, orient?}`
→ job, `slice_status {job_id}` (with `effective`: plate, bed/nozzle temps and
presets read back from the produced G-code), `print_upload {printer, file_id}`,
`print_start` (two-phase, below), `print_control {printer, action: pause|cancel}`
(resume is UI-only), `print_snapshot {printer, include_data?}` (saves a file;
base64 text only on request).

Settings and presets (contract: `FARM_SETTINGS_API.md`): `farm_settings_get`,
`farm_settings_set {settings}`, `printer_settings_set {printer, settings}`,
`profile_get {kind, name}`, `profile_save {kind, name, inherits?, own?, new_name?}`
and `profile_delete {kind, name}` (User presets only, written to Orca's
`user/<id>/{machine,filament,process}` dir so the Orca GUI sees them too). Every
slice value resolves call argument → printer → farm → preset; the plate type
always reaches Orca as `curr_bed_type` (in the process JSON — the 2.x CLI
rejects it as a command-line option), so the filament's bed temperature for
that plate applies. PrusaLink has no temperature API, so
`printer_set_temperature` is unavailable there (capability false, with the
reason).

Camera images reach the agent as real MCP image blocks (the tool returns
`_image_base64` / `_image_mime`, which core turns into `{type: "image"}`), so a
vision model sees the picture: `print_snapshot`, `camera_capture {printer}`
(keeps it in the capture gallery), `capture_list {printer?}`, and
`capture_view {capture_id | file_id | printer}` (a kept capture — including
ones the user took on the page — an image file, or a printer's newest
capture; up to 4 MiB).

## Print Confirmation

`print_start {printer, file_id}` uploads the file, queues the print as
`awaiting_confirmation`, and asks the user **in the agent's chat** via core's
`peckboard_ask_user` (options "Start print" / "Don't start"). The agent then
calls `print_start {print_id, confirmation_token}`; the plugin reads the answer
with `peckboard_get_answer`, which core resolves from the session's event log —
the agent cannot forge it. Only an un-rejected "Start print" starts the
print; anything else marks it `declined`. If the user can't be asked (no live
session), the print stays queued and the user presses Start on the page
(`POST prints/:id/start`). UI-initiated prints (`POST print {start:true}`) start
directly: the click is the confirmation.

## AMS Spools (Bambu)

print-bridge >= 0.1.6 reports the loaded spools in its status (`ams.trays[]`
with `slot = unit*4 + tray`, plus the `external` spool). The filaments a
.gcode.3mf uses come from its `Metadata/slice_info.config` (recorded at slice
time, else read from the file; fallback: the slice's filament preset). Each
filament is auto-matched (`src/ams.ts`): an AMS tray of the same type (nearest
colour), else the external spool of that type, else the nearest type with a
warning. The result becomes `use_ams` + `ams_mapping` (index = filament id - 1,
-1 = unused, 254 = external in a mixed print). The send panel shows one
spool picker per filament (preselected, mismatch warnings) and sends
`spools: ["ams:<slot>" | "external"]` with `POST print`; `GET
printers/:id/spools/:file?plate=` serves the picker. `print_start` takes the
same optional `spools` (default auto) and names the spools in its
confirmation question.

## Drivers

| Type        | Status                                                                                 | Upload                                                | Start / control                                                                                        | Snapshot                                                               |
| ----------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `moonraker` | `/printer/objects/query?print_stats&virtual_sdcard&display_status&extruder&heater_bed` | `POST /server/files/upload` multipart (`root=gcodes`) | `/printer/print/start?filename=`, `pause`, `resume`, `cancel`                                          | first enabled cam in `/server/webcams/list`                            |
| `octoprint` | `/api/job` + `/api/printer` (409 → offline)                                            | `POST /api/files/local` multipart                     | `POST /api/files/local/{name}` `{command:select, print:true}`; `POST /api/job`                         | `/api/settings` snapshot url (loopback host re-pointed at the printer) |
| `prusalink` | `/api/v1/status` (+ `/api/v1/job`)                                                     | `PUT /api/v1/files/{storage}/{name}` raw              | `POST /api/v1/files/{storage}/{name}`; `PUT /api/v1/job/{id}/pause\|resume`; `DELETE /api/v1/job/{id}` | `/api/v1/cameras/snap`                                                 |
| `bambu`     | print-bridge `GET /printers/{id}/status`                                               | `POST /printers/{id}/upload?name=` raw                | `/start {file, plate, use_ams, bed_leveling}`, `/pause`, `/resume`, `/stop`                            | `/printers/{id}/snapshot`                                              |

Auth: Moonraker/OctoPrint `X-Api-Key`; PrusaLink HTTP Digest (`username`
default `maker` + `password`) or `X-Api-Key`; Bambu printers are registered
with the bridge (`PUT /printers/{id}`) on save and re-registered if the bridge
answers 404. File kinds are checked per type (Bambu takes `.gcode.3mf`,
PrusaLink `.gcode`/`.bgcode`, the others `.gcode`).

## OrcaSlicer

Command line (one queued job per slice; the schedule `slice-jobs` runs the
oldest queued job every 5 s, one at a time, inside one plugin call: the CLI
gets up to 560 s of the 600 s call budget):

```
orca-slicer --arrange 1 [--orient 1] --slice 0 \
  --load-settings "<job>/printer.json;<job>/process.json" \
  --load-filaments "<job>/filament.json" \
  --outputdir <job>/out [--export-3mf result.gcode.3mf] <model>
```

- Plain targets produce `<out>/plate_1.gcode`; Bambu targets (printer type
  `bambu`, vendor `BBL`, or `printer_model` "Bambu Lab …") produce
  `<out>/result.gcode.3mf`. `result.json` (Linux) supplies error text.
- Finding the binary: `orca-slicer` on Peckboard's PATH, checked with
  `orca-slicer --help` (`GET diagnostics` reports it). No flatpak launch, no
  absolute paths: the plugin runs programs only by their granted name.
- The three JSONs are the selected presets **flattened** along `inherits`
  (looked up by name in the chosen vendor, then the user presets, then
  `OrcaFilamentLibrary` for filaments, then a name search over every root).
- Estimates come from the G-code comments (`total estimated time`, `estimated
printing time (normal mode)`, `filament used [mm]/[g]/[cm3]`, `total layers
count`), read with `head` / `tail`; the effective settings with `grep`; for
  `.gcode.3mf` the embedded `Metadata/plate_1.gcode` is extracted with `unzip`.
- Profile roots auto-detected among fixed install / flatpak paths,
  `~/.config/OrcaSlicer/system` (written on first GUI run), and user presets
  under `~/.config/OrcaSlicer/user/<id>/` (only directories inside the granted
  paths).
- Headless hosts: the CLI slices without a display; xvfb-run cannot run in
  Peckboard's sandbox (no writable `/tmp`).

## Printer Controls

Beyond start/pause/stop, each printer exposes what its driver supports
(`GET printers/:id/capabilities`): heater targets, fans, chamber light,
speed (Bambu levels 1-4 or Klipper/OctoPrint percent), homing/jogging,
extrude/retract, AMS load/unload, raw G-code, the printer's own storage,
camera captures, and active errors. Full shapes: `CONTROL_CONTRACT.md`.

- Motion, extrusion, load/unload and G-code are refused while printing or
  paused, and extrusion with the nozzle under 170 °C.
- Agents: `printer_set_temperature` / `_fan` / `_light` / `_speed` run
  directly; `printer_move`, `printer_extrude`, `printer_gcode`,
  `printer_file_delete` and `file_delete` ask the user first (the same
  two-phase flow as `print_start`, answer "Yes, do it").
- Bambu needs print-bridge >= 0.1.7, which waits for the printer's reply.
  Firmware with Authorization Control refuses unsigned LAN commands until
  the printer is in **LAN Only Mode with Developer Mode** — the refusal now
  shows as an error with that fix instead of a silent success.

## Known Limits and Caveats

- **curl targets and credentials**: curl-path requests (multipart/file
  uploads, binary snapshots, self-signed TLS) go only to an origin in Print
  Farm's own grant, read from Peckboard (`granted_network`) before every curl
  run: the granted printer addresses, the granted `bridge_url` and the
  granted host `127.0.0.1:7781` (the URL is rebuilt from the origin it
  matched). A printer address still listed in the setting but left out of the
  grant at consent is refused ("listed in Printer addresses but not in Print
  Farm's grant"), as are loopback / LAN IP addresses when the grant leaves
  those out, and every request when curl has no network grant; a Peckboard
  that cannot report the grant runs no curl. A host name is classed
  (loopback / LAN) only by Peckboard's resolver for brokered HTTP; curl
  resolves it itself. The API key / bearer token / Digest password and any
  text body travel in an in-memory config file (`curl -K`, mode 0600 in the
  call's private temp dir), never in argv.
- No wall clock in the wasm runtime → records carry sequence ids, not
  timestamps.
- Large files cost several exec round-trips (≤96 KiB base64 per argv piece,
  ≤1 MiB per UI chunk).
