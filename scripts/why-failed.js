#!/usr/bin/env node
'use strict';
/**
 * Why did a download fail? Reads the engine log (READ-ONLY).
 *
 *   node scripts/why-failed.js                    the last 3 episodes that failed (24 h)
 *   node scripts/why-failed.js "Devils' Crest S1E3"   that episode's last failure
 *   node scripts/why-failed.js --all              every failed episode, one line each
 *
 * For each one it prints the failure line and the log lines just before it:
 * which site was searched, which DUB servers were tried, what each one gave
 * (one episode page is searched at a time, so those lines belong to it).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const all = args.includes('--all');
const want = args.filter((a) => a !== '--all').join(' ').trim().toLowerCase();
const dir = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'webvideodownloader')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'webvideodownloader');
const file = path.join(dir, 'engine.log');

let text = '';
try {
  const st = fs.statSync(file);
  const len = Math.min(st.size, 16 * 1024 * 1024);
  const b = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, b, 0, len, st.size - len);
  fs.closeSync(fd);
  text = b.toString('utf8');
} catch (e) {
  console.log(`No engine log at ${file}. The engine writes it when it runs under the supervisor (scripts/service/install-task.ps1).`);
  process.exit(1);
}
const since = Date.now() - 24 * 3600 * 1000;
const lines = text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => {
  const t = Date.parse(l.slice(0, 19).replace(' ', 'T'));
  return !Number.isFinite(t) || t >= since;
});

// Failure lines and the episode each names.
const FAIL = [
  /Gave up on "([^"]+)" after (\d+) tries \((.*)\)/,
  /No stream yet for "([^"]+)" \(attempt (\d+)\): (.*?); retrying/,
  /Error on "([^"]+)" \(attempt (\d+)\): (.*)/,
  /Waiting for dub: (.+?) - (no dub source answered.*)/,
  /"([^"]+)": the stream found has no proof it is the English dub(.*)/,
  /"([^"]+)": the copy from "[^"]+" failed the playback check(.*)/
];
const fails = [];
lines.forEach((l, i) => {
  for (const re of FAIL) {
    const m = l.match(re);
    if (m) { fails.push({ i, label: m[1], line: l, final: /Gave up on|Waiting for dub/.test(l) }); break; }
  }
});
if (!fails.length) {
  console.log('No failed download attempts in the last 24 h of the engine log.');
  process.exit(0);
}

if (all) {
  const last = new Map();
  for (const f of fails) last.set(f.label, f);
  console.log(`${last.size} episode(s) with failed attempts in the last 24 h (latest attempt each):\n`);
  for (const f of last.values()) console.log('  ' + f.line);
  process.exit(0);
}

let picks;
if (want) {
  const mine = fails.filter((f) => f.label.toLowerCase().includes(want));
  if (!mine.length) {
    console.log(`No failure for "${want}" in the last 24 h. Episodes that did fail:`);
    for (const l of [...new Set(fails.map((f) => f.label))].slice(-20)) console.log('  ' + l);
    process.exit(0);
  }
  picks = [mine[mine.length - 1]];
} else {
  const seen = new Set();
  picks = [];
  for (let k = fails.length - 1; k >= 0 && picks.length < 3; k--) {
    if (seen.has(fails[k].label)) continue;
    seen.add(fails[k].label);
    picks.push(fails[k]);
  }
}

for (const f of picks) {
  // This episode's attempts back to the last failure of ANOTHER episode
  // (at most 150 lines), so every server it tried is shown.
  const prev = fails.filter((x) => x.i < f.i && x.label !== f.label).pop();
  const from = Math.max(prev ? prev.i + 1 : 0, f.i - 150);
  console.log(`==== ${f.label} ====`);
  for (let k = from; k <= f.i; k++) {
    const l = lines[k];
    if (/Placing .* onto|is full - add a drive|can take it/.test(l)) continue; // unrelated noise
    console.log('  ' + l);
  }
  console.log('');
}
console.log('Paste this back.');
