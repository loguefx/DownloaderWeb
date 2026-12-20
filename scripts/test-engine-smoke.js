'use strict';
// Smoke test for the engine Phase 3 wiring (build plan Parts 1 + 5).
// Runs under plain Node with a fake `electron` module so the real app
// modules can be loaded: engineconfig, placer, service, api, queue, bulk.
//
// Checks:
//   1. engineconfig first-run file + generated API key
//   2. placer path mapping + marker + folderReady + pickFolder order/spread
//   3. placer.placeItem moves a REAL verified mp4 from staging onto the library
//   4. placer NO_SPACE leaves the file in staging and throws NO_SPACE
//   5. service.libraryCheck reports in-library / missing
//   6. HTTP API: 401 without/wrong key, 200 health/queue, 400 bad job,
//      idempotent jobId, library stamping on queued items
//   7. queue manifest persists library/minHeight/jobId

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const REPO = path.join(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-smoke-'));

// ---- electron shim (must be in place before any app module loads) ----------
const shim = {
  app: {
    getPath: () => DATA_DIR,
    on: () => {},
    once: () => {},
    whenReady: () => Promise.resolve(),
    quit: () => process.exit(0),
    setLoginItemSettings: () => {},
    getName: () => 'webvideodownloader'
  },
  BrowserWindow: class {
    constructor() {
      throw new Error('BrowserWindow is not available in the smoke test (expected fail-fast)');
    }
  },
  session: {
    fromPartition: () => ({
      setUserAgent() {},
      setPermissionRequestHandler() {},
      webRequest: { onBeforeSendHeaders() {} },
      clearCache: () => Promise.resolve()
    })
  },
  ipcMain: { handle() {}, on() {} },
  dialog: { showOpenDialog: async () => ({ canceled: true }) },
  nativeTheme: { on() {} },
  Menu: { setApplicationMenu() {} },
  shell: { openExternal() {} },
  clipboard: { readText: () => '', writeText() {} },
  globalShortcut: { on() {}, register() {}, unregister() {} }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return shim;
  return origLoad.apply(this, arguments);
};

const M = (p) => require(path.join(REPO, 'src/main', p));

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL  ${name}${extra ? ' -- ' + extra : ''}`);
  }
}
async function checkThrows(name, fn, code) {
  try {
    await fn();
    check(name, false, 'did not throw');
  } catch (e) {
    check(name, code ? e.code === code : true, `threw: ${e.code || e.message}`);
  }
}

async function main() {
  const engineconfig = M('engineconfig');
  engineconfig.dataDir = path.join(DATA_DIR, 'cfg'); // isolate from the real config
  const library = M('library');
  library.dataDir = path.join(DATA_DIR, 'libdata');

  const organizer = M('organizer');
  const placer = M('placer');
  const vpn = M('vpn');
  const manager = M('queue');
  const service = M('service');
  const api = M('api');
  const config = M('config');

  // ---- 1. engineconfig first run -------------------------------------------
  console.log('\n[1] engineconfig first run');
  const cfg = engineconfig.get();
  check('engine.json created', fs.existsSync(path.join(DATA_DIR, 'cfg', 'engine.json')));
  check('apiKey generated (40 hex)', /^[0-9a-f]{40}$/.test(cfg.apiKey), cfg.apiKey);
  check('default port 7878', cfg.port === 7878);
  check('stagingPath default', engineconfig.stagingPath() === path.join(DATA_DIR, 'cfg', 'staging'));

  // ---- 2. placer basics ------------------------------------------------------
  console.log('\n[2] placer path mapping + markers');
  engineconfig.set({
    pathMappings: [{ jellyfin: '\\\\nas\\anime', engine: DATA_DIR + '/lib/anime' }],
    reserveBytes: 0,
    fillMode: 'order',
    port: 17878
  });
  const mapped = placer.toEnginePath('\\\\nas\\anime\\Show (2019)', engineconfig.get().pathMappings);
  check('toEnginePath maps jellyfin->engine', mapped === DATA_DIR + '/lib/anime/Show (2019)', mapped);

  const libA = DATA_DIR + '/lib/anime';
  const libB = DATA_DIR + '/lib/anime2';
  const staging = engineconfig.stagingPath();
  fs.mkdirSync(staging, { recursive: true });
  for (const d of [libA, libB]) fs.mkdirSync(d, { recursive: true }); // "mounted"
  const marks = placer.ensureMarkers([libA, libB]);
  check('ensureMarkers ok', marks.every((m) => m.ok), JSON.stringify(marks));
  check('folderReady sees marker', placer.folderReady(libA).ready);
  check('folderReady rejects unmarked folder', !placer.folderReady(DATA_DIR + '/lib/nope').ready);

  // ---- real test videos ------------------------------------------------------
  const { execFileSync } = require('child_process');
  const ffmpeg = require(path.join(REPO, 'node_modules', 'ffmpeg-static'));
  const goodMp4 = DATA_DIR + '/good.mp4';
  // testsrc + 60s keeps the file above the engine's minFileBytes (64KB) floor.
  execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=60', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', goodMp4], { stdio: 'pipe' });

  // ---- 3. placeItem: staging -> library -------------------------------------
  console.log('\n[3] placer.placeItem (real verified mp4)');
  const item = {
    label: 'Show S1E1',
    series: 'Show',
    season: 1,
    episode: 1,
    minHeight: 0,
    library: { name: 'Anime', locations: ['\\\\nas\\anime', DATA_DIR + '/lib/anime2'] }
  };
  const copyTo = (src, dest) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  };
  const stagedName = organizer.expectedPath(staging, { series: 'Show', season: 1, episode: 1 }, '.mp4');
  copyTo(goodMp4, stagedName);
  const placed = await placer.placeItem(item, stagedName);
  check('placed on the mapped drive', placed.placed && placed.folder === libA, JSON.stringify(placed));
  check('staging copy moved away (not duplicated)', !fs.existsSync(stagedName));
  check('library file exists at expected path', fs.existsSync(placed.finalPath), placed.finalPath);
  check('ledger now owns the placed file', library.isOurs(placed.finalPath));
  check('audit recorded placed-on-library', fs.existsSync(path.join(library.dataDir, 'audit.log')));

  // ---- 4. NO_SPACE ------------------------------------------------------------
  console.log('\n[4] NO_SPACE keeps the file in staging');
  engineconfig.set({ reserveBytes: 1024 ** 7 }); // 128 TiB reserve: nothing fits
  const item2 = Object.assign({}, item, {
    label: 'Show S1E2',
    episode: 2,
    library: { name: 'Anime', locations: [DATA_DIR + '/lib/anime2'] }
  });
  const staged2 = organizer.expectedPath(staging, { series: 'Show', season: 1, episode: 2 }, '.mp4');
  copyTo(goodMp4, staged2);
  await checkThrows('placeItem throws NO_SPACE', () => placer.placeItem(item2, staged2), 'NO_SPACE');
  check('staged file survived NO_SPACE', fs.existsSync(staged2));
  {
    let msg = '';
    try { await placer.placeItem(item2, staged2); } catch (e) { msg = e.message; }
    check('the message says WHY: free space vs the reserve (not just "is full")', /GB free, but it must keep \d+ GB free \(the reserve/.test(msg), msg);
    const noMarker = path.join(DATA_DIR, 'lib', 'no-marker-' + Date.now());
    fs.mkdirSync(noMarker, { recursive: true });
    engineconfig.set({ reserveBytes: 0 });
    let msg2 = '';
    try { await placer.placeItem(Object.assign({}, item2, { library: { name: 'Anime', locations: [noMarker] } }), staged2); } catch (e) { msg2 = e.message; }
    check('...and a folder without the marker file says so (and how to fix it)', /no \.mediadownloader marker file \(run Verify/.test(msg2), msg2);
  }
  engineconfig.set({ reserveBytes: 0 });

  {
    const manager = require(path.join(__dirname, '..', 'src', 'main', 'queue.js'));
    const noMk = path.join(DATA_DIR, 'lib', 'doc-no-marker');
    fs.mkdirSync(noMk, { recursive: true });
    const fake = { id: 880001, label: 'Doc S1E1', series: 'Doc', season: 1, episode: 1, status: 'failed', error: 'boom', library: { name: 'DocLib', locations: [noMk] } };
    manager.items.push(fake);
    const d = service.doctor();
    const lib = d.libraries.find((l) => l.name === 'DocLib');
    check('doctor: a library whose only folder has no marker cannot place, and says why', lib && lib.canPlace === false && /marker/.test(lib.folders[0]), JSON.stringify(lib));
    check('doctor: failed items with their errors', d.queue.failed.some((f) => f.label === 'Doc S1E1' && f.error === 'boom'));
    manager.items = manager.items.filter((x) => x !== fake);
  }

  // ---- 5. service.libraryCheck ------------------------------------------------
  console.log('\n[5] service.libraryCheck');
  const lc = await service.libraryCheck({ series: 'Show', season: 1, episodes: [1, 2, 4], locations: ['\\\\nas\\anime', libB] });
  const ep1 = lc.episodes.find((e) => e.episode === 1);
  const ep2 = lc.episodes.find((e) => e.episode === 2);
  const ep4 = lc.episodes.find((e) => e.episode === 4);
  check('ep1 in-library (placed above)', ep1 && ep1.status === 'in-library', JSON.stringify(ep1));
  check('ep1 reported as engine-owned', ep1 && ep1.ours === true);
  check(
    'ep2 visible in staging (NO_SPACE residue, not lost)',
    ep2 && (ep2.status === 'in-library' || ep2.status === 'low-quality') && String(ep2.path).startsWith(staging),
    JSON.stringify(ep2)
  );
  check('ep4 missing', ep4 && ep4.status === 'missing', JSON.stringify(ep4));

  // A season with nothing on disk must list each folder ONCE, not once per
  // episode: 444 listings for 12 episodes froze the engine for 10-20 s on a
  // network share and the plugin reported it offline (Ranma ½ Season 2).
  {
    const libC = path.join(DATA_DIR, 'lib', 'many');
    for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(libC, `Other ${i}`, 'Season 1'), { recursive: true });
    let lists = 0;
    const realReaddir = fs.readdirSync;
    fs.readdirSync = function () { lists += 1; return realReaddir.apply(this, arguments); };
    let lcBig;
    try {
      lcBig = await service.libraryCheck({
        series: 'Nothing Here Yet', season: 2, episodes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        epNames: { 1: "Ranma's Weakness", 2: 'Attack of the Wild Mousse' }, locations: [libC, libB]
      });
    } finally {
      fs.readdirSync = realReaddir;
    }
    check('12 missing episodes reported missing', lcBig && lcBig.episodes.every((e) => e.status === 'missing'), JSON.stringify(lcBig && lcBig.episodes.slice(0, 2)));
    check('each folder listed once per check (not once per episode)', lists <= 20, 'readdirSync calls: ' + lists);
  }

  // ---- 5b. service.verifyDrives (drive alignment, Part 5) -------------------
  console.log('\n[5b] service.verifyDrives');
  engineconfig.set({ pathMappings: [] }); // same-letter case: engine path == jellyfin path
  const vd = await service.verifyDrives({ libraries: [{ name: 'Anime', locations: [libA, libB, DATA_DIR + '/lib/nope'] }] });
  check('verify returns the one library', vd.count === 1 && Array.isArray(vd.libraries), JSON.stringify(vd && vd.count));
  const vdLib = vd.libraries[0];
  check('Anime library ok (a writable drive exists)', vdLib.ok === true, JSON.stringify(vdLib && vdLib.folders));
  const vdA = vdLib && vdLib.folders.find((f) => f.engine === libA);
  const vdNope = vdLib && vdLib.folders.find((f) => f.engine === DATA_DIR + '/lib/nope');
  check('libA writable + write round-trip ok', vdA && vdA.writable === true && vdA.roundTrip && vdA.roundTrip.ok === true, JSON.stringify(vdA));
  check('libA marker present', vdA && vdA.marker === true, JSON.stringify(vdA && vdA.marker));
  check('missing share not writable, round-trip not run', vdNope && vdNope.writable === false && vdNope.roundTrip && vdNope.roundTrip.ok === false, JSON.stringify(vdNope));
  engineconfig.set({ pathMappings: [{ jellyfin: '\\\\nas\\anime', engine: DATA_DIR + '/lib/anime' }] });

  // ---- 5b. finished episodes left in staging after a restart ----------------
  console.log('\n[5b] placeStranded: staging leftovers reach the library');
  {
    const st1 = organizer.expectedPath(staging, { series: 'Stranded Show', season: 1, episode: 1 }, '.mp4');
    copyTo(goodMp4, st1);
    fs.writeFileSync(st1 + service.PLACE_NOTE, JSON.stringify({ library: { name: 'Anime', locations: [libB] }, series: 'Stranded Show', season: 1, episode: 1 }));
    const orphan = organizer.expectedPath(staging, { series: 'Nobody Knows Show', season: 1, episode: 1 }, '.mp4');
    copyTo(goodMp4, orphan);
    const staleNote = organizer.expectedPath(staging, { series: 'Stranded Show', season: 1, episode: 9 }, '.mp4') + service.PLACE_NOTE;
    fs.writeFileSync(staleNote, '{}');
    const r = await service.placeStranded();
    check('the noted episode is placed on its library', fs.existsSync(path.join(libB, 'Stranded Show', 'Season 1', 'Stranded Show S1E1.mp4')) && !fs.existsSync(st1), JSON.stringify(r));
    check('...and its note is removed', !fs.existsSync(st1 + service.PLACE_NOTE));
    check('an episode with no known library stays in staging (never deleted)', fs.existsSync(orphan) && r.unknown.includes('Nobody Knows Show'), JSON.stringify(r));
    check('a note whose file is gone is removed', !fs.existsSync(staleNote));
    fs.rmSync(path.join(staging, 'Nobody Knows Show'), { recursive: true, force: true });
  }

  // ---- 6. HTTP API -------------------------------------------------------------
  console.log('\n[6] HTTP API');
  // Make discovery fail fast instead of hanging on the shim.
  vpn._setStatus(true, 'smoke', 'test');
  await api.start();
  const BASE = 'http://127.0.0.1:17878';
  const KEY = engineconfig.get().apiKey;
  const req = (method, url, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const mod = require('http');
      const r = mod.request(BASE + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers) }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(d); } catch (e) { /* not json */ }
          resolve({ status: res.statusCode, body: d, json });
        });
      });
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });

  let r = await req('GET', '/api/health');
  check('health without key -> 401', r.status === 401, String(r.status));
  r = await req('GET', '/api/health', null, { authorization: 'Bearer wrongkey' });
  check('health with wrong key -> 401', r.status === 401, String(r.status));
  r = await req('GET', '/api/health', null, { authorization: `Bearer ${KEY}` });
  check('health with key -> 200', r.status === 200, r.body.slice(0, 120));
  check('health reports engineMode flag list', r.json && typeof r.json.queue === 'object' && 'placing' in r.json.queue, JSON.stringify(r.json && r.json.queue));
  check('health staging info', r.json && typeof r.json.staging.freeBytes === 'number');

  r = await req('GET', '/api/queue', null, { authorization: `Bearer ${KEY}` });
  check('queue snapshot -> 200', r.status === 200 && Array.isArray(r.json.items));

  // Regression (Pause/Resume/Stop buttons 404'd): the dispatcher used to read
  // the action from the {id}/{action} slot (parts[3]) instead of parts[2],
  // so POST /api/queue/pause fell through to "no such endpoint".
  r = await req('POST', '/api/queue/pause', null, { authorization: `Bearer ${KEY}` });
  check('POST /api/queue/pause -> 200 + paused', r.status === 200 && r.json && r.json.paused === true, r.body.slice(0, 120));
  r = await req('POST', '/api/queue/resume', null, { authorization: `Bearer ${KEY}` });
  check('POST /api/queue/resume -> 200 + unpaused', r.status === 200 && r.json && r.json.paused === false, r.body.slice(0, 120));

  r = await req('POST', '/api/jobs', { title: 'X' }, { authorization: `Bearer ${KEY}` });
  check('job without sourceUrl -> 400', r.status === 400, r.body.slice(0, 120));

  r = await req('POST', '/api/library/check', { season: 1 }, { authorization: `Bearer ${KEY}` });
  check('library/check without series -> 400', r.status === 400);

  // A real job (fake site): must be accepted, deduped, and stamped with the library.
  // The manifest assertions below need queue persistence ON: the default is
  // start-empty mode, which deliberately never writes queue-manifest.json. (The
  // old harness read that file unconditionally and crashed here, silently
  // skipping every check after this point.)
  config.download.persistQueueAcrossRestarts = true;
  const job = {
    jobId: 'smoke-1',
    kind: 'series',
    title: 'Show',
    sourceUrl: 'https://example.invalid/watch/show/ep-1',
    mode: 'dub',
    minHeight: 1080,
    library: { id: 'lib1', name: 'Anime', locations: ['\\\\nas\\anime'] },
    scope: 'episodes',
    selections: [{ season: 1, episodes: [3] }],
    tmdb: '424242',
    numbering: 'anime',
    watch: false
  };
  r = await req('POST', '/api/jobs', job, { authorization: `Bearer ${KEY}` });
  check('job accepted -> 202', r.status === 202, r.body.slice(0, 200));
  check('job queued 1', r.json && r.json.summary && r.json.summary.queued === 1, r.body.slice(0, 200));

  r = await req('POST', '/api/jobs', job, { authorization: `Bearer ${KEY}` });
  check('same jobId resent -> duplicate:true', r.json && r.json.duplicate === true, r.body.slice(0, 200));

  const it = manager.items.find((x) => x.series === 'Show' && x.episode === 3);
  check('queued item carries library', it && it.library && it.library.name === 'Anime');
  check('queued item carries minHeight', it && it.minHeight === 1080);
  check('queued item carries jobId', it && it.jobId === 'smoke-1');

  const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'queue-manifest.json'), 'utf8'));
  const mrec = manifest.find((x) => x.series === 'Show' && x.episode === 3);
  check('manifest persists library', mrec && mrec.library && mrec.library.name === 'Anime', JSON.stringify(mrec));
  check('manifest persists minHeight/jobId', mrec && mrec.minHeight === 1080 && mrec.jobId === 'smoke-1');
  check('manifest persists the TMDB id and the season numbering (restart kept AniDB numbering)', mrec && mrec.tmdb === '424242' && mrec.numbering === 'anime', JSON.stringify(mrec && [mrec.tmdb, mrec.numbering]));
  config.download.persistQueueAcrossRestarts = false; // back to the start-empty default

  // accepted-jobs dedupe file
  check('accepted-jobs.json written', fs.existsSync(path.join(DATA_DIR, 'accepted-jobs.json')));

  // The plugin's vidsrc job: ONE job covers a season. The sample URL names
  // episode 1; the rest are built from its {season}/{episode} template.
  r = await req('POST', '/api/jobs', {
    jobId: 'smoke-vidsrc',
    kind: 'series',
    title: 'Vid Show',
    sourceUrl: 'https://vidsrc.sh/embed/tv/125988-2-1',
    library: { id: 'lib1', name: 'Anime', locations: ['\\\\nas\\anime'] },
    scope: 'episodes',
    selections: [{ season: 2, episodes: [1, 2, 3] }]
  }, { authorization: `Bearer ${KEY}` });
  check('vidsrc season job queued 3', r.json && r.json.summary && r.json.summary.queued === 3, r.body.slice(0, 200));
  const vid3 = manager.items.find((x) => x.series === 'Vid Show' && x.episode === 3);
  check('vidsrc episode URL built from template', vid3 && vid3.url === 'https://vidsrc.sh/embed/tv/125988-2-3', vid3 && vid3.url);
  check('vidsrc episode keeps season 2', vid3 && vid3.season === 2);

  // A movie job: one unnumbered item, named <Title>, never "S1E1".
  r = await req('POST', '/api/jobs', {
    jobId: 'smoke-movie',
    kind: 'movie',
    title: 'Some Movie',
    sourceUrl: 'https://vidsrc.sh/embed/movie/550',
    library: { id: 'lib1', name: 'Anime', locations: ['\\\\nas\\anime'] },
    scope: 'full'
  }, { authorization: `Bearer ${KEY}` });
  check('movie job queued 1', r.json && r.json.summary && r.json.summary.queued === 1, r.body.slice(0, 200));
  const mv = manager.items.find((x) => x.series === 'Some Movie');
  check('movie item has no season/episode', mv && mv.season == null && mv.episode == null, mv && JSON.stringify([mv.season, mv.episode]));
  check('movie item label is the bare title', mv && mv.label === 'Some Movie', mv && mv.label);

  r = await req('POST', '/api/library/check', { series: 'Some Movie', kind: 'movie', locations: [] }, { authorization: `Bearer ${KEY}` });
  check('library/check sees a queued movie', r.json && r.json.episodes && r.json.episodes[0] && r.json.episodes[0].status === 'queued', r.body.slice(0, 200));

  r = await req('GET', '/api/log', null, { authorization: `Bearer ${KEY}` });
  check('GET /api/log returns recent lines', r.status === 200 && r.json && Array.isArray(r.json.items) && r.json.items.some((l) => /Queued/.test(l.msg)), r.body.slice(0, 200));

  r = await req('DELETE', `/api/queue/${mv.id}`, null, { authorization: `Bearer ${KEY}` });
  check('DELETE /api/queue/{id} removes the item', r.status === 200 && !manager.items.some((x) => x.id === mv.id));

  // Stop is sticky (workers stay parked), so it is the LAST queue-control call
  // in this harness.
  r = await req('POST', '/api/queue/stop', null, { authorization: `Bearer ${KEY}` });
  check('POST /api/queue/stop -> 200', r.status === 200, r.body.slice(0, 120));
  check('stop parks the workers (sticky)', !!manager._stopRequested, String(manager._stopRequested));

  // ---- an episode already in the TARGET library is never downloaded -------
  // (Succession S4 was downloaded in full three times and thrown away at
  // placement: the queue only checked staging before downloading.)
  {
    console.log('\n[6c] queue: episode already on a library drive -> skipped, not downloaded');
    let discovered = 0;
    const libFile = path.join(libA, 'Show', 'Season 1', 'Show S1E1.mp4');
    check('fixture: Show S1E1 is on the library drive', fs.existsSync(libFile), libFile);
    const rec = {
      label: 'Show S1E1 (pre-check)', series: 'Show', season: 1, episode: 1, mode: 'dub',
      group: 'precheck', outputRoot: path.join(DATA_DIR, 'staging-precheck'), stopRunOnFail: false,
      library: { name: 'Anime', locations: [libA] }, minHeight: 0, url: 'https://example.invalid/x', baseUrl: 'https://example.invalid/x',
      key: 'precheck|Show|1|1', skipSources: [],
      discover: async () => { discovered += 1; throw new Error('must not be called'); }
    };
    const auditBefore = fs.existsSync(path.join(library.dataDir, 'audit.log')) ? fs.readFileSync(path.join(library.dataDir, 'audit.log'), 'utf8').length : 0;
    manager.resume();
    manager.add(rec);
    const t0 = Date.now();
    let st = null;
    while (Date.now() - t0 < 20000) {
      const it = manager.items.find((x) => x.key === 'precheck|Show|1|1');
      st = it ? it.status : 'pruned';
      if (st === 'skipped' || st === 'pruned' || st === 'failed' || st === 'downloading') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    check('item skipped (or pruned as complete) without downloading', (st === 'skipped' || st === 'pruned') && discovered === 0, `status=${st} discover=${discovered}`);
    const auditAfter = fs.readFileSync(path.join(library.dataDir, 'audit.log'), 'utf8').slice(auditBefore);
    check('audit records skipped-already-in-library', /skipped-already-in-library/.test(auditAfter), auditAfter.slice(-300));
  }

  // ---- renumber anime files to TMDB's seasons (Link Click) ----------------
  {
    console.log('\n[6b] renumber: anime sites\' season numbering -> TMDB (Jellyfin)');
    const al = M('anime-layout');
    const lib = path.join(DATA_DIR, 'lib', 'renumber');
    const lc = path.join(lib, 'Link Click');
    const put = (rel) => { const f = path.join(lc, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'.repeat(10 + rel.length)); return f; };
    for (let e = 1; e <= 11; e++) put(`Season 1/Link Click - EP${e}.mp4`);
    for (let e = 1; e <= 12; e++) put(`Season 2/Link Click Season 2 - EP${e}.mp4`);
    for (const e of [1, 2, 3, 4, 5, 6, 7, 8, 10]) put(`Season 3/Link Click S3E${e}.mp4`);
    // A file already sitting at one target name must never be overwritten.
    put('Season 4/Link Click S4E10.mp4');
    // TMDB: S3 = Bridon Arc (6), S4 = the 2026 season. Aniwave: S3 = 2026.
    al._internals.cacheSet('tmdb:126318', [{ season: 1, episodes: 11 }, { season: 2, episodes: 12 }, { season: 3, episodes: 6 }, { season: 4, episodes: 12 }]);
    al._internals.cacheSet('plan:126318|link click', al.buildSourcePlan(
      [{ season: 1, episodes: 11 }, { season: 2, episodes: 12 }, { season: 3, episodes: 6 }, { season: 4, episodes: 12 }],
      [{ season: 1, episodes: 11 }, { season: 2, episodes: 12 }, { season: 3, episodes: 12 }],
      [{ entry: { id: 'b', title: 'Link Click: Bridon Arc' }, count: 6 }]));
    const body = { series: 'Link Click', tmdb: '126318', locations: [lib] };
    r = await req('POST', '/api/library/renumber', body, { authorization: `Bearer ${KEY}` });
    const pv = r.json || {};
    check('preview: 8 moves Season 3 -> Season 4 (E10 conflicts)', r.status === 200 && pv.moves && pv.moves.length === 8, r.body.slice(0, 300));
    check('preview: S3E7 -> S4E7 in "Season 4"', pv.moves && pv.moves.some((m) => m.fromLabel === 'S3E7' && m.toLabel === 'S4E7' && m.to.endsWith(path.join('Link Click', 'Season 4', 'Link Click S4E7.mp4'))), JSON.stringify(pv.moves && pv.moves.slice(0, 2)));
    check('preview: existing S4E10 reported as a conflict, not overwritten', pv.conflicts && pv.conflicts.length === 1 && /S3E10/.test(pv.conflicts[0].fromLabel), JSON.stringify(pv.conflicts));
    check('preview: Seasons 1 and 2 untouched (same in both numberings)', pv.moves && pv.moves.every((m) => m.fromLabel.startsWith('S3')));
    check('preview moved nothing', fs.existsSync(path.join(lc, 'Season 3', 'Link Click S3E7.mp4')));

    // Apply only what was confirmed (two files), then the rest.
    const pick = pv.moves.filter((m) => /S3E[12]$/.test(m.fromLabel)).map((m) => m.from);
    r = await req('POST', '/api/library/renumber', Object.assign({}, body, { apply: true, confirm: pick }), { authorization: `Bearer ${KEY}` });
    check('apply: only the 2 confirmed files renamed', r.json && r.json.applied && r.json.applied.length === 2 &&
      fs.existsSync(path.join(lc, 'Season 4', 'Link Click S4E1.mp4')) && fs.existsSync(path.join(lc, 'Season 3', 'Link Click S3E3.mp4')), r.body.slice(0, 200));
    r = await req('POST', '/api/library/renumber', body, { authorization: `Bearer ${KEY}` });
    r = await req('POST', '/api/library/renumber', Object.assign({}, body, { apply: true, confirm: r.json.moves.map((m) => m.from) }), { authorization: `Bearer ${KEY}` });
    check('apply: the remaining 6 renamed', r.json && r.json.applied && r.json.applied.length === 6, r.body.slice(0, 200));
    check('the pre-existing S4E10 file is untouched; S3E10 stays put', fs.readFileSync(path.join(lc, 'Season 4', 'Link Click S4E10.mp4'), 'utf8').length === 10 + 'Season 4/Link Click S4E10.mp4'.length && fs.existsSync(path.join(lc, 'Season 3', 'Link Click S3E10.mp4')));
    check('Season 1/2 files never moved', fs.existsSync(path.join(lc, 'Season 1', 'Link Click - EP11.mp4')) && fs.existsSync(path.join(lc, 'Season 2', 'Link Click Season 2 - EP12.mp4')));

    // Ambiguous: a Season 3 whose episodes all fit TMDB's Season 3 is left alone.
    const amb = path.join(lib, 'Other Show');
    for (const e of [1, 2, 3]) { const f = path.join(amb, 'Season 3', `Other Show S3E${e}.mp4`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
    al._internals.cacheSet('tmdb:555001', [{ season: 1, episodes: 11 }, { season: 2, episodes: 12 }, { season: 3, episodes: 6 }, { season: 4, episodes: 12 }]);
    al._internals.cacheSet('plan:555001|other show', al._internals.cacheGet('plan:126318|link click'));
    r = await req('POST', '/api/library/renumber', { series: 'Other Show', tmdb: '555001', locations: [lib] }, { authorization: `Bearer ${KEY}` });
    check('no evidence (E1-E3 fit TMDB S3): no moves, reported ambiguous', r.json && r.json.moves.length === 0 && r.json.ambiguous.length === 1, r.body.slice(0, 300));

    // AniDB-numbered library: TMDB-numbered files go back to the anime
    // numbering (the 2026 season saved as TMDB "Season 4" -> "Season 3").
    {
      const lib2 = path.join(DATA_DIR, 'lib', 'renumber-anidb');
      const lc2 = path.join(lib2, 'Link Click');
      for (let e = 1; e <= 11; e++) { const f = path.join(lc2, 'Season 1', `Link Click S1E${e}.mp4`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
      for (const e of [1, 2, 3, 4, 5, 6, 7, 8, 10]) { const f = path.join(lc2, 'Season 4', `Link Click S4E${e}.mp4`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
      al._internals.cacheSet('awcat:link click', [
        { season: 1, episodes: Array.from({ length: 11 }, (_, i) => ({ episode: i + 1 })), aniwaveId: '1' },
        { season: 2, episodes: Array.from({ length: 12 }, (_, i) => ({ episode: i + 1 })), aniwaveId: '2' },
        { season: 3, episodes: Array.from({ length: 12 }, (_, i) => ({ episode: i + 1 })), aniwaveId: '3' }]);
      const b2 = { series: 'Link Click', tmdb: '126318', numbering: 'anime', locations: [lib2] };
      r = await req('POST', '/api/library/renumber', b2, { authorization: `Bearer ${KEY}` });
      const p2 = r.json || {};
      check('AniDB library: TMDB "Season 4" files -> "Season 3" (9 moves)', p2.numbering === 'anime' && p2.moves && p2.moves.length === 9 && p2.moves.every((m) => /^S4E/.test(m.fromLabel) && m.toLabel === m.fromLabel.replace('S4', 'S3')), r.body.slice(0, 300));
      r = await req('POST', '/api/library/renumber', Object.assign({}, b2, { apply: true, confirm: p2.moves.map((m) => m.from) }), { authorization: `Bearer ${KEY}` });
      check('AniDB library: applied, files now in Season 3', r.json && r.json.applied.length === 9 && fs.existsSync(path.join(lc2, 'Season 3', 'Link Click S3E10.mp4')));
      r = await req('POST', '/api/library/renumber', b2, { authorization: `Bearer ${KEY}` });
      check('AniDB library: nothing left to rename (anime-numbered Season 3 is right)', r.json && r.json.moves.length === 0, r.body.slice(0, 200));
    }

    // Read-only mode refuses to rename.
    library.setReadOnly(true);
    r = await req('POST', '/api/library/renumber', Object.assign({}, body, { apply: true, confirm: [path.join(lc, 'Season 3', 'Link Click S3E10.mp4')] }), { authorization: `Bearer ${KEY}` });
    check('read-only mode: apply refused', r.status === 409, String(r.status));
    library.setReadOnly(false);
    r = await req('POST', '/api/library/renumber', { series: 'Link Click' }, { authorization: `Bearer ${KEY}` });
    check('missing TMDB id -> 400', r.status === 400);
  }

  // settings round-trip
  r = await req('PUT', '/api/settings', { fillMode: 'spread' }, { authorization: `Bearer ${KEY}` });
  check('settings PUT -> 200 + applied', r.status === 200 && r.json.fillMode === 'spread', r.body.slice(0, 120));
  check('engineconfig persisted', engineconfig.get().fillMode === 'spread');

  r = await req('GET', '/api/nope', null, { authorization: `Bearer ${KEY}` });
  check('unknown endpoint -> 404', r.status === 404);

  manager.stopAll('smoke test done');
  // ---- Anime tab: browse cards carry the mapped TMDB id + season ----------
  {
    const animeids = M('animeids');
    animeids._setFetchForTests(async () => [
      { anilist_id: 191788, themoviedb_id: { tv: 126437 }, season: { tmdb: 2 } },
      { anilist_id: 97940, themoviedb_id: { tv: 73223 }, season: { tmdb: 1 } },
      { anilist_id: 112151, themoviedb_id: { movie: 635302 }, type: 'MOVIE' }
    ], fs.mkdtempSync(path.join(DATA_DIR, 'ids-')));
    const layoutMod = M('anime-layout');
    layoutMod._setAnilistRequestForTests(async () => ({ status: 200, body: { data: { Page: { pageInfo: { total: 3 }, media: [
      { id: 191788, title: { english: 'Aoashi Season 2' }, coverImage: { large: 'p1' }, seasonYear: 2026 },
      { id: 97940, title: { english: 'Black Clover' }, coverImage: { large: 'p2' }, seasonYear: 2017 },
      { id: 5551234, title: { english: 'Unmapped Show' }, coverImage: { large: 'p3' }, seasonYear: 2026 },
      { id: 112151, format: 'MOVIE', title: { english: 'Demon Slayer: Mugen Train' }, coverImage: { large: 'p4' }, seasonYear: 2020 }
    ] } } } }));
    const rb = await req('GET', '/api/anime/browse?category=trending', null, { authorization: `Bearer ${KEY}` });
    const cards = (rb.json && rb.json.results) || [];
    const card = (id) => cards.find((c) => c.anilist === String(id)) || {};
    check('anime browse -> 200 with cards', rb.status === 200 && cards.length === 4, rb.body.slice(0, 200));
    check('...an anime film is a MOVIE card with its TMDB movie id', card(112151).type === 'movie' && card(112151).tmdb === '635302', JSON.stringify(card(112151)));
    check('...Aoashi Season 2 card carries TMDB 126437, season 2', card(191788).tmdb === '126437' && card(191788).tmdbSeason === 2, JSON.stringify(card(191788)));
    check('...Black Clover card carries TMDB 73223', card(97940).tmdb === '73223', JSON.stringify(card(97940)));
    check('...an unmapped card has no id (resolved when opened)', !card(5551234).tmdb);
    layoutMod._setAnilistRequestForTests(null);
  }

  // ---- waiting for dub: the list shows what really waits ----------------
  {
    const pending = M('pending');
    const svc = M('service');
    const tmdbMod = M('tmdb');
    const lib3 = path.join(DATA_DIR, 'lib-waiting-test');
    const put = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); return p; };
    put(path.join(lib3, 'Have Show', 'Season 1', 'Have Show S01E02.mkv'));
    const library = { name: 'Anime', locations: [lib3] };
    const base = { mode: 'dub', anime: true, outputRoot: path.join(DATA_DIR, 'staging'), library, baseUrl: 'https://example.invalid/x' };
    pending.add(Object.assign({}, base, { label: 'Have Show S1E2', series: 'Have Show', season: 1, episode: 2 }));
    pending.add(Object.assign({}, base, { label: 'Busy Show S1E5', series: 'Busy Show', season: 1, episode: 5 }));
    pending.add(Object.assign({}, base, { label: 'Wait Show S1E7', series: 'Wait Show', season: 1, episode: 7 }));
    // One episode under both numberings: TMDB S4E7 and AniDB S3E7 (Link Click).
    pending.add(Object.assign({}, base, { label: 'Twice S4E7', series: 'Twice', season: 4, episode: 7, tmdb: '126318', numbering: 'tmdb', baseUrl: 'https://example.invalid/a' }));
    const twinOld = pending.list().find((x) => x.series === 'Twice');
    twinOld.addedAt = Date.now() - 86400000;
    pending.add(Object.assign({}, base, { label: 'Twice S3E7', series: 'Twice', season: 3, episode: 7, tmdb: '126318', numbering: 'anime', baseUrl: 'https://example.invalid/b' }));
    const origMapper = tmdbMod.animeToTmdbMapper;
    tmdbMod.animeToTmdbMapper = async () => (s2, e2) => (Number(s2) === 3 ? { season: 4, episode: Number(e2) } : { season: Number(s2), episode: Number(e2) });
    const origAlt = tmdbMod.episodeAlternates;
    tmdbMod.episodeAlternates = async () => null;
    manager.items.push({ id: 990010, label: 'Busy Show S1E5', series: 'Busy Show', season: 1, episode: 5, mode: 'dub', status: 'downloading' });
    await svc.reconcileWaiting();
    const W = pending.list();
    const has = (lab) => W.find((x) => x.label === lab);
    check('waiting: an episode already in the library is removed', !has('Have Show S1E2'), JSON.stringify(W.map((x) => x.label)));
    check('waiting: one whose dub is out and is downloading is marked so', has('Busy Show S1E5') && has('Busy Show S1E5').state === 'downloading');
    check('waiting: a real one stays, marked waiting', has('Wait Show S1E7') && has('Wait Show S1E7').state === 'waiting');
    check('waiting: one episode under two numberings counts once (the newer kept)', W.filter((x) => x.series === 'Twice').length === 1 && has('Twice S3E7'), JSON.stringify(W.filter((x) => x.series === 'Twice').map((x) => x.label)));
    manager.items = manager.items.filter((x) => x.id !== 990010);
    tmdbMod.animeToTmdbMapper = origMapper;
    tmdbMod.episodeAlternates = origAlt;
    for (const x of pending.list()) pending.remove(x.key);
  }

  // ---- staging report / cleanup: only copies already in a library and
  //      capture leftovers are ever deleted ------------------------------
  {
    const st = engineconfig.stagingPath();
    const lib2 = path.join(DATA_DIR, 'lib-staging-test');
    const put = (p, bytes = 2048) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'.repeat(bytes)); return p; };
    // in the library already (staging copy is a leftover)
    put(path.join(lib2, 'Leftover Show', 'Season 1', 'Leftover Show S01E01.mkv'));
    const leftover = put(path.join(st, 'Leftover Show', 'Season 1', 'Leftover Show S1E1.mp4'));
    // capture junk nobody owns
    const junkDir = path.join(st, 'Leftover Show', 'Season 1', 'Leftover Show S1E2.mp4.part.hls');
    put(path.join(junkDir, 'seg1.ts'));
    // owned by a queued download (its .part) - must survive
    const ownedFinal = path.join(st, 'Busy Show', 'Season 1', 'Busy Show S1E1.mp4');
    const ownedPart = put(ownedFinal + '.part');
    manager.items.push({ id: 990001, label: 'Busy Show S1E1', series: 'Busy Show', season: 1, episode: 1, status: 'queued', finalPath: ownedFinal, library: { name: 'T', locations: [lib2] } });
    // not in a library, not queued - kept
    const unplaced = put(path.join(st, 'Mystery Show', 'Season 1', 'Mystery Show S1E5.mp4'));
    let rr = await req('GET', '/api/staging/report', null, { authorization: `Bearer ${KEY}` });
    const g = rr.json && rr.json.groups;
    check('staging report -> 200 with groups', rr.status === 200 && g && g.inLibrary && g.junk, rr.body.slice(0, 200));
    check('...a copy already in the library is "inLibrary"', g && g.inLibrary.files.some((f) => f.path === leftover), JSON.stringify(g && g.inLibrary.files.map((f) => f.path)));
    check('...an unowned capture folder is "junk"', g && g.junk.files.some((f) => f.path === junkDir));
    check('...a queued download\'s .part is "active"', g && g.active.files.some((f) => f.path === ownedPart && f.item === 'Busy Show S1E1'));
    check('...a video in no library and no queue is "unplaced"', g && g.unplaced.files.some((f) => f.path === unplaced));
    check('...the report deleted nothing', fs.existsSync(leftover) && fs.existsSync(junkDir) && fs.existsSync(ownedPart) && fs.existsSync(unplaced));
    rr = await req('POST', '/api/staging/clean', null, { authorization: `Bearer ${KEY}` });
    check('clean -> deletes the library copy and the leftover', rr.status === 200 && !fs.existsSync(leftover) && !fs.existsSync(junkDir), rr.body.slice(0, 200));
    check('...keeps the queued download\'s .part and the unplaced video', fs.existsSync(ownedPart) && fs.existsSync(unplaced));
    check('...and reports what it freed', rr.json && rr.json.cleaned && rr.json.cleaned.deleted === 2, JSON.stringify(rr.json && rr.json.cleaned));
    manager.items = manager.items.filter((x) => x.id !== 990001);

    // A FAILED item with saved parts and no finalPath yet (it resumes from
    // them on retry): its parts are its own, never "leftovers".
    const resumeDir = path.join(st, 'Retry Show', 'Season 1', 'Retry Show S1E9.mp4.part.hls');
    put(path.join(resumeDir, 'seg00001.ts'));
    manager.items.push({ id: 990002, label: 'Retry Show S1E9', series: 'Retry Show', season: 1, episode: 9, status: 'failed', outputRoot: st, finalPath: null });
    rr = await req('POST', '/api/staging/clean', null, { authorization: `Bearer ${KEY}` });
    check('clean keeps a failed item\'s saved parts (it resumes from them)', fs.existsSync(resumeDir), rr.body.slice(0, 200));
    manager.items = manager.items.filter((x) => x.id !== 990002);

    // The automatic daily run: leftovers younger than a day are kept.
    const fresh = path.join(st, 'Fresh Show', 'Season 1', 'Fresh Show S1E1.mp4.part.hls');
    put(path.join(fresh, 'seg1.ts'));
    const svc = M('service');
    let auto = svc.stagingReport({ apply: true, minAgeMs: 24 * 3600 * 1000 });
    check('daily auto-clean keeps a leftover younger than a day', fs.existsSync(fresh) && auto.cleaned.deleted === 0, JSON.stringify(auto.cleaned));
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    fs.utimesSync(fresh, old, old);
    auto = svc.stagingReport({ apply: true, minAgeMs: 24 * 3600 * 1000 });
    check('...and removes it once it is older', !fs.existsSync(fresh), JSON.stringify(auto.cleaned));
  }

  await api.stop();

  // ---- summary -----------------------------------------------------------------
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('failures:', failures);
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0); // don't wait on retry timers
}

main().catch((e) => {
  console.error('HARNESS ERROR:', e);
  process.exit(1);
});
