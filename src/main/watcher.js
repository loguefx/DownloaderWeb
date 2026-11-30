'use strict';

const organizer = require('./organizer');
const urltemplate = require('./urltemplate');
const manager = require('./queue');
const vpn = require('./vpn');
const pending = require('./pending');
const schedule = require('./schedule');
const bulk = require('./bulk');
const tmdb = require('./tmdb');
const animelayout = require('./anime-layout');
const anidb = require('./anidb');
const engineconfig = require('./engineconfig');
const placer = require('./placer');

const DAY_MS = 24 * 60 * 60 * 1000;
const STUCK_PASS_MS = 6 * 60 * 60 * 1000; // a pass running this long is stuck
const SERIES_CAP_MS = 10 * 60 * 1000; // one watched title, at most
const ENTRY_CAP_MS = 3 * 60 * 1000; // one waiting episode's dub lookup, at most
const CAPPED = Symbol('capped');
const stallwatch = require('./stallwatch');
const fmtSecs = (s) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);

// The episodes of a season that have aired by `today` (YYYY-MM-DD). An
// episode with no air date is TMDB's "announced, not scheduled yet" (the TBA
// tail of a running season) - it counts as aired only when a LATER episode of
// the same season has already aired. A season with no dates at all (old
// shows with sparse data) is taken as fully aired, as before.
function airedEpisodes(eps, today) {
  const list = eps || [];
  const dated = list.filter((e) => e && e.airDate);
  if (!dated.length) return list.slice();
  const airedDated = dated.filter((e) => String(e.airDate).slice(0, 10) <= today);
  const lastAired = airedDated.reduce((m, e) => Math.max(m, Number(e.episode) || 0), 0);
  return list.filter((e) => {
    if (!e) return false;
    if (e.airDate) return String(e.airDate).slice(0, 10) <= today;
    return Number(e.episode) < lastAired;
  });
}

// Wraps an injected log sink so every line is ALSO emitted on the queue
// manager's 'log' event. In engine mode there is no Electron window to push
// to, and the /api/log activity buffer listens to exactly that event (it is
// what the queue's own _log feeds) - so without this the watcher's pass
// ("Checking N scheduled series...", per-title results, "Schedule check
// complete.") ran fine but was INVISIBLE through the API and the plugin.
// Additive: the desktop UI reads main.js's own logLines buffer, so no line is
// duplicated for it.
function withManagerLog(onLog = () => {}) {
  return (msg) => {
    try { onLog(msg); } catch (e) { /* the primary sink is best-effort */ }
    try { manager.emit('log', msg); } catch (e) { /* no listener / not an emitter */ }
  };
}

// Re-checks the "waiting for dub" list. New episodes release weekly, so a daily
// pass is plenty. Each pending episode is (re)queued as a non-fatal item: if the
// dub is now available it downloads and leaves the list; otherwise it stays.
class Watcher {
  constructor() {
    this.timer = null;
    this.onLog = () => {};
  }

  start(onLog = () => {}) {
    this.onLog = withManagerLog(onLog);
    if (this.timer) return;
    // Nothing awaits these passes: a failure outside the per-series guards
    // must be logged, not left as an unhandled rejection.
    const run = () => this.tick().catch((e) => this.onLog(`Watcher pass failed: ${(e && e.message) || e}`));
    run();
    this.timer = setInterval(run, DAY_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // One scheduled pass: retry pending dubs, then pull new episodes for any
  // scheduled series. Both go online (episode detection, discovery), so the
  // whole pass holds until Mullvad is confirmed up (Part 3).
  async tick() {
    await vpn.waitUntilConnected();
    const t0 = Date.now();
    this.pass = Object.assign(this.pass || {}, { startedAt: t0, running: true, phase: 'waiting-for-dub' });
    try {
      await this.checkNow();
    } catch (e) {
      this.onLog(`Waiting-for-dub check failed: ${(e && e.message) || e}`);
    }
    const t1 = Date.now();
    this.pass.waitingSecs = Math.round((t1 - t0) / 1000);
    this.pass.phase = 'watch list';
    try {
      await this.checkSchedules();
    } finally {
      const t2 = Date.now();
      Object.assign(this.pass, { running: false, phase: '', finishedAt: t2, watchSecs: Math.round((t2 - t1) / 1000) });
      this.onLog(`Daily check done in ${fmtSecs((t2 - t0) / 1000)} (waiting for dub ${fmtSecs((t1 - t0) / 1000)}, watch list ${fmtSecs((t2 - t1) / 1000)}).`);
    }
  }

  // Never wait forever on one title: a hung lookup used to hold the whole
  // pass - and with it every later daily pass, which joined the stuck one.
  _capped(promise, ms, onTimeout) {
    let t = null;
    return Promise.race([
      promise,
      new Promise((resolve) => {
        t = setTimeout(() => {
          try { onTimeout && onTimeout(); } catch (e) { /* ignore */ }
          resolve(CAPPED);
        }, ms);
      })
    ]).finally(() => clearTimeout(t));
  }

  // Every root a watched title's files may live in: staging plus each library
  // location (engine-path mapped). "Already on disk" must be true across ALL
  // of them - checking staging alone re-downloads the whole library daily.
  rootsFor(s) {
    const roots = [];
    const add = (p) => { if (p && !roots.includes(p)) roots.push(p); };
    add(s.outputRoot);
    if (s.library && Array.isArray(s.library.locations)) {
      let mappings = null;
      try { mappings = engineconfig.get().pathMappings; } catch (e) { /* defaults */ }
      for (const l of s.library.locations) {
        try { add(placer.toEnginePath(l, mappings)); } catch (e) { /* unreadable location */ }
      }
    }
    return roots;
  }

  // ---- scheduled series -----------------------------------------------------

  // One scheduled pass. TMDB-aware first (accurate "what has aired" + new
  // season detection, even for sources that list no episodes like Vidsrc);
  // the old source-detection path remains as the fallback when a title has no
  // TMDB id or TMDB has no data for it. One bad series never stops the rest.
  // A pass already running (daily tick vs. "Check now") is joined, not run
  // twice side by side.
  checkSchedules() {
    // A pass that has been running for hours is stuck: start a new one
    // instead of joining it (joining it is how the watch list stopped for
    // good after one hung lookup).
    if (this._schedulesRun && Date.now() - (this._schedulesRunAt || 0) < (this.stuckPassMs || STUCK_PASS_MS)) return this._schedulesRun;
    if (this._schedulesRun) this.onLog('The previous watch-list check has been running for hours (stuck) - starting a new one.');
    this._schedulesRunAt = Date.now();
    const run = this._checkSchedules().finally(() => {
      if (this._schedulesRun === run) this._schedulesRun = null;
    });
    this._schedulesRun = run;
    return run;
  }

  async _checkSchedules() {
    // On-disk facts are re-read every pass: an episode deleted since the last
    // pass must count as missing again (the flat-library floor was cached for
    // the engine's whole lifetime).
    this.__flatFloorCache = null;
    const items = schedule.list();
    if (!items.length) return { checked: 0, newSeasons: 0 };
    const dryRun = this.watcherMode().dryRun;
    this.onLog(
      `Checking ${items.length} scheduled series for new episodes...` +
        (dryRun ? ' (report only - nothing will be queued)' : '')
    );
    let newSeasons = 0;
    const seenTitle = new Map(); // tmdb|season|movie -> the first entry's name
    for (const s of items) {
      schedule.markChecked(s.key);
      // The same title on the watch list twice (HELL MODE, The Ramparts of
      // Ice): checked once - the second copy only doubled the time and
      // queued every new episode twice.
      if (s.tmdb) {
        const dk = [s.tmdb, s.movie ? 'movie' : Number(s.season) || '', s.mode || 'dub'].join('|');
        if (seenTitle.has(dk)) {
          this.onLog(`"${s.series}" is on the watch list twice - checked once. Remove one of the two on the Watching tab.`);
          continue;
        }
        seenTitle.set(dk, s.series);
      }
      // Opt-out: a frozen series is never auto-downloaded (in either mode).
      // It is reported and skipped - the layout for these titles is being
      // aligned before it is allowed to grab new episodes/seasons.
      if (this.isFrozen(s)) {
        this.onLog(`"${s.series}" is frozen (opt-out) - skipped, no downloads.`);
        continue;
      }
      // Backfill: entries created before TMDB-id storage. Vidsrc-style source
      // URLs carry the id in the path - recover it once so the TMDB-aware
      // check runs instead of the guess-the-range legacy path.
      if (!s.movie && !s.tmdb && (s.baseUrl || s.template)) {
        try {
          const ids = require('./sites/findtitle').idFromPlayerUrl(s.baseUrl || s.template) || {};
          if (ids.tmdb) {
            schedule.setIds(s.key, ids.tmdb, ids.imdb);
            s.tmdb = ids.tmdb;
            if (ids.imdb) s.imdb = ids.imdb;
            this.onLog(`Recovered TMDB id ${ids.tmdb} for "${s.series}" from its source URL.`);
          }
        } catch (e) {
          // best effort - the legacy path still works without it
        }
      }
      const busyDone = stallwatch.doing(`daily check: "${s.series}" (library drives, then the anime sites)`);
      try {
        if (s.movie) {
          await this._capped(this.checkMovie(s, dryRun), this.seriesCapMs || SERIES_CAP_MS, () => this.onLog(`"${s.series}": check took too long - moved on (tried again next pass).`));
        } else if (s.tmdb) {
          const r = await this._capped(this.checkSeriesTmdb(s, dryRun), this.seriesCapMs || SERIES_CAP_MS, () => this.onLog(`"${s.series}": check took too long - moved on (tried again next pass).`));
          if (r !== CAPPED) newSeasons += Number(r) || 0;
        } else if (dryRun) {
          // The legacy path downloads (startBatch); in report-only mode it
          // must not run at all - the title is reported as unchecked instead.
          this.onLog(`"${s.series}" has no TMDB data - report mode skips it (nothing downloaded).`);
        } else {
          newSeasons += await this.checkSeriesLegacy(s);
        }
      } catch (e) {
        this.onLog(`Schedule check failed for "${s.series}": ${e.message}`);
      } finally {
        busyDone();
      }
    }
    this.onLog('Schedule check complete.');
    return { checked: items.length, newSeasons };
  }

  // Watcher mode: report-only is the DEFAULT (engineconfig.watchDryRun).
  // The user verifies what the scanner sees before it may queue anything.
  watcherMode() {
    try {
      const c = engineconfig.get() || {};
      return { dryRun: c.watchDryRun !== false };
    } catch (e) {
      return { dryRun: true };
    }
  }

  // Opt-out ("frozen") decision for one scheduled entry. Precedence:
  //   1. explicit per-entry flag  (frozen true -> frozen; frozen false -> cleared)
  //   2. engine risk-series policy (the title's TMDB id is in riskSeries)
  // A cleared entry (frozen:false) always wins over the policy, so once a
  // series' layout is aligned and the user unfreezes it, it watches again even
  // though its id is still in the risk list.
  isFrozen(s) {
    try {
      if (!s) return false;
      if (s.frozen === true) return true;
      if (s.frozen === false) return false;
      const risk = (engineconfig.get() || {}).riskSeries || [];
      return risk.map((x) => String(x)).includes(String(s.tmdb));
    } catch (e) {
      return false;
    }
  }

  // Flat-library floor. For a series whose files form a single continuous 1..N
  // axis ("Kingdom: S01E01..S01E142"), the highest episode number on disk is a
  // safe "you have up to here" floor - and it is ONLY trusted when the on-disk
  // library is a SUPERSET of everything the source claims (flatFloor >=
  // sourceTotal). Then every source episode is already owned, so we never
  // re-queue one and never miss a new one (there is none beyond the floor).
  // Non-flat (arc-based) series return null and keep their existing behavior.
  _flatFloorCache() {
    if (!this.__flatFloorCache) this.__flatFloorCache = new Map();
    return this.__flatFloorCache;
  }
  flatFloor(seriesDir) {
    if (!seriesDir) return null;
    const cache = this._flatFloorCache();
    if (cache.has(seriesDir)) return cache.get(seriesDir);
    let floor = null;
    try {
      const ext = organizer.seriesExtent(seriesDir);
      if (ext.flat && ext.maxEpisode) floor = ext.maxEpisode;
    } catch (e) { floor = null; }
    cache.set(seriesDir, floor);
    return floor;
  }
  seriesFlatFloor(roots, series) {
    let floor = null;
    for (const root of roots || []) {
      if (!root) continue;
      let dir = null;
      try { dir = organizer.seriesRoot(root, { series }); } catch (e) { dir = null; }
      if (!dir) continue;
      const f = this.flatFloor(dir);
      if (f != null) floor = (floor == null || f > floor) ? f : floor;
    }
    return floor;
  }

  // Movie watch: the daily check is "is the file still there?". Present in
  // staging or any library drive -> done (silent, nothing to do). Missing ->
  // re-queue the ONE movie (queueOne dedupes if it is already in the queue),
  // unless report-only mode is on, in which case it is only reported.
  // The old batch path had no movie awareness and would have queued the movie
  // up to 12 times as "S1E1..S1E12".
  async checkMovie(s, dryRun) {
    for (const root of this.rootsFor(s)) {
      try {
        if (root && organizer.titleOnDisk(root, s.series)) {
          this.onLog(`"${s.series}" (movie): on disk.`);
          return { action: 'on-disk' };
        }
      } catch (e) {
        // unreadable root
      }
    }
    if (dryRun) {
      this.onLog(`"${s.series}" (movie): MISSING from disk - report only, NOT re-queued.`);
      return { action: 'missing-reported' };
    }
    this.onLog(`"${s.series}" (movie) is not on disk - re-queuing it.`);
    await bulk.queueOne(
      {
        url: s.baseUrl,
        series: s.series,
        season: null,
        episode: null,
        mode: s.mode || 'dub',
        outputRoot: s.outputRoot,
        library: s.library || null,
        minHeight: s.minHeight || 0,
        anime: !!(s.anime || s.animeLike)
      },
      this.onLog
    );
    return { action: 're-queued' };
  }

  // TMDB-aware series check (the default path now):
  //   1. seasons  - TMDB, or the Aniwave/AniList layout for anime (cached);
  //   2. target   - the watched season if it still exists, else the latest;
  //   3. episodes - only the ones that have AIRED (air date <= today; a null
  //                 date means "long since aired") and are not already on disk
  //                 in staging or any library drive;
  //   4. caught up - every aired episode present -> check season+1 and, if it
  //                 has aired episodes, queue them and advance the watch.
  // Future episodes are NEVER queued (the old source-detection path guessed a
  // 1-12 range and re-queued every not-yet-out episode daily).
  // The season numbering other watch entries of the same library carry
  // (the plugin stamps it from the library's metadata settings), or null.
  libraryNumbering(s) {
    const name = s && s.library && (s.library.name || s.library.id);
    if (!name) return null;
    const votes = { anime: 0, tmdb: 0 };
    for (const x of schedule.list()) {
      if (!x.numbering || !x.library || (x.library.name || x.library.id) !== name) continue;
      votes[x.numbering === 'anime' ? 'anime' : 'tmdb'] += 1;
    }
    if (votes.anime && !votes.tmdb) return 'anime';
    if (votes.tmdb && !votes.anime) return 'tmdb';
    return null; // none, or mixed: leave it
  }

  async checkSeriesTmdb(s, dryRun) {
    if (!s.numbering) {
      const n = this.libraryNumbering(s);
      if (n) {
        s.numbering = n;
        schedule.setNumbering(s.key, n);
        this.onLog(`"${s.series}": season numbering taken from its library "${s.library.name || s.library.id}" (${n === 'anime' ? 'AniDB-style' : 'TMDB'}).`);
      }
    }
    const anime = !!s.anime; // season layout: as the plugin showed it
    // The library's season numbering ('anime' = AniDB-style), stored with the
    // watch entry: new episodes are checked and named in it.
    const numbering = s.numbering === 'anime' ? 'anime' : 'tmdb';
    const info = await tmdb.tmdbInfo(s.tmdb, 'tv', { anime, numbering });
    if (info && info.animeLike && !s.anime && !s.animeLike) {
      s.animeLike = true;
      schedule.setAnimeLike(s.key);
      this.onLog(`"${s.series}" is animation from Japan/China/Korea/Taiwan on TMDB - handled as anime from now on (English-dub-only DUB, Aniwave + Anime Village).`);
    }
    if (!info || !(info.seasons || []).some((x) => x && x.season > 0)) {
      if (dryRun) {
        // The fallback downloads (startBatch) - report-only mode must not run it.
        this.onLog(`TMDB has no seasons for "${s.series}" yet - report mode skips the source page check (nothing downloaded).`);
        return 0;
      }
      this.onLog(`TMDB has no seasons for "${s.series}" yet - falling back to the source page check.`);
      return this.checkSeriesLegacy(s);
    }
    const seasonNums = info.seasons
      .filter((x) => x && x.season > 0)
      .map((x) => x.season)
      .sort((a, b) => a - b);
    // Total episode count the source claims across all seasons - used by the
    // flat-library floor guard (only active when the disk holds at least this).
    // Specials (Season 0) are not part of the numbered run the guard compares.
    const sourceTotal = info.seasons.reduce((a, x) => a + ((x && x.season > 0 && x.episodes) || 0), 0);
    let season = s.season != null && String(s.season).trim() !== '' ? Number(s.season) : null;
    if (!season || !seasonNums.includes(season)) {
      const fallback = seasonNums[seasonNums.length - 1];
      if (season && season !== fallback) {
        this.onLog(`Season ${season} of "${s.series}" is no longer listed - checking season ${fallback} instead.`);
      }
      season = fallback || season;
    }

    const seasonData = await tmdb.tmdbSeason(s.tmdb, season, { anime, numbering });
    const eps = (seasonData && seasonData.episodes) || [];
    if (!eps.length) {
      this.onLog(`TMDB lists no episodes for "${s.series}" season ${season} - nothing to check.`);
      return 0;
    }

    // TMDB-numbered library: the numbers are TMDB's, the URL needs no
    // translation (the anime sources translate per episode themselves).
    // AniDB-numbered: a Vidsrc URL is keyed by TMDB's numbers, so the anime
    // season's episodes are translated for the URL only (Link Click S3E1 =
    // TMDB S4E1; Vidsrc "3-1" is the Bridon Arc). Files keep the anime numbers.
    const template = s.template || (s.baseUrl ? urltemplate.toTemplate(s.baseUrl).template : null);
    let urlMap = null;
    if (numbering === 'anime' && info.numbering === 'anime' && tmdb.isTmdbKeyedUrl(template || s.baseUrl)) {
      const animelayout = require('./anime-layout');
      urlMap = (sn, ep) => animelayout.tmdbPairFromAnimeSeasons(info.seasons, sn, ep);
    }
    const roots = this.rootsFor(s);

    // GLOBAL no-duplicate guard (runs in BOTH dry-run and live): if the on-disk
    // layout is ambiguous (the same S#E# names different episodes), mislabeled,
    // or overflows the source model, we CANNOT tell episodes apart by label - so
    // we HOLD (queue nothing) instead of risking a re-download of something we
    // already have under another label. Clean layouts proceed exactly as before.
    const layoutRisk = organizer.seriesLayoutRiskFor(roots, s.series, sourceTotal);
    if (layoutRisk.mode === 'hold') {
      this.onLog(
        `"${s.series}" layout is unsafe to auto-download (${layoutRisk.reason}) - HELD, nothing queued to avoid duplicates. Add a per-title baseline to watch it.`
      );
      return 0;
    }
    // Non-blocking note: an arc or dub/sub duplicate. The recognizer still
    // dedupes by label (so nothing already on disk is ever re-downloaded); a
    // brand-new arc episode is the only thing that could be missed. Proceed.
    if (layoutRisk.warning) {
      this.onLog(`"${s.series}" note: ${layoutRisk.warning}`);
    }

    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const aired = airedEpisodes(eps, today);
    const notAired = eps.length - aired.length;
    if (!aired.length) {
      this.onLog(`"${s.series}" season ${season}: no episodes have aired yet.`);
      return 0;
    }

    const { queued, present, missing } = await this.queueMissingEps(s, season, aired, urlMap, template, roots, dryRun, sourceTotal);
    const fresh = aired.length - present;
    this.onLog(
      `"${s.series}" season ${season}: ${aired.length} aired, ${present} already on disk, ${queued} new queued` +
        (dryRun && missing.length ? `, ${missing.length} missing (${missing.map((n) => `E${n}`).join(', ')}) - report only, nothing queued` : '') +
        (notAired ? `, ${notAired} not out yet (skipped until they air)` : '') + '.'
    );

    // English-dub status of the season on the anime sources (the same ones
    // the downloads use), stated plainly in the daily log. Best-effort: a
    // failure must never break the schedule check.
    if (anime || s.animeLike) {
      let d = null;
      try {
        d = await anidb.englishDubForTmdb(s.tmdb, { title: s.series, season });
      } catch (e) {
        d = { available: null };
      }
      if (d && d.available === true) {
        this.onLog(`"${s.series}" season ${season}: English dub on ${d.sample || 'the anime sources'} - ${d.englishDubReleases} of ${d.totalReleases} episode(s) dubbed.`);
      } else if (d && d.available === false) {
        this.onLog(`"${s.series}" season ${season}: no English dub on ${d.aniwaveFound ? 'Aniwave or ' : ''}Anime Village yet (${d.totalReleases} episode(s) listed)` +
          (d.aniwaveFound ? '.' : ` - NOT FOUND ON ANIWAVE under "${s.series}" (Aniwave not answering, or it spells the title differently): only Anime Village was asked.`));
      } else {
        this.onLog(`"${s.series}" season ${season}: English-dub status unknown - ${d && d.aniwaveFound === false ? 'not found on Aniwave' : 'Aniwave gave no answer'} and Anime Village gave no answer - checked again next pass.`);
      }
    }

    // Caught up on this season? Check the next one (anime layout included -
    // info.seasons is authoritative for anime). In report-only mode the next
    // season is still REPORTED (aired/on disk/missing) but nothing is queued
    // and the watch season is NOT advanced.
    if (present >= aired.length && fresh === 0) {
      const next = seasonNums.find((x) => x === season + 1);
      if (next) {
        const nextData = await tmdb.tmdbSeason(s.tmdb, next, { anime, numbering });
        const nextEps = (nextData && nextData.episodes) || [];
        const nextAired = airedEpisodes(nextEps, today);
        if (nextAired.length) {
          if (dryRun) {
            const r = await this.queueMissingEps(s, next, nextAired, urlMap, template, roots, true, sourceTotal);
            this.onLog(
              `"${s.series}" season ${next} (new): ${nextAired.length} aired, ${r.present} on disk, ${r.missing.length} missing` +
                (r.missing.length ? ` (${r.missing.map((n) => `E${n}`).join(', ')})` : '') +
                ` - report only, watch stays on season ${season}.`
            );
          } else {
            this.onLog(`New season detected: "${s.series}" season ${next} - queueing its new episodes.`);
            await this.queueMissingEps(s, next, nextAired, urlMap, template, roots, dryRun, sourceTotal);
            schedule.bumpSeason(s.key, next);
            return 1;
          }
        }
      }
    }
    return 0;
  }

  // Queues the aired episodes of a season that are not already on disk
  // (staging or any library drive) and not already in the queue. Additive
  // only: nothing existing is touched, replaced, or re-downloaded.
  // dryRun: missing episodes are collected and reported, never queued.
  async queueMissingEps(s, season, eps, urlMap, template, roots, dryRun, sourceTotal) {
    let queued = 0;
    let present = 0;
    const missing = [];
    // Flat 1..N library floor: active ONLY when the on-disk library is a
    // superset of the source (flatFloor >= sourceTotal). Then every source
    // episode is already owned, so none may be re-queued and none is missed.
    const floor = this.seriesFlatFloor(roots, s.series);
    const floorActive = floor != null && sourceTotal != null && floor >= sourceTotal;
    // Anime DUB: which aired episodes are English-dubbed on the anime sources
    // (Aniwave, Anime Village; cached), in the job's own numbering.
    const dubGate = !!((s.anime || s.animeLike) && (s.mode || 'dub') === 'dub');
    // Episodes of this season already waiting for their dub = the user asked
    // for this season in DUB: any other missing, undubbed episode waits too
    // (e.g. one deleted because it was not the dub).
    const seasonWaiting = dubGate && pending.list().some((w) => w.series === s.series && Number(w.season) === Number(season) && (w.mode || 'dub') === 'dub');
    const dubbedOf = new Map(); // episode -> true/false/null
    let dubStarted = false;
    let notDubbed = 0;
    let parked = 0;
    // 1. Which aired episodes are already in the library - under any
    //    identity (folder [tmdb-N] id, absolute number, TMDB pair). Each
    //    folder is listed ONCE for the whole season (withScanCache): One
    //    Piece is 1180 episodes x 3 drives - listing every folder again per
    //    episode took hours on a network share.
    const metaOf = new Map();
    for (const e of eps) {
      const meta = { series: s.series, season, episode: e.episode };
      if (/^\d+$/.test(String(s.tmdb || '').trim())) {
        meta.tmdb = String(s.tmdb).trim();
        try {
          meta.alt = await tmdb.episodeAlternates(meta.tmdb, { anime: !!s.anime, numbering: s.numbering }, season, e.episode);
        } catch (err) {
          meta.alt = null;
        }
      }
      metaOf.set(e, meta);
    }
    const onDiskOf = new Map();
    // In batches, yielding between them: one long synchronous scan of network
    // drives froze the engine's API (the plugin's lookups timed out).
    await organizer.withScanCacheAsync(async () => {
      let n = 0;
      for (const e of eps) {
        if (floorActive && e.episode != null && Number(e.episode) <= floor) continue;
        let hit = false;
        for (const root of roots) {
          try {
            if (root && organizer.existingEpisodeFile(root, metaOf.get(e), null, e.name || '')) {
              hit = true;
              break;
            }
          } catch (err) {
            // unreadable root
          }
        }
        onDiskOf.set(e, hit);
        if (++n % 40 === 0) await new Promise((r) => setImmediate(r));
      }
    });
    // 2. English-dub status - only for the episodes NOT already on disk
    //    (asking about every One Piece episode meant ~1100 lookups).
    const toCheck = eps.filter((e) => onDiskOf.get(e) === false);
    if (dubGate && eps.length) {
      const dubstatus = require('./dubstatus');
      const aw = await dubstatus.aniwaveDubMap(s.series, season);
      if (aw) {
        // One request covers the season: read it for every aired episode,
        // so dubbed episodes already on disk still mark the dub as started.
        for (const e of eps) {
          if (aw.get(Number(e.episode)) === true) {
            dubbedOf.set(e.episode, true);
            dubStarted = true;
          }
        }
      }
      // Anime Village: a separate dub file per episode (the episodes
      // Aniwave did not already show dubbed). Vidsrc is not used for anime.
      const rest = toCheck.filter((e) => dubbedOf.get(e.episode) !== true).map((e) => Number(e.episode));
      let av = null;
      try {
        av = rest.length ? await dubstatus.animevillageDubMap(s.series, season, rest) : null;
      } catch (err) {
        av = null;
      }
      for (const e of toCheck) {
        if (dubbedOf.get(e.episode) === true) continue;
        const v = av ? av.get(Number(e.episode)) : undefined;
        // Only Anime Village's answer makes it "not dubbed" (see isDubbedForJob).
        const d = v === true ? true : v === false ? false : null;
        dubbedOf.set(e.episode, d);
        if (d === true) dubStarted = true;
      }
    }
    for (const e of eps) {
      if (floorActive && e.episode != null && Number(e.episode) <= floor) {
        present++;
        continue;
      }
      const meta = metaOf.get(e);
      const onDisk = onDiskOf.get(e) === true;
      if (onDisk) {
        present += 1;
        continue;
      }
      // Source URL: authoritative numbers for the FILE, TMDB numbers in the
      // URL when the layout differs (anime cour splits and friends).
      let pair = { season, episode: e.episode };
      if (urlMap) {
        try {
          const m = urlMap(season, e.episode);
          if (m && m.season != null && m.episode != null) pair = { season: m.season, episode: m.episode };
        } catch (err) {
          // identity
        }
      }
      const url = template
        ? urltemplate.buildEpisodeUrl({ template, baseUrl: s.baseUrl, season: pair.season, series: s.series }, pair.episode)
        : s.baseUrl || '';
      if (!url) {
        this.onLog(`No source URL for "${s.series}" S${season}E${e.episode} - skipping it.`);
        continue;
      }
      if (dubGate && dubbedOf.get(e.episode) !== true) {
        // Not dubbed (or unknown) yet. Once the season's dub has started, the
        // episode waits on the waiting-for-dub list (re-checked every 24 h).
        // Before the first dub of the season appears, the series just stays
        // on the watch list - nothing is queued or parked.
        notDubbed += 1;
        // Parking only adds to the waiting list (nothing is downloaded until
        // the dub is confirmed), so it also runs in report-only mode.
        if ((dubStarted || seasonWaiting) && dubbedOf.get(e.episode) === false) {
          const isNew = pending.add({
            label: organizer.buildBaseName({ series: s.series, season, episode: e.episode }),
            series: s.series,
            season,
            episode: e.episode,
            outputRoot: s.outputRoot,
            baseUrl: url,
            mode: 'dub',
            library: s.library || null,
            minHeight: s.minHeight || 0,
            anime: true,
            tmdb: s.tmdb,
            numbering: s.numbering === 'anime' ? 'anime' : 'tmdb',
            urlSeason: pair.season,
            urlEpisode: pair.episode,
            episodeName: e.name || ''
          });
          if (isNew) parked += 1;
        }
        continue;
      }
      if (dryRun) {
        // Report-only: record the gap, spend no bandwidth on it.
        missing.push(e.episode);
        continue;
      }
      const r = await bulk.queueOne(
        {
          url,
          series: s.series,
          season,
          episode: e.episode,
          mode: s.mode || 'dub',
          outputRoot: s.outputRoot,
          episodeName: e.name || '',
          library: s.library || null,
          minHeight: s.minHeight || 0,
          anime: !!(s.anime || s.animeLike),
          tmdb: s.tmdb || null,
          numbering: s.numbering === 'anime' ? 'anime' : 'tmdb'
        },
        this.onLog
      );
      queued += r.queued || 0;
    }
    // A hole: missing while a later episode is on disk (Devils' Crest had E4
    // and not E3 with nothing saying so). Said every pass until it is filled.
    {
      const have = eps.filter((e) => onDiskOf.get(e) === true || (floorActive && Number(e.episode) <= floor)).map((e) => Number(e.episode));
      const top = have.length ? Math.max(...have) : 0;
      const holes = eps.filter((e) => onDiskOf.get(e) === false && Number(e.episode) < top).map((e) => Number(e.episode));
      if (holes.length) {
        this.onLog(`"${s.series}" season ${season}: E${holes.join(', E')} missing while E${top} is on disk - ` +
          (dryRun ? 'report-only mode: not queued.' : 'queued if dubbed, else waiting for its dub.') +
          ' (node scripts/missed-episodes.js shows where each one stands)');
      }
    }
    if (dubGate && notDubbed) {
      this.onLog(
        `"${s.series}" season ${season}: ${notDubbed} aired episode(s) not dubbed yet - ` +
          (dubStarted || seasonWaiting
            ? `${parked} newly added to the waiting-for-dub list.`
            : 'the English dub has not started for this season; watching until it does.')
      );
    }
    return { queued, present, missing };
  }

  // Fallback: the source page itself lists the episode count (catalog sites).
  // Kept for titles without a TMDB id; same add-only guarantees because
  // startBatch -> queueOne -> existingKeepsEpisode refuse to touch files that
  // are already on disk.
  async checkSeriesLegacy(s) {
    const runOpts = {
      stopRunOnFail: false,
      library: s.library || null,
      minHeight: s.minHeight || 0,
      anime: !!(s.anime || s.animeLike)
    };
    const entry = {
      series: s.series,
      season: s.season,
      baseUrl: s.baseUrl,
      template: s.template,
      startEp: '1',
      endEp: '',
      mode: s.mode || 'dub'
    };
    let r = null;
    try {
      r = await bulk.startBatch([entry], s.outputRoot, this.onLog, runOpts);
    } catch (e) {
      this.onLog(`Schedule check failed for "${s.series}": ${e.message}`);
    }
    // New-season probe (only templates that can be filled for any season).
    if (
      r &&
      r.queued === 0 &&
      Number(s.season) > 0 &&
      typeof s.template === 'string' &&
      urltemplate.hasSeasonToken(s.template)
    ) {
      const next = Number(s.season) + 1;
      try {
        const probeUrl = urltemplate.fill(s.template, { season: next, episode: 1 });
        if (probeUrl) {
          const det = await bulk.detectEpisodes(probeUrl, this.onLog, { season: next });
          const found = (det && det.list && det.list.length > 0) || (det && det.max > 0);
          if (found) {
            this.onLog(`New season detected: "${s.series}" season ${next} - queuing its new episodes.`);
            await bulk.startBatch(
              [
                {
                  series: s.series,
                  season: next,
                  baseUrl: s.baseUrl,
                  template: s.template,
                  startEp: '1',
                  endEp: 'auto',
                  mode: s.mode || 'dub'
                }
              ],
              s.outputRoot,
              this.onLog,
              runOpts
            );
            schedule.bumpSeason(s.key, next);
            return 1;
          }
        }
      } catch (e) {
        // Next season is not out yet (or the probe failed) - stay on this one.
      }
    }
    return 0;
  }

  // Missed-episode audit: every watched anime's current season, aired
  // episode by episode, against the disk. A missing episode is reported with
  // where it really stands - in the queue (and its last error), on the
  // waiting-for-dub list, not dubbed yet, or MISSED (dubbed, yet nothing is
  // fetching it). A "hole" is a missing episode below one that is on disk
  // (Devils' Crest: E4 there, E3 not). queue: true also queues the missed and
  // failed ones that are dubbed (the daily check's own queueing).
  async gaps({ queue = false, series = null } = {}) {
    const want = series ? String(series).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : '';
    const entries = schedule.list().filter((s) => (s.anime || s.animeLike) && (!want || String(s.series || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(want)));
    const today = new Date().toISOString().slice(0, 10);
    const dubstatus = require('./dubstatus');
    const out = [];
    const seen = new Map(); // tmdb|season -> row: one title watched twice is audited once
    const auditDone = stallwatch.doing('missed-episode check (scripts/missed-episodes.js)');
    try {
    for (const s of entries) {
      const dk = s.tmdb ? `${s.tmdb}|${Number(s.season) || ''}` : '';
      if (dk && seen.has(dk)) {
        const first = seen.get(dk);
        first.duplicates = (first.duplicates || 1) + 1;
        continue;
      }
      const row = { series: s.series, season: s.season, tmdb: s.tmdb || null, frozen: this.isFrozen(s), aired: 0, onDisk: 0, missing: [], note: '' };
      if (dk) seen.set(dk, row);
      out.push(row);
      if (!s.tmdb) { row.note = 'no TMDB id - not audited'; continue; }
      try {
        const anime = !!s.anime;
        const numbering = s.numbering === 'anime' ? 'anime' : 'tmdb';
        const info = await tmdb.tmdbInfo(s.tmdb, 'tv', { anime, numbering });
        const seasonNums = ((info && info.seasons) || []).filter((x) => x && x.season > 0).map((x) => x.season);
        let season = Number(s.season) || null;
        if (!season || !seasonNums.includes(season)) season = seasonNums[seasonNums.length - 1] || season;
        row.season = season;
        const data = season ? await tmdb.tmdbSeason(s.tmdb, season, { anime, numbering }) : null;
        const aired = airedEpisodes((data && data.episodes) || [], today);
        row.aired = aired.length;
        if (!aired.length) { row.note = 'no aired episodes on TMDB'; continue; }
        const roots = this.rootsFor(s);
        const present = new Set();
        const absent = [];
        await organizer.withScanCacheAsync(async () => {
          for (const e of aired) {
            const meta = { series: s.series, season, episode: e.episode, tmdb: String(s.tmdb) };
            try { meta.alt = await tmdb.episodeAlternates(meta.tmdb, { anime, numbering }, season, e.episode); } catch (err) { meta.alt = null; }
            let hit = false;
            for (const root of roots) {
              try { if (root && organizer.existingEpisodeFile(root, meta, null, e.name || '')) { hit = true; break; } } catch (err) { /* unreadable */ }
            }
            if (hit) present.add(Number(e.episode)); else absent.push(Number(e.episode));
          }
        });
        row.onDisk = present.size;
        if (!absent.length) continue;
        const top = present.size ? Math.max(...present) : 0;
        let aw = null;
        try { aw = await this._capped(dubstatus.aniwaveDubMap(s.series, season), 60000); } catch (err) { aw = null; }
        if (aw === CAPPED) aw = null;
        const waitIds = new Set(pending.list().map((w) => pending.constructor.identity(w)));
        for (const ep of absent) {
          const id = pending.constructor.identity({ series: s.series, season, episode: ep, mode: s.mode || 'dub' });
          const inQ = manager.items.filter((it) => pending.constructor.identity(it) === id).pop();
          const dub = aw ? (aw.get(ep) === true ? true : aw.has(ep) ? false : null) : null;
          let state;
          if (inQ && !['failed', 'cancelled', 'done', 'waiting'].includes(inQ.status)) state = `in the queue (${inQ.status})`;
          else if (inQ && inQ.status === 'failed') state = `FAILED in the queue: ${inQ.error || 'no reason given'}`;
          else if (inQ && inQ.status === 'waiting') state = `on the waiting-for-dub list - tried, sent back: ${inQ.error || 'no reason given'}`;
          else if (waitIds.has(id)) state = dub === true ? 'on the waiting-for-dub list (not tried since Aniwave listed it dubbed)' : 'on the waiting-for-dub list';
          else if (dub === false) state = 'not dubbed on Aniwave yet';
          else state = 'MISSED - nothing is fetching it';
          row.missing.push({ episode: ep, hole: ep < top, dubbedOnAniwave: dub, state });
        }
        if (aw == null) row.note = 'Aniwave gave no dub list for this title (not found, or not answering)';
        // Missed / failed ones, and waiting ones Aniwave now shows dubbed. The
        // daily check's own queueing decides each (an undubbed one is parked,
        // never downloaded).
        const fixable = row.missing.filter((m) => /^(MISSED|FAILED)/.test(m.state) || (/waiting-for-dub/.test(m.state) && m.dubbedOnAniwave === true));
        if (queue && fixable.length && !row.frozen) {
          const template = s.template || (s.baseUrl ? urltemplate.toTemplate(s.baseUrl).template : null);
          let urlMap = null;
          if (numbering === 'anime' && info.numbering === 'anime' && tmdb.isTmdbKeyedUrl(template || s.baseUrl)) {
            urlMap = (sn, ep) => animelayout.tmdbPairFromAnimeSeasons(info.seasons, sn, ep);
          }
          const sourceTotal = info.seasons.reduce((a, x) => a + ((x && x.season > 0 && x.episodes) || 0), 0);
          const risk = organizer.seriesLayoutRiskFor(roots, s.series, sourceTotal);
          if (risk.mode === 'hold') {
            row.note = `not queued: library layout is unsafe to auto-download (${risk.reason})`;
          } else {
            const eps = aired.filter((e) => fixable.some((m) => m.episode === Number(e.episode)));
            const r = await this.queueMissingEps(s, season, eps, urlMap, template, roots, false, sourceTotal);
            row.queued = r.queued;
          }
        }
      } catch (e) {
        row.note = 'audit failed: ' + ((e && e.message) || e);
      }
    }
    } finally {
      auditDone();
    }
    return {
      audited: out.length,
      series: out,
      mode: this.watcherMode().dryRun ? 'report-only' : 'auto-download',
      lastPass: this.pass ? { running: !!this.pass.running, phase: this.pass.phase || '', startedAt: this.pass.startedAt || null, finishedAt: this.pass.finishedAt || null } : null
    };
  }

  // Why is a watched title (not) picking up new episodes? Runs its check in
  // report-only mode (nothing queued) and returns what it saw.
  async explain(name) {
    const want = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const s = schedule.list().find((x) => String(x.series || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === want) ||
      schedule.list().find((x) => String(x.series || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(want));
    if (!s) return { found: false, watched: schedule.list().map((x) => x.series) };
    const lines = [];
    const orig = this.onLog;
    this.onLog = (m) => { lines.push(m); };
    try {
      if (this.isFrozen(s)) lines.push(`"${s.series}" is FROZEN (opt-out): the daily check skips it - unfreeze it to have new episodes picked up.`);
      if (!s.tmdb) lines.push(`"${s.series}" has no TMDB id: only the old source-page check can run for it.`);
      else await this._capped(this.checkSeriesTmdb(Object.assign({}, s), true), SERIES_CAP_MS, () => lines.push('The check took over 10 min - stopped.'));
    } catch (e) {
      lines.push('Check failed: ' + ((e && e.message) || e));
    } finally {
      this.onLog = orig;
    }
    const waiting = pending.list().filter((w) => String(w.series).toLowerCase() === String(s.series).toLowerCase())
      .map((w) => `S${w.season}E${w.episode}${w.state === 'downloading' ? ' (downloading)' : ''}`);
    return {
      found: true,
      entry: { series: s.series, tmdb: s.tmdb || null, season: s.season, anime: !!s.anime, numbering: s.numbering || 'tmdb', frozen: this.isFrozen(s), lastChecked: s.lastChecked || null, library: s.library ? s.library.name : null },
      mode: this.watcherMode().dryRun ? 'report only (nothing is queued by the daily check)' : 'auto-download',
      waiting,
      lines,
      lastPass: this.pass || null
    };
  }

  // ---- waiting-for-dub list -------------------------------------------------

  // The waiting-for-dub pass. It cannot hang any more: every dub lookup in
  // it is capped (ENTRY_CAP_MS) and the anime sites' requests have hard
  // deadlines - so it is never joined or replaced, just run.
  async checkNow() {
    // In episode order, so released episodes download E1, E2, ... (the list
    // keeps insertion order: re-parked E4/E5 used to come last).
    const items = pending.list().slice().sort((a, b) =>
      String(a.series).localeCompare(String(b.series)) || (Number(a.season) || 0) - (Number(b.season) || 0) || (Number(a.episode) || 0) - (Number(b.episode) || 0));
    if (!items.length) return { checked: 0 };
    const dubstatus = require('./dubstatus');
    const dubTally = new Map(); // series|season -> { released, waiting }
    const dryRun = this.watcherMode().dryRun;
    this.onLog(
      `Checking ${items.length} pending dub(s) for new releases...` +
        (dryRun ? ' (report-only mode: an episode whose English dub is out is still queued - you asked for it)' : '')
    );

    const animeMappers = new Map(); // tmdb id -> AniDB->TMDB mapper (or null)
    let lastSeries = null;
    for (const spec of items) {
      // Progress, one line per series: the pass used to be silent for
      // minutes after "Checking N pending dub(s)".
      if (spec.series !== lastSeries) {
        lastSeries = spec.series;
        if (this._waitBusyDone) this._waitBusyDone();
        this._waitBusyDone = stallwatch.doing(`waiting-for-dub check: "${spec.series}"`);
        const n = items.filter((x) => x.series === spec.series).length;
        this.onLog(`Waiting for dub: checking "${spec.series}" (${n} episode${n === 1 ? '' : 's'})...`);
      }
      // AniDB-numbered entry with a TMDB-keyed (Vidsrc) URL: the URL takes
      // TMDB's pair. Entries parked before this fix carry the anime numbers
      // in their URL ("LINK CLICK S3E11" -> 123542-3-11, a Bridon Arc slot).
      let urlPair = { season: spec.season, episode: spec.episode };
      if (spec.numbering === 'anime' && spec.tmdb && tmdb.isTmdbKeyedUrl(spec.template || spec.baseUrl)) {
        if (!animeMappers.has(spec.tmdb)) {
          let m = null;
          try { m = await tmdb.animeToTmdbMapper(spec.tmdb); } catch (e) { m = null; }
          animeMappers.set(spec.tmdb, m);
        }
        const m = animeMappers.get(spec.tmdb);
        if (m) urlPair = m(spec.season, spec.episode);
      }
      const url = urltemplate.buildEpisodeUrl(
        { template: spec.template, baseUrl: spec.baseUrl, season: urlPair.season, series: spec.series },
        urlPair.episode
      );
      if (!url) {
        this.onLog(`Pending "${spec.label}" has no usable URL/template; skipping.`);
        continue;
      }

      // Already downloaded out-of-band? Clear it. Staging OR any library drive
      // counts - checking staging alone re-downloads episodes that are already
      // in the library.
      let onDisk = false;
      const meta = { series: spec.series, season: spec.season, episode: spec.episode };
      if (/^\d+$/.test(String(spec.tmdb || '').trim())) {
        meta.tmdb = String(spec.tmdb).trim();
        try {
          meta.alt = await tmdb.episodeAlternates(meta.tmdb, { anime: !!spec.anime, numbering: spec.numbering }, spec.season, spec.episode);
        } catch (e) {
          meta.alt = null;
        }
      }
      for (const root of this.rootsFor(spec)) {
        try {
          // Any video container (.mkv etc.), like every other presence check.
          if (root && organizer.existingEpisodeFile(root, meta)) {
            onDisk = true;
            break;
          }
        } catch (e) {
          // unreadable root
        }
      }
      if (onDisk) {
        // Clearing an entry that is on disk is safe in every mode.
        pending.remove(spec.key);
        continue;
      }

      // Anime DUB entries: ask the source whether the dub is out before
      // spending anything on it. Not out -> stays on the list (checked again
      // in 24 h). Out -> queued even in report-only mode: these are episodes
      // the user already asked for, not the scanner's guesses.
      const dubEntry = spec.anime && (spec.mode || 'dub') === 'dub';
      if (dubEntry) {
        let dubbed = null;
        try {
          dubbed = await this._capped(dubstatus.isDubbedForJob({
            numbering: spec.numbering,
            tmdb: spec.tmdb,
            srcSeason: spec.urlSeason != null ? spec.urlSeason : spec.season,
            srcEpisode: spec.urlEpisode != null ? spec.urlEpisode : spec.episode,
            title: spec.series,
            season: spec.season,
            episode: spec.episode
          }), ENTRY_CAP_MS);
          if (dubbed === CAPPED) dubbed = null; // no answer in time: unknown, asked again next pass
        } catch (e) {
          dubbed = null;
        }
        const tk = `${spec.series}|${spec.season}`;
        const t = dubTally.get(tk) || { series: spec.series, season: spec.season, released: [], waiting: 0 };
        dubTally.set(tk, t);
        pending.markChecked(spec.key);
        if (dubbed !== true) {
          t.waiting += 1;
          continue;
        }
        t.released.push(spec.episode);
      } else if (dryRun) {
        this.onLog(`Pending dub "${spec.label}" still missing - report only, not re-queued.`);
        pending.markChecked(spec.key);
        continue;
      }

      pending.markChecked(spec.key);
      // Same fields bulk.queueOne gives an item: the URL picks the site (and
      // the headless Vidsrc path + per-site limits), and lets the item be
      // restored after a restart.
      const rec = {
        label: spec.label,
        series: spec.series,
        season: spec.season,
        episode: spec.episode,
        mode: spec.mode || 'dub',
        outputRoot: spec.outputRoot,
        stopRunOnFail: false, // watcher must never nuke the queue
        library: spec.library || null,
        minHeight: spec.minHeight || 0,
        anime: !!spec.anime,
        tmdb: spec.tmdb || null,
        numbering: spec.numbering === 'anime' ? 'anime' : 'tmdb',
        url,
        baseUrl: url,
        template: spec.template || null,
        key: spec.key,
        skipSources: [],
        onUnavailable: () => pending.markChecked(spec.key),
        onDone: () => pending.remove(spec.key)
      };
      rec.discover = bulk.makeDiscover(url, this.onLog, rec.mode, (it) => {
        const live = it || rec; // the queue's live copy carries later flags
        return {
          skipSources: live.skipSources,
          anime: live.anime,
          minHeight: live.minHeight,
          series: live.series,
          season: live.season,
          episode: live.episode,
          tmdb: live.tmdb,
          numbering: live.numbering,
          skipSourceSite: !!(live._wrongAudio || live._skipVidsrcPages), skipSourceWhy: live._wrongAudio ? 'audio' : 'missing'
        };
      });
      // null = the same episode is already in the queue (e.g. restored after
      // a restart): not queued twice, and not reported as newly queued.
      if (manager.add(rec) == null) {
        const t = dubTally.get(`${spec.series}|${spec.season}`);
        if (t && t.released.includes(spec.episode)) {
          t.released = t.released.filter((e) => e !== spec.episode);
          t.inQueue = (t.inQueue || 0) + 1;
        }
      }
    }
    if (this._waitBusyDone) { this._waitBusyDone(); this._waitBusyDone = null; }
    for (const t of dubTally.values()) {
      const out = t.released.length
        ? `English dub out for E${t.released.join(', E')} - queued` + (t.inQueue ? ` (${t.inQueue} more already in the queue)` : '')
        : t.inQueue
          ? `${t.inQueue} dubbed episode(s) already in the queue`
          : 'no new English-dubbed episodes';
      this.onLog(`"${t.series}" season ${t.season}: ${out}; ${t.waiting} episode(s) still waiting for their dub.`);
    }
    return { checked: items.length };
  }
}

module.exports = new Watcher();
module.exports.airedEpisodes = airedEpisodes;
module.exports.withManagerLog = withManagerLog; // exposed for tests
