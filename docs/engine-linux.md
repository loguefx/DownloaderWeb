# Linux engine (Jellyfin integration)

The engine runs on Linux as well as Windows: same code, same HTTP API, same
`engine.json`. This page covers only what is different on Linux. For the API,
the configuration keys, library safety and the plugin, see
[engine-windows.md](engine-windows.md).

It works on a desktop machine and on a **server with no screen**: on a
machine with no desktop the supervisor runs a virtual display (Xvfb) for the
engine's hidden browser windows.

## Requirements

- A Linux machine that stays on (Debian/Ubuntu, Arch/CachyOS, Fedora, ...),
  with Mullvad installed and connected.
- **Node.js 22.12+** (Electron 44's installer needs it) and git. Distro packages
  are often older: Ubuntu 24.04's `nodejs` is 18 and `npm install` then ends
  with no Electron binary. Check with `node -v`; if it is older, install Node 22
  from [nodejs.org](https://nodejs.org/) or [NodeSource](https://github.com/nodesource/distributions).
- **Xvfb** if the machine has no desktop session (servers, the systemd service).
- **ffmpeg** from the distro. The engine uses it when it is installed; the
  bundled one crashes while joining HLS parts on some systems (seen on Ubuntu
  24.04 and CachyOS), and then no download can finish.
- The libraries Electron/Chromium need. A desktop install already has them; on
  a minimal server install them first:

  ```bash
  # Debian / Ubuntu
  sudo apt install git xvfb ffmpeg \
    libnss3 libatk-bridge2.0-0 libgtk-3-0 libgbm1 libasound2 libxss1 libxshmfence1 libdrm2
  # (Ubuntu 24.04+: the sound library is libasound2t64)

  # Arch / CachyOS
  sudo pacman -S --needed nodejs npm git xorg-server-xvfb ffmpeg nss gtk3 alsa-lib mesa   # Arch's nodejs is current

  # Fedora
  sudo dnf install nodejs npm git xorg-x11-server-Xvfb ffmpeg-free nss gtk3 alsa-lib mesa-libgbm   # check node -v is 22+
  ```

- The NAS library folders **mounted** on this machine and writable by the user
  the engine runs as (see below).

## Install

Run `npm install` **on the Linux machine itself**: it downloads the Linux
Electron, ffmpeg and ffprobe. A `node_modules` copied from Windows does not
work.

```bash
git clone https://github.com/loguefx/DownloaderWeb.git
cd DownloaderWeb
git checkout jellyfin
npm install
```

Try it in the foreground first:

```bash
npm run start:engine
```

On a machine with no desktop, run the foreground test under a virtual display:

```bash
xvfb-run -a npm run start:engine
```

You should see `[engine] ready: API listening on port 7878`.

## Where things live

| Windows | Linux |
|---|---|
| `%APPDATA%\webvideodownloader\engine.json` | `~/.config/webvideodownloader/engine.json` (or `$XDG_CONFIG_HOME/webvideodownloader`) |
| `...\engine.log`, `engine-exits.log` | `~/.config/webvideodownloader/engine.log`, `engine-exits.log` |
| `...\staging` | `~/.config/webvideodownloader/staging` (unless `stagingPath` is set) |
| scheduled task (`install-task.ps1`) | systemd service (`install-systemd.sh`) |

The `apiKey` for the plugin is in `engine.json`.

## NAS shares and path mappings

Mount each share at a fixed place, for example with CIFS in `/etc/fstab`:

```fstab
//nas/anime  /mnt/nas/anime  cifs  credentials=/etc/nas-credentials,uid=media,gid=media,iocharset=utf8,_netdev,nofail  0 0
//nas/tv     /mnt/nas/tv     cifs  credentials=/etc/nas-credentials,uid=media,gid=media,iocharset=utf8,_netdev,nofail  0 0
```

- `uid=`/`gid=` must be the user the engine runs as, or it cannot write.
- `_netdev,nofail` let the machine boot when the NAS is off. A share that is
  not mounted has no `.mediadownloader` marker at its mount point, so the
  engine skips it instead of filling the local disk (same as a missing drive
  letter on Windows).

**Path mappings.** If Jellyfin sees the folders under the same paths (Jellyfin
also on Linux, with the shares mounted at the same places), leave
`pathMappings` empty. Otherwise map each Jellyfin path to where this machine
mounts it, in `engine.json` or the plugin's Settings > Path mappings:

```jsonc
"pathMappings": [
  { "jellyfin": "/media/anime", "engine": "/mnt/nas/anime" },   // Jellyfin on another Linux box
  { "jellyfin": "A:\\Anime",    "engine": "/mnt/nas/anime" }    // Jellyfin on Windows
]
```

Then run the plugin's **Verify drives**: it writes and reads back a test file
in every folder and says exactly which one is not mounted or not writable.

## Mullvad

Same rules as on Windows: the engine downloads nothing unless Mullvad is
confirmed up, and falls back to `mullvad status` when the web check is
blocked, so the `mullvad` CLI must be on `PATH` (the Linux app installs it).

```bash
mullvad auto-connect set on
mullvad lockdown-mode set on     # drop all traffic outside the tunnel
mullvad lan set allow            # still reach the NAS and Jellyfin on the LAN
mullvad connect
```

## Firewall

Allow the API port only from the Jellyfin machine (replace the IP):

```bash
# ufw (Ubuntu)
sudo ufw allow from 192.168.1.10 to any port 7878 proto tcp
# firewalld (Fedora)
sudo firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=192.168.1.10 port port=7878 protocol=tcp accept'
sudo firewall-cmd --reload
```

## Running unattended (systemd)

```bash
sudo scripts/service/install-systemd.sh              # runs as the user who ran sudo
sudo scripts/service/install-systemd.sh --git-pull   # also git pull before each start
sudo scripts/service/install-systemd.sh --user media # run as another user
```

This installs and starts `webvideodownloader-engine.service`. It starts at
boot with no sign-in, after the network, the NAS mounts and the Mullvad
daemon. It runs `scripts/engine-supervisor.js`, which:

- starts a virtual display (Xvfb) when there is no `DISPLAY` (set
  `WVD_XVFB=1` to force one, `WVD_XVFB=0` to never start one);
- starts the engine, and starts it again whenever it exits (5 s later, backing
  off to 5 min if it keeps dying at once);
- keeps its output in `engine.log` (4 × 20 MB), and writes when and why it
  stopped to `engine-exits.log`. On Linux "why" is the signal in plain words,
  e.g. `SIGKILL` = usually the kernel's out-of-memory killer.

```bash
systemctl status webvideodownloader-engine
tail -f ~/.config/webvideodownloader/engine.log
tail -n 80 ~/.config/webvideodownloader/engine-exits.log
node scripts/engine-check.js
sudo scripts/service/uninstall-systemd.sh            # remove it
```

Run `engine-check.js` as the same user the service runs as, so it finds the
same `engine.json` and logs.

## Chromium sandbox

The engine browses untrusted streaming sites, so Chromium's sandbox stays on
where it can. It needs unprivileged user namespaces or a setuid-root
`chrome-sandbox`. Where neither is available (Ubuntu 24.04+ restricts user
namespaces with AppArmor, or the engine runs as root), the engine starts with
`--no-sandbox` and says so in its log. To keep the sandbox on, make the helper
setuid (redo this after every `npm install` that updates Electron):

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

## Troubleshooting

| Symptom | First things to check |
|---|---|
| `engine-exits.log` says "no X display" / supervisor log says Xvfb is not installed | install Xvfb (see Requirements) |
| `node_modules/electron/dist` missing after `npm install` (`ERR_REQUIRE_ESM` in the output) | Node is older than 22.12: install Node 22, delete `node_modules`, run `npm install` again |
| Supervisor log: `Xvfb could not start ... /tmp/.X11-unix should be set to 1777` | `sudo chmod 1777 /tmp/.X11-unix` (under WSL, WSLg mounts it read-only: use the systemd service, which has its own `/tmp`) |
| Engine dies at start with `error while loading shared libraries` | install the Electron libraries for your distro (see Requirements) |
| Parts download, then `ffmpeg crashed (SIGSEGV)` (older builds: `ffmpeg exited with code null`) | install the distro's ffmpeg, then `sudo systemctl restart webvideodownloader-engine` |
| `library not reachable - held` | none of the library's folders is mounted / mapped here; run Verify drives. Held jobs retry every 10 min |
| `engine-exits.log` says `SIGKILL` | out of memory: `journalctl -k \| grep -i oom`; add RAM or swap |
| A folder is "not found / not mounted on the engine machine" | the share is not mounted, or mounted with the wrong `uid=` - check `mount \| grep cifs` |
| "a Windows-style Jellyfin path with no path mapping" | Jellyfin reports `A:\...` paths: add a path mapping to the Linux mount point |
| Jobs sit at `queued`, log says "VPN disconnected" | `mullvad status`; the engine is holding until the tunnel is up (correct) |
| Video never starts / black capture, `/dev/shm` warning in the log | `/dev/shm` is too small (containers): give it at least 256 MB |
