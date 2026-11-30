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
  console.log('  engine through Windows Firewall. If the address in the plugin is not in this list, this PC\'s address changed.');

  console.log('\n[4] Engine state');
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
  const sch = await get('127.0.0.1', '/api/schedules', 30000);
  if (sch.ok && sch.body) {
    const p = sch.body.pass;
    console.log(`  watcher mode: ${sch.body.dryRun ? 'REPORT ONLY - the daily check never queues new episodes (Watching tab to switch)' : 'auto-download'}`);
    console.log(`  daily check: ${!p ? 'has not run since the engine started' : p.running ? `RUNNING (${p.phase}), started ${ago(p.startedAt)}${Date.now() - p.startedAt > 3 * 3600 * 1000 ? ' - that is too long: it is stuck' : ''}` : `last finished ${ago(p.finishedAt)} (waiting-for-dub part ${p.waitingSecs || 0} s, watch list ${p.watchSecs || 0} s)`}`);
    console.log(`  watch list: ${(sch.body.items || []).length} title(s)`);
  } else {
    console.log(`  watch list: no answer (${sch.error || 'HTTP ' + sch.status})`);
  }

  console.log('\n[5] Anime sites, as the engine sees them (can take up to a minute)');
  const src = await get('127.0.0.1', '/api/sources/health', 120000);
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
  console.log('\nPaste all of this back.');
}

main().catch((e) => {
  console.error('Engine check failed: ' + ((e && e.stack) || e));
  process.exit(1);
});
