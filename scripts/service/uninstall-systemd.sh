#!/usr/bin/env bash
# uninstall-systemd.sh - stop and remove the engine's systemd service.
# Usage: sudo scripts/service/uninstall-systemd.sh
# Your engine.json, logs and library ledger (~/.config/webvideodownloader)
# are left alone.

set -euo pipefail

UNIT_NAME="webvideodownloader-engine"
UNIT_FILE="/etc/systemd/system/${UNIT_NAME}.service"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this with sudo: sudo $0" >&2
  exit 1
fi

systemctl disable --now "$UNIT_NAME" 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl daemon-reload
echo "Removed $UNIT_NAME."
