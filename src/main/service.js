'use strict';

// Service layer (Jellyfin build plan, Part 1).
//
// One control surface for the whole engine: the desktop app's IPC handlers and
// the HTTP API both call these functions, so the desktop app keeps working
// while the plugin gets the same behavior over the network.
//
// Jobs sent by the plugin look like:
//   {
//     "jobId": "5b0e...",            // GUID made by the plugin; resends are ignored
//     "kind": "series",              // "series" | "movie"
//     "title": "Starfall Academy",
//     "year": 2023,
//     "sourceUrl": "https://site/watch/starfall-academy/ep-1",
//     "mode": "dub",                 // "dub" | "sub"
//     "minHeight": 1080,
//     "library": { "id": "a1f...", "name": "Anime", "locations": ["/mnt/disk1/anime"] },
//     "scope": "episodes",           // "full" | "seasons" | "episodes"
//     "selections": [{ "season": 2, "episodes": [1, 2, 3] }],
//     "watch": true                  // keep watching the series (schedule)
//   }

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

const config = require('./config');
const vpn = require('./vpn');
const manager = require('./queue');
const bulk = require('./bulk');
const organizer = require('./organizer');
const pending = require('./pending');
const schedule = require('./schedule');
const watcher = require('./watcher');
const library = require('./library');
const placer = require('./placer');
const engineconfig = require('./engineconfig');
const cfsolve = require('./cfsolve');
const animelayout = require('./anime-layout');
const { episodeRefFromUrl } = require('./sites/findtitle');

const ACCEPTED_JOBS_FILE = path.join(app.getPath('userData'), 'accepted-jobs.json');

function onLog(msg) {
  try {
    console.log(msg);
  } catch (e) {
    // ignore
  }
  manager.emit('log', msg);
}

// ---- recent activity (the plugin's Queue > Activity log panel) ----
// Every queue/engine log line (manager 'log' events, which onLog also emits)
// lands in a small ring buffer, so the plugin can poll GET /api/log instead
// of holding an SSE stream open through Jellyfin.
const LOG_MAX = 1000;
const recent = [];
let lastLogTs = 0;
manager.on('log', (msg) => {
  // Strictly increasing timestamps: the plugin polls with since=<last ts it
  // saw> and gets ts > since, so two lines in the same millisecond would lose
  // the second one if the poll landed between them.
  lastLogTs = Math.max(Date.now(), lastLogTs + 1);
  recent.push({ ts: lastLogTs, msg: String(msg == null ? '' : msg) });
  if (recent.length > LOG_MAX) recent.splice(0, recent.length - LOG_MAX);
});

function recentLog(since) {
  const after = Number(since) || 0;
  return { items: after ? recent.filter((l) => l.ts > after) : recent.slice() };
}

// ---- accepted-job dedupe (plugin can safely resend) ----

function loadAccepted() {
  try {
    const raw = JSON.parse(fs.readFileSync(ACCEPTED_JOBS_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (e) {
    // none yet
  }
  return {};
}

const ACCEPTED_MAX = 2000;

// Records one accepted jobId. Re-reads the file first, so two jobs finishing
// together cannot overwrite each other's entry, and keeps the newest
// ACCEPTED_MAX ids so the file does not grow forever.
function recordAccepted(jobId, summary) {
  try {
    const map = loadAccepted();
    map[jobId] = summary;
    const ids = Object.keys(map);
    if (ids.length > ACCEPTED_MAX) {
      ids
        .sort((a, b) => String((map[a] && map[a].at) || '').localeCompare(String((map[b] && map[b].at) || '')))
        .slice(0, ids.length - ACCEPTED_MAX)
        .forEach((id) => delete map[id]);
    }
    fs.mkdirSync(path.dirname(ACCEPTED_JOBS_FILE), { recursive: true });
    const tmp = ACCEPTED_JOBS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, ACCEPTED_JOBS_FILE);
  } catch (e) {
    // non-fatal
  }
}

// jobId -> promise of the submission still being processed. A resend that
// arrives before the first copy finishes gets the same answer instead of
// queueing everything a second time.
const inFlightJobs = new Map();

// ---- health ----

function queueCounts() {
  const items = manager.snapshot();
  const count = (s) => items.filter((i) => i.status === s).length;
  return {
    total: items.length,
    queued: count('queued') + count('ready') + count('paused'),
    resolving: count('resolving'),
    downloading: count('downloading'),
    verifying: count('verifying'),
    placing: count('placing'),
    waiting: count('waiting'),
    failed: count('failed'),
    done: count('done')
  };
}

function stagingInfo() {
  const p = engineconfig.stagingPath();
  try {
    fs.mkdirSync(p, { recursive: true });
  } catch (e) {
    // ignore
  }
  return {
    path: p,
    freeBytes: placer.freeBytes(p),
    totalBytes: placer.totalBytes(p)
  };
}

// ---- staging report / cleanup ----
// What is filling the staging folder (and its drive), file by file:
//   active     belongs to a download still in the queue (queued, running,
//              placing, waiting or failed - a retry resumes from it): NEVER
//              touched
//   inLibrary  a finished video whose episode is already on a library drive
//              (any identity the presence check knows): the staging copy is
//              a leftover - safe to delete
//   junk       capture leftovers (.part / .hls / .part.m3u8) no queue item
//              owns: safe to delete
//   unplaced   a video that is neither in a library nor queued: listed, kept
//   other      anything else: listed, kept
// apply: true deletes ONLY inLibrary + junk, then empty folders.
const STAGING_VIDEO = /\.(mp4|mkv|avi|m4v|ts|webm)$/i;
const STAGING_JUNK = /\.part$|\.part\.hls$|\.hls$|\.part\.m3u8$|\.tmp$|_temp_\d+_\d+\.mp4$/i;

function stagingWalk(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        // a capture folder ("<name>.part.hls/") is one junk item as a whole
        if (/\.part\.hls$|\.hls$/i.test(e.name)) {
          out.push({ path: p, dir: true, bytes: dirBytes(p), mtime: mtimeOf(p) });
          continue;
        }
        walk(p, depth + 1);
      } else if (e.isFile()) {
        let st = null;
        try { st = fs.statSync(p); } catch (err) { st = null; }
        out.push({ path: p, dir: false, bytes: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
      }
    }
  };
  walk(root, 0);
  return out;
}
function dirBytes(d) {
  let n = 0;
  const walk = (x, depth) => {
    if (depth > 4) return;
    let ents = [];
    try { ents = fs.readdirSync(x, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const p = path.join(x, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else { try { n += fs.statSync(p).size; } catch (err) { /* gone */ } }
    }
  };
  walk(d, 0);
  return n;
}
function mtimeOf(p) {
  try { return fs.statSync(p).mtimeMs; } catch (e) { return 0; }
}

// Every library location the engine knows (watch list, waiting list, queue),
// as engine paths.
function knownLibraryRoots() {
  const roots = new Set();
  const add = (lib) => {
    for (const loc of (lib && Array.isArray(lib.locations) ? lib.locations : [])) {
      try { roots.add(placer.toEnginePath(loc)); } catch (e) { /* ignore */ }
    }
  };
  try { schedule.list().forEach((s) => add(s.library)); } catch (e) { /* ignore */ }
  try { pending.list().forEach((s) => add(s.library)); } catch (e) { /* ignore */ }
  try { (manager.items || []).forEach((it) => add(it.library)); } catch (e) { /* ignore */ }
  return [...roots].filter(Boolean);
}

// The episode a staging file is (<staging>/<Series>/Season N/<Series> SxEy.mp4).
function stagingMeta(root, file) {
  const rel = path.relative(root, file).split(/[\\/]/);
  if (rel.length < 2) return null;
  const series = rel[0];
  const seasonDir = rel.length >= 3 ? rel[rel.length - 2] : '';
  const base = path.basename(file);
  const m = base.match(/s0*(\d{1,3})e0*(\d{1,4})(?!\d)/i);
  let season = m ? parseInt(m[1], 10) : organizer.seasonFromName(seasonDir);
  const episode = m ? parseInt(m[2], 10) : organizer.episodeNumberFromName(base);
  if (season == null && episode != null) season = 1;
  return { series, season: season != null ? season : null, episode: episode != null ? episode : null };
}

// Staging paths owned by queue items that are not finished -> (path) -> owner|undefined.
function stagingOwners() {
  // Paths owned by queue items that are not finished (a retry resumes from
  // the .part / capture folder next to the final path).
  const owned = [];
  for (const it of manager.items || []) {
    if (!it || it.status === 'done' || it.status === 'cancelled') continue;
    if (it.finalPath) owned.push({ prefix: String(it.finalPath), label: it.label, status: it.status });
    // A failed / queued item has no finalPath yet, but its saved parts (the
    // resume folder next to where the file will be) are still its own.
    if (it.outputRoot) {
      try {
        const exp = organizer.expectedPath(it.outputRoot, { series: it.series, season: it.season, episode: it.episode }, '.mp4');
        if (exp && exp !== it.finalPath) owned.push({ prefix: exp, label: it.label, status: it.status });
      } catch (e) { /* no expected path: nothing to protect */ }
    }
  }
  // Windows paths compare without case ("Season 1" = "season 1"): a queued
  // download's .part must never look unowned over a letter's case.
  const canon = (x) => {
    const r = path.resolve(String(x || ''));
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  for (const o of owned) o.key = canon(o.prefix);
  const ownerOf = (p) => {
    const c = canon(p);
    return owned.find((o) => c === o.key || c.startsWith(o.key + '.') || c.startsWith(o.key + path.sep));
  };
  return ownerOf;
}

function stagingReport(opts = {}) {
  const root = engineconfig.stagingPath();
  const info = stagingInfo();
  const files = stagingWalk(root);
  const ownerOf = stagingOwners();
  const libRoots = knownLibraryRoots();
  const groups = { active: [], inLibrary: [], junk: [], unplaced: [], other: [] };
  organizer.withScanCache(() => {
    for (const f of files) {
      const o = ownerOf(f.path);
      const row = { path: f.path, bytes: f.bytes, modified: f.mtime ? new Date(f.mtime).toISOString() : null };
      if (o) {
        groups.active.push(Object.assign(row, { item: o.label, status: o.status }));
        continue;
      }
      if (f.dir || STAGING_JUNK.test(f.path)) {
        groups.junk.push(row);
        continue;
      }
      if (!STAGING_VIDEO.test(f.path)) {
        groups.other.push(row);
        continue;
      }
      const meta = stagingMeta(root, f.path);
      let hit = null;
      if (meta && meta.episode != null) {
        for (const r of libRoots) {
          try {
            const x = organizer.existingEpisodeFile(r, meta);
            if (x && path.resolve(x) !== path.resolve(f.path)) {
              hit = x;
              break;
            }
          } catch (e) { /* unreadable drive: not proof */ }
        }
      }
      if (hit) groups.inLibrary.push(Object.assign(row, { libraryFile: hit }));
      else groups.unplaced.push(row);
    }
  });
  const sum = (list) => list.reduce((n, x) => n + (x.bytes || 0), 0);
  const report = {
    staging: root,
    drive: { totalBytes: info.totalBytes || 0, freeBytes: info.freeBytes || 0 },
    stagingBytes: sum(files),
    libraryRoots: libRoots,
    groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, { count: v.length, bytes: sum(v), files: v.sort((a, b) => b.bytes - a.bytes) }]))
  };
  report.otherDataOnDriveBytes = Math.max(0, (report.drive.totalBytes - report.drive.freeBytes) - report.stagingBytes);
  // The automatic daily run only removes leftovers older than a day.
  const oldEnough = (row) => !(opts.minAgeMs > 0) || (row.modified && Date.now() - Date.parse(row.modified) > opts.minAgeMs);
  if (opts.apply) {
    let deleted = 0;
    let freed = 0;
    const failedPaths = [];
    for (const row of [...groups.inLibrary, ...groups.junk]) {
      // Re-check ownership right before deleting: a download may have
      // started since the report was built.
      if (ownerOf(row.path)) continue;
      if (!oldEnough(row)) continue;
      try {
        fs.rmSync(row.path, { recursive: true, force: true });
        deleted += 1;
        freed += row.bytes || 0;
        try { library.audit('staging-cleanup', row.path, row.libraryFile ? `already in library: ${row.libraryFile}` : 'capture leftover'); } catch (e) { /* ignore */ }
      } catch (e) {
        failedPaths.push(row.path);
      }
    }
    // Empty series / season folders left behind.
    const prune = (dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) if (e.isDirectory()) prune(path.join(dir, e.name));
      try {
        if (dir !== root && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch (e) { /* ignore */ }
    };
    prune(root);
    report.cleaned = { deleted, freedBytes: freed, failed: failedPaths };
  }
  return report;
}

// Everything that says whether the engine is really working, in one answer
// (scripts/engine-check.js prints it as a checklist):
//   libraries - every library the engine knows (watch list + queue), each
//               folder with whether a typical episode could be placed there
//               and why not;
//   queue     - counts, failed items with their errors, items waiting for a
//               library folder, items held for later;
//   waiting   - the waiting-for-dub list size; freezes; staging space.
function doctor() {
  const libs = new Map();
  const addLib = (l) => {
    if (!l || !Array.isArray(l.locations) || !l.locations.length) return;
    const k = l.name || l.id || l.locations.join('|');
    const prev = libs.get(k);
    if (!prev || prev.locations.length < l.locations.length) libs.set(k, { name: l.name || String(k), locations: l.locations.slice() });
  };
  try { for (const s of require('./schedule').list()) addLib(s.library); } catch (e) { /* none */ }
  for (const it of manager.items) addLib(it.library);
  const EPISODE = 2 * 1024 ** 3; // a typical 1080p episode
  const libraries = [...libs.values()].map((l) => {
    let folders = [];
    try { folders = placer.folderReasons(l, EPISODE); } catch (e) { folders = ['check failed: ' + e.message]; }
    return { name: l.name, folders, canPlace: folders.some((f) => /has room|free space not reported/.test(f)) };
  });
  const by = {};
  for (const it of manager.items) by[it.status] = (by[it.status] || 0) + 1;
  const now = Date.now();
  const failed = manager.items.filter((it) => it.status === 'failed').map((it) => ({ label: it.label, error: it.error || '' }));
  const noRoom = manager.items.filter((it) => it._noSpace && it.status !== 'done').map((it) => it.label);
  const held = manager.items.filter((it) => it.status === 'queued' && it._notBefore && it._notBefore > now)
    .map((it) => ({ label: it.label, minutes: Math.round((it._notBefore - now) / 60000), why: it.error || '' }));
  let freezes = null;
  try { freezes = require('./stallwatch').summary(); } catch (e) { freezes = null; }
  let pass = null;
  try { pass = require('./watcher').pass || null; } catch (e) { pass = null; }
  return {
    build: require('./build').ENGINE_BUILD,
    uptimeMin: Math.round(process.uptime() / 60),
    vpn: vpn.status(),
    watcher: { mode: watcherMode().dryRun ? 'report-only' : 'auto-download', pass },
    queue: { counts: by, failed, noRoom, held },
    waiting: pending.list().length,
    staging: stagingInfo(),
    reserveBytes: engineconfig.get().reserveBytes || 0,
    libraries,
    freezes,
    last24h: (() => { try { return manager.last24h(); } catch (e) { return null; } })()
  };
}

function health() {
  const pkg = require(path.join(__dirname, '..', '..', 'package.json'));
  return {
    name: 'webvideodownloader-engine',
    version: pkg.version,
    build: require('./build').ENGINE_BUILD,
    upgrades: (() => { try { return require('./upgrades').list().filter((x) => !x.problem).length; } catch (e) { return 0; } })(),
    last24h: (() => { try { return manager.last24h(); } catch (e) { return null; } })(),
    platform: process.platform,
    engineMode: process.argv.slice(1).includes('--engine'),
    vpn: vpn.status(),
    readOnly: library.isReadOnly(),
    queue: queueCounts(),
    staging: stagingInfo(),
    cloudflare: { configured: cfsolve.enabled(), solverUrl: cfsolve.solverBase() },
    // Engine freezes in the last 24 h (stallwatch.js): while frozen nothing
    // answers and the plugin shows the engine offline.
    freezes: (() => { try { return require('./stallwatch').summary(); } catch (e) { return null; } })()
  };
}

// ---- title (episode list + per-episode status) ----

function queuedKey(series, season, episode) {
  return [series, season == null ? '' : season, episode == null ? '' : episode].join('|');
}

function isQueued(series, season, episode) {
  const key = queuedKey(series, season, episode);
  return manager
    .snapshot()
    .some((it) => it.status !== 'cancelled' && queuedKey(it.series, it.season, it.episode) === key);
}

// Episode list for a pasted source URL, with each episode's status:
//   in-library  - a readable copy already exists (staging or a library folder)
//   queued      - already in the engine queue
//   missing     - nothing yet; selectable
async function title(sourceUrl, libraryLocations) {
  const url = String(sourceUrl || '').trim();
  if (!url) throw Object.assign(new Error('url is required'), { code: 'BAD_REQUEST', status: 400 });

  const det = await bulk.detectEpisodes(url, onLog, {});
  const ref = episodeRefFromUrl(url);
  const series = (ref && ref.title) || 'Unknown series';
  const season = det.season != null ? det.season : ref.season != null ? ref.season : 1;

  let list = det.list && det.list.length ? det.list.slice() : [];
  if (!list.length && det.max > 0) {
    for (let i = 1; i <= det.max; i++) list.push(i);
  }

  const locations = Array.isArray(libraryLocations) ? libraryLocations : [];
  const out = list.map((ep) => {
    const meta = { series, season, episode: ep };
    let status = 'missing';
    let foundPath = null;
    for (const loc of [engineconfig.stagingPath(), ...locations.map((l) => placer.toEnginePath(l))]) {
      try {
        const f = loc ? organizer.existingEpisodeFile(loc, meta) : null;
        if (f) {
          status = 'in-library';
          foundPath = f;
          break;
        }
      } catch (e) {
        // unreadable folder: ignore
      }
    }
    if (status === 'missing' && isQueued(series, season, ep)) status = 'queued';
    return { episode: ep, status, path: foundPath };
  });

  return {
    title: series,
    season,
    aired: det.aired || null,
    total: det.total || null,
    episodes: out
  };
}

// ---- jobs ----

function validateJob(job) {
  if (!job || typeof job !== 'object') throw Object.assign(new Error('job object required'), { code: 'BAD_REQUEST', status: 400 });
  if (!String(job.sourceUrl || '').trim()) throw Object.assign(new Error('sourceUrl is required'), { code: 'BAD_REQUEST', status: 400 });
  if (job.scope && !['full', 'seasons', 'episodes'].includes(job.scope)) {
    throw Object.assign(new Error('scope must be full, seasons or episodes'), { code: 'BAD_REQUEST', status: 400 });
  }
  if (job.scope === 'episodes') {
    if (!Array.isArray(job.selections) || !job.selections.length) {
      throw Object.assign(new Error('selections is required for scope=episodes'), { code: 'BAD_REQUEST', status: 400 });
    }
    for (const sel of job.selections) {
      if (!Array.isArray(sel.episodes) || !sel.episodes.length) {
        throw Object.assign(new Error('each selection needs a non-empty episodes array'), { code: 'BAD_REQUEST', status: 400 });
      }
    }
  }
}

async function submitJob(job) {
  validateJob(job);

  // Idempotency: the engine ignores a jobId it already accepted, so the
  // plugin (and an outbox retry after a lost reply) can safely resend.
  const jobId = job.jobId ? String(job.jobId) : '';
  if (jobId) {
    const accepted = loadAccepted();
    if (accepted[jobId]) return { accepted: true, duplicate: true, summary: accepted[jobId] };
    const running = inFlightJobs.get(jobId);
    if (running) {
      const first = await running;
      return { accepted: true, duplicate: true, summary: first.summary };
    }
  }
  const p = runJob(job);
  if (jobId) {
    inFlightJobs.set(jobId, p);
    p.then(() => inFlightJobs.delete(jobId), () => inFlightJobs.delete(jobId));
  }
  return p;
}

async function runJob(job) {

  const url = String(job.sourceUrl).trim();
  const ref = episodeRefFromUrl(url);
  const series = String(job.title || (ref && ref.title) || 'Unknown series').trim();
  const mode = job.mode === 'sub' ? 'sub' : 'dub';
  const staging = engineconfig.stagingPath();
  const lib = job.library && Array.isArray(job.library.locations) ? job.library : null;
  // Quality floor for this job: an explicit job value wins, otherwise the
  // global minimum-quality setting (default 1080). 0 means "best available".
  const globalMin = engineconfig.get().minQuality != null ? Number(engineconfig.get().minQuality) : 1080;
  const jobMin = job.minHeight != null ? Number(job.minHeight) : NaN;
  const minHeight = Number.isFinite(jobMin) && jobMin >= 0 ? jobMin : globalMin;
  const scope = job.scope || 'full';
  // Anime: the plugin sends anime:true and minHeight 0, so the source's own
  // resolution (often 720p) is accepted. TV/movies keep the 1080p floor.
  // A series opened from the TV tab is still anime when TMDB says so
  // (Animation from JP/CN/KR/TW - e.g. a Chinese donghua): it then gets the
  // strict English-dub rule and the anime sources, not Vidsrc's "prefer
  // English, else take what is there".
  let anime = !!job.anime;
  if (!anime && job.kind !== 'movie' && /^\d+$/.test(String(job.tmdb || '').trim())) {
    try {
      const info = await require('./tmdb').tmdbInfo(String(job.tmdb).trim(), 'tv');
      if (info && info.animeLike) {
        anime = true;
        onLog(`"${series}" is animation from ${'Japan/China/Korea/Taiwan'} on TMDB - handled as anime (English-dub-only DUB, Aniwave + Anime Village).`);
      }
    } catch (e) {
      // TMDB unreachable: keep the plugin's flag
    }
  }

  // Part 5: sign each library folder with the .mediadownloader marker so a
  // dropped NAS share can never silently collect finished files at its mount
  // point. Folders that are not mounted right now simply get no marker.
  if (lib) {
    const marks = placer.ensureMarkers(
      lib.locations.map((l) => placer.toEnginePath(l, engineconfig.get().pathMappings))
    );
    for (const m of marks) {
      if (!m.ok) onLog(`Library folder ${m.folder} is not ready (${m.reason}); it will be skipped until it is mounted.`);
    }
  }

  let queued = 0;
  let skipped = 0;
  let waiting = 0; // anime DUB episodes parked on the waiting-for-dub list

  // Season numbering of the target library (the plugin reads it from the
  // library's metadata settings): 'anime' = AniDB-style, the anime sites'
  // own seasons; 'tmdb' = TMDB's. Files are named in it, and the anime
  // sources translate only TMDB numbers.
  const numbering = job.numbering === 'anime' ? 'anime' : 'tmdb';
  const stamp = (rec) => {
    rec.numbering = numbering;
    rec.library = lib;
    rec.minHeight = minHeight;
    rec.jobId = job.jobId || null;
    rec.anime = anime;
    if (/^\d+$/.test(String(job.tmdb || '').trim())) rec.tmdb = String(job.tmdb).trim();
    return rec;
  };

  if (job.kind === 'movie') {
    // A movie is one file with no season/episode: <Library>/<Title>/<Title>.mp4
    // (organizer naming). Going through the episode path would name it
    // "<Title> S1E1" and file it under "Season 1".
    const r = await bulk.queueOne(
      stamp({ url, series, season: null, episode: null, mode, outputRoot: staging }),
      onLog
    );
    queued += r.queued;
    skipped += r.skipped;
  } else if (scope === 'episodes') {
    // Pick exact episodes. The pasted URL names one episode; the rest are
    // built from its template so S2E4..S2E11 all resolve.
    //
    // Anime: the requested (season, episode) pairs follow the authoritative
    // layout (Aniwave first, then AniList - the user's library is organized
    // that way), but a TMDB-keyed source (Vidsrc) needs TMDB's numbers.
    // Translate for the URL ONLY; the file keeps the authoritative numbers
    // so it lands in the season folder the user expects. Strictly additive:
    // the per-episode dedupe below still runs, and placement refuses to
    // touch anything already on the drive.
    // Job numbers ARE TMDB's (the plugin shows TMDB's seasons - the numbering
    // Jellyfin uses), so a TMDB-keyed source URL (Vidsrc) needs no
    // translation. The anime sources translate per episode themselves
    // (anime-layout.animeSourceEpisode).
    // AniDB-numbered library: the job's numbers are the anime sites'
    // seasons, but a Vidsrc URL is keyed by TMDB's (Link Click S3E1 is TMDB
    // S4E1; Vidsrc "3-1" is the Bridon Arc). Translate the URL only.
    let urlMap = null;
    if (numbering === 'anime' && /^\d+$/.test(String(job.tmdb || '').trim()) && require('./tmdb').isTmdbKeyedUrl(url)) {
      try { urlMap = await require('./tmdb').animeToTmdbMapper(String(job.tmdb).trim()); } catch (e) { urlMap = null; }
    }
    const dubTmdb = String(job.tmdb || '').trim() || String((ref && ref.tmdb) || '').trim();
    // Anime DUB: look the selection's dub status up FIRST on the anime
    // sources, one batch per season (Aniwave's list is one request; Anime
    // Village checks each episode once). The per-episode loop below then
    // reads the cache.
    if (anime && mode === 'dub') {
      for (const sel of job.selections) {
        const season = sel.season != null ? sel.season : (ref && ref.season) || 1;
        try {
          // TMDB numbers -> the anime sources' seasons (one batch per
          // source season; arc entries are Aniwave-only).
          const bySeason = new Map();
          for (const ep of sel.episodes.map(Number)) {
            const src = numbering === 'anime'
              ? await require('./tmdb').animeSourceForAnimeNumbering({ tmdb: dubTmdb, title: series, season, episode: ep })
              : await animelayout.animeSourceEpisode({ tmdb: dubTmdb, title: series, season, episode: ep });
            if (src.entry || src.season == null) continue;
            if (!bySeason.has(src.season)) bySeason.set(src.season, []);
            bySeason.get(src.season).push(src.episode);
          }
          for (const [s2, eps] of bySeason) {
            await require('./dubstatus').animevillageDubMap(series, s2, eps);
          }
        } catch (e) {
          // per-episode lookups below fall back to "unknown"
        }
      }
    }
    for (const sel of job.selections) {
      const season = sel.season != null ? sel.season : (ref && ref.season) || 1;
      // Optional episode titles ("1": "Pilot") so hand-named files are seen.
      const selNames = sel.epNames && typeof sel.epNames === 'object' ? sel.epNames : {};
      for (const ep of sel.episodes) {
        const m = urlMap ? urlMap(season, ep) : { season, episode: ep };
        const epUrl =
          require('./urltemplate').buildEpisodeUrl({ baseUrl: url, season: m.season, series }, m.episode) || url;
        const epName = selNames[ep] || selNames[String(ep)] || '';
        // Anime DUB: only episodes an anime source has dubbed are downloaded
        // now. The others wait for their dub (checked every 24 h), instead of
        // downloading the Japanese release. Unknown (network) is queued: the
        // download still refuses anything without proof of the English dub.
        if (anime && mode === 'dub') {
          let dubbed = null;
          try {
            dubbed = await require('./dubstatus').isDubbedForJob({
              numbering,
              tmdb: dubTmdb,
              srcSeason: m.season,
              srcEpisode: m.episode,
              title: series,
              season,
              episode: ep
            });
          } catch (e) {
            dubbed = null;
          }
          if (dubbed === false) {
            const label = organizer.buildBaseName({ series, season, episode: ep });
            // Already in the library (the plugin sends every selected episode
            // when its own library check had not finished): nothing to wait for.
            let have = null;
            try {
              const meta = { series, season, episode: ep };
              if (/^\d+$/.test(dubTmdb)) meta.tmdb = dubTmdb;
              for (const root of watcher.rootsFor({ outputRoot: staging, library: lib })) {
                have = organizer.withScanCache(() => organizer.existingEpisodeFile(root, meta, null, epName));
                if (have) break;
              }
            } catch (e) { have = null; }
            if (have) {
              skipped += 1;
              onLog(`${label}: already in the library - not added to the waiting-for-dub list.`);
              continue;
            }
            const isNew = pending.add({
              label,
              series,
              season,
              episode: ep,
              outputRoot: staging,
              baseUrl: epUrl,
              mode,
              library: lib,
              minHeight,
              anime: true,
              tmdb: dubTmdb,
              numbering,
              urlSeason: m.season,
              urlEpisode: m.episode,
              episodeName: epName
            });
            waiting += 1;
            onLog(`${label}: no English dub yet - added to the waiting-for-dub list${isNew === false ? ' (already there)' : ''}.`);
            continue;
          }
          if (dubbed === null) {
            onLog(
              `${organizer.buildBaseName({ series, season, episode: ep })}: English-dub status unknown (the source lookup failed) - ` +
                'queued; the download still refuses a non-English copy.'
            );
          }
        }
        const r = await bulk.queueOne(
          stamp({ url: epUrl, series, season, episode: ep, mode, outputRoot: staging, episodeName: epName }),
          onLog
        );
        queued += r.queued;
        skipped += r.skipped;
      }
    }
  } else {
    // full / seasons: let bulk auto-detect the episode count per season.
    const entries = [{ series, baseUrl: url, mode, startEp: '1', endEp: 'auto' }];
    if (scope === 'seasons' && Array.isArray(job.selections)) {
      entries.length = 0;
      for (const sel of job.selections) {
        entries.push({
          series,
          baseUrl: url,
          season: sel.season != null ? sel.season : (ref && ref.season) || 1,
          mode,
          startEp: '1',
          endEp: 'auto',
          episodeNames: sel.epNames && typeof sel.epNames === 'object' ? sel.epNames : {}
        });
      }
    }
    const r = await bulk.startBatch(entries, staging, onLog, {
      stopRunOnFail: false,
      library: lib,
      minHeight,
      anime,
      numbering,
      tmdb: /^\d+$/.test(String(job.tmdb || '').trim()) ? String(job.tmdb).trim() : null,
      jobId: job.jobId || null
    });
    queued += r.queued;
    skipped += r.skipped;
  }

  // "Keep watching this series" -> the watcher pulls new episodes daily.
  // Any title that is ALREADY IN THE LIBRARY is watched automatically (new
  // episodes, new seasons, or a re-pull if the copy ever goes missing) - no
  // manual checkbox needed. (Movies included: the daily check just confirms
  // the file is still there.) Only an EXPLICIT opt-out (noWatch:true, sent
  // when the user unchecks the box) stops the auto-watch - a plain
  // watch:false is just "unchecked", which the old UI leaves in its default
  // state, so the library rule still applies for it.
  const optedOut = job.noWatch === true;
  // An anime with episodes waiting for their dub is always watched (unless
  // explicitly opted out), so the daily pass picks the dubs - and the next
  // season - up on its own.
  const dubWatch = waiting > 0 && job.kind !== 'movie';
  // TMDB id for the daily "what has aired" check: from the job, else parsed
  // out of the source URL (Vidsrc embeds carry it in the path). Stored on the
  // schedule entry so the watcher can ask TMDB instead of guessing from the
  // source page.
  let watchTmdb = String(job.tmdb || '').trim() || String((ref && ref.tmdb) || '').trim();
  if (!watchTmdb) {
    try { watchTmdb = require('./sites/findtitle').idFromPlayerUrl(url).tmdb || ''; } catch (e) { watchTmdb = ''; }
  }
  const watchImdb = String(job.imdb || '').trim() || String((ref && ref.imdb) || '').trim() || '';
  const manualWatch = (job.watch === true || dubWatch) && job.kind !== 'movie';
  if (!optedOut && !manualWatch) {
    let onDisk = false;
    const roots = [staging];
    if (lib && Array.isArray(lib.locations)) {
      for (const l of lib.locations) {
        try {
          roots.push(placer.toEnginePath(l, engineconfig.get().pathMappings));
        } catch (e) {
          // unreadable location
        }
      }
    }
    for (const r of roots) {
      try {
        if (r && organizer.titleOnDisk(r, series)) {
          onDisk = true;
          break;
        }
      } catch (e) {
        // unreadable folder
      }
    }
    if (onDisk) {
      const { template, season } = bulk.entryTemplate({ baseUrl: url, season: (ref && ref.season) || null });
      schedule.add({
        series,
        season,
        mode,
        template,
        baseUrl: url,
        outputRoot: staging,
        library: lib,
        minHeight,
        anime: !!job.anime,
        animeLike: anime && !job.anime,
        numbering,
        tmdb: watchTmdb,
        imdb: watchImdb,
        movie: job.kind === 'movie'
      });
      onLog(`"${series}" is already in your library - added to the watch list automatically (new episodes and seasons).`);
    }
  } else if (!optedOut && manualWatch) {
    const { template, season } = bulk.entryTemplate({ baseUrl: url, season: (ref && ref.season) || null });
    schedule.add({
      series,
      season,
      mode,
      template,
      baseUrl: url,
      outputRoot: staging,
      library: lib,
      minHeight,
      anime: !!job.anime,
      animeLike: anime && !job.anime,
      numbering,
      tmdb: watchTmdb,
      imdb: watchImdb,
      movie: job.kind === 'movie'
    });
    onLog(`Watching "${series}" for new episodes.`);
  }

  const summary = {
    queued,
    skipped,
    waiting,
    series,
    mode,
    scope: job.kind === 'movie' ? 'movie' : scope,
    at: new Date().toISOString()
  };
  if (job.jobId) recordAccepted(String(job.jobId), summary);
  return { accepted: true, duplicate: false, summary };
}

// ---- queue controls ----

// Daily: delete only what the manual cleanup would (copies already in the
// library, leftovers no queue item owns), and only leftovers older than a
// day. Logged when it freed anything.
// ---- finished episodes left in staging ----
// The queue starts empty after a restart. A finished, checked episode that
// was still waiting for a library folder then belonged to nothing: no one
// placed it, and 184 of them (Naruto Shippuden, Link Click...) filled the
// staging drive until every new download was held. These are placed here:
// the library comes from the note the queue leaves next to the file
// (<file>.place.json), else the watch-list entry of that show, else the one
// library that already has a folder for it. Nothing is ever deleted unplaced.
const PLACE_NOTE = '.place.json';
let strandedBusy = false;
function strandedLibraries() {
  const libs = new Map();
  const add = (l) => {
    if (!l || !Array.isArray(l.locations) || !l.locations.length) return;
    const k = l.name || l.id || l.locations.join('|');
    const prev = libs.get(k);
    if (!prev || prev.locations.length < l.locations.length) libs.set(k, l);
  };
  try { schedule.list().forEach((x) => add(x.library)); } catch (e) { /* none */ }
  try { pending.list().forEach((x) => add(x.library)); } catch (e) { /* none */ }
  for (const it of manager.items || []) add(it.library);
  return [...libs.values()];
}
async function placeStranded() {
  if (strandedBusy) return { placed: 0, left: 0, busy: true };
  strandedBusy = true;
  const done = require('./stallwatch').doing('placing finished episodes left in staging');
  const out = { placed: 0, left: 0, unknown: [] };
  try {
    const root = engineconfig.stagingPath();
    // Notes whose file is gone (placed by the queue itself): drop them.
    for (const f of stagingWalk(root)) {
      if (!f.dir && f.path.endsWith(PLACE_NOTE) && !fs.existsSync(f.path.slice(0, -PLACE_NOTE.length))) {
        try { fs.unlinkSync(f.path); } catch (e) { /* ignore */ }
      }
    }
    // One file at a time, yielding between them: one pass over every file
    // against every network library folder held the engine for 30-40 s at
    // a time (the plugin showed it offline).
    const ownerOf = stagingOwners();
    const rows = stagingWalk(root).filter((f) => !f.dir && STAGING_VIDEO.test(f.path) && !STAGING_JUNK.test(f.path) && !ownerOf(f.path));
    if (!rows.length) return out;
    const libs = strandedLibraries();
    const watch = (() => { try { return schedule.list(); } catch (e) { return []; } })();
    const full = new Set();
    const seriesHere = new Map(); // "<folder>|<series>" -> bool, once per run
    const hasSeries = (loc, meta) => {
      const k = loc + '|' + meta.series;
      if (!seriesHere.has(k)) {
        let hit = false;
        try { hit = !!organizer.existingSeriesFolder(placer.toEnginePath(loc), meta); } catch (e) { hit = false; }
        seriesHere.set(k, hit);
      }
      return seriesHere.get(k);
    };
    for (const row of rows) {
      await new Promise((r) => setTimeout(r, 250));
      const file = row.path;
      if (!fs.existsSync(file)) continue;
      // Picked up by a queue item meanwhile (it places it itself).
      if (stagingOwners()(file)) continue;
      const meta = stagingMeta(root, file);
      if (!meta || meta.episode == null) { out.left += 1; continue; }
      let note = null;
      try { note = JSON.parse(fs.readFileSync(file + PLACE_NOTE, 'utf8')); } catch (e) { note = null; }
      let lib = note && note.library;
      let tmdb = note && note.tmdb;
      if (!lib) {
        const w = watch.find((x) => x.library && showName(x.series) === showName(meta.series));
        if (w) { lib = w.library; tmdb = tmdb || w.tmdb; }
      }
      if (!lib) {
        const hits = libs.filter((l) => l.locations.some((loc) => hasSeries(loc, meta)));
        if (hits.length === 1) lib = hits[0];
      }
      if (!lib) {
        out.left += 1;
        if (!out.unknown.includes(meta.series)) out.unknown.push(meta.series);
        continue;
      }
      const libName = lib.name || 'the library';
      if (full.has(libName)) { out.left += 1; continue; }
      // Already on one of this library's drives: not placed twice (the
      // daily staging cleanup removes the copy).
      let have = null;
      organizer.withScanCache(() => {
        for (const loc of lib.locations) {
          try { have = organizer.existingEpisodeFile(placer.toEnginePath(loc), meta); } catch (e) { have = null; }
          if (have) break;
        }
      });
      if (have) continue;
      const item = {
        library: lib,
        series: (note && note.series) || meta.series,
        season: note && note.season != null ? note.season : meta.season,
        episode: note && note.episode != null ? note.episode : meta.episode,
        tmdb: tmdb || null,
        episodeName: (note && note.episodeName) || '',
        minHeight: (note && note.minHeight) || 0,
        presenceAlt: (note && note.presenceAlt) || undefined
      };
      try {
        await placer.placeItem(item, file);
        out.placed += 1;
        try { fs.unlinkSync(file + PLACE_NOTE); } catch (e) { /* none */ }
      } catch (e) {
        out.left += 1;
        if (e && e.code === 'NO_SPACE') full.add(libName);
        else onLog(`Could not place "${path.basename(file)}" from staging: ${(e && e.message) || e}`);
      }
    }
    if (out.placed) onLog(`Placed ${out.placed} finished episode(s) that were waiting in staging onto the library${out.left ? `; ${out.left} still wait` : ''}.`);
    if (out.unknown.length) onLog(`Staging holds finished episodes of ${out.unknown.slice(0, 5).map((x) => `"${x}"`).join(', ')}${out.unknown.length > 5 ? ` and ${out.unknown.length - 5} more show(s)` : ''} with no library known (not on the watch list, no folder for it yet) - left in staging.`);
    return out;
  } finally {
    done();
    strandedBusy = false;
  }
}

let stagingTimer = null;
let strandedTimer = null;
function startStagingAutoClean() {
  if (!strandedTimer) {
    const go = () => { placeStranded().catch((e) => onLog('Placing staged episodes failed: ' + ((e && e.message) || e))); };
    const firstPlace = setTimeout(go, 2 * 60 * 1000);
    if (firstPlace.unref) firstPlace.unref();
    strandedTimer = setInterval(go, 15 * 60 * 1000);
    if (strandedTimer.unref) strandedTimer.unref();
  }
  if (stagingTimer) return;
  const run = () => {
    const done = require('./stallwatch').doing('daily staging cleanup (checks each staging file against the library drives)');
    try {
      const r = stagingReport({ apply: true, minAgeMs: 24 * 3600 * 1000 });
      const c = r && r.cleaned;
      if (c && c.deleted) onLog(`Staging cleanup: ${c.deleted} leftover(s) removed, ${(c.freedBytes / 1024 ** 3).toFixed(1)} GB freed (only copies already in the library and day-old leftovers).`);
    } catch (e) {
      onLog('Staging cleanup skipped: ' + ((e && e.message) || e));
    } finally {
      done();
    }
  };
  const first = setTimeout(run, 30 * 60 * 1000);
  if (first.unref) first.unref();
  stagingTimer = setInterval(run, 24 * 3600 * 1000);
  if (stagingTimer.unref) stagingTimer.unref();
}

function queueSnapshot() {
  return {
    counts: queueCounts(),
    items: manager.snapshot()
  };
}

function queuePause() {
  manager.pause();
  return { paused: true };
}
function queueResume() {
  manager.resume();
  return { paused: false };
}
function queueStop() {
  return manager.stopAll('Stopped via API');
}
function queueRemove(id) {
  // Queue ids are numbers; the HTTP route hands us a string.
  const n = Number(id);
  manager.removeByIds([Number.isFinite(n) ? n : id]);
  return { removed: true };
}
function queueRetry(id) {
  // A failed item: reset its attempts and put it back in the queue.
  const r = manager.retry(id);
  if (r === false) throw Object.assign(new Error('queue item not found: ' + id), { code: 'NOT_FOUND', status: 404 });
  return { retried: r === true, active: r === null };
}

// ---- waiting for dub ----

// The waiting-for-dub list as it really is. Entries used to stay until the
// next daily pass (up to 24 h) after their episode was downloaded or landed
// on disk some other way, episodes whose dub came out showed as waiting while
// they downloaded, and one episode parked under both numberings (TMDB S4E7
// and the AniDB-numbered library's S3E7) counted twice. Reading the list
// reconciles it in the background (at most once a minute):
//   on disk (any library drive / staging)       -> removed
//   in the queue (its dub is out, downloading)  -> state 'downloading'
//   the same TMDB episode under two numberings  -> the newer entry kept
const WAIT_RECON_MS = 60 * 1000;
let waitReconAt = 0;
let waitRecon = null;
function waitingList() {
  if (!waitRecon && Date.now() - waitReconAt > WAIT_RECON_MS) {
    waitReconAt = Date.now();
    waitRecon = reconcileWaiting()
      .catch((e) => onLog('Waiting-for-dub check failed: ' + ((e && e.message) || e)))
      .finally(() => { waitRecon = null; });
  }
  return pending.list();
}

async function reconcileWaiting() {
  const done = require('./stallwatch').doing('waiting-for-dub list: checking the library drives');
  try {
    return await reconcileWaitingInner();
  } finally {
    done();
  }
}
async function reconcileWaitingInner() {
  const items = pending.list();
  if (!items.length) return { removed: 0 };
  const idOf = (x) => pending.constructor.identity(x);
  const ACTIVE = new Set(['queued', 'ready', 'resolving', 'downloading', 'verifying', 'placing', 'paused']);
  const busy = new Set(manager.items.filter((i) => ACTIVE.has(i.status)).map(idOf));
  const tmdbMod = require('./tmdb');
  const remove = [];
  const states = {};
  const removedLabels = [];
  await organizer.withScanCacheAsync(async () => {
    for (const it of items) {
      // Yield after every entry: each one reads folders on the network
      // drives, and 20 in a row held the engine for up to 18 s.
      await new Promise((r) => setImmediate(r));
      states[it.key] = busy.has(idOf(it)) ? 'downloading' : 'waiting';
      const meta = { series: it.series, season: it.season, episode: it.episode };
      if (/^\d+$/.test(String(it.tmdb || '').trim())) {
        meta.tmdb = String(it.tmdb).trim();
        try {
          meta.alt = await tmdbMod.episodeAlternates(meta.tmdb, { anime: !!it.anime, numbering: it.numbering }, it.season, it.episode);
        } catch (e) {
          meta.alt = null;
        }
      }
      for (const root of watcher.rootsFor(it)) {
        let hit = null;
        try { hit = root && organizer.existingEpisodeFile(root, meta); } catch (e) { hit = null; }
        if (hit) {
          remove.push(it.key);
          removedLabels.push(it.label || `${it.series} S${it.season}E${it.episode}`);
          break;
        }
      }
    }
  });
  // One TMDB episode under two numberings: keep the newer entry.
  const byPair = new Map();
  const mappers = new Map();
  for (const it of items) {
    if (remove.includes(it.key) || !/^\d+$/.test(String(it.tmdb || '').trim())) continue;
    let pair = { season: Number(it.season), episode: Number(it.episode) };
    if (it.numbering === 'anime') {
      if (!mappers.has(it.tmdb)) {
        let m = null;
        try { m = await tmdbMod.animeToTmdbMapper(String(it.tmdb)); } catch (e) { m = null; }
        mappers.set(it.tmdb, m);
      }
      const m = mappers.get(it.tmdb);
      if (!m) continue; // the TMDB pair is not known: never guess
      pair = m(it.season, it.episode);
    }
    const k = `${it.tmdb}|${pair.season}|${pair.episode}|${it.mode || 'dub'}`;
    const prev = byPair.get(k);
    if (!prev) {
      byPair.set(k, it);
      continue;
    }
    const older = (it.addedAt || 0) >= (prev.addedAt || 0) ? prev : it;
    remove.push(older.key);
    removedLabels.push(`${older.label || older.series} (listed twice)`);
    if (older === prev) byPair.set(k, it);
  }
  const n = pending.applyReconcile({ remove, states });
  if (n) onLog(`Waiting for dub: ${n} entr${n === 1 ? 'y' : 'ies'} removed (already in the library or listed twice): ${removedLabels.slice(0, 8).join(', ')}${removedLabels.length > 8 ? ', ...' : ''}.`);
  return { removed: n };
}
function waitingRemove(key) {
  return { removed: pending.remove(key) };
}

// ---- schedules (keep watching) ----

// Watcher mode. Report-only (watchDryRun true) is the DEFAULT: the scanner
// verifies and reports before it is allowed to spend any bandwidth. The
// Watching tab's toggle flips it off once the user trusts the reports.
function watcherMode() {
  const c = engineconfig.get() || {};
  return { dryRun: c.watchDryRun !== false };
}

function watcherModeSet(patch) {
  const dryRun = !!(patch && patch.dryRun);
  engineconfig.set({ watchDryRun: dryRun });
  return { dryRun };
}

function schedulesList() {
  return schedule.list();
}
function schedulesAdd(spec) {
  const { template, season } = bulk.entryTemplate({
    baseUrl: spec.baseUrl,
    season: spec.season
  });
  const specKey = {
    series: spec.series,
    season,
    mode: spec.mode || 'dub',
    template: template || spec.template,
    baseUrl: spec.baseUrl,
    library: spec.library || null,
    minHeight: Number(spec.minHeight) || 0,
    // schedule.add() stores these; dropping them here forced the watcher to
    // re-derive the TMDB id from the URL on the first pass. Forward them so an
    // API add lands fully specified.
    tmdb: spec.tmdb ? String(spec.tmdb) : null,
    imdb: spec.imdb ? String(spec.imdb) : null,
    anime: spec.anime != null ? !!spec.anime : null,
    movie: spec.movie != null ? !!spec.movie : null
  };
  // The library's season numbering ('anime' = AniDB-style) travels with the
  // entry: new episodes are checked and named in it.
  if (spec.numbering === 'anime' || spec.numbering === 'tmdb') specKey.numbering = spec.numbering;
  const added = schedule.add(Object.assign({}, specKey, {
    outputRoot: spec.outputRoot || engineconfig.stagingPath()
  }));
  return { added, key: schedule.constructor.key(specKey) };
}
// Removing a show from the watch list also drops what it had set going: its
// episodes still in the queue (a running download is stopped) and its
// waiting-for-dub entries - those were queued again every day, so a removed
// show kept downloading. Finished files are never touched. Nothing is
// dropped while another watch entry for the same show remains.
const showName = (x) => String(x || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function schedulesRemove(key) {
  const entry = schedule.list().find((x) => x.key === key) || null;
  const removed = schedule.remove(key);
  const out = { removed, queueRemoved: 0, waitingRemoved: 0 };
  if (!removed || !entry) return out;
  const tmdb = entry.tmdb ? String(entry.tmdb) : '';
  const name = showName(entry.series);
  const same = (x) => (tmdb && x.tmdb && String(x.tmdb) === tmdb) || (name && showName(x.series) === name);
  if (schedule.list().some(same)) return out; // still watched under another entry
  const ids = manager.items.filter((it) => it.status !== 'done' && same(it)).map((it) => it.id);
  if (ids.length) manager.removeByIds(ids);
  out.queueRemoved = ids.length;
  for (const w of pending.list().filter(same)) {
    if (pending.remove(w.key)) out.waitingRemoved += 1;
  }
  if (out.queueRemoved || out.waitingRemoved) {
    onLog(`"${entry.series}" removed from the watch list: ${out.queueRemoved} episode(s) taken off the queue, ${out.waitingRemoved} off the waiting-for-dub list (files already downloaded are kept).`);
  }
  return out;
}

// Opt-out ("frozen") safety net. riskSeries is a set of TMDB ids whose disk
// layout does not match the source's season split (arc-organized long anime).
// While a title's id is in the list the watcher reports it as frozen and
// downloads nothing for it. Clearing a specific title (frozen:false) overrides
// the list once its layout is aligned - so alignment is a per-title decision.
function riskSeriesGet() {
  try { return (engineconfig.get() || {}).riskSeries || []; } catch (e) { return []; }
}
function riskSeriesSet(ids) {
  const list = Array.isArray(ids) ? ids.map((x) => String(x)).filter(Boolean) : [];
  engineconfig.set({ riskSeries: list });
  return { riskSeries: riskSeriesGet() };
}
function schedulesFreeze(spec) {
  const frozen = !!(spec && spec.frozen);
  let n = 0;
  if (spec && spec.key != null) n += schedule.setFrozen(String(spec.key), frozen) ? 1 : 0;
  if (spec && spec.tmdb != null) n += schedule.setFrozenByTmdb(spec.tmdb, frozen);
  return { frozen, updated: n };
}
function frozenReport() {
  const risk = riskSeriesGet();
  const watched = schedule.list().map((s) => {
    const by = s.frozen === true ? 'explicit' : s.frozen === false ? null : (risk.includes(String(s.tmdb)) ? 'policy' : null);
    return { key: s.key, series: s.series, tmdb: s.tmdb || '', frozen: by != null, frozenBy: by };
  });
  return { riskSeries: risk, watched };
}
// "Check for new episodes now": the waiting-for-dub list first (a dub that
// came out today downloads now, not at the next daily pass), then the watch
// list - the same order as the daily pass.
async function schedulesCheckNow() {
  try {
    await watcher.checkNow();
  } catch (e) {
    // the watch list still runs
  }
  return watcher.checkSchedules();
}

// ---- settings ----

function settingsGet() {
  const c = engineconfig.get();
  return {
    port: c.port,
    bind: c.bind,
    stagingPath: engineconfig.stagingPath(),
    reserveBytes: c.reserveBytes,
    fillMode: c.fillMode,
    pathMappings: c.pathMappings,
    minQuality: c.minQuality != null ? c.minQuality : 1080,
    jellyfin: { baseUrl: c.jellyfin.baseUrl, apiKey: c.jellyfin.apiKey ? 'set' : '' },
    readOnly: library.isReadOnly(),
    vpn: vpn.status(),
    // Cloudflare solver (FlareSolverr-compatible). When configured, challenged
    // pages are cleared automatically (no on-screen checkbox) and the CF-gated
    // catalogs become a popup-free backup. `reachable` is a live probe.
    cloudflare: { solverUrl: (c.cloudflare && c.cloudflare.solverUrl) || '' }
  };
}

async function settingsGetAsync() {
  const base = settingsGet();
  try {
    base.cloudflare = await cfsolve.status();
  } catch (e) {
    base.cloudflare = { configured: false, solverUrl: (engineconfig.get().cloudflare && engineconfig.get().cloudflare.solverUrl) || '' };
  }
  return base;
}

const badSetting = (msg) => Object.assign(new Error(msg), { code: 'BAD_REQUEST', status: 400 });

// Every field is checked BEFORE anything is saved: a bad port or bind address
// saved here would stop the API from listening on the next start, and the
// engine could then only be fixed by hand-editing engine.json.
function settingsPut(patch) {
  const allowed = {};
  if (patch && patch.port !== undefined) {
    const port = Number(patch.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw badSetting('port must be a whole number from 1 to 65535');
    allowed.port = port;
  }
  if (patch && patch.bind !== undefined) {
    const bind = String(patch.bind || '').trim();
    if (!bind || /\s/.test(bind)) throw badSetting('bind must be an IP address or host name (e.g. 0.0.0.0 or 127.0.0.1)');
    allowed.bind = bind;
  }
  if (patch && patch.stagingPath !== undefined) {
    if (patch.stagingPath != null && typeof patch.stagingPath !== 'string') throw badSetting('stagingPath must be a folder path');
    allowed.stagingPath = String(patch.stagingPath || '').trim();
  }
  if (patch && patch.reserveBytes !== undefined) {
    const rb = Number(patch.reserveBytes);
    if (!Number.isFinite(rb) || rb < 0) throw badSetting('reserveBytes must be a number of bytes, 0 or more');
    allowed.reserveBytes = Math.floor(rb);
  }
  if (patch && patch.fillMode !== undefined) {
    if (!['order', 'spread'].includes(patch.fillMode)) throw badSetting('fillMode must be "order" or "spread"');
    allowed.fillMode = patch.fillMode;
  }
  if (patch && patch.pathMappings !== undefined) {
    const list = patch.pathMappings;
    const ok = Array.isArray(list) && list.every((m) => m && typeof m.jellyfin === 'string' && typeof m.engine === 'string');
    if (!ok) throw badSetting('pathMappings must be a list of { jellyfin, engine } folder pairs');
    allowed.pathMappings = list.map((m) => ({ jellyfin: m.jellyfin.trim(), engine: m.engine.trim() }));
  }
  // A source site's address (they move): { aniwave|animevillage|nontongo: "https://host" | "" }.
  if (patch && patch.siteAddresses !== undefined) {
    const sa = patch.siteAddresses || {};
    const known = Object.keys(require('./siteaddress').KNOWN);
    for (const [k, v] of Object.entries(sa)) {
      if (!known.includes(k)) throw badSetting(`siteAddresses: unknown site "${k}" (one of ${known.join(', ')})`);
      const b = String(v || '').trim().replace(/\/+$/, '');
      if (b && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(b)) throw badSetting(`siteAddresses.${k} must be an address like https://site.example (no path)`);
      require('./siteaddress').adopt(k, b, 'set by hand');
    }
  }
  // Aniwave's address (it moves now and then): "https://host" or "" for the default.
  if (patch && patch.aniwaveBase !== undefined) {
    const b = String(patch.aniwaveBase || '').trim().replace(/\/+$/, '');
    if (b && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(b)) throw badSetting('aniwaveBase must be an address like https://aniwave.example (no path)');
    require('./siteaddress').adopt('aniwave', b, 'set by hand');
  }
  if (patch && patch.minQuality != null) {
    const q = Number(patch.minQuality);
    allowed.minQuality = Number.isFinite(q) && q >= 0 ? q : 1080;
  }
  if (patch && patch.jellyfin) {
    allowed.jellyfin = {};
    if (patch.jellyfin.baseUrl !== undefined) allowed.jellyfin.baseUrl = String(patch.jellyfin.baseUrl);
    if (patch.jellyfin.apiKey !== undefined) allowed.jellyfin.apiKey = String(patch.jellyfin.apiKey);
  }
  if (patch && patch.cloudflare && patch.cloudflare.solverUrl !== undefined) {
    allowed.cloudflare = { solverUrl: String(patch.cloudflare.solverUrl).trim() };
  }
  if (Object.keys(allowed).length) engineconfig.set(allowed);
  if (patch && typeof patch.readOnly === 'boolean') {
    library.setReadOnly(patch.readOnly);
    manager.wake(); // wake workers parked in read-only mode
  }
  return settingsGet();
}

// ---- Part 6: engine-side duplicate check ----
// Checks a title against the library folders + staging + the queue. The
// plugin calls this before showing any title, and the engine re-runs the same
// logic at queue time, so a job from curl or a stale outbox entry cannot
// create a duplicate either.
async function libraryCheck(payload) {
  const series = String((payload && payload.series) || '').trim();
  if (!series) throw Object.assign(new Error('series is required'), { code: 'BAD_REQUEST', status: 400 });
  const movie = payload.kind === 'movie';
  const season = !movie && payload.season != null ? payload.season : null;
  const episodes = !movie && Array.isArray(payload.episodes) && payload.episodes.length ? payload.episodes : [null];
  const locations = Array.isArray(payload.locations) ? payload.locations : [];
  const folders = [engineconfig.stagingPath(), ...locations.map((l) => placer.toEnginePath(l))];
  // Optional per-episode titles ("1": "Pilot"). Lets a hand-named file with no
  // number still count as present. Accepts an object keyed by episode number or
  // an array of { episode, name }.
  const epNames = {};
  if (payload && payload.epNames) {
    if (Array.isArray(payload.epNames)) {
      for (const it of payload.epNames) {
        if (it && it.episode != null && it.name) epNames[it.episode] = String(it.name);
      }
    } else if (typeof payload.epNames === 'object') {
      for (const k of Object.keys(payload.epNames)) {
        if (payload.epNames[k]) epNames[k] = String(payload.epNames[k]);
      }
    }
  }

  // 1) Resolve every episode's on-disk path first - cheap synchronous scans,
  //    done for ALL episodes before any probing starts.
  //    Each folder is listed once for the whole check (withScanCache), not
  //    once per episode - on a network share that was 10-20 s of a frozen
  //    engine for a season with nothing on disk.
  // Folder by [tmdb-N] id + the episode's other identities (absolute number,
  // TMDB pair), worked out before the synchronous scan.
  const tmdbId = /^\d+$/.test(String((payload && payload.tmdb) || '').trim()) ? String(payload.tmdb).trim() : '';
  const alts = new Map();
  if (tmdbId && !movie && season != null) {
    for (const ep of episodes) {
      if (ep == null) continue;
      try {
        alts.set(ep, await require('./tmdb').episodeAlternates(tmdbId, { anime: !!payload.anime, numbering: payload.numbering }, season, ep));
      } catch (e) {
        // no alternates: the plain check still runs
      }
    }
  }
  // In batches, yielding between them (withScanCacheAsync): a long season
  // (One Piece, 1180 episodes x 3 network drives) used to hold every other
  // engine request until the whole scan was done.
  const resolved = await organizer.withScanCacheAsync(async () => {
    const out = [];
    for (const ep of episodes) {
      out.push(resolveOne(ep));
      if (out.length % 40 === 0) await new Promise((r) => setImmediate(r));
    }
    return out;
  });
  function resolveOne(ep) {
    const meta = { series, season, episode: ep };
    if (tmdbId) meta.tmdb = tmdbId;
    if (alts.get(ep)) meta.alt = alts.get(ep);
    const epName = ep != null ? (epNames[ep] || epNames[String(ep)] || '') : '';
    let foundPath = null;
    for (const folder of folders) {
      try {
        if (!folder) continue;
        // A movie (no episode) is matched on its exact <Title>/<Title>.mp4 path.
        const f = ep != null || movie ? organizer.existingEpisodeFile(folder, meta, null, epName) : null;
        if (f) {
          foundPath = f;
          break;
        }
      } catch (e) {
        // unreadable folder
      }
    }
    return { ep, foundPath };
  }
  // 2) Probe the found files with limited parallelism. ffprobe is the slow
  //    part, and a 24-episode season used to wait on 24 SERIAL probes;
  //    four at a time keeps the disk/CPU happy while cutting the wait ~4x.
  //    verifyFile never rejects - it resolves with { probeOk:false } on error.
  const probes = new Array(resolved.length).fill(null);
  let nextProbe = 0;
  async function probeWorker() {
    while (nextProbe < resolved.length) {
      const i = nextProbe;
      nextProbe += 1;
      if (resolved[i].foundPath) probes[i] = await require('./verify').verifyFile(resolved[i].foundPath);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, resolved.length) }, () => probeWorker())
  );
  // 3) Assemble the answer in the original episode order.
  const floor = Number(payload.minHeight) || 0;
  const out = resolved.map((r, i) => {
    if (r.foundPath) {
      const probed = probes[i] || {};
      return {
        episode: r.ep,
        status: probed.probeOk && (!floor || probed.height >= floor) ? 'in-library' : 'low-quality',
        path: r.foundPath,
        height: probed.height || null,
        ours: library.isOurs(r.foundPath)
      };
    }
    if ((r.ep != null || movie) && isQueued(series, season, r.ep)) return { episode: r.ep, status: 'queued' };
    return { episode: r.ep, status: 'missing' };
  });
  return { series, season, episodes: out };
}

// ---- renumber files saved in the anime sources' season numbering ----
// Seasons and file names follow TMDB - the numbering Jellyfin shows. Files
// downloaded while the engine numbered anime seasons the way the anime sites
// do sit in the wrong Jellyfin season: Link Click's 2026 season was saved as
// "Season 3/Link Click S3E1.mp4", but TMDB's Season 3 is the Bridon Arc and
// the 2026 season is Season 4.
//
// Preview (apply:false) lists the moves; apply (apply:true + confirm: [from
// paths]) performs ONLY the confirmed moves that the preview still proposes.
// A season folder is proposed only on hard evidence that it uses the anime
// sites' numbering: an episode number TMDB's season of that number cannot
// have (Link Click "Season 3" holds E7-E10; TMDB's Season 3 has 6). Anything
// else is reported as ambiguous and left alone. Never overwrites, never
// deletes; a rename within the same drive.
async function libraryRenumber(payload) {
  const series = String((payload && payload.series) || '').trim();
  const tmdb = String((payload && payload.tmdb) || '').trim();
  if (!series || !/^\d+$/.test(tmdb)) {
    throw Object.assign(new Error('series and a TMDB id are required'), { code: 'BAD_REQUEST', status: 400 });
  }
  const locations = Array.isArray(payload.locations) ? payload.locations : [];
  const apply = payload.apply === true;
  const confirm = new Set((Array.isArray(payload.confirm) ? payload.confirm : []).map(String));

  const plan = await animelayout.animeSourcePlan(tmdb, series);
  const counts = await animelayout.tmdbSeasonCounts(tmdb).catch(() => null);
  if (!plan || !counts) {
    return { series, moves: [], ambiguous: [], conflicts: [], applied: [], unknown: true,
      reason: 'Could not compare with the anime sources right now (TMDB key or Aniwave unreachable).' };
  }
  const tmdbCount = new Map(counts.map((c) => [c.season, c.episodes]));
  // Target numbering = the library's: 'tmdb' (TheMovieDb metadata) renames
  // files saved in the anime sites' numbering to TMDB's; 'anime' (AniDB /
  // AniList metadata) renames TMDB-numbered files to the anime sites'.
  const toAnime = payload.numbering === 'anime';
  const remapped = new Set();
  let animeCount = new Map();
  if (toAnime) {
    const catalog = await animelayout.aniwaveCatalogSeasons(series).catch(() => null);
    if (!catalog) {
      return { series, moves: [], ambiguous: [], conflicts: [], applied: [], unknown: true,
        reason: 'Could not read the anime sites\' seasons right now.' };
    }
    animeCount = new Map(animelayout.animeSeasonsFromPlan(plan, catalog, counts).map((x) => [x.season, x.episodes]));
    // TMDB seasons whose episodes are a different anime season/episode.
    for (const [ts, list] of Object.entries(plan)) {
      for (const seg of list) {
        if (seg.entry || seg.awSeason !== Number(ts) || seg.start !== 0) remapped.add(Number(ts));
      }
    }
  } else {
    // Catalog seasons whose episodes are a DIFFERENT TMDB season/episode.
    for (const [ts, list] of Object.entries(plan)) {
      for (const seg of list) {
        if (seg.awSeason != null && (seg.awSeason !== Number(ts) || seg.start !== 0)) remapped.add(seg.awSeason);
      }
    }
  }
  // How many episodes the CURRENT folder's season can have in the numbering
  // the files would be in if they were already right.
  const targetCount = (n) => (toAnime ? animeCount.get(n) || 0 : tmdbCount.get(n) || 0);

  const files = [];
  organizer.withScanCache(() => {
    for (const loc of locations) {
      const folder = placer.toEnginePath(loc);
      if (!folder) continue;
      for (const f of organizer.listSeriesVideoFiles(folder, series)) {
        const dirSeason = organizer.seasonFromName(path.basename(path.dirname(f)));
        const nameSe = path.basename(f).match(/s0*(\d{1,3})[eE]\d{1,4}(?!\d)/i);
        const season = dirSeason != null ? dirSeason : nameSe ? parseInt(nameSe[1], 10) : null;
        const episode = organizer.episodeNumberFromName(path.basename(f));
        if (season != null && season > 0 && episode > 0) files.push({ path: f, season, episode });
      }
    }
  });

  const moves = [];
  const ambiguous = [];
  const conflicts = [];
  const targets = new Set();
  for (const n of [...remapped].sort((a, b) => a - b)) {
    const inSeason = files.filter((f) => f.season === n);
    if (!inSeason.length) continue;
    const maxEp = Math.max(...inSeason.map((f) => f.episode));
    const has = targetCount(n);
    if (!(maxEp > has)) {
      ambiguous.push({ season: n, files: inSeason.length,
        reason: `Season ${n} has ${inSeason.length} file(s), all numbered within the ${has} episode(s) that season has in ${toAnime ? 'the anime numbering' : 'TMDB\'s numbering'} - they may already be right; left alone.` });
      continue;
    }
    for (const f of inSeason) {
      let t = null;
      if (toAnime) {
        const src = animelayout.sourceEpisodeFromPlan(plan, n, f.episode);
        if (src && src.entry) {
          ambiguous.push({ season: n, files: 1,
            reason: `${path.basename(f.path)} is TMDB's "${src.entry.title}" E${src.episode}, which the anime numbering does not count as a season; left alone.` });
          continue;
        }
        t = src && src.season != null ? { season: src.season, episode: src.episode } : null;
      } else {
        t = animelayout.tmdbEpisodeFromPlan(plan, n, f.episode);
      }
      if (!t || (t.season === n && t.episode === f.episode)) continue;
      const seasonDir = path.dirname(f.path);
      const seriesDir = organizer.seasonFromName(path.basename(seasonDir)) != null ? path.dirname(seasonDir) : seasonDir;
      let targetDir = path.join(seriesDir, 'Season ' + t.season);
      try {
        const existing = fs.readdirSync(seriesDir, { withFileTypes: true })
          .find((d) => d.isDirectory() && organizer.seasonFromName(d.name) === t.season);
        if (existing) targetDir = path.join(seriesDir, existing.name);
      } catch (e) { /* new folder */ }
      const name = `${path.basename(seriesDir)} S${t.season}E${t.episode}${path.extname(f.path)}`;
      const to = path.join(targetDir, name);
      const move = { from: f.path, to, fromLabel: `S${n}E${f.episode}`, toLabel: `S${t.season}E${t.episode}` };
      if (fs.existsSync(to) || targets.has(to)) {
        conflicts.push(Object.assign(move, { reason: 'a file already exists at the new name' }));
        continue;
      }
      targets.add(to);
      moves.push(move);
    }
  }

  const applied = [];
  if (apply) {
    if (library.isReadOnly()) {
      throw Object.assign(new Error('Read-only mode is on: nothing was renamed.'), { code: 'BAD_REQUEST', status: 409 });
    }
    for (const m of moves) {
      if (!confirm.has(m.from)) continue;
      try {
        if (fs.existsSync(m.to)) {
          conflicts.push(Object.assign({}, m, { reason: 'appeared since the preview' }));
          continue;
        }
        const ours = library.isOurs(m.from);
        const size = fs.statSync(m.from).size;
        fs.mkdirSync(path.dirname(m.to), { recursive: true });
        fs.renameSync(m.from, m.to);
        if (ours) {
          library.forget(m.from);
          library.recordPlaced(m.to, size, 'renumber');
        }
        library.audit('renumbered', m.to, `from ${m.from}`);
        applied.push(m);
      } catch (e) {
        conflicts.push(Object.assign({}, m, { reason: e.message }));
      }
    }
    if (applied.length) {
      onLog(`Renamed ${applied.length} "${series}" file(s) to ${toAnime ? 'the anime (AniDB-style)' : 'TMDB\'s'} season numbering - the library's metadata numbering.`);
      const dirs = [...new Set(applied.map((m) => m.to))];
      for (const d of dirs.slice(0, 20)) {
        try { await placer.refreshJellyfin(engineconfig.get(), d); } catch (e) { /* scheduled scan still finds it */ }
      }
    }
  }
  return { series, numbering: toAnime ? 'anime' : 'tmdb', moves, ambiguous, conflicts, applied };
}

// ---- dry-run report: what we recognize vs. what is on disk, before downloading ----
// Read-only. For a series and (optionally) the episodes we are about to queue,
// reports:
//   - each requested episode: recognized (path) or missing;
//   - EVERY video file on disk for that series, and which requested episode (if
//     any) it satisfies - so files that do NOT line up with the selection are
//     visible ("unrecognized") instead of silently re-downloaded or skipped.
// This is the "let me eyeball it before I trust a download" check.
async function libraryReport(payload) {
  // Fully synchronous scan: list each folder once (see libraryCheck).
  return organizer.withScanCache(() => libraryReportScan(payload));
}

function libraryReportScan(payload) {
  const series = String((payload && payload.series) || '').trim();
  if (!series) throw Object.assign(new Error('series is required'), { code: 'BAD_REQUEST', status: 400 });
  const movie = payload.kind === 'movie';
  const season = !movie && payload.season != null ? payload.season : null;
  const episodes = !movie && Array.isArray(payload.episodes) && payload.episodes.length ? payload.episodes : [];
  const locations = Array.isArray(payload.locations) ? payload.locations : [];
  const folders = [engineconfig.stagingPath(), ...locations.map((l) => placer.toEnginePath(l))];

  // Optional per-episode titles ("1": "Pilot").
  const epNames = {};
  if (payload && payload.epNames) {
    if (Array.isArray(payload.epNames)) {
      for (const it of payload.epNames) {
        if (it && it.episode != null && it.name) epNames[it.episode] = String(it.name);
      }
    } else if (typeof payload.epNames === 'object') {
      for (const k of Object.keys(payload.epNames)) {
        if (payload.epNames[k]) epNames[k] = String(payload.epNames[k]);
      }
    }
  }

  const epsOut = [];
  const matchedPathToEp = new Map();
  for (const ep of episodes) {
    const meta = { series, season, episode: ep };
    const epName = ep != null ? (epNames[ep] || epNames[String(ep)] || '') : '';
    let foundPath = null;
    for (const folder of folders) {
      if (!folder) continue;
      try {
        const f = organizer.existingEpisodeFile(folder, meta, null, epName);
        if (f) {
          foundPath = f;
          break;
        }
      } catch (e) {
        // unreadable folder
      }
    }
    if (foundPath) matchedPathToEp.set(foundPath, { season, episode: ep });
    epsOut.push({
      episode: ep,
      season,
      name: epName || null,
      status: foundPath ? 'recognized' : 'missing',
      path: foundPath || null
    });
  }

  // Every on-disk video file for this series, tagged with the requested
  // episode it satisfies (if any). Files with matched:null do not correspond to
  // any requested episode - the ones worth a second look.
  const files = [];
  const seen = new Set();
  for (const folder of folders) {
    if (!folder) continue;
    for (const f of organizer.listSeriesVideoFiles(folder, series)) {
      if (seen.has(f)) continue;
      seen.add(f);
      files.push({ path: f, matched: matchedPathToEp.get(f) || null });
    }
  }
  const unrecognized = files.filter((x) => !x.matched).map((x) => x.path);

  return {
    series,
    season,
    episodes: epsOut,
    files,
    unrecognized
  };
}

// ---- drives verification (Part 5 safety net) ----
// The plugin (Settings > Verify drives) forwards the library set it sees; the
// engine resolves each location and does a write + read-back round-trip so the
// user gets a green/red answer that the drives really line up before trusting
// a download. Accepts { libraries: [{name, locations}] } or a single library.
async function verifyDrives(payload) {
  let libs = [];
  if (Array.isArray(payload && payload.libraries) && payload.libraries.length) {
    libs = payload.libraries;
  } else if (payload && payload.library) {
    libs = [payload.library];
  } else if (payload && Array.isArray(payload.locations)) {
    libs = [{ name: payload.name || '', locations: payload.locations }];
  }
  const out = [];
  for (const lib of libs) {
    out.push(await placer.verifyLibrary(lib));
  }
  return { verifiedAt: new Date().toISOString(), count: out.length, allOk: out.every((r) => r.ok), libraries: out };
}

// ---- source health (Overview "Sources" row) ----
// Lightweight reachability probe per known source, run FROM THE ENGINE so it
// reflects the engine's own IP (the thing that matters for downloads). Reports
// ok / limited / blocked / needs-solver / down per source so the user can see
// at a glance which catalogs are actually alive before queueing a title.
// The probes contact outside sites from the VPN IP; the Overview asks every
// minute while it is open. One round per 10 min is plenty (Vidsrc's own
// steps are cached by vidsrchealth anyway).
const SOURCES_CACHE_MS = 10 * 60 * 1000;
let sourcesCache = null;
let sourcesInflight = null;
async function sourcesHealth() {
  const [probes, anime] = await Promise.all([sourcesProbes(), animeSourcesHealth()]);
  const live = sourcesLive();
  return Object.assign({}, probes, { sources: live.sources.concat(anime, probes.sources || []), siteStats: live.siteStats });
}

// The two anime sources, checked the way the engine uses them: a catalog
// search for a known show (Aniwave also its episode list). Cached 15 min.
// When Aniwave stops answering, every anime's dub status turns "unknown" and
// new dubbed episodes are not picked up - this row says so at once.
let animeHealthCache = null;
// One quick GET: does this address answer like the site should? (body test)
function siteAnswers(url, test) {
  const mod = url.startsWith('http:') ? require('http') : require('https');
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => { try { req.destroy(); } catch (e) { /* ignore */ } fin(false); }, 20000);
    const req = mod.get(url, { headers: { 'User-Agent': config.download.userAgent, Accept: '*/*' }, timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fin(false); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { if (body.length < 400000) body += d; });
      res.on('end', () => fin(test(body)));
      res.on('error', () => fin(false));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => fin(false));
  });
}
// When a source's current address does not answer, its other known
// addresses are tried and the first that answers properly is used from then
// on (siteaddress). How the engine keeps up when a site moves.
const SITE_TESTS = {
  aniwave: (b) => siteAnswers(b + '/filter?keyword=solo+leveling', (body) => /class="name d-title"/.test(body)),
  animevillage: (b) => siteAnswers(b + '/api/search?search=solo%20leveling&page=1&perPage=5', (body) => /"media"\s*:/.test(body)),
  nontongo: (b) => siteAnswers(b + '/01russia/multisourcesoap.php?id=125988&season=1&episode=1&type=tv', (body) => body.length > 200)
};
async function healSite(site) {
  try {
    const r = await require('./siteaddress').heal(site, SITE_TESTS[site]);
    return r;
  } catch (e) {
    return { ok: false };
  }
}
async function animeSourcesHealth() {
  if (animeHealthCache && Date.now() - animeHealthCache.at < 15 * 60 * 1000) return animeHealthCache.value;
  // A source that does not answer at its address: try its other addresses
  // first (it may have moved), then report.
  for (const site of ['aniwave', 'animevillage']) {
    const ok = await SITE_TESTS[site](require('./siteaddress').current(site)).catch(() => false);
    if (!ok) {
      const h = await healSite(site);
      if (h.ok && site === 'animevillage') { try { require('./sites/animevillage_api').markUp && require('./sites/animevillage_api').markUp(); } catch (e) { /* ignore */ } }
    }
  }
  const out = [];
  const t0 = Date.now();
  try {
    const aw = require('./sites/aniwave_api');
    const info = await Promise.race([aw.seasonInfo('Solo Leveling', 1), new Promise((r) => setTimeout(() => r(undefined), 45000))]);
    out.push(info
      ? { id: 'aniwave', name: 'Aniwave (anime)', status: 'ok', detail: `answering - "${info.show.title}" ${info.episodes.length} episode(s) listed`, ms: Date.now() - t0, showDetail: false }
      : (() => {
        const lr = aw.lastResponse && aw.lastResponse();
        const why = !lr ? '' : lr.error ? ` (network error ${lr.error})` : ` (HTTP ${lr.status}${lr.cloudflare ? ', a Cloudflare check' : ''})`;
        return { id: 'aniwave', name: 'Aniwave (anime)', status: 'down', detail: (info === undefined ? 'no answer in 45 s' : `${aw.base()} is not answering${why}`) + ' - new dubbed anime episodes are not found. Switch the Mullvad server, or if Aniwave moved: node scripts/set-aniwave.js https://NEW-ADDRESS', ms: Date.now() - t0, showDetail: true };
      })());
  } catch (e) {
    out.push({ id: 'aniwave', name: 'Aniwave (anime)', status: 'down', detail: (e && e.message) || String(e), ms: Date.now() - t0, showDetail: true });
  }
  const t1 = Date.now();
  try {
    const av = require('./sites/animevillage_api');
    if (av.isDown()) {
      out.push({ id: 'animevillage', name: 'Anime Village (anime)', status: 'down', detail: 'not answering - skipped for a few minutes', ms: 0, showDetail: true });
    } else {
      const show = await Promise.race([av.findShow('Solo Leveling', 1), new Promise((r) => setTimeout(() => r(undefined), 45000))]);
      const sp = av.streamProblem();
      out.push(show && sp
        ? { id: 'animevillage', name: 'Anime Village (anime)', status: 'down', detail: `search answers, but its streaming server is down ("${sp.error}", seen ${Math.max(1, Math.round((Date.now() - sp.at) / 60000))} min ago) - nothing downloads from it until it is back`, ms: Date.now() - t1, showDetail: true }
        : show
        ? { id: 'animevillage', name: 'Anime Village (anime)', status: 'ok', detail: 'answering', ms: Date.now() - t1, showDetail: false }
        : { id: 'animevillage', name: 'Anime Village (anime)', status: 'down', detail: show === undefined ? 'no answer in 45 s' : 'search gave no answer', ms: Date.now() - t1, showDetail: true });
    }
  } catch (e) {
    out.push({ id: 'animevillage', name: 'Anime Village (anime)', status: 'down', detail: (e && e.message) || String(e), ms: Date.now() - t1, showDetail: true });
  }
  animeHealthCache = { at: Date.now(), value: out };
  return out;
}
async function sourcesProbes() {
  if (sourcesCache && Date.now() - sourcesCache.at < SOURCES_CACHE_MS) return sourcesCache.value;
  if (!sourcesInflight) {
    sourcesInflight = sourcesHealthFresh()
      .then((value) => {
        sourcesCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        sourcesInflight = null;
      });
  }
  return sourcesInflight;
}
// The parts that are always current: Vidsrc's own check (cached by
// vidsrchealth) and the fallback sites' record (local).
function sourcesLive() {
  const sources = [];
  try {
    const vh = require('./vidsrchealth').get();
    const ago = (t) => {
      if (!t) return '';
      const m = Math.round((Date.now() - t) / 60000);
      return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
    };
    const extra = vh.last1080At ? ` · last 1080p download ${ago(vh.last1080At)}` : vh.lastLockedAt ? ` · last download ${vh.lastLockedHeight}p ${ago(vh.lastLockedAt)}` : '';
    sources.unshift({
      id: 'vidsrc',
      name: 'Vidsrc',
      status: vh.status === 'limited' ? 'partial' : vh.status,
      detail: (vh.summary || '') + extra + (vh.at ? ` (checked ${ago(vh.at)})` : ''),
      steps: vh.steps,
      showDetail: true,
      ms: 0
    });
  } catch (e) { /* ignore */ }
  // How each fallback site has done in real TV/movie searches lately.
  let siteStats = [];
  try {
    const names = new Map(require('./sites').profiles.map((p) => [p.id, p.name || p.id]));
    siteStats = require('./sourcestats').summary().filter((x) => x.kind !== 'anime').map((x) => Object.assign(x, { name: names.get(x.site) || x.site }));
  } catch (e) { siteStats = []; }
  return { sources, siteStats };
}
async function sourcesHealthFresh() {
  const httpsMod = require('https');
  const httpMod = require('http');
  const UA = config.download.userAgent;
  // Vidsrc: its real steps (token, stream list, video server, qualities),
  // checked every few hours by vidsrchealth - a bare API call without the
  // token now always answers 403 and read as "IP-blocked".
  const probes = [
    { id: 'nontongo', name: 'NontonGo', kind: 'page', url: require('./siteaddress').current('nontongo') + '/01russia/multisourcesoap.php?id=125988&season=1&episode=1&type=tv', heal: 'nontongo' },
    { id: 'fmovies', name: 'FMovies', kind: 'cf', url: 'https://movienow.online/' },
    { id: 'flixtor', name: 'Flixtor', kind: 'cf', url: 'https://flixtor.to/' }
  ];
  async function probe(p) {
    const started = Date.now();
    const mod = p.url.startsWith('http:') ? httpMod : httpsMod;
    try {
      const res = await new Promise((resolve, reject) => {
        const req = mod.get(p.url, { headers: { 'User-Agent': UA }, timeout: 8000 }, (rs) => {
          rs.resume();
          resolve({ status: rs.statusCode || 0, headers: rs.headers || {} });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });
      const ms = Date.now() - started;
      const s = res.status;
      const cf = /cloudflare/i.test(String(res.headers['server'] || '')) || !!(res.headers['cf-ray']);
      let status = 'ok';
      let detail = 'HTTP ' + s;
      if (p.kind === 'api') {
        if (s === 200) { status = 'ok'; detail = 'API reachable'; }
        else if (s === 403) { status = 'blocked'; detail = 'HTTP 403 — this IP is blocked by Vidsrc (VPN node)'; }
        else if (s === 429) { status = 'limited'; detail = 'HTTP 429 — rate-limited right now'; }
        else { status = 'down'; detail = 'HTTP ' + s; }
      } else if (p.kind === 'cf') {
        if (s === 200) { status = 'ok'; detail = 'reachable'; }
        else if (s === 403 || cf) { status = 'needs-solver'; detail = 'Cloudflare challenge — needs the solver'; }
        else { status = 'down'; detail = 'HTTP ' + s; }
      } else {
        if (s === 200) { status = 'ok'; detail = 'reachable'; }
        else if (s === 403) { status = 'blocked'; detail = 'HTTP 403'; }
        else { status = 'down'; detail = 'HTTP ' + s; }
      }
      return { id: p.id, name: p.name, status, detail, ms };
    } catch (e) {
      return { id: p.id, name: p.name, status: 'down', detail: (e && e.message) || 'unreachable', ms: Date.now() - started };
    }
  }
  // NontonGo not answering at its address: try its other addresses, probe again.
  for (const p of probes) {
    if (!p.heal) continue;
    const ok = await SITE_TESTS[p.heal](require('./siteaddress').current(p.heal)).catch(() => false);
    if (!ok) {
      const h = await healSite(p.heal);
      if (h.ok) p.url = h.base + p.url.replace(/^https?:\/\/[^/]+/, '');
    }
  }
  const sources = await Promise.all(probes.map(probe));
  try {
    const s = await cfsolve.status();
    sources.push({
      id: 'solver',
      name: 'Cloudflare solver',
      status: !s.configured ? 'off' : s.reachable ? 'ok' : 'down',
      detail: s.configured ? (s.reachable ? 'reachable · ' + s.solverUrl : 'unreachable · ' + s.solverUrl) : 'not configured',
      ms: 0
    });
  } catch (e) { /* ignore */ }
  // Include the VPN state so the UI can say which IP these probes ran on —
  // the whole point of this row is "what does the engine's IP see right now".
  let vpnInfo = null;
  try { vpnInfo = vpn.status(); } catch (e) { /* ignore */ }
  return { checkedAt: new Date().toISOString(), vpn: vpnInfo, sources };
}

module.exports = {
  placeStranded,
  PLACE_NOTE,
  doctor,
  health,
  title,
  submitJob,
  queueSnapshot,
  startStagingAutoClean,
  reconcileWaiting,
  queuePause,
  queueResume,
  queueStop,
  queueRemove,
  queueRetry,
  waitingList,
  waitingRemove,
  watcherMode,
  watcherModeSet,
  schedulesList,
  schedulesAdd,
  schedulesRemove,
  schedulesCheckNow,
  riskSeriesGet,
  riskSeriesSet,
  schedulesFreeze,
  frozenReport,
  isFrozen: (s) => watcher.isFrozen(s),
  settingsGet,
  settingsGetAsync,
  settingsPut,
  sourcesHealth,
  libraryCheck,
  libraryRenumber,
  libraryReport,
  verifyDrives,
  onLog,
  recentLog,
  stagingInfo,
  stagingReport
};
