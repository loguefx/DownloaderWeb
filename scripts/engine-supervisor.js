#!/usr/bin/env node
'use strict';
/**
 * Keeps the engine running 24/7 and records why it ever stopped.
 *
 *   node scripts/engine-supervisor.js            (what the scheduled task runs)
 *   node scripts/engine-supervisor.js --git-pull (git pull --ff-only before each start)
 *
 * Why not just Command Prompt:
 *   - clicking in a Command Prompt window starts a text selection that PAUSES
 *     the program on its next log line: the engine freezes, answers nothing,
 *     and the plugin shows it offline although the window is open;
 *   - closing the window, signing out or a Windows Update restart ends it,
 *     and nothing starts it again.
 * Here the engine has no console at all: its output goes to engine.log (kept
 * to 4 x 20 MB), and when it exits for any reason the time, the exit code in
 * plain words and its last log lines go to engine-exits.log - then it is
 * started again (5 s later; backing off to 5 min if it keeps dying at once).
 *
 * Logs: %APPDATA%\webvideodownloader\engine.log and engine-exits.log
 * (~/.config/webvideodownloader on Linux).
 *
 * Linux: on a machine with no desktop (a server, a systemd service) there is
 * no DISPLAY, but Electron still needs an X server for its hidden browser
 * windows. The supervisor then runs its own virtual one (Xvfb) and points the
 * engine at it. WVD_XVFB=1 forces that, WVD_XVFB=0 turns it off. When
 * Chromium's sandbox cannot run there (see src/main/sandboxcheck.js) the
 * engine is started with --no-sandbox, which only works on the command line.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const APP_DIR = path.join(__dirname, '..');
const LOG_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'webvideodownloader')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'webvideodownloader');
const LOG = path.join(LOG_DIR, 'engine.log');
const EXITS = path.join(LOG_DIR, 'engine-exits.log');
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const KEEP_LOGS = 3;
const TAIL_LINES = 60;
const gitPull = process.argv.includes('--git-pull');

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
let logBytes = 0;
try { logBytes = fs.statSync(LOG).size; } catch (e) { logBytes = 0; }

function rotate() {
  for (let i = KEEP_LOGS - 1; i >= 1; i--) {
    try { fs.renameSync(`${LOG}.${i}`, `${LOG}.${i + 1}`); } catch (e) { /* none yet */ }
  }
  try { fs.renameSync(LOG, `${LOG}.1`); } catch (e) { /* none yet */ }
  logBytes = 0;
}

function writeLog(line) {
  const s = `${stamp()} ${line}\n`;
  if (logBytes + s.length > MAX_LOG_BYTES) rotate();
  try { fs.appendFileSync(LOG, s); logBytes += Buffer.byteLength(s); } catch (e) { /* disk full: keep running */ }
}
const say = (m) => {
  writeLog('[supervisor] ' + m);
  try { process.stdout.write(`${stamp()} [supervisor] ${m}\n`); } catch (e) { /* no console */ }
};

// How Linux ends a process, in plain words (a crash there is a signal, not an
// exit code).
const POSIX_SIGNALS = {
  SIGKILL: 'killed (SIGKILL) - most often the kernel\'s out-of-memory killer (check: journalctl -k | grep -i oom), or kill -9 / systemctl kill',
  SIGTERM: 'stopped by SIGTERM (systemctl stop, a shutdown or reboot, or kill) - not a crash',
  SIGINT: 'stopped by Ctrl+C - not a crash',
  SIGHUP: 'stopped because the terminal it ran in closed (SIGHUP) - not a crash',
  SIGSEGV: 'CRASHED (segmentation fault in Electron/Chromium)',
  SIGABRT: 'CRASHED (Electron/Chromium aborted itself - often out of memory)',
  SIGBUS: 'CRASHED (bus error - often /dev/shm full)',
  SIGTRAP: 'CRASHED (Chromium failed an internal check)',
  SIGILL: 'CRASHED (illegal instruction)'
};

// Exit codes in plain words (Windows reports crashes as NTSTATUS codes).
function explain(code, signal, platform = process.platform) {
  if (signal && platform !== 'win32' && POSIX_SIGNALS[signal]) return `${POSIX_SIGNALS[signal]} [signal ${signal}]`;
  if (signal) return `stopped by signal ${signal} (killed from outside - Task Manager, a shutdown, or another program)`;
  if (platform !== 'win32' && code === 1) return 'exited with an error - usually "API failed to start" (port in use: another engine copy is running), no X display, or a startup failure; see the last lines [exit code 1]';
  const u = code == null ? null : code >>> 0;
  const known = {
    0: 'exited normally (it was asked to quit)',
    1: 'exited with an error - usually "API failed to start" (port in use: another engine copy is running) or a startup failure; see the last lines',
    0xC0000005: 'CRASHED (access violation in Electron/Chromium)',
    0xC0000409: 'CRASHED (Electron/Chromium aborted itself - often out of memory)',
    0xC00000FD: 'CRASHED (stack overflow)',
    0xC0000017: 'CRASHED (out of memory)',
    0xC000013A: 'stopped by Ctrl+C or its console window closing',
    0x40010004: 'stopped because Windows is shutting down / the user signed out',
    0xE0434352: 'CRASHED (unhandled error)',
    // TerminateProcess(-1): what Stop-Process -Force and Task Manager's
    // "End task" leave behind - a kill from outside, not a crash.
    0xFFFFFFFF: 'killed from outside (Stop-Process, Task Manager "End task", or another program) - not a crash'
  };
  if (u != null && known[u] != null) return `${known[u]} [exit code ${code}]`;
  if (u != null && u >= 0xC0000000) return `CRASHED (Windows error 0x${u.toString(16).toUpperCase()}) [exit code ${code}]`;
  return `exited with code ${code}`;
}

let electronPath = null;
function findElectron() {
  try {
    const pf = path.join(APP_DIR, 'node_modules', 'electron', 'path.txt');
    if (fs.existsSync(pf)) {
      const raw = fs.readFileSync(pf, 'utf8');
      const t = raw.replace(/^﻿/, '').trim();
      if (t !== raw) fs.writeFileSync(pf, t);
    }
    // eslint-disable-next-line global-require
    const p = require(path.join(APP_DIR, 'node_modules', 'electron'));
    return typeof p === 'string' && fs.existsSync(p) ? p : null;
  } catch (e) {
    return null;
  }
}

// ---- Linux: a virtual X display when there is no real one ----
let xvfb = null;
let xvfbDisplay = null;
function needVirtualDisplay() {
  if (process.platform !== 'linux') return false;
  if (process.env.WVD_XVFB === '0') return false;
  if (process.env.WVD_XVFB === '1') return true;
  return !process.env.DISPLAY;
}
// Starts Xvfb on a free display number (it reports the number on fd 3) and
// resolves ':N', or null when it cannot start. One Xvfb serves every engine
// restart; if it dies the engine loses its display and exits, and the next
// start brings up a new one.
function startXvfb() {
  return new Promise((resolve) => {
    let p;
    let settled = false;
    let errOut = '';
    const done = (d) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!d) { try { p && p.kill(); } catch (e) { /* gone */ } }
      resolve(d);
    };
    const timer = setTimeout(() => {
      say('Xvfb did not report a display within 15 s: ' + (errOut.trim().split('\n').pop() || 'no output'));
      done(null);
    }, 15000);
    try {
      p = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-noreset'], {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      say('could not start Xvfb: ' + e.message);
      done(null);
      return;
    }
    let out = '';
    p.stdio[3].on('data', (d) => {
      out += d.toString('utf8');
      const m = /^(\d+)\s*$/m.exec(out);
      if (m && out.includes('\n')) {
        xvfb = p;
        done(':' + m[1]);
      }
    });
    p.stderr.on('data', (d) => { errOut = (errOut + d.toString('utf8')).slice(-4000); });
    p.on('error', (e) => {
      say(e.code === 'ENOENT'
        ? 'there is no X display and Xvfb is not installed - install it (Debian/Ubuntu: sudo apt install xvfb; Arch: sudo pacman -S xorg-server-xvfb; Fedora: sudo dnf install xorg-x11-server-Xvfb).'
        : 'could not start Xvfb: ' + e.message);
      done(null);
    });
    p.on('close', (code, sig) => { // 'close': after its stderr is read
      if (xvfb === p) {
        xvfb = null;
        xvfbDisplay = null;
        if (!stopping) say(`Xvfb exited (${sig || 'code ' + code}) - a new one starts with the next engine start.`);
      } else if (!settled) {
        // Died before it reported a display: say why, in Xvfb's own words
        // (e.g. "Failed to find a socket to listen on" when /tmp/.X11-unix
        // is not writable).
        const lines = errOut.split('\n').map((l) => l.replace(/\(EE\)\s*/g, '').trim()).filter(Boolean);
        const fatal = lines.filter((l) => !/^_XSERVTrans|X11-unix|^Fatal server error|^Please consult|^for help|^\(II\)|^\(==\)/i.test(l));
        say(`Xvfb could not start (${sig || 'code ' + code}): ${(fatal.length ? fatal : lines).slice(-2).join(' / ') || 'no output'}`);
        const warn = lines.find((l) => /\.X11-unix/.test(l));
        if (warn) say('  ' + warn + ' (sudo chmod 1777 /tmp/.X11-unix)');
      }
      done(null);
    });
  });
}
function stopXvfb() {
  if (xvfb) { try { xvfb.kill(); } catch (e) { /* gone */ } }
}

let child = null;
let stopping = false;
let quickDeaths = 0;
const tail = [];

// The engine's port, from engine.json (7878 when unset).
function enginePort() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(LOG_DIR, 'engine.json'), 'utf8'));
    return Number(c.port) || 7878;
  } catch (e) {
    return 7878;
  }
}
function portFree(port) {
  return new Promise((resolve) => {
    const srv = require('net').createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '0.0.0.0');
  });
}

let heldSaid = false;
async function start() {
  if (stopping) return;
  // Another engine already holds the port (one started by hand in Command
  // Prompt): starting a second one only fails ("API failed to start") every
  // few seconds. Wait for the port instead, and take over when it is free.
  const port = enginePort();
  if (!(await portFree(port))) {
    if (!heldSaid) {
      say(`port ${port} is held by another engine (started outside this supervisor - close it). Waiting; this one starts as soon as the port is free.`);
      heldSaid = true;
    }
    setTimeout(start, 15000);
    return;
  }
  if (heldSaid) { say(`port ${port} is free now - starting the engine.`); heldSaid = false; }
  if (gitPull) {
    const r = spawnSync('git', ['pull', '--ff-only'], { cwd: APP_DIR, encoding: 'utf8', windowsHide: true });
    say(`git pull: ${((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-1)[0] || (r.error ? r.error.message : 'done')}`);
  }
  // Tests: WVD_ENGINE_CMD='["node","fake-engine.js"]' runs that instead.
  let cmd = null;
  try { cmd = process.env.WVD_ENGINE_CMD ? JSON.parse(process.env.WVD_ENGINE_CMD) : null; } catch (e) { cmd = null; }
  electronPath = cmd ? cmd[0] : findElectron();
  if (!electronPath) {
    say('Electron is not installed in ' + APP_DIR + ' - run "npm install" there. Trying again in 5 min.');
    setTimeout(start, 5 * 60 * 1000);
    return;
  }
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const args = cmd ? cmd.slice(1) : [APP_DIR, '--engine'];
  if (!cmd && process.platform === 'linux') {
    if (needVirtualDisplay()) {
      if (!xvfbDisplay) {
        xvfbDisplay = await startXvfb();
        if (xvfbDisplay) say(`no X display - started a virtual one (Xvfb) on ${xvfbDisplay}.`);
      }
      if (!xvfbDisplay) {
        say('the engine needs an X display (real or Xvfb) and none is available. Trying again in 5 min.');
        setTimeout(start, 5 * 60 * 1000);
        return;
      }
      env.DISPLAY = xvfbDisplay;
    }
    // eslint-disable-next-line global-require
    const blocker = require(path.join(APP_DIR, 'src', 'main', 'sandboxcheck.js')).linuxSandboxBlocker(electronPath);
    if (blocker) args.push('--no-sandbox');
  }
  const t0 = Date.now();
  tail.length = 0;
  child = spawn(electronPath, args, { cwd: APP_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  say(`engine started (pid ${child.pid}).`);
  let buf = '';
  const onData = (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      writeLog(line);
      tail.push(line);
      if (tail.length > TAIL_LINES) tail.shift();
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => say('could not start the engine: ' + e.message));
  child.on('exit', (code, signal) => {
    if (buf) { writeLog(buf); tail.push(buf); buf = ''; }
    const upMin = Math.round((Date.now() - t0) / 60000);
    const why = explain(code, signal);
    child = null;
    const report = [
      '',
      `===== ${stamp()} - the engine stopped after ${upMin} min: ${why}`,
      ...(stopping ? ['(the supervisor was asked to stop)'] : []),
      'Last log lines:',
      ...tail.map((l) => '  ' + l),
      ''
    ].join('\n');
    try { fs.appendFileSync(EXITS, report + '\n'); } catch (e) { /* disk full */ }
    say(`engine stopped after ${upMin} min: ${why}. Details: ${EXITS}`);
    if (stopping) { process.exit(0); return; }
    quickDeaths = Date.now() - t0 < 2 * 60 * 1000 ? quickDeaths + 1 : 0;
    const wait = Math.min(5 * 60 * 1000, 5000 * 2 ** Math.min(quickDeaths, 6));
    say(`starting it again in ${Math.round(wait / 1000)} s.`);
    setTimeout(start, wait);
  });
}

function stop() {
  stopping = true;
  if (!child) stopXvfb();
  if (!child) process.exit(0);
  say('stopping the engine...');
  try { child.kill(); } catch (e) { process.exit(0); }
  setTimeout(() => process.exit(0), 15000).unref();
}
module.exports = { explain };

// One supervisor only: a second one (the task fired twice, or it was started
// by hand as well) would start a second engine that cannot get the port.
function takeLock() {
  const lock = path.join(LOG_DIR, 'supervisor.pid');
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8').trim());
    if (pid && pid !== process.pid) {
      process.kill(pid, 0); // throws when that process is gone
      say(`another supervisor is already running (pid ${pid}) - this one exits.`);
      return false;
    }
  } catch (e) {
    // no lock, or a stale one
  }
  fs.writeFileSync(lock, String(process.pid));
  process.on('exit', () => { try { if (fs.readFileSync(lock, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lock); } catch (e) { /* gone */ } });
  return true;
}

if (require.main === module) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  if (!takeLock()) process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGBREAK', stop);
  process.on('exit', stopXvfb);
  say(`supervisor up - app ${APP_DIR}, logs ${LOG_DIR}`);
  start();
}
