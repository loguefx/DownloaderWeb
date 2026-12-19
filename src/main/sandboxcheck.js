'use strict';

// Can Chromium's sandbox run on this Linux machine? Returns null when it can,
// or a plain-words reason when it cannot. Plain Node (no electron require), so
// both main.js and scripts/engine-supervisor.js use it: the supervisor has to
// know BEFORE it starts Electron, because --no-sandbox only works on the
// command line (Chromium's zygote is forked before main.js runs).
//
// The sandbox needs unprivileged user namespaces or a setuid-root
// chrome-sandbox helper next to the Electron binary.

const fs = require('fs');
const path = require('path');

function linuxSandboxBlocker(electronBinary) {
  if (process.platform !== 'linux') return null;
  if (process.env.WVD_NO_SANDBOX === '1') return 'WVD_NO_SANDBOX=1 is set';
  if (typeof process.getuid === 'function' && process.getuid() === 0) return 'running as root';
  const read = (p) => {
    try {
      return fs.readFileSync(p, 'utf8').trim();
    } catch (e) {
      return null;
    }
  };
  let suidHelper = false;
  try {
    const st = fs.statSync(path.join(path.dirname(electronBinary), 'chrome-sandbox'));
    suidHelper = st.uid === 0 && (st.mode & 0o4000) !== 0;
  } catch (e) {
    suidHelper = false;
  }
  if (suidHelper) return null;
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0') return 'unprivileged user namespaces are disabled';
  if (read('/proc/sys/user/max_user_namespaces') === '0') return 'user namespaces are disabled';
  if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1') {
    return 'AppArmor restricts unprivileged user namespaces (Ubuntu 24.04+)';
  }
  return null;
}

module.exports = { linuxSandboxBlocker };
