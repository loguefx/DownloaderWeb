# Windows engine (Jellyfin integration)

This is the **headless engine** half of the Jellyfin integration. It runs on a
dedicated Windows PC (the one sitting behind Mullvad), downloads shows / movies
/ anime, and places the finished files onto the **NAS library folders** — the
same folders Jellyfin scans. The Jellyfin plugin (built later, in C#) talks to
this engine over the HTTP API below.

The full design lives in
[`Jellyfin_Integration/Build plan.md`](../Jellyfin_Integration/Build%20plan.md).
This doc covers running the engine on Windows, wiring up the VPN and the NAS,
and driving it with `curl`. **Running the engine on Linux instead?** See
[engine-linux.md](engine-linux.md) for what differs (paths, NAS mounts, Xvfb,
systemd); everything else on this page applies unchanged.

> **Status:** engine safety (VPN gating + library safety), the HTTP API,
> staging + drive picking, and the duplicate check are implemented. The
> Jellyfin **plugin** now has its skeleton (build order step 6): the Settings +
> Overview pages, the engine proxy, and the Part 4 outbox that delivers jobs
> exactly-once when the engine is offline then back. The plugin
> **multi-targets Jellyfin 10.10 / 10.11 / 12** from one source (see
> [Building the plugin](#building-the-plugin--jellyfin-1010--1011--12)). The
> search/choose-episode pages, quality check, keep-watching, and notifications
> (steps 7–12) are still to come.

## How it fits together

```
Jellyfin server (Linux)                Windows PC (behind Mullvad)
┌────────────────────────┐   HTTP     ┌────────────────────────────┐
│ Jellyfin + plugin      │ ────────▶  │ WebVideoDownloader engine  │
│  (outbox, pages, ...)  │  :7878     │  downloads → verify → stage│
└───────────┬────────────┘            └──────────────┬─────────────┘
            │ scans library folders                   │ places finished .mp4
            ▼                                         ▼
        ┌──────────────────────── NAS ─────────────────────────┐
        │  /anime  /tv  /movies   (SMB/CIFS shares)            │
        └───────────────────────────────────────────────────────┘
```

- The engine never asks a website for anything unless **Mullvad is confirmed up**.
- Finished files are verified, staged locally, then **moved** onto a library drive.
- The engine only ever replaces files *it* placed (a ledger tracks those). Any
  other file in the library — including a low-quality one — is left untouched.

## Requirements

- A **Windows** PC that stays on (the "engine" machine), with Mullvad installed
  and a working tunnel to wherever the sites live.
- The NAS library folders reachable from that PC. **Easiest: map them with the
  *same drive letters* Jellyfin uses** (e.g. Jellyfin's Anime = `A:\Anime`,
  `T:\Anime`, `S:\Anime` → mount those shares as `A:`, `T:`, `S:` on the PC).
  When the letters match, the path strings are identical and you need **zero
  `pathMappings`**. They must be writable and present at the moment a file is
  placed.
- [Node.js](https://nodejs.org/) 22.12+ (Electron 44 needs it; developed on Node 22).
- `npm install` run **on that Windows machine** so the Windows
  `ffmpeg-static` / `ffprobe-static` binaries are pulled.

## Install

```bat
cd C:\apps\webvideodownloader   :: wherever you keep the repo
npm install
```

Run it in the foreground first (a normal terminal) to make sure the VPN check
passes and the API comes up:

```bat
npm run start:engine
```

You should see:

```
[engine] API listening on 0.0.0.0:7878
[engine] ready: API listening on port 7878. The API key is in engine.json under the app data folder (see README).
```

## Configuration — `engine.json`

The engine config is created on first run at:

```
%APPDATA%\webvideodownloader\engine.json
```

```jsonc
{
  "apiKey": "…40 hex chars, generated on first run…",  // required by every /api call
  "port": 7878,
  "bind": "0.0.0.0",
  "stagingPath": "",                    // "" = %APPDATA%\webvideodownloader\staging
  "reserveBytes": 53687091200,          // 50 GB a library drive must keep free
  "fillMode": "order",                  // "order" or "spread"
  "pathMappings": [
    { "jellyfin": "\\\\nas\\anime", "engine": "Z:\\anime" }
  ],
  "jellyfin": { "baseUrl": "http://jellyfin.lan:8096", "apiKey": "" }
}
```

- **`apiKey`** — the Bearer key for the HTTP API. Copy it into the Jellyfin
  plugin later. Keep a backup; losing it means the plugin can't reach the engine.
- **`pathMappings`** — usually **empty** (`[]`). Only set these if the engine
  sees the drives under *different* names than Jellyfin (e.g. Jellyfin reports
  `\\nas\anime` but the PC mounts that share as `Z:\anime`). Each entry
  translates a Jellyfin path prefix to an engine path prefix; the longest
  matching prefix wins. If the PC uses the **same letters** as Jellyfin
  (`A:\Anime`, …), leave this `[]` — the paths already match.
- **`jellyfin`** — `baseUrl` + an API key (Jellyfin → Dashboard → API Keys).
  Used for the **per-folder refresh** (`POST /Library/Media/Updated`) so only the
  folder that just gained a file is rescanned. Leave blank to skip the refresh.
- **`fillMode`** — `"order"` fills the library's folders in the order Jellyfin
  lists them; `"spread"` uses the folder with the most free space.
- **`reserveBytes`** — a folder only "has room" when
  `free ≥ file size + reserve`. This is what pushes a new series onto the next
  drive once the current one is nearly full.

You can also change most of these live over the API (`PUT /api/settings`) and
from the desktop app's settings.

## Mullvad settings (Part 3)

The engine makes **no** outside request unless Mullvad is confirmed up, and it
re-checks continuously. On the engine PC, in the Mullvad app:

1. **Auto-connect on startup** — on.
2. **Lockdown mode** — **ON**. This is the important one: with Lockdown on, any
   traffic not through the tunnel is dropped, so the engine's own fail-closed
   gating and the OS agree. (The web-based VPN check is blocked by Lockdown
   exactly when the CLI fallback runs, so keep the Mullvad **CLI** working — it
   ships with the app and `mullvad status` is used as the fallback.)
3. **Allow local network sharing** — on, so the engine can still reach the NAS
   shares and the Jellyfin server on your LAN even while the tunnel is up.

## Windows Firewall

Allow the API port **only** from the Jellyfin machine (or your LAN):

```bat
:: run as Administrator — replace 192.168.1.10 with the Jellyfin server's IP
netsh advfirewall firewall add rule name="WVD Engine API" dir=in action=allow ^
  protocol=TCP localport=7878 remoteip=192.168.1.10
```

Outbound to the sites is handled by Mullvad; you don't need inbound rules for it.

## NAS library folders + the marker file

Each library folder the engine may place into must carry a small marker file:

```
<library folder>\.mediadownloader
```

The engine **creates it automatically** the first time a job names that folder
(see `ensureMarkers`), and `pickFolder` **skips any folder without it**. This is
what stops a dropped/unmounted NAS share from silently collecting finished files
at its mount point: if `Z:` is gone, `Z:\anime` has no marker and is not chosen.

Make sure the share is mapped and writable before you queue a job. A folder that
is not mounted simply gets skipped and the file retries (see `NO_SPACE` below).

## Verifying the drives (Settings → Verify drives)

The fastest way to be sure the drives really line up before you trust a download
is the plugin's **Verify drives** button on the Settings page. It asks the engine
to check every TV/Movies/Anime library and reports, per folder:

- the **Jellyfin path** and the **engine path** it resolves to,
- whether it's a **mounted** directory, **writable**, and **marker-signed**,
- a real **write + read-back** of a tiny file into that folder — this is the
  proof a finished file will actually land here (it catches a dropped or
  mismatched share that a plain "is it mounted" check would miss),
- free space.

A green **OK** per library means at least one drive is writable and the round-
trip succeeded. A red **NEEDS ATTENTION** row tells you exactly which share is
missing, not a directory, not writable, or failed the write test. Run it right
after you mount the drives on the Windows PC.

Under the hood it is `POST /api/library/verify` (engine) proxied by
`MediaDownloader/Verify` (plugin). The probe file is created and removed in the
same call, so nothing is left behind on the drive.

## Driving it with curl

Every call needs `Authorization: Bearer <apiKey>`. From the Jellyfin machine:

```bash
KEY=<your api key>
BASE=http://192.168.1.20:7878   # the engine PC

# Health: VPN state, queue, staging free space
curl -s -H "Authorization: Bearer $KEY" $BASE/api/health

# Duplicate check for a title across the library + staging + queue
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"series":"Starfall Academy","season":1,"episodes":[1,2,3],"locations":["\\\\nas\\anime"]}' \
  $BASE/api/library/check

# Queue a whole series from a pasted episode URL
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{
    "jobId":"5b0e0000-0000-4000-8000-000000000001",
    "kind":"series",
    "title":"Starfall Academy",
    "sourceUrl":"https://example.com/watch/starfall-academy/ep-1",
    "mode":"dub",
    "minHeight":1080,
    "library":{"id":"a1f","name":"Anime","locations":["\\\\nas\\anime","\\\\nas\\anime2"]},
    "scope":"full",
    "watch":true
  }' \
  $BASE/api/jobs
```

`jobId` is an idempotency key: resending the same `jobId` (e.g. the plugin's
outbox retrying after a lost reply) is **ignored**, so a job is delivered exactly
once. `watch:true` adds the series to the daily watcher so new episodes are pulled
automatically.

More endpoints:

| Method & path | Purpose |
|---|---|
| `GET /api/health` | version, VPN state, queue counts, staging free space |
| `GET /api/title?url=...&library=<json>` | episode list + per-episode status |
| `GET /api/search?q=...` | **stub** — site search adapters land later (step 9) |
| `POST /api/jobs` | queue a movie / series / specific episodes |
| `GET /api/queue` | queue snapshot + counts |
| `POST /api/queue/pause` `/resume` `/stop` | control the queue |
| `DELETE /api/queue/{id}` | remove one item |
| `POST /api/queue/{id}/retry` | re-queue a failed item |
| `GET /api/waiting` · `DELETE /api/waiting/{key}` | "waiting for dub" list |
| `GET /api/schedules` · `POST /api/schedules` · `DELETE /api/schedules/{key}` | keep-watching series |
| `POST /api/schedules/check` | run the scheduled pass now |
| `GET /api/settings` · `PUT /api/settings` | read / change engine config |
| `POST /api/library/check` | engine-side duplicate check |
| `GET /api/events` | **Server-Sent Events** live queue/log/VPN updates |

Watch a job download in real time:

```bash
curl -N -H "Authorization: Bearer $KEY" $BASE/api/events
```

## Running unattended (as a "service")

Electron needs a **desktop session**, so the engine doesn't run as a classic
Windows service (Session 0). The supported setup is a local account with
**auto-logon**, plus a scheduled task that starts the engine at logon and
restarts it if it crashes.

1. Enable auto-logon for a local (non-admin) account that can reach the NAS:
   `Win+R → netplwiz`, untick "Users must enter a user name and password".
2. From an **elevated** PowerShell, in the app folder:

   ```powershell
   .\scripts\service\install-task.ps1
   ```

   This creates the task **WebVideoDownloaderEngine** (trigger: at logon).
   It runs `scripts/engine-supervisor.js` with **no window**; the supervisor
   runs `electron <appdir> --engine`, starts it again whenever it exits (5 s
   later, backing off to 5 min if it keeps dying at once), keeps its output in
   `%APPDATA%\webvideodownloader\engine.log` (4 × 20 MB) and writes **when and
   why it stopped** (exit code in plain words + its last log lines) to
   `engine-exits.log`. Add `-GitPull` to `git pull` before each start.

   **Don't run the engine in Command Prompt for 24/7 use.** Clicking in a
   Command Prompt window starts a text selection that *pauses* the program on
   its next log line: the engine freezes and the plugin shows it **offline**
   while the window is open. Closing the window, signing out or a Windows
   Update restart stops it for good. Close that window before installing the
   task (two engines fight over the port), and set the PC to never sleep.

3. Watch the log, see why it last stopped, and check it from the plugin's side:

   ```powershell
   Get-Content -Tail 20 -Wait "$env:APPDATA\webvideodownloader\engine.log"
   Get-Content -Tail 80 "$env:APPDATA\webvideodownloader\engine-exits.log"
   node scripts\engine-check.js
   ```

4. Remove it later:

   ```powershell
   .\scripts\service\uninstall-task.ps1
   ```

> **NSSM alternative.** If you prefer a real service manager, [NSSM] can wrap the
> same `electron.exe <appdir> --engine` command as a Windows service. Because of
> the desktop-session requirement, the scheduled-task + auto-logon path above is
> the one that's tested; treat NSSM as an option to evaluate, not the default.
>
> [NSSM]: https://nssm.cc/

Log rotation and restart-with-reason are done (the supervisor); a daily
summary line is in the activity log. A dead-man's switch is not implemented.

## Library safety (Part 11) — what the engine will and won't touch

- **Never overwrites a file it didn't place.** A ledger
  (`%APPDATA%\webvideodownloader\library.json`) records every file the engine put
  on disk. Only those may be replaced (e.g. a 720p copy upgraded to 1080p).
- **Old files go to trash, not the recycle bin and not deletion.** A replaced
  file is moved to `.mediadownloader-trash/<date>/` and purged after 30 days.
- **A file that can't be read is treated as present**, so the engine never
  downloads over a file it can't inspect (NAS asleep, network blip).
- **Foreign low-quality files are skipped and reported**, never replaced.
- **Read-only mode** (in `library.json`, shared with the desktop app) holds all
  downloads until you turn it off.
- **`NO_SPACE`** leaves the finished file in staging and re-queues it to be placed
  once a drive has room — it is never dropped.

Run the test suites any time:

```bash
node scripts/test-library.js        # Part 11: library safety (37 checks)
node scripts/test-engine-smoke.js   # Phase 3: config, placer, NO_SPACE, HTTP API (39 checks)
node scripts/test-plugin-outbox.js  # Part 4: plugin outbox <-> REAL engine (exactly-once)
```

### Testing the plugin against the real engine

`scripts/test-plugin-outbox.js` boots the **actual** engine HTTP API under plain
Node, then runs the C# harness
(`Jellyfin.Plugin.MediaDownloader.Tests/`) that drives the plugin's outbox
worker. It verifies the Part 4 guarantee end to end:

| Scenario | Expected |
|---|---|
| engine **offline**, job queued | stays `waiting-to-send` (not lost) |
| engine **online** | delivered, marked `sent` |
| engine **4xx** (bad job) | marked `rejected` with the engine's message, not retried |
| **re-send** an accepted `jobId` | engine ignores the duplicate → queued **exactly once** |

The driver then inspects the engine's own queue to confirm the delivered job
appears exactly once and the rejected job never did.

```bash
node scripts/test-plugin-outbox.js            # net8.0  (Jellyfin 10.10) — default
TFM=net9.0 node scripts/test-plugin-outbox.js # net9.0  (Jellyfin 10.11)
TFM=net10.0 node scripts/test-plugin-outbox.js # net10.0 (Jellyfin 12)
```

It builds and runs the C# harness for that target, so the .NET SDK must
support the TFM (SDK ≥ 10.0.100 covers all three). *Running* a target also
needs that target's runtimes — `Microsoft.NETCore.App` **and**
`Microsoft.AspNetCore.App` for the matching major (the plugin references ASP.NET
Core transitively): 8.x for net8.0, 9.x for net9.0, 10.x for net10.0.
The `dotnet` binary defaults to `~/.dotnet/dotnet`; override with `$DOTNET`.

The smoke test runs under plain Node (it fakes the `electron` module), so it
works on any OS without starting the app.

## Building the plugin — Jellyfin 10.10 / 10.11 / 12

The plugin source in `Jellyfin.Plugin.MediaDownloader/` **multi-targets** the
three current Jellyfin lines from one codebase:

| Target | Jellyfin line | NuGet packages |
|---|---|---|
| `net8.0` | 10.10 (LTS) | `Jellyfin.Controller` / `Jellyfin.Model` `10.10.*` |
| `net9.0` | 10.11 | `Jellyfin.Controller` / `Jellyfin.Model` `10.11.*` |
| `net10.0` | 12 | `Jellyfin.Controller` / `Jellyfin.Model` `12.0.0` |

The references carry `<ExcludeAssets>runtime</ExcludeAssets>` (as the official
plugin template requires): the **server** supplies those assemblies at load
time, and bundling the server's own dlls into the plugin folder is what makes
a plugin show as *NotSupported*. The test harness adds its own direct
references, so `npm run test:plugin` is unaffected.

### Versioning

Following the Jellyfin plugin-catalog convention, each line is versioned
`<targetAbi>.<build>`:

| Line | Build 1 | Build 2 | … |
|---|---|---|---|
| 10.10 | `10.10.0.1` | `10.10.0.2` | … |
| 10.11 | `10.11.0.1` | `10.11.0.2` | … |
| 12 | `12.0.0.1` | `12.0.0.2` | … |

The **assembly version** is stamped to match (so the version the dashboard
shows equals the catalog version), and the bundled `meta.json` carries the
same `version` + `targetAbi`.

### Packaging the installable zips (local)

```bash
export PATH="$HOME/.dotnet:$PATH"   # if dotnet is not on PATH
npm run build:plugin-zips -- 1      # build number (default 1)
# → dist/plugins/MediaDownloader.10.10.0.1.zip
#   dist/plugins/MediaDownloader.10.11.0.1.zip
#   dist/plugins/MediaDownloader.12.0.0.1.zip
```

Each zip has the **root-level layout** the server's catalog installer expects
(files at the zip root, no top folder — same as the official catalog zips):

```
Jellyfin.Plugin.MediaDownloader.dll
meta.json        (name, guid, targetAbi, version, autoUpdate=true)
```

Needs the .NET SDK ≥ 10.0.100 to build all three targets.

### Installing on the Jellyfin server (NAS) — manual

1. Copy the zip for **your server's line** to the NAS (e.g. `scp` it over).
2. Create the plugin folder and extract the zip's **contents** into it:

   ```bash
   # Linux NAS (Debian-style install)
   sudo mkdir -p /var/lib/jellyfin/plugins/MediaDownloader
   sudo unzip MediaDownloader.10.11.0.1.zip -d /var/lib/jellyfin/plugins/MediaDownloader/
   ```

   (Windows server: `%ProgramData%\Jellyfin\Server\plugins\MediaDownloader\`.)
3. Restart Jellyfin. The plugin appears under **Dashboard → Plugins** as
   "Media Downloader" with the version you built (e.g. `10.11.0.1`).
4. Open its settings page and set the **Engine URL**
   (`http://<windows-pc-ip>:7878`) and the engine's `apiKey` (from
   `engine.json`).

Which zip to use:

- Jellyfin **10.10** server → `MediaDownloader.10.10.0.*.zip`
- Jellyfin **10.11** server → `MediaDownloader.10.11.0.*.zip`
- Jellyfin **12** server → `MediaDownloader.12.0.0.*.zip`

A 10.x build will **not** load on a 12 server (and vice versa): the server
marks such assemblies *NotSupported*. Pick by server version, not by
preference.

### Automatic updates — the plugin repository (recommended)

Instead of copying zips by hand, add our repo as a third-party plugin
repository and the server installs/updates the plugin itself.

**Publish a release** (any machine with the .NET SDK + the GitHub token):

```bash
npm run publish:plugin -- 1          # build number 1
# later:
BUILD=2 CHANGELOG="fix outbox retry" npm run publish:plugin
```

This builds all three lines, uploads the zips to the GitHub release
(`v<build>`), (re)writes `plugin-repo/manifest.json`, and commits + pushes it.

**Add the repository in Jellyfin** (once):

- Dashboard → **Plugins** → **Add repository** (third-party)
- Name: `Media Downloader`
- URL: `https://raw.githubusercontent.com/loguefx/DownloaderWeb/jellyfin/plugin-repo/manifest.json`

Then **Media Downloader** shows up in the plugin list for your server's line —
install it from there. After that:

- the server checks for updates automatically (at startup and on its scheduled
  interval) and installs a newer `<line>.<build>` when we publish one — the
  `autoUpdate` flag is on by default after a repo install;
- each server only sees its own line (versions are filtered by `targetAbi`),
  so a 10.11 server never gets the 12 build;
- updating replaces the plugin folder and keeps your settings (the config XML
  survives by design).

### Uninstalling / clean re-test

Uninstall from Dashboard → Plugins → **Uninstall**:

- the plugin's **folder is removed for real** — immediately on Linux,
  on the next server restart on Windows (the running dll is locked until
  restart, so Jellyfin marks it *delete-on-startup* and removes it then);
- the server asks for a restart — do it, that's when the folder goes away on
  Windows;
- **your settings survive** (kept in `config/plugins/<guid>.xml`, standard
  Jellyfin behavior — you don't re-enter the engine URL/key after a
  reinstall). For a fully clean re-test, also delete that file:

  ```bash
  sudo rm /var/lib/jellyfin/plugins/configurations/c86748fd475a4cf0bae083b0c8bc9273.xml
  ```
  (path varies by install; it's under the config dir's `plugins`/`configurations`
  subfolder, named after the plugin GUID).

## Troubleshooting

| Symptom | First things to check |
|---|---|
| Plugin shows **NotSupported** in Dashboard → Plugins | wrong generation's zip for the server (10.x dll on a 12 server or vice versa), or the plugin folder contains Jellyfin's own dlls — reinstall the matching `MediaDownloader.<line>.zip` into a clean `plugins/MediaDownloader/` |
| `401 unauthorized` on every call | `Authorization: Bearer <apiKey>` — key from `engine.json` |
| Jobs sit at `queued`, log says "VPN disconnected" | Mullvad tunnel is down; the engine is holding (correct behavior) |
| `Library is full - add a drive in Jellyfin` | raise `reserveBytes` lower, or add/mount another library folder |
| A folder is skipped | it's missing the `.mediadownloader` marker or not mounted/writable |
| Port already in use | another engine is running, or `port` collides — change `engine.json` |
