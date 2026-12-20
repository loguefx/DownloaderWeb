#!/usr/bin/env node
'use strict';
/**
 * Engine check: why does the plugin say "offline", and is the engine finding
 * new English-dubbed episodes? (READ-ONLY - changes nothing)
 *
 *   node scripts/engine-check.js
 *
 * Run it on the engine PC while the engine is running.
 *   1. Does the engine answer on its port, and how fast? (5 tries)
 *   2. If nothing answers: is something else holding the port (a second
 *      engine copy), or is nothing listening at all?
 *   3. Does it answer on this PC's network addresses too? (what Jellyfin uses
 *      when it runs on another machine - Mullvad's firewall or Windows
 *      Firewall can block that while 127.0.0.1 still works)
 *   4. Freezes in the last 24 h, Mullvad, the daily check, watcher mode, and
 *      whether Aniwave / Anime Village answer.
 */

const path = require('path');
const http = require('http');
const net = require('net');
const os = require('os');

const SRC = path.join(__dirname, '..', 'src', 'main');
let ec = {};
try {
  ec = require(path.join(SRC, 'engineconfig.js')).get() || {};
} catch (e) {
  console.log('Could not read engine.json: ' + e.message);
}
const port = Number(ec.port) || 7878;

function get(host, p, timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const req = http.request({ host, port, path: p, method: 'GET', headers: { Authorization: 'Bearer ' + ec.apiKey } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(d); } catch (e) { body = null; }
        resolve({ ok: res.statusCode === 200, status: res.statusCode, ms: Date.now() - t0, body });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message, ms: Date.now() - t0 }));
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('no answer in ' + Math.round(timeoutMs / 1000) + ' s'), { code: 'TIMEOUT' })));
    req.end();
  });
}

function portHeld() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e) => resolve(e.code === 'EADDRINUSE' ? 'held' : 'error: ' + e.code));
    s.once('listening', () => s.close(() => resolve('free')));
    s.listen(port, '0.0.0.0');
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ago = (t) => {
  if (!t) return 'never';
  const m = Math.round((Date.now() - t) / 60000);
  return m < 120 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

async function main() {
  console.log(`Engine check - port ${port}, bound to ${ec.bind || '0.0.0.0'}\n`);

  console.log('[1] Answering on 127.0.0.1');
  const tries = [];
  for (let i = 0; i < 5; i++) {
    const r = await get('127.0.0.1', '/api/health', 20000);
    tries.push(r);
    console.log(`  try ${i + 1}: ${r.ok ? `answered in ${r.ms} ms` : `FAILED after ${r.ms} ms (${r.error || 'HTTP ' + r.status})`}`);
    if (i < 4) await sleep(1500);
  }
  const good = tries.filter((t) => t.ok);
  const health = good.length ? good[good.length - 1].body : null;

  if (!good.length) {
    const held = await portHeld();
    console.log('\n[2] Nobody answered. Port ' + port + ' is ' + held + '.');
    if (held === 'free') {
      console.log('  => The engine is NOT listening. If its window is open, its API never started or stopped -');
      console.log('     look in its console for "[engine] API failed to start" or "API listening on", and restart it.');
    } else if (held === 'held') {
      const refused = tries.some((t) => t.error === 'ECONNREFUSED');
      console.log(refused
        ? '  => Something holds the port but refuses connections - odd; restart the engine.'
        : '  => Something holds the port but does not answer: the engine is FROZEN (busy with synchronous work),');
      console.log('     or a second engine copy holds the port. Close every engine window, start ONE, and run this again.');
    }
    return;
  }
  const slow = tries.filter((t) => t.ok && t.ms > 3000).length;
  if (slow) console.log(`  => ${slow} of 5 answers took over 3 s: the engine is busy (see freezes below).`);

  console.log('\n[3] Answering on this PC\'s network addresses (what Jellyfin on another machine uses)');
  const addrs = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) addrs.push(a.address);
  }
  if (!addrs.length) console.log('  no network address found');
  for (const a of addrs) {
    const r = await get(a, '/api/health', 8000);
    const vpnish = /^10\.(64|65|66|67|68|69|124|125|126|127|8|9)\./.test(a) || /^100\./.test(a);
    console.log(`  ${a}${vpnish ? ' (looks like the Mullvad tunnel)' : ''}: ${r.ok ? `answered in ${r.ms} ms` : `FAILED (${r.error || 'HTTP ' + r.status})`}`);
  }
  console.log('  If the address in the plugin\'s Settings FAILS here while 127.0.0.1 works, the engine is up but blocked');
  console.log('  for other machines: turn on Mullvad > Settings > VPN settings > "Local network sharing" and allow the');
  console.log(`  engine through ${process.platform === 'win32' ? 'Windows Firewall' : 'the firewall (ufw / firewalld - see docs/engine-linux.md)'}. If the address in the plugin is not in this list, this PC's address changed.`);

  console.log('\n[4] Engine state');
  if (process.platform === 'linux' && require('child_process').spawnSync('which', ['ffmpeg']).status !== 0) {
    console.log('  ffmpeg: NOT INSTALLED - the bundled one crashes on some systems (Ubuntu 24.04), so downloads cannot finish.');
    console.log('          Debian/Ubuntu: sudo apt install ffmpeg   then restart the engine');
  }
  if (health) {
    console.log(`  build ${health.build || '?'}`);
    const v = health.vpn || {};
    console.log(`  Mullvad: ${v.connected === true ? 'connected' : v.connected === false ? 'NOT CONNECTED - the engine holds every download and the daily check until it is' : 'not checked yet'}${v.detail ? ' (' + v.detail + ')' : ''}`);
    const f = health.freezes;
    if (!f) console.log('  freezes: not reported (engine older than this check - pull and restart)');
    else if (!f.count24h) console.log('  freezes in the last 24 h: none');
    else {
      console.log(`  freezes in the last 24 h: ${f.count24h}; worst ${f.worst.secs} s (${ago(f.worst.at)}) while busy with: ${f.worst.doing}`);
      if (f.last && f.last !== f.worst) console.log(`    last: ${f.last.secs} s (${ago(f.last.at)}) while busy with: ${f.last.doing}`);
    }
    if (f && f.busyNow) console.log(`  busy now with: ${f.busyNow}`);
  }
  var sch = await get('127.0.0.1', '/api/schedules', 30000);
  if (sch.ok && sch.body) {
    const p = sch.body.pass;
    console.log(`  watcher mode: ${sch.body.dryRun ? 'REPORT ONLY - the daily check never queues new episodes (Watching tab to switch)' : 'auto-download'}`);
    console.log(`  daily check: ${!p ? 'has not run since the engine started' : p.running ? `RUNNING (${p.phase}), started ${ago(p.startedAt)}${Date.now() - p.startedAt > 3 * 3600 * 1000 ? ' - that is too long: it is stuck' : ''}` : `last finished ${ago(p.finishedAt)} (waiting-for-dub part ${p.waitingSecs || 0} s, watch list ${p.watchSecs || 0} s)`}`);
    console.log(`  watch list: ${(sch.body.items || []).length} title(s)`);
  } else {
    console.log(`  watch list: no answer (${sch.error || 'HTTP ' + sch.status})`);
  }

  console.log('\n[5] Anime sites, as the engine sees them (can take up to a minute)');
  var src = await get('127.0.0.1', '/api/sources/health', 120000);
  if (src.ok && src.body) {
    const rows = Array.isArray(src.body) ? src.body : src.body.sources || src.body.items || [];
    for (const r of rows) {
      const name = r.name || r.site || r.id || '?';
      if (!/aniwave|anime ?village|nontongo|vidsrc/i.test(name)) continue;
      console.log(`  ${name}: ${r.status || (r.ok ? 'up' : 'down')}${r.detail || r.reason ? ' - ' + (r.detail || r.reason) : ''}${r.base || r.url ? ' (' + (r.base || r.url) + ')' : ''}`);
    }
    if (!rows.length) console.log('  ' + JSON.stringify(src.body).slice(0, 600));
  } else {
    console.log(`  no answer (${src.error || 'HTTP ' + src.status})`);
  }
  const problems = [];
  if (health && health.vpn && health.vpn.connected !== true) problems.push('Mullvad is not connected - downloads and the daily check are held.');
  if (health && health.freezes && health.freezes.count24h) problems.push(`The engine froze ${health.freezes.count24h} time(s) in 24 h (worst ${health.freezes.worst.secs} s, busy with: ${health.freezes.worst.doing}).`);
  if (sch.ok && sch.body) {
    const p = sch.body.pass;
    if (sch.body.dryRun) problems.push('Watcher is in report-only mode: new episodes are listed, never downloaded.');
    if (p && p.running && Date.now() - p.startedAt > 3 * 3600 * 1000) problems.push('The daily check has been running for over 3 h - it is stuck.');
    if (p && !p.running && p.finishedAt && Date.now() - p.finishedAt > 26 * 3600 * 1000) problems.push('The daily check has not finished in over a day.');
  }
  if (src.ok && src.body) {
    const rows = Array.isArray(src.body) ? src.body : src.body.sources || [];
    for (const r of rows) {
      if (/aniwave|anime ?village/i.test(r.name || '') && r.status && r.status !== 'ok') problems.push(`${r.name} is ${r.status}: new dubbed anime may not be found.`);
    }
  }

  console.log('\n[6] Queue and library folders');
  const doc = await get('127.0.0.1', '/api/doctor', 60000);
  if (!doc.ok || !doc.body) {
    console.log(`  no answer (${doc.error || 'HTTP ' + doc.status}) - engine older than this check: pull, then restart the engine`);
  } else {
    const d = doc.body;
    console.log(`  engine up ${d.uptimeMin} min; queue: ${Object.entries(d.queue.counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'empty'}; waiting for dub: ${d.waiting}`);
    if (d.last24h) console.log(`  last 24 h: ${JSON.stringify(d.last24h)}`);
    const gbFree = d.staging && d.staging.freeBytes ? d.staging.freeBytes / 1024 ** 3 : null;
    if (gbFree != null) {
      console.log(`  staging: ${gbFree.toFixed(1)} GB free (${d.staging.path})`);
      if (gbFree < 6) problems.push(`Staging has only ${gbFree.toFixed(1)} GB free - downloads are held below 6 GB.`);
    }
    console.log(`  library reserve: ${Math.round((d.reserveBytes || 0) / 1024 ** 3)} GB kept free on every drive`);
    for (const l of d.libraries) {
      console.log(`  library "${l.name}": ${l.canPlace ? 'OK - an episode can be placed' : 'PROBLEM - no folder can take an episode'}`);
      for (const f of l.folders) console.log(`     ${f}`);
      if (!l.canPlace) problems.push(`Library "${l.name}": no folder can take an episode (see [6] for each folder's reason).`);
    }
    if (d.queue.failed.length) {
      console.log(`  failed (${d.queue.failed.length}):`);
      for (const f of d.queue.failed.slice(0, 15)) console.log(`     ${f.label}: ${f.error}`);
      if (d.queue.failed.length > 15) console.log(`     ... and ${d.queue.failed.length - 15} more`);
    }
    if (d.queue.noRoom.length) {
      console.log(`  finished, waiting for a library folder (${d.queue.noRoom.length}): ${d.queue.noRoom.slice(0, 10).join(', ')}`);
      problems.push(`${d.queue.noRoom.length} finished episode(s) cannot be placed on their library (see [6]).`);
    }
    if (d.queue.held.length) {
      console.log(`  held for later (${d.queue.held.length}):`);
      for (const h of d.queue.held.slice(0, 10)) console.log(`     ${h.label}: in ${h.minutes} min - ${h.why}`);
    }
  }

  console.log('\n[7] The last 24 h of the engine log');
  const fs = require('fs');
  // Same folder the engine and supervisor use (%APPDATA% on Windows,
  // $XDG_CONFIG_HOME or ~/.config on Linux).
  let logDir;
  try {
    logDir = require(path.join(SRC, 'engineconfig.js')).defaultDataDir();
  } catch (e) {
    logDir = path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'webvideodownloader');
  }
  const logFile = path.join(logDir, 'engine.log');
  const exitsFile = path.join(logDir, 'engine-exits.log');
  let lines = [];
  try {
    const st = fs.statSync(logFile);
    const fd = fs.openSync(logFile, 'r');
    const len = Math.min(st.size, 8 * 1024 * 1024);
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, st.size - len);
    fs.closeSync(fd);
    const since = Date.now() - 24 * 3600 * 1000;
    lines = b.toString('utf8').split('\n').filter((l) => {
      const t = Date.parse(l.slice(0, 19).replace(' ', 'T'));
      return Number.isFinite(t) && t >= since;
    });
  } catch (e) {
    console.log(`  no ${logFile} (the engine is not running under the supervisor - ${process.platform === 'win32' ? 'install-task.ps1' : 'sudo scripts/service/install-systemd.sh'})`);
    problems.push('The engine is not running under the supervisor: it will not restart by itself.');
  }
  if (lines.length) {
    const count = (re) => lines.filter((l) => re.test(l)).length;
    const rows = [
      ['downloads completed', /\bCompleted: /],
      ['gave up after retries', /Gave up on /],
      ['episodes sent to the waiting-for-dub list', /Waiting for dub: /],
      ['engine stops (supervisor)', /\[supervisor\] engine stopped/],
      ['freezes', /froze for \d+ s/],
      ['errors that were survived', /uncaughtException|unhandledRejection/],
      ['library folder problems', /can take it|is full - add a drive/],
      ['Mullvad down', /Mullvad is down|VPN (is )?down/i],
      ['daily checks done', /Daily check done/]
    ];
    for (const [name, re] of rows) console.log(`  ${name}: ${count(re)}`);
    const stops = count(/\[supervisor\] engine stopped/);
    if (stops) problems.push(`The engine stopped ${stops} time(s) in 24 h - see engine-exits.log for why.`);
    if (!count(/Daily check done/) && (Date.now() - (lines.length ? Date.parse(lines[0].slice(0, 19).replace(' ', 'T')) : Date.now())) > 25 * 3600 * 1000) problems.push('No daily check finished in the last 24 h.');
    const survived = count(/uncaughtException|unhandledRejection/);
    if (survived) {
      console.log('  last survived error:');
      console.log('     ' + lines.filter((l) => /uncaughtException|unhandledRejection/.test(l)).slice(-1)[0].slice(0, 300));
    }
  }
  try {
    const ex = fs.readFileSync(exitsFile, 'utf8').split('=====').filter((x) => x.trim()).slice(-1)[0];
    if (ex) console.log('  last stop: ' + ex.trim().split('\n')[0]);
  } catch (e) {
    console.log('  no stops recorded');
  }

  console.log('\n==== VERDICT ====');
  if (!problems.length) console.log('All good: the engine answers, Mullvad is up, the daily check runs, the anime sites answer, every library can take episodes, and nothing is stuck.');
  else for (const p of problems) console.log('  PROBLEM: ' + p);
  console.log('\nPaste all of this back.');
}

main().catch((e) => {
  console.error('Engine check failed: ' + ((e && e.stack) || e));
  process.exit(1);
});
