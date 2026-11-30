'use strict';

// Engine HTTP API (Jellyfin build plan, Part 1).
//
// Plain Node http server, started in --engine mode. Every request must carry
// `Authorization: Bearer <api key>`; the key lives in engine.json. The server
// binds to the LAN so the Jellyfin plugin (on the Jellyfin machine) can reach
// the engine; the firewall should allow only that machine.
//
// Endpoints:
//   GET    /api/health                      version, VPN state, queue, staging
//   GET    /api/title?url=                  episode list + per-episode status
//   GET    /api/search?q=&type=             TMDB multi-search (or the Jellyfin catalog)
//   GET    /api/tmdb/info?tmdb=&type=[&anime=1]   seasons + counts (anime layout: Aniwave/AniList truth)
//   GET    /api/tmdb/season?tmdb=&season=[&anime=1]   one season's episodes (name, runtime, air date)
//   POST   /api/jobs                        queue a movie / series / episodes
//   GET    /api/queue                       queue snapshot + counts
//   GET    /api/events                      Server-Sent Events live updates
//   GET    /api/log?since=                  last 200 log lines (polled by the plugin)
//   POST   /api/queue/pause | /resume | /stop
//   DELETE /api/queue/{id}
//   POST   /api/queue/{id}/retry
//   GET    /api/waiting                     waiting-for-dub list
//   DELETE /api/waiting/{key}
//   GET    /api/schedules                   keep-watching series (+ watcher mode)
//   POST   /api/schedules
//   POST   /api/schedules/mode              set watcher report-only (dryRun) on/off
//   DELETE /api/schedules/{key}
//   GET    /api/settings
//   PUT    /api/settings
//   POST   /api/library/check               engine-side duplicate check (Part 6)
//   POST   /api/library/report              dry-run: recognize vs. on-disk, before downloading
//   POST   /api/library/verify              verify library drives (mount + write round-trip)

const http = require('http');
const { URL } = require('url');
const config = require('./config');
const vpn = require('./vpn');
const manager = require('./queue');
const service = require('./service');
const engineconfig = require('./engineconfig');
const animelayout = require('./anime-layout');
const jellyfin = require('./jellyfin');
// TMDB client (cached, anime-layout-aware) - shared with the daily watcher.
const { getTmdbKey, tmdbFetch, tmdbInfo, tmdbSeason } = require('./tmdb');

const MAX_BODY_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { code: 'BAD_REQUEST', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(Object.assign(new Error('invalid JSON body'), { code: 'BAD_REQUEST', status: 400 }));
      }
    });
    req.on('error', (e) => reject(e));
  });
}

function authorized(req) {
  const key = engineconfig.get().apiKey;
  const header = String(req.headers['authorization'] || '');
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m || !key) return false;
  const given = m[1].trim();
  if (given.length !== key.length) return false;
  // Constant-time-ish comparison to avoid trivial timing leaks on the LAN.
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload == null ? {} : payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function fail(res, err) {
  const status = err && err.status ? err.status : err && err.code === 'NO_SPACE' ? 507 : 500;
  json(res, status, { error: (err && err.message) || 'internal error' });
}

// Server-Sent Events: queue updates, log lines and VPN status changes.
function sse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive'
  });
  res.write('event: hello\ndata: ' + JSON.stringify({ ok: true }) + '\n\n');
  res.write('event: queue\ndata: ' + JSON.stringify(service.queueSnapshot()) + '\n\n');
  res.write('event: vpn\ndata: ' + JSON.stringify(vpn.status()) + '\n\n');

  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) {
      // client went away
    }
  };
  const onUpdate = (items) => send('queue', { items });
  const onLog = (msg) => send('log', { ts: Date.now(), msg });
  const onVpn = (s) => send('vpn', s);
  manager.on('update', onUpdate);
  manager.on('log', onLog);
  vpn.on('status', onVpn);

  const ping = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': ping\n\n');
    } catch (e) {
      // ignore
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(ping);
    manager.removeListener('update', onUpdate);
    manager.removeListener('log', onLog);
    vpn.removeListener('status', onVpn);
  });
}

// ---------------------------------------------------------------------------
// Title search + TMDB info (for the plugin's search-then-queue flow)
// ---------------------------------------------------------------------------


async function searchTitles(q, type) {
  const key = getTmdbKey();
  if (!key) {
    // Fallback: Jellyfin catalog search
    const { base } = jellyfin.settings();
    try {
      const types = type === 'tv' ? ['Series'] : type === 'movie' ? ['Movie'] : ['Series', 'Movie'];
      const items = await jellyfin.searchItems(q, types);
      return items
        .slice(0, 15)
        .map((it) => ({
          tmdb: String((it.ProviderIds && it.ProviderIds.Tmdb) || ''),
          imdb: String((it.ProviderIds && it.ProviderIds.Imdb) || ''),
          title: it.Name || it.OriginalTitle || q,
          year: String(it.PremiereDate || it.ProductionYear || '').slice(0, 4),
          type: (it.Type === 'Movie') ? 'movie' : 'tv',
          poster: it.ImageTags && it.ImageTags.Primary
            ? `${base}/Items/${it.Id}/Images/Primary?tag=${it.ImageTags.Primary}`
            : ''
        }));
    } catch (e) {
      return [];
    }
  }

  // TMDB multi search
  const body = await tmdbFetch(`/search/multi?query=${encodeURIComponent(q)}&include_adult=false&language=en-US`, key);
  if (!body || !Array.isArray(body.results)) return [];
  return body.results
    .filter((r) => {
      if (!r || !r.id) return false;
      if (type === 'tv' && r.media_type !== 'tv') return false;
      if (type === 'movie' && r.media_type !== 'movie') return false;
      return true;
    })
    .slice(0, 15)
    .map((r) => ({
      tmdb: String(r.id),
      imdb: String(r.imdb_id || ''),
      title: r.title || r.name || q,
      year: String((r.release_date || r.first_air_date || '') || '').slice(0, 4),
      type: r.media_type === 'movie' ? 'movie' : 'tv',
      // w342: the plugin shows these as poster cards, not thumbnails.
      poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : '',
      overview: (r.overview || '').slice(0, 240)
    }));
}




// Keys of watch-list / waiting-list entries contain the source URL, so "/"
// arrives escaped. ASP.NET (the Jellyfin plugin's proxy) leaves %2F escaped in
// route values and re-escapes it, so the key can reach us escaped twice.
// Try the normal decode first, then one more.
function removeByKey(rawKey, remove) {
  let key = '';
  try { key = decodeURIComponent(rawKey); } catch (e) { key = rawKey; }
  const out = remove(key);
  if (out && out.removed === false && /%2F/i.test(key)) {
    try { return remove(decodeURIComponent(key)); } catch (e) { /* keep first answer */ }
  }
  return out;
}

async function handle(req, res, u) {
  const parts = u.pathname.split('/').filter(Boolean);
  // parts: ['api', ...]
  const api = parts[0];
  if (api !== 'api') {
    json(res, 404, { error: 'not found' });
    return;
  }
  const seg = parts[1];

  try {
    // ---- staging: what fills it; cleanup of leftovers only ----
    //   GET  /api/staging/report   read-only
    //   POST /api/staging/clean    deletes ONLY copies already in a library
    //                              and capture leftovers no download owns
    if (seg === 'staging' && parts[2] === 'report' && req.method === 'GET') {
      json(res, 200, service.stagingReport({ apply: false }));
      return;
    }
    if (seg === 'staging' && parts[2] === 'clean' && req.method === 'POST') {
      json(res, 200, service.stagingReport({ apply: true }));
      return;
    }

    // ---- find more sources (TV / movie embed players tested by the engine) ----
    //   GET  /api/sources/find   status + results of the last run
    //   POST /api/sources/find   start a run (background)
    if (seg === 'sources' && parts[2] === 'find') {
      const finder = require('./sourcefinder');
      if (req.method === 'GET') {
        json(res, 200, finder.status());
        return;
      }
      if (req.method === 'POST') {
        json(res, 200, await finder.run({ onLog: (m) => service.onLog(m) }));
        return;
      }
    }

    // ---- upgrade resolution (TV / movie copies below the quality floor) ----
    //   GET  /api/upgrades            { items, scan }
    //   POST /api/upgrades/scan       { libraries: [{ name, kind: tv|movie, locations }] }
    //   POST /api/upgrades/check      { path } one now | {} every one that is due, now
    //   POST /api/upgrades/remove     { path } stop tracking (kept out of later scans)
    if (seg === 'upgrades') {
      const up = require('./upgrades');
      if (req.method === 'GET' && !parts[2]) {
        json(res, 200, { items: up.list(), scan: up.status() });
        return;
      }
      if (req.method === 'POST' && parts[2] === 'scan') {
        const body = (await readBody(req)) || {};
        const mappings = (require('./engineconfig').get() || {}).pathMappings || [];
        const placer = require('./placer');
        // Never anime: the plugin sends only TV / movie libraries; the
        // engine refuses anything else too.
        const libs = (Array.isArray(body.libraries) ? body.libraries : [])
          .filter((l) => l && (l.kind === 'tv' || l.kind === 'movie') && Array.isArray(l.locations))
          .map((l) => ({
            name: String(l.name || ''),
            kind: l.kind,
            jellyfinLocations: l.locations,
            locations: l.locations.map((loc) => { try { return placer.toEnginePath(loc, mappings); } catch (e) { return ''; } }).filter(Boolean)
          }));
        if (!libs.length) {
          json(res, 400, { error: 'no TV or movie library to scan' });
          return;
        }
        const floor = Number((require('./engineconfig').get() || {}).minQuality) || 1080;
        json(res, 200, { scan: await up.scanLibraries(libs, { floor, onLog: (m) => service.onLog(m) }) });
        return;
      }
      if (req.method === 'POST' && parts[2] === 'check') {
        const body = (await readBody(req)) || {};
        if (body.path) {
          json(res, 200, await up.checkNow(String(body.path), { onLog: (m) => service.onLog(m) }));
        } else {
          json(res, 200, await up.runDue({ onLog: (m) => service.onLog(m), perRun: 60, force: true }));
        }
        return;
      }
      if (req.method === 'POST' && parts[2] === 'remove') {
        const body = (await readBody(req)) || {};
        if (!body.path) {
          json(res, 400, { error: 'path is required' });
          return;
        }
        up.ignore(String(body.path));
        json(res, 200, { removed: true });
        return;
      }
    }

    // ---- doctor: everything that says whether the engine really works ----
    if (req.method === 'GET' && seg === 'doctor') {
      json(res, 200, service.doctor());
      return;
    }

    // ---- health ----
    if (req.method === 'GET' && seg === 'health') {
      json(res, 200, service.health());
      return;
    }

    // ---- sources health (Overview "Sources" row) ----
    // Probes run FROM THE ENGINE, so the statuses reflect the engine's own
    // IP - the one downloads actually go out through.
    if (req.method === 'GET' && seg === 'sources' && parts[2] === 'health') {
      json(res, 200, await service.sourcesHealth());
      return;
    }

    // ---- anime layout diagnostics: what each tier answered for a title ----
    // GET /api/anime/diag?tmdb=&title=  (no mutation; read-only)
    if (req.method === 'GET' && seg === 'anime' && parts[2] === 'diag') {
      const tmdb = u.searchParams.get('tmdb') || '';
      const title = u.searchParams.get('title') || '';
      const out = { tmdb, title, aniwave: null, anilist: null, tmdbSeasons: null };
      try { out.aniwave = await animelayout.aniwaveSeasons(tmdb); } catch (e) { out.aniwave = 'error: ' + e.message; }
      try {
        const alId = tmdb ? await animelayout.anilistIdFor(tmdb) : null;
        const al = title ? await animelayout.anilistSeasons(title, { anilistId: alId }) : null;
        out.anilist = { anilistId: alId || null, seasons: al ? al.map((s) => ({ season: s.season, episodes: (s.episodes || []).length })) : null };
      } catch (e) { out.anilist = 'error: ' + e.message; }
      if (getTmdbKey()) {
        try { out.tmdbSeasons = await animelayout.tmdbSeasonCounts(tmdb); } catch (e) { out.tmdbSeasons = 'error: ' + e.message; }
      }
      json(res, 200, out);
      return;
    }

    // ---- search (TMDB multi-search or Jellyfin catalog) ----
    if (req.method === 'GET' && seg === 'search') {
      const q = (u.searchParams.get('q') || '').trim();
      const type = (u.searchParams.get('type') || 'all').trim(); // all | tv | movie
      if (!q || q.length < 2) {
        json(res, 400, { error: 'q must be at least 2 characters' });
        return;
      }
      const results = await searchTitles(q, type);
      json(res, 200, { results });
      return;
    }

    // ---- browse (TMDB trending / popular) ----
    if (req.method === 'GET' && seg === 'browse') {
      const type = (u.searchParams.get('type') || 'tv').trim(); // tv | movie | anime
      const category = (u.searchParams.get('category') || 'trending').trim(); // trending | popular
      const page = Math.max(1, parseInt(u.searchParams.get('page') || '1', 10) || 1);
      if (!['tv', 'movie', 'anime'].includes(type) || !['trending', 'popular'].includes(category)) {
        json(res, 400, { error: 'type must be tv|movie|anime and category trending|popular' });
        return;
      }
      const key = getTmdbKey();
      if (!key) {
        json(res, 503, { error: 'TMDB API key not configured on the engine' });
        return;
      }
      // Anime = TV with Animation genre (16)
      const isAnime = type === 'anime';
      const mediaType = isAnime ? 'tv' : type; // tv or movie
      const genreParam = isAnime ? '&with_genres=16' : '';
      const base = category === 'popular'
        ? `/${mediaType}/popular`
        : `/trending/${mediaType}/week`;
      try {
        const body = await tmdbFetch(`${base}?language=en-US&page=${page}${genreParam}`, key);
        if (!body || !Array.isArray(body.results)) {
          json(res, 502, { error: 'TMDB returned no results' });
          return;
        }
        const results = body.results.slice(0, 20).map((r) => ({
          tmdb: String(r.id),
          type: isAnime ? 'anime' : (mediaType === 'tv' ? 'tv' : 'movie'),
          title: r.title || r.name || '',
          year: (r.release_date || r.first_air_date || '').slice(0, 4),
          poster: r.poster_path ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : '',
          rating: r.vote_average != null ? Math.round(r.vote_average * 10) / 10 : null,
          overview: (r.overview || '').slice(0, 200)
        })).filter((r) => r.title && r.poster);
        json(res, 200, { results, page, total_pages: body.total_pages || 1 });
      } catch (e) {
        json(res, 502, { error: 'TMDB browse failed: ' + ((e && e.message) || e) });
      }
      return;
    }

    // ---- anime browse (AniList API - free, no key needed) ----
    if (req.method === 'GET' && seg === 'anime' && parts[2] === 'browse') {
      const category = (u.searchParams.get('category') || 'trending').trim();
      const page = Math.max(1, parseInt(u.searchParams.get('page') || '1', 10) || 1);
      const perPage = 20;
      const sort = [category === 'popular' ? 'POPULARITY_DESC' : 'TRENDING_DESC'];
      const gq = ({
        query: `query($page: Int, $perPage: Int, $sort: [MediaSort]) {
          Page(page: $page, perPage: $perPage) {
            pageInfo { currentPage total }
            media(sort: $sort, type: ANIME, isAdult: false) {
              id
              format
              title { english romaji }
              coverImage { large }
              description(asHtml: false)
              episodes
              season
              seasonYear
              averageScore
            }
          }
        }`,
        variables: { page, perPage, sort }
      });
      try {
        const body = await animelayout.anilistGql(gq.query, gq.variables);
        const pg = body && body.data && body.data.Page;
        if (!pg || !Array.isArray(pg.media)) {
          json(res, 502, { error: 'AniList returned no results' });
          return;
        }
        // The TMDB id straight from the Anime-Lists mapping (no AniList walk,
        // no title guessing): the card opens like any TMDB title.
        const animeids = require('./animeids');
        try {
          await Promise.race([animeids.ensure(), new Promise((r) => setTimeout(r, 8000))]);
        } catch (e) {
          // cards without a mapped id are resolved when opened
        }
        const results = pg.media.map((m) => ({
          ...((() => {
            const movie = String(m.format || '').toUpperCase() === 'MOVIE';
            const e = animeids.peek(m.id);
            // An anime film is a movie card (it used to open as a series and,
            // with no TV id to find, end in "no TMDB id").
            if (movie) return Object.assign({ type: 'movie' }, e && e.type === 'movie' ? { tmdb: e.tmdb } : {});
            return e && e.type === 'tv' ? { tmdb: e.tmdb, tmdbSeason: e.season || null } : {};
          })()),
          anilist: String(m.id),
          title: (m.title && (m.title.english || m.title.romaji)) || '',
          poster: (m.coverImage && m.coverImage.large) || '',
          episodes: m.episodes || 0,
          season: m.season ? m.season.charAt(0) + m.season.slice(1).toLowerCase() : '',
          year: m.seasonYear || '',
          rating: m.averageScore ? Math.round(m.averageScore / 10) : null,
          overview: (m.description || '').replace(/<[^>]+>/g, '').slice(0, 200)
        })).filter((r) => r.title && r.poster);
        const pi = pg.pageInfo || {};
        const totalPages = pi.total ? Math.ceil(pi.total / perPage) : 1;
        json(res, 200, { results, page, total_pages: totalPages });
      } catch (e) {
        json(res, 502, { error: 'AniList browse failed: ' + ((e && e.message) || e) });
      }
      return;
    }

    // ---- AniList entry -> TMDB series id (+ which season it is) ----
    // AniList lists each season separately ("Ranma1/2 Season 3"); TMDB the
    // series. Walks the prequel chain to season 1 and matches name + year.
    if (req.method === 'GET' && seg === 'anime' && parts[2] === 'tmdb') {
      const anilist = parseInt(u.searchParams.get('anilist') || '', 10);
      if (!(anilist > 0)) { json(res, 400, { error: 'anilist id is required' }); return; }
      animelayout.tmdbForAnilist.lastReason = '';
      // The card's year/title help place it: a later season is the TMDB season
      // that aired that year.
      const r = await animelayout.tmdbForAnilist(anilist, {
        year: parseInt(u.searchParams.get('year') || '', 10) || 0,
        title: (u.searchParams.get('title') || '').slice(0, 200)
      });
      if (!r) { json(res, 404, { error: 'No TMDB series found for this AniList entry: ' + (animelayout.tmdbForAnilist.lastReason || 'no match') + '.' }); return; }
      json(res, 200, r);
      return;
    }

    // ---- anime info (all seasons from AniList) ----
    if (req.method === 'GET' && seg === 'anime' && parts[2] === 'info') {
      const title = (u.searchParams.get('title') || '').trim();
      if (!title) { json(res, 400, { error: 'title is required' }); return; }
      const gq = ({
        query: `query($title: String) {
          Media(search: $title, type: ANIME, sort: START_DATE) {
            id
            title { english romaji }
            coverImage { large }
            description(asHtml: false)
            episodes
            season
            seasonYear
            averageScore
          }
        }`,
        variables: { title }
      });
      try {
        const body = await animelayout.anilistGql(gq.query, gq.variables);
        const media = body && body.data && body.data.Media;
        if (!media) { json(res, 404, { error: 'Anime not found on AniList' }); return; }
        let seasons = [{
          season: 1,
          episodes: media.episodes || 0,
          year: media.seasonYear || '',
          title: (media.title && (media.title.english || media.title.romaji)) || '',
          anilist: String(media.id)
        }];
        const { seasons: chain, extras } = await animelayout.anilistRelations(media.id);
        chain.forEach((node, i) => {
          seasons.push({
            season: i + 2,
            episodes: node.episodes || 0,
            year: node.seasonYear || '',
            title: (node.title && (node.title.english || node.title.romaji)) || '',
            anilist: String(node.id)
          });
        });

        json(res, 200, {
          title: (media.title && (media.title.english || media.title.romaji)) || title,
          poster: (media.coverImage && media.coverImage.large) || '',
          overview: (media.description || '').replace(/<[^>]+>/g, '').slice(0, 400),
          rating: media.averageScore ? Math.round(media.averageScore / 10) : null,
          seasons,
          // Season 0: movies / OVAs / specials, in release order. Each
          // entry's episodes are numbered on from the one before (S0E1..).
          specials: extras.map((x) => ({
            anilist: String(x.id),
            format: x.format,
            title: (x.title && (x.title.english || x.title.romaji)) || '',
            year: x.seasonYear || '',
            episodes: x.format === 'MOVIE' ? 1 : Math.max(1, Number(x.episodes) || 1)
          }))
        });
      } catch (e) {
        json(res, 502, { error: 'AniList info failed: ' + ((e && e.message) || e) });
      }
      return;
    }

    // ---- TMDB info (seasons/episodes for a title) ----
    if (req.method === 'GET' && seg === 'tmdb' && parts[2] === 'info') {
      const tmdb = u.searchParams.get('tmdb') || '';
      const type = (u.searchParams.get('type') || 'tv').trim(); // tv | movie
      const anime = ['1', 'true', 'yes'].includes((u.searchParams.get('anime') || '').toLowerCase());
      if (!tmdb) {
        json(res, 400, { error: 'tmdb id is required' });
        return;
      }
      // numbering: 'anime' for a Jellyfin library numbered like AniDB/AniList
      // (the plugin reads it from the library's metadata settings).
      const numbering = u.searchParams.get('numbering') === 'anime' ? 'anime' : 'tmdb';
      const info = await tmdbInfo(tmdb, type, { anime, numbering });
      if (!info) {
        json(res, 404, { error: 'not found or TMDB key not configured' });
        return;
      }
      json(res, 200, info);
      return;
    }

    // ---- TMDB season (episode names + air dates) ----
    if (req.method === 'GET' && seg === 'tmdb' && parts[2] === 'season') {
      const tmdb = u.searchParams.get('tmdb') || '';
      const season = parseInt(u.searchParams.get('season') || '', 10);
      const anime = ['1', 'true', 'yes'].includes((u.searchParams.get('anime') || '').toLowerCase());
      if (!tmdb || !(season >= 0)) {
        json(res, 400, { error: 'tmdb and season are required' });
        return;
      }
      const numbering = u.searchParams.get('numbering') === 'anime' ? 'anime' : 'tmdb';
      const info = await tmdbSeason(tmdb, season, { anime, numbering });
      if (!info) {
        json(res, 404, { error: 'not found or TMDB key not configured' });
        return;
      }
      json(res, 200, info);
      return;
    }

    // ---- title / episode list ----
    if (req.method === 'GET' && seg === 'title') {
      const url = u.searchParams.get('url') || '';
      let locations = [];
      const libParam = u.searchParams.get('library');
      if (libParam) {
        try {
          const parsed = JSON.parse(decodeURIComponent(libParam));
          if (parsed && Array.isArray(parsed.locations)) locations = parsed.locations;
        } catch (e) {
          // ignore malformed library param
        }
      }
      json(res, 200, await service.title(url, locations));
      return;
    }

    // ---- jobs ----
    if (req.method === 'POST' && seg === 'jobs') {
      // Jobs are accepted even while the tunnel is down: they stay queued and
      // start when Mullvad is back (fail-closed hold, Part 3).
      const job = await readBody(req);
      json(res, 202, await service.submitJob(job));
      return;
    }

    // ---- queue ----
    if (seg === 'queue') {
      const id = parts[2];
      const action = parts[3];
      if (req.method === 'GET' && !id) {
        json(res, 200, service.queueSnapshot());
        return;
      }
      // Global actions live at /api/queue/<action> (parts[2] = the action
      // itself). These used to read parts[3] - the {id}/{action} slot - and
      // 404'd every time the Pause / Resume / Stop buttons were pressed.
      if (req.method === 'POST' && parts[2] === 'pause') {
        json(res, 200, service.queuePause());
        return;
      }
      if (req.method === 'POST' && parts[2] === 'resume') {
        json(res, 200, service.queueResume());
        return;
      }
      if (req.method === 'POST' && parts[2] === 'stop') {
        json(res, 200, service.queueStop());
        return;
      }
      if (req.method === 'DELETE' && id && !action) {
        json(res, 200, service.queueRemove(id));
        return;
      }
      if (req.method === 'POST' && id && action === 'retry') {
        json(res, 200, service.queueRetry(id));
        return;
      }
    }

    // ---- recent log lines (polled by the plugin) ----
    if (req.method === 'GET' && seg === 'log') {
      json(res, 200, service.recentLog(u.searchParams.get('since')));
      return;
    }

    // ---- events (SSE) ----
    if (req.method === 'GET' && seg === 'events') {
      sse(req, res);
      return;
    }

    // ---- waiting for dub ----
    if (seg === 'waiting') {
      const key = parts[2];
      if (req.method === 'GET' && !key) {
        json(res, 200, { items: service.waitingList() });
        return;
      }
      if (req.method === 'DELETE' && key) {
        json(res, 200, removeByKey(key, service.waitingRemove));
        return;
      }
    }

    // ---- English dub, per episode (the plugin's "EN DUB n/m" badge) ----
    // GET /api/dub/season?tmdb=&season=&count=N   (or &episodes=1,2,5)
    // Answers from the cache at once and starts a background check for any
    // episode not yet known (or stale); the answer says pending:true while it
    // runs, and the plugin polls until it is false.
    if (req.method === 'GET' && seg === 'dub' && parts[2] === 'season') {
      const tmdb = String(u.searchParams.get('tmdb') || '').trim();
      const season = parseInt(u.searchParams.get('season') || '', 10);
      let episodes = String(u.searchParams.get('episodes') || '')
        .split(',').map((x) => parseInt(x, 10)).filter((n) => n > 0);
      const count = parseInt(u.searchParams.get('count') || '', 10);
      if (!episodes.length && count > 0) episodes = Array.from({ length: Math.min(count, 2000) }, (_, i) => i + 1);
      if (!/^\d+$/.test(tmdb) || !(season >= 0) || !episodes.length) {
        json(res, 400, { error: 'tmdb, season and count (or episodes) are required' });
        return;
      }
      const dubstatus = require('./dubstatus');
      const title = String(u.searchParams.get('title') || '').trim();
      const isAnime = ['1', 'true', 'yes'].includes(String(u.searchParams.get('anime') || '').toLowerCase());
      const check = u.searchParams.get('check') !== '0';
      // Anime: the anime sources the downloads use - Aniwave's dub flags
      // (one request) and Anime Village's separate dub files (looked up in
      // the background; pending:true until done) - in the plugin's own
      // numbering. Vidsrc is not used for anime.
      if (isAnime && title) {
        // The plugin's numbers are TMDB's (Jellyfin's); each episode is
        // looked up where the anime sources list it (Link Click TMDB S4 =
        // "Link Click Season 3", TMDB S3 = the "Bridon Arc" entry).
        const animelayout = require('./anime-layout');
        // An AniDB-numbered library already uses the anime sites' seasons:
        // nothing to translate.
        const animeNumbering = u.searchParams.get('numbering') === 'anime';
        // ...except seasons the sites list under another name: sequels after
        // the last numbered one, and arcs splitting a lumped TMDB season
        // (Tokyo Revengers S2 = "Christmas Showdown"). Asking Aniwave for a
        // "Season 2" it does not have sent every episode to Anime Village,
        // one slow lookup at a time.
        const tmdbMod = require('./tmdb');
        const srcs = animeNumbering
          ? await Promise.all(episodes.map((ep) =>
            tmdbMod.animeSourceForAnimeNumbering({ tmdb, title, season, episode: ep })
              .then((x) => (x && x.mapped ? x : { season, episode: ep, mapped: false }))
              .catch(() => ({ season, episode: ep, mapped: false }))))
          : await Promise.all(episodes.map((ep) =>
            animelayout.animeSourceEpisode({ tmdb, title, season, episode: ep }).catch(() => ({ season, episode: ep, mapped: false }))));
        const groups = new Map(); // key -> { season?, entry?, eps: [source episode] }
        srcs.forEach((src) => {
          const k = src.entry ? 'e:' + src.entry.id : 's:' + src.season;
          if (!groups.has(k)) groups.set(k, { season: src.season, entry: src.entry || null, eps: [] });
          groups.get(k).eps.push(src.episode);
        });
        const awByKey = new Map();
        const avByKey = new Map();
        let anyAw = false;
        let anyAv = false;
        let pending = false;
        for (const [k, g] of groups) {
          if (g.entry) {
            let list = null;
            try { list = await require('./sites/aniwave_api').episodes(g.entry.id); } catch (e) { list = null; }
            awByKey.set(k, list ? new Map(list.map((x) => [x.episode, !!x.dub])) : null);
            avByKey.set(k, { map: new Map(), pending: false });
          } else {
            const aw = await dubstatus.aniwaveDubMap(title, g.season);
            awByKey.set(k, aw);
            let av = dubstatus.peekAnimevillage(title, g.season, g.eps);
            const needAv = g.eps.filter((ep) => !(aw && aw.get(ep) === true));
            if (check && av.stale && needAv.length) {
              dubstatus.animevillageDubMap(title, g.season, needAv).catch(() => {});
              av = dubstatus.peekAnimevillage(title, g.season, g.eps);
            }
            avByKey.set(k, av);
          }
          if (awByKey.get(k)) anyAw = true;
          if (avByKey.get(k).map.size > 0) anyAv = true;
          if (avByKey.get(k).pending) pending = true;
        }
        const out = { tmdb, season, total: episodes.length, checked: 0, dubbed: 0, notDubbed: 0, unknown: 0, pending, episodes: [], aniwave: anyAw, animevillage: anyAv };
        episodes.forEach((ep, i) => {
          const src = srcs[i];
          const k = src.entry ? 'e:' + src.entry.id : 's:' + src.season;
          const aw = awByKey.get(k);
          const av = avByKey.get(k);
          const a = aw ? aw.get(src.episode) : undefined;
          const v = av ? av.map.get(src.episode) : undefined;
          const dubbed = a === true || v === true ? true : v === false ? false : null;
          if (a !== undefined || v !== undefined) out.checked += 1;
          if (dubbed === true) out.dubbed += 1;
          else if (dubbed === false) out.notDubbed += 1;
          else out.unknown += 1;
          out.episodes.push({
            episode: ep, dubbed, via: a === true ? 'aniwave' : v === true ? 'animevillage' : undefined,
            sourceSeason: src.season, sourceEpisode: src.episode, sourceEntry: src.entry ? src.entry.title : undefined
          });
        });
        json(res, 200, out);
        return;
      }
      // TV / movies: Vidsrc's release names.
      const pairs = episodes.map((ep) => ({ ep, s: season, e: ep }));
      const rows = new Map();
      let part = dubstatus.peekSeason(tmdb, season, episodes);
      if (check && part.episodes.some((e) => e.stale)) {
        dubstatus.checkSeason(tmdb, season, episodes, { onLog: service.onLog }).catch(() => {});
        part = dubstatus.peekSeason(tmdb, season, episodes);
      }
      for (const row of part.episodes) rows.set(`${season}|${row.episode}`, row);
      const out = { tmdb, season, total: episodes.length, checked: 0, dubbed: 0, notDubbed: 0, unknown: 0, pending: part.pending, episodes: [] };
      for (const p of pairs) {
        const row = rows.get(`${p.s}|${p.e}`) || { dubbed: null, at: 0 };
        if (row.at) out.checked += 1;
        if (row.dubbed === true) out.dubbed += 1;
        else if (row.dubbed === false) out.notDubbed += 1;
        else out.unknown += 1;
        out.episodes.push({ episode: p.ep, dubbed: row.dubbed, file: row.file || '', sourceSeason: p.s, sourceEpisode: p.e });
      }
      json(res, 200, out);
      return;
    }

    // ---- AniDB: English-dub availability for a TMDB id (plugin + debugging) ----
    if (seg === 'anidb' && req.method === 'GET' && parts[2]) {
      const anidbMod = require('./anidb');
      const r = await anidbMod.englishDubForTmdb(decodeURIComponent(parts[2]), {
        title: String(u.searchParams.get('title') || ''),
        season: parseInt(u.searchParams.get('season') || '1', 10) || 1
      }).catch((e) => ({
        tmdbId: decodeURIComponent(parts[2]),
        available: null,
        reason: 'network',
        error: String((e && e.message) || e),
        at: Date.now()
      }));
      json(res, 200, r);
      return;
    }

    // ---- schedules ----
    if (seg === 'schedules' && parts[2] === 'gaps' && req.method === 'POST') {
      // Missed-episode audit of every watched anime (queue: true queues
      // the dubbed ones that nothing is fetching).
      const body = (await readBody(req)) || {};
      json(res, 200, await require('./watcher').gaps({ queue: !!body.queue, series: body.series || null }));
      return;
    }
    if (seg === 'schedules' && parts[2] === 'explain' && req.method === 'POST') {
      // What the daily check sees for one watched title (nothing queued).
      const body = (await readBody(req)) || {};
      if (!body.series) {
        json(res, 400, { error: 'series is required' });
        return;
      }
      json(res, 200, await require('./watcher').explain(String(body.series)));
      return;
    }
    if (seg === 'schedules') {
      const key = parts[2];
      if (req.method === 'GET' && !key) {
        // dryRun: watcher mode (report-only banner). riskSeries + frozen show
        // the opt-out safety net: which at-risk ids are set, and which of the
        // watched series are frozen and why (explicit vs policy).
        // anidb: per-title English-dub status from the anime sources (field
        // name kept for the plugin; best effort). Served from cache
        // when present; a missing entry triggers a ONE-SHOT background fetch
        // (deduped) so the next dashboard render shows it - the response
        // itself never blocks on the network.
        const anidbMod = require('./anidb');
        // Dub state per watched series: "waiting" while any of its episodes
        // sit on the waiting-for-dub list, else "watching" (caught up, or the
        // next season's dub has not started).
        const waitingBySeries = new Map();
        for (const w of service.waitingList()) {
          if ((w.mode || 'dub') !== 'dub') continue;
          waitingBySeries.set(w.series, (waitingBySeries.get(w.series) || 0) + 1);
        }
        const items = service.schedulesList().map((it0) => {
          if (!it0) return it0;
          const n = waitingBySeries.get(it0.series) || 0;
          const it = Object.assign({}, it0, { dubWaiting: n, dubState: n ? 'waiting' : 'watching' });
          if (!it.tmdb || !(it.anime || it.animeLike)) return it;
          const hit = anidbMod.peek(it.tmdb, it.season);
          if (hit) {
            return Object.assign({}, it, {
              anidb: {
                available: hit.available,
                englishDubReleases: hit.englishDubReleases || 0,
                totalReleases: hit.totalReleases || 0,
                sample: hit.sample || '',
                anidbId: hit.anidbId || null,
                reason: hit.reason || ''
              }
            });
          }
          anidbMod.ensure(it.tmdb, { title: it.series, season: it.season }).catch(() => {});
          return it;
        });
        let pass = null;
        try { pass = require('./watcher').pass || null; } catch (e) { pass = null; }
        json(res, 200, {
          items,
          // The daily check's last run: when, how long, whether it is running.
          pass,
          dryRun: service.watcherMode().dryRun,
          riskSeries: service.riskSeriesGet(),
          frozen: service.frozenReport()
        });
        return;
      }
      if (req.method === 'POST' && !key) {
        const spec = await readBody(req);
        if (!spec || !spec.series || !spec.baseUrl) {
          json(res, 400, { error: 'series and baseUrl are required' });
          return;
        }
        json(res, 200, service.schedulesAdd(spec));
        return;
      }
      if (req.method === 'POST' && key === 'mode') {
        // Watcher mode: { dryRun: bool }. true = report only (the default),
        // false = the scanner may queue missing aired episodes / new seasons.
        const body = await readBody(req);
        json(res, 200, service.watcherModeSet(body));
        return;
      }
      if (req.method === 'POST' && key === 'check') {
        // Fire-and-forget: a full-library pass can take minutes (many titles,
        // TMDB calls, source resolution), and the plugin's 90s HTTP timeout
        // must not cut it off. The answer returns immediately; progress
        // streams through the activity log ("Checking N scheduled series…",
        // one line per title, "Schedule check complete.").
        const p = service.schedulesCheckNow();
        if (p && typeof p.catch === 'function') {
          p.catch((e) => { /* per-series errors are already logged */ });
        }
        json(res, 200, { started: true });
        return;
      }
      if (req.method === 'POST' && key === 'risk') {
        // Set the at-risk (frozen-by-policy) list of TMDB ids: { riskSeries: [] }.
        const body = await readBody(req);
        json(res, 200, service.riskSeriesSet(body && body.riskSeries));
        return;
      }
      if (req.method === 'POST' && key === 'freeze') {
        // Explicit per-entry opt-out override: { key?, tmdb?, frozen: bool }.
        // frozen:false clears a title so it can be watched once its layout is
        // aligned (overrides the riskSeries policy for that entry).
        const body = await readBody(req);
        if (!body || (body.key == null && body.tmdb == null)) {
          json(res, 400, { error: 'key or tmdb is required' });
          return;
        }
        json(res, 200, service.schedulesFreeze(body));
        return;
      }
      if (req.method === 'DELETE' && key) {
        json(res, 200, removeByKey(key, service.schedulesRemove));
        return;
      }
    }

    // ---- settings ----
    if (seg === 'settings') {
      if (req.method === 'GET') {
        // Async: includes a live Cloudflare-solver reachability probe.
        json(res, 200, await service.settingsGetAsync());
        return;
      }
      if (req.method === 'PUT') {
        json(res, 200, service.settingsPut(await readBody(req)));
        return;
      }
    }

    // ---- library check (Part 6) ----
    if (req.method === 'POST' && seg === 'library' && parts[2] === 'check') {
      json(res, 200, await service.libraryCheck(await readBody(req)));
      return;
    }

    // ---- renumber anime files to TMDB's seasons (preview / apply) ----
    if (req.method === 'POST' && seg === 'library' && parts[2] === 'renumber') {
      json(res, 200, await service.libraryRenumber(await readBody(req)));
      return;
    }

    // ---- library report (dry-run: recognize vs. on-disk) ----
    if (req.method === 'POST' && seg === 'library' && parts[2] === 'report') {
      json(res, 200, await service.libraryReport(await readBody(req)));
      return;
    }

    // ---- library drives verify (Part 5 safety net) ----
    if (req.method === 'POST' && seg === 'library' && parts[2] === 'verify') {
      json(res, 200, await service.verifyDrives(await readBody(req)));
      return;
    }

    json(res, 404, { error: `no such endpoint: ${req.method} ${u.pathname}` });
  } catch (err) {
    fail(res, err);
  }
}

let server = null;

function start() {
  // Each open /api/events stream adds listeners to the queue and VPN monitor;
  // several dashboard tabs would trip Node's 10-listener leak warning.
  manager.setMaxListeners(100);
  vpn.setMaxListeners(100);
  return new Promise((resolve, reject) => {
    const c = engineconfig.get();
    server = http.createServer((req, res) => {
      let u;
      try {
        u = new URL(req.url, 'http://localhost');
      } catch (e) {
        json(res, 400, { error: 'bad URL' });
        return;
      }
      if (!authorized(req)) {
        json(res, 401, { error: 'unauthorized - send Authorization: Bearer <api key>' });
        return;
      }
      handle(req, res, u);
    });
    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE') {
        reject(new Error(`engine API port ${c.port} is already in use`));
      } else {
        reject(e);
      }
    });
    // Keep idle connections open LONGER than the plugin's HTTP client does
    // (.NET pools them for 60 s; Node's default is 5 s). With Node closing
    // first, a request the plugin sent on a connection Node was just closing
    // failed outright - "Engine is offline or did not answer in time" with
    // the engine up. headersTimeout must exceed keepAliveTimeout.
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    server.listen(c.port, c.bind, () => {
      const addr = server.address();
      console.log(`[engine] API listening on ${addr.address}:${addr.port}`);
      resolve({ port: addr.port });
    });
  });
}

function stop() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

module.exports = { start, stop };
