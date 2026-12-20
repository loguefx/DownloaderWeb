#!/usr/bin/env bash
# install-systemd.sh - run the WebVideoDownloader engine as a systemd service
# on Linux (the counterpart of install-task.ps1 on Windows).
#
# Usage (from the repo, with sudo):
#   sudo scripts/service/install-systemd.sh              # runs as the user who ran sudo
#   sudo scripts/service/install-systemd.sh --git-pull   # also git pull before each engine start
#   sudo scripts/service/install-systemd.sh --user media # run the engine as another user
#
# What it does:
#   - checks node, the Electron binary (npm install was run here) and Xvfb
#   - writes /etc/systemd/system/webvideodownloader-engine.service:
#       starts at boot (no sign-in needed), after the network, remote
#       filesystems (NAS mounts) and the Mullvad daemon
#       runs: node scripts/engine-supervisor.js, as that user
#   - enables and starts it
#
# The supervisor restarts the engine whenever it exits, runs a virtual display
# (Xvfb) when there is no desktop, keeps the engine's output in
# ~/.config/webvideodownloader/engine.log (4 x 20 MB) and writes why it ever
# stopped to engine-exits.log. systemd restarts the supervisor itself.
#
# Remove it with: sudo scripts/service/uninstall-systemd.sh

set -euo pipefail

UNIT_NAME="webvideodownloader-engine"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN_USER="${SUDO_USER:-}"
GIT_PULL=""

while [ $# -gt 0 ]; do
  case "$1" in
    --git-pull) GIT_PULL=" --git-pull" ;;
    --user) RUN_USER="${2:-}"; shift ;;
    --app-dir) APP_DIR="$(cd "${2:-}" && pwd)"; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo: sudo $0 $*" >&2
  exit 1
fi
if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
  echo "Pick a normal user to run the engine as: sudo $0 --user <name>" >&2
  echo "(Chromium's sandbox does not run as root, and the engine does not need root.)" >&2
  exit 1
fi
if ! id "$RUN_USER" >/dev/null 2>&1; then
  echo "No such user: $RUN_USER" >&2
  exit 1
fi
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"

# --- node: as that user would find it (nvm / fnm installs live in $HOME) ----
NODE_BIN="$(sudo -u "$RUN_USER" -H bash -lc 'command -v node' 2>/dev/null || true)"
[ -n "$NODE_BIN" ] || NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "node was not found. Install Node.js 22.12+ (nodejs.org or NodeSource; Arch: sudo pacman -S nodejs npm)." >&2
  exit 1
fi
NODE_BIN="$(readlink -f "$NODE_BIN")"
if ! "$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)'; then
  echo "$NODE_BIN is Node $("$NODE_BIN" -v); Electron needs 22.12+. Install Node 22 (nodejs.org or NodeSource), then rerun npm install." >&2
  exit 1
fi

# --- Electron (npm install must have been run on THIS machine) --------------
ELECTRON_BIN="$(sudo -u "$RUN_USER" -H "$NODE_BIN" -e "try{const p=require('$APP_DIR/node_modules/electron');if(typeof p==='string')console.log(p)}catch(e){}" 2>/dev/null || true)"
if [ -z "$ELECTRON_BIN" ] || [ ! -x "$ELECTRON_BIN" ]; then
  echo "Electron is not installed in $APP_DIR." >&2
  echo "Run 'npm install' there as $RUN_USER first (on this Linux machine - a node_modules copied from Windows will not work)." >&2
  exit 1
fi

# --- warnings that do not stop the install ----------------------------------
if ! command -v Xvfb >/dev/null 2>&1; then
  echo "WARNING: Xvfb is not installed. A service has no desktop, so the engine needs it:" >&2
  echo "  Debian/Ubuntu: sudo apt install xvfb" >&2
  echo "  Arch/CachyOS:  sudo pacman -S xorg-server-xvfb" >&2
  echo "  Fedora:        sudo dnf install xorg-x11-server-Xvfb" >&2
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "WARNING: ffmpeg is not installed. The bundled one crashes on some systems (Ubuntu 24.04, CachyOS), and then no download can finish:" >&2
  echo "  Debian/Ubuntu: sudo apt install ffmpeg" >&2
  echo "  Arch/CachyOS:  sudo pacman -S ffmpeg" >&2
  echo "  Fedora:        sudo dnf install ffmpeg-free" >&2
fi
if ! command -v mullvad >/dev/null 2>&1; then
  echo "WARNING: the mullvad CLI is not on PATH. The engine refuses to download until it can confirm the VPN is up." >&2
fi

UNIT_FILE="/etc/systemd/system/${UNIT_NAME}.service"
AFTER="network-online.target remote-fs.target"
if systemctl cat mullvad-daemon.service >/dev/null 2>&1; then
  AFTER="$AFTER mullvad-daemon.service"
fi

cat >"$UNIT_FILE" <<EOF
[Unit]
Description=WebVideoDownloader engine (Jellyfin Media Downloader)
Documentation=file://${APP_DIR}/docs/engine-linux.md
Wants=network-online.target
After=${AFTER}

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${APP_DIR}
Environment=HOME=${RUN_HOME}
Environment=PATH=$(dirname "$NODE_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=${NODE_BIN} ${APP_DIR}/scripts/engine-supervisor.js${GIT_PULL}
# The supervisor stops the engine itself on SIGTERM; anything left after
# 30 s (Chromium helpers, Xvfb) is killed.
KillMode=mixed
TimeoutStopSec=30
# Its own /tmp: the virtual display's socket dir (/tmp/.X11-unix) is then
# always writable, even where a desktop or WSLg has mounted over the real one.
PrivateTmp=yes
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "$UNIT_NAME"

echo
echo "Installed and started: $UNIT_NAME (runs as $RUN_USER)."
echo "  status : systemctl status $UNIT_NAME"
echo "  log    : tail -f ${RUN_HOME}/.config/webvideodownloader/engine.log"
echo "  exits  : tail -n 80 ${RUN_HOME}/.config/webvideodownloader/engine-exits.log"
echo "  check  : node ${APP_DIR}/scripts/engine-check.js"
echo "  remove : sudo ${APP_DIR}/scripts/service/uninstall-systemd.sh"
