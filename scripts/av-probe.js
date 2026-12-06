#!/usr/bin/env node
'use strict';
/**
 * What does Anime Village's API answer right now? (READ-ONLY)
 *
 *   node scripts/av-probe.js "Link Click" 3 9
 *
 * Prints the RAW answers (status, headers that matter, first part of the
 * body) of each request the engine makes: search, episode list, and the
 * stream request for DUB and SUB on both servers (hd-1, hd-2) - so a change
 * on the site (new address, new parameter, a block page) is visible.
 */

const https = require('https');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'main');
const av = require(path.join(SRC, 'sites', 'animevillage_api.js'));

const [title, seasonArg, episodeArg] = process.argv.slice(2);
const season = Number(seasonArg) || 1;
const episode = Number(episodeArg) || 1;
if (!title) {
  console.error('Usage: node scripts/av-probe.js "<title>" <season> <episode>');
  process.exit(2);
}

function raw(url) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = https.get(url, { headers: { 'User-Agent': av.UA, Accept: 'application/json' }, timeout: 30000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 20000) body += d; });
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - t0, type: res.headers['content-type'] || '', location: res.headers.location || '', cf: !!res.headers['cf-ray'], body }));
      res.on('error', (e) => resolve({ error: e.message, ms: Date.now() - t0 }));
    });
    req.on('timeout', () => req.destroy(new Error('timed out after 30 s')));
    req.on('error', (e) => resolve({ error: e.code || e.message, ms: Date.now() - t0 }));
  });
}

function show(label, r) {
  console.log(`\n--- ${label}`);
  if (r.error) return console.log(`  ERROR: ${r.error} (${r.ms} ms)`);
  console.log(`  HTTP ${r.status} in ${r.ms} ms, ${r.type}${r.cf ? ', via Cloudflare' : ''}${r.location ? ', redirect -> ' + r.location : ''}`);
  console.log('  ' + r.body.replace(/\s+/g, ' ').slice(0, 600));
}

(async () => {
  const base = av.base();
  console.log(`Anime Village address in use: ${base}`);
  const show1 = await av.findShow(title, season);
  if (!show1) {
    show('search (engine found no show)', await raw(`${base}/api/search?search=${encodeURIComponent(title)}&page=1&perPage=15`));
    return;
  }
  console.log(`show: "${show1.names[0]}" (id ${show1.id})`);
  show('episode list', await raw(`${base}/api/episodes/${encodeURIComponent(show1.id)}?dub=true`));
  const eps = await av.episodes(show1.id);
  const ep = eps && eps.find((e) => e.number === episode);
  if (!ep) return console.log(`\nepisode ${episode} is not in the list`);
  console.log(`\nepisode ${episode}: epId ${ep.epId}`);
  for (const category of ['dub', 'sub']) {
    for (const server of ['hd-1', 'hd-2']) {
      show(`stream ${category.toUpperCase()} ${server}`, await raw(`${base}/api/stream/${encodeURIComponent(show1.id)}?category=${category}&server=${server}&ep=${encodeURIComponent(ep.epId)}`));
    }
  }
  console.log('\nPaste all of this back.');
})().catch((e) => { console.error('probe failed:', (e && e.stack) || e); process.exit(1); });
