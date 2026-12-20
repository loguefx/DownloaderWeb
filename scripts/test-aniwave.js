'use strict';

// Aniwave as the anime English-dub source (sites/aniwave_api.js, the
// aniwave adapter's findTitle, dubstatus.isDubbedForJob, the watcher):
//   1. catalog parsing: /filter results and /ajax/episode/list dub flags
//      (fixtures shaped like the live pages, Oct 2026);
//   2. the right entry per title + season; spin-offs never picked;
//   3. findTitle: anime only; DUB only for an episode Aniwave flags dubbed;
//   4. an anime episode is dubbed when Aniwave flags it OR Anime Village has
//      its dub file (Vidsrc is not asked for anime);
//   5. the watcher queues an episode only Aniwave has dubbed.
// No network: the catalog's HTTP layer is stubbed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wvd-aniwave-'));
const shim = {
  app: { getPath: () => DATA_DIR, on() {}, once() {}, whenReady: () => Promise.resolve(), getName: () => 'webvideodownloader' },
  BrowserWindow: class { constructor() { throw new Error('no windows in tests'); } static getAllWindows() { return []; } },
  session: { fromPartition: () => ({ setUserAgent() {}, setPermissionRequestHandler() {}, webRequest: { onBeforeSendHeaders() {} } }) },
  webContents: { fromId: () => null, getAllWebContents: () => [] },
  ipcMain: { handle() {}, on() {} },
  screen: {}
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return shim;
  return origLoad.apply(this, arguments);
};
const REPO = path.join(__dirname, '..');
const M = (p) => require(path.join(REPO, 'src/main', p));

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${extra ? ' -- ' + extra : ''}`);
  }
}

// ---- fixtures shaped like aniwaves.ru ----------------------------------------
const filterPage = (items) =>
  '<html><body><div class="ani items">' +
  items.map(([slugId, jp, title]) => `<div class="item"><a class="name d-title" href="/watch/${slugId}" data-jp="${jp}">${title}</a></div>`).join('') +
  '</div></body></html>';
const episodeList = (n, dubbed) =>
  JSON.stringify({
    status: 200,
    result:
      '<div class="head"></div><ul class="ep-range">' +
      Array.from({ length: n }, (_, i) => {
        const e = i + 1;
        return `<li><a href="/watch/x/ep-${e}" data-ids="1&amp;eps=${e}" data-num="${e}" data-slug="${e}" data-sub="1" data-dub="${dubbed.includes(e) ? 1 : 0}" enabled="1">${e}</a></li>`;
      }).join('') +
      '</ul>'
  });
const SITE = {
  '/filter?keyword=Solo+Leveling': filterPage([
    ['ore-dake-level-up-na-ken-76040', 'Ore dake Level Up na Ken', 'Solo Leveling'],
    ['ore-dake-level-up-na-ken-how-to-get-stronger-82325', 'Ore dake Level Up na Ken: How to Get Stronger', 'Solo Leveling: How to Get Stronger'],
    ['ore-dake-level-up-na-ken-season-2-arise-from-the-shadow-82064', 'Ore dake Level Up na Ken Season 2', 'Solo Leveling Season 2: Arise from the Shadow']
  ]),
  '/filter?keyword=Smoking+Behind+the+Supermarket+with+You': filterPage([
    ['super-no-ura-de-yani-suu-futari-82730', 'Super no Ura de Yani Suu Futari', 'Smoking Behind the Supermarket with You']
  ]),
  '/ajax/episode/list/76040': episodeList(12, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  '/ajax/episode/list/82064': episodeList(13, [1, 2, 3]),
  '/ajax/episode/list/82730': episodeList(12, []),
  // The Girl Downstairs: recaps "10.5" / "11.5" between the episodes.
  '/ajax/episode/list/81272': JSON.stringify({ status: 200, result: ['1', '10', '10.5', '11', '11.5', '12'].map((n) => `<a data-num="${n}" data-sub="1" data-dub="0">${n}</a>`).join('') })
};

async function main() {
  const aw = M('sites/aniwave_api');
  let requests = 0;
  aw._setGetForTests(async (p) => {
    requests += 1;
    return Object.prototype.hasOwnProperty.call(SITE, p) ? SITE[p] : null;
  });

  console.log('\n[1] Catalog parsing');
  const res = await aw.search('Solo Leveling');
  check('search lists 3 entries with id/slug/title', res.length === 3 && res[0].id === '76040' && res[0].title === 'Solo Leveling', JSON.stringify(res[0]));
  const eps = await aw.episodes('82064');
  check('episode list: 13 episodes, E1-E3 dubbed', eps.length === 13 && eps.filter((e) => e.dub).length === 3 && eps[2].dub && !eps[3].dub);
  const gd = await aw.episodes('81272');
  check('recap entries (10.5, 11.5) are not episodes', gd && JSON.stringify(gd.map((e) => e.episode)) === '[1,10,11,12]', gd && JSON.stringify(gd.map((e) => e.episode)));
  const before = requests;
  await aw.search('Solo Leveling');
  check('results are cached', requests === before);

  console.log('\n[2] The right entry per title + season');
  check('Solo Leveling S1 -> the base entry (not "How to Get Stronger")', (aw.pickShow(res, 'Solo Leveling', 1) || {}).id === '76040');
  check('Solo Leveling S2 -> "Season 2: Arise from the Shadow"', (aw.pickShow(res, 'Solo Leveling', 2) || {}).id === '82064');
  check('Solo Leveling S3 -> nothing (does not exist)', aw.pickShow(res, 'Solo Leveling', 3) === null);
  check('another show never matches', aw.pickShow(res, 'Solo', 1) === null);
  check('"2nd Season" naming is read as season 2', aw.seasonOfTitle('Golden Kamuy 2nd Season') === 2);

  console.log('\n[2b] Listed only under its original name');
  aw._setGetForTests(async (p) => {
    if (p === '/filter?keyword=Shiguang+Dailiren') return filterPage([['shiguang-dailiren-iii-82741', 'Shiguang Dailiren III', 'Shiguang Dailiren III']]);
    if (p === '/ajax/episode/list/82741') return episodeList(12, [1, 2]);
    return Object.prototype.hasOwnProperty.call(SITE, p) ? SITE[p] : null;
  }, async (title) => (title === 'Link Click' ? ['Shiguang Dailiren', '时光代理人'] : []));
  const lc = await aw.seasonInfo('Link Click', 3);
  check('"Link Click" S3 found as "Shiguang Dailiren III" via its AniList name', lc && lc.show.id === '82741' && lc.episodes.filter((e) => e.dub).length === 2, lc && JSON.stringify(lc.show));
  check('roman-numeral seasons are read', aw.seasonOfTitle('Shiguang Dailiren III') === 3);
  // Accents / apostrophes: the site spells "Fiance" and "Gods" (no accent,
  // no apostrophe) and its search does not take the TMDB spelling.
  aw._setGetForTests(async (p) => {
    if (p === '/filter?keyword=Yakuza+Fiance+Raise+wa+Tanin+ga+Ii' || p === '/filter?keyword=Yakuza+Fiance') return filterPage([['yakuza-fiance-90001', 'Raise wa Tanin ga Ii', 'Yakuza Fiance: Raise wa Tanin ga Ii'], ['raise-90003', 'Raise wa Tanin ga Ii', 'Raise wa Tanin ga Ii']]);
    if (p === '/filter?keyword=The+Gorilla+Gods+Go-To+Girl') return filterPage([['gorilla-90002', 'Gorilla no Kami', 'The Gorilla Gods Go-To Girl']]);
    if (p === '/ajax/episode/list/90001' || p === '/ajax/episode/list/90002') return episodeList(12, [1]);
    return null;
  });
  const yf = await aw.seasonInfo('Yakuza Fiancé: Raise wa Tanin ga Ii', 1);
  check('"Yakuza Fiancé" found as "Yakuza Fiance" (accent folded, plain query)', yf && yf.show.id === '90001', yf && JSON.stringify(yf.show));
  const gg = await aw.seasonInfo("The Gorilla God's Go-To Girl", 1);
  check('"The Gorilla God\'s Go-To Girl" found as "Gorilla Gods" (apostrophe dropped)', gg && gg.show.id === '90002', gg && JSON.stringify(gg.show));
  check('romaji "...ga Ii" is not season II', aw.seasonOfTitle('Raise wa Tanin ga Ii') === 1 && aw.seasonOfTitle('Shiguang Dailiren II') === 2);
  check('"Name: Subtitle Season 2" (marker closing the whole title) is season 2', aw.seasonOfTitle('HELL MODE: The Hardcore Gamer Dominates in Another World with Garbage Balancing Season 2') === 2 && aw.seasonOfTitle('Hell Mode: Yarikomi Suki no Gamer wa Hai Settei no Isekai de Musou suru 2nd Season') === 2);
  check('...and matched for season 2 only', !!aw.pickShow([{ id: 1, title: 'HELL MODE: The Hardcore Gamer Dominates in Another World with Garbage Balancing Season 2' }], 'HELL MODE: The Hardcore Gamer Dominates in Another World with Garbage Balancing', 2) && !aw.pickShow([{ id: 1, title: 'HELL MODE: The Hardcore Gamer Dominates in Another World with Garbage Balancing Season 2' }], 'HELL MODE: The Hardcore Gamer Dominates in Another World with Garbage Balancing', 1));
  check('a season word inside a subtitle is not a season', aw.seasonOfTitle('Spring: The Season of Love') === 1);
  const none = await aw.seasonInfo('Yakuza Fiancé: Raise wa Tanin ga Ii', 2);
  check('...its season 2 is still not invented', none === null);
  aw._setGetForTests(async (p) => {
    requests += 1;
    return Object.prototype.hasOwnProperty.call(SITE, p) ? SITE[p] : null;
  });

  console.log('\n[3] findTitle (cross-site fallback)');
  const sites = M('sites');
  sites.init(DATA_DIR);
  const awProfile = sites.profiles.find((p) => p.id === 'aniwave');
  check('Aniwave is a cross-site fallback, ranked right after Vidsrc', awProfile && typeof awProfile.findTitle === 'function' && awProfile.fallbackRank === 1);
  const logs = [];
  const log = (m) => logs.push(m);
  let u = await awProfile.findTitle({ title: 'Solo Leveling', season: 1, episode: 3, anime: true, mode: 'dub' }, {}, log);
  check('anime DUB, dubbed episode -> its Aniwave page', u === aw.base() + '/watch/ore-dake-level-up-na-ken-76040/ep-3', u);
  u = await awProfile.findTitle({ title: 'Solo Leveling', season: 2, episode: 5, anime: true, mode: 'dub' }, {}, log);
  check('anime DUB, episode with no dub yet -> nothing (says why)', u === null && logs.some((m) => /no English dub for "Solo Leveling Season 2: Arise from the Shadow" E5/.test(m)), logs.join(' | '));
  u = await awProfile.findTitle({ title: 'Solo Leveling', season: 2, episode: 5, anime: true, mode: 'sub' }, {}, log);
  check('SUB mode takes the subbed episode', /82064\/ep-5$/.test(String(u)), u);
  u = await awProfile.findTitle({ title: 'Solo Leveling', season: 1, episode: 3, anime: false, mode: 'dub' }, {}, log);
  check('not anime -> Aniwave is not asked', u === null);
  u = await awProfile.findTitle({ title: 'Solo Leveling', season: 9, episode: 1, displaySeason: 1, displayEpisode: 3, anime: true, mode: 'dub' }, {}, log);
  check("the job's own numbering wins over the TMDB numbering", /76040\/ep-3$/.test(String(u)), u);

  console.log('\n[4] Dubbed = Aniwave flag OR Anime Village dub file (no Vidsrc)');
  const dubstatus = M('dubstatus');
  dubstatus._resetForTests();
  let vidsrcAsked = 0;
  dubstatus._setLookupForTests(async () => { vidsrcAsked += 1; return { status: 'ok', fileName: 'Show.S01E01.DUBBED.1080p.mkv' }; });
  // Anime Village: Smoking Behind E1-E2 dubbed; "Nowhere Show" is not there.
  dubstatus._setAnimevillageForTests(async (title, season, eps) =>
    /^Smoking/.test(title) ? new Map(eps.map((e) => [e, e <= 2])) : null);
  const job = (title, season, episode) => dubstatus.isDubbedForJob({ tmdb: '127532', srcSeason: season, srcEpisode: episode, title, season, episode });
  check('Aniwave dubbed (Solo Leveling E3) -> dubbed', (await job('Solo Leveling', 1, 3)) === true);
  check('Aniwave not dubbed but Anime Village has the dub file -> dubbed', (await job('Smoking Behind the Supermarket with You', 1, 2)) === true);
  check('neither has a dub -> not dubbed', (await job('Smoking Behind the Supermarket with You', 1, 3)) === false);
  check('nothing answers -> unknown', (await job('Nowhere Show', 1, 1)) === null);
  // Aniwave lists Smoking Behind with 0 dubs; Anime Village unreachable.
  dubstatus._resetForTests();
  dubstatus._setAnimevillageForTests(async () => null);
  check('Aniwave "no dub" + Anime Village unreachable -> unknown (queued, not parked)', (await job('Smoking Behind the Supermarket with You', 1, 5)) === null);
  check('Vidsrc is never asked for anime', vidsrcAsked === 0, 'asked ' + vidsrcAsked);
  // HELL MODE S2: Anime Village once said "dubbed" (kept 7 days), the
  // download found no dub anywhere -> that answer is dropped; the site
  // asked again answers nothing -> unknown, so it is not queued again.
  dubstatus._resetForTests();
  dubstatus._setAnimevillageForTests(async (title, season, eps) => new Map(eps.map((e) => [e, true])));
  check('HM: Anime Village says dubbed (saved)', (await job('Smoking Behind the Supermarket with You', 1, 7)) === true);
  dubstatus._setAnimevillageForTests(async () => null);
  check('HM: the saved "dubbed" is still used while kept', (await job('Smoking Behind the Supermarket with You', 1, 7)) === true);
  check('HM: a no-dub failure drops it', dubstatus.forgetAnimevillageDub('Smoking Behind the Supermarket with You', 7) === 1);
  check('HM: ...and the episode is unknown now (not queued as dubbed)', (await job('Smoking Behind the Supermarket with You', 1, 7)) === null);
  check('HM: other episodes keep their answers', dubstatus.forgetAnimevillageDub('Smoking Behind the Supermarket with You', 7) === 0);

  console.log('\n[5] The watcher queues an episode only Aniwave has dubbed');
  const engineconfig = M('engineconfig');
  engineconfig.dataDir = DATA_DIR;
  const bulk = M('bulk');
  const pending = M('pending');
  const watcher = M('watcher');
  const queued = [];
  bulk.queueOne = async (entry) => {
    queued.push(entry.episode);
    return { queued: 1, skipped: 0 };
  };
  watcher.onLog = () => {};
  const roots = [path.join(DATA_DIR, 'staging')];
  const s = { series: 'Solo Leveling', tmdb: '127532', anime: true, mode: 'dub', outputRoot: roots[0], baseUrl: 'https://vidsrc.sh/embed/tv/127532-1-1', key: 'sl' };
  await watcher.queueMissingEps(s, 1, [2, 3, 4].map((n) => ({ episode: n, name: '' })), null, 'https://vidsrc.sh/embed/tv/127532-{season}-{episode}', roots, false, 0);
  check('E2-E4 queued (Vidsrc has none of them dubbed; Aniwave has all)', JSON.stringify(queued) === '[2,3,4]', JSON.stringify(queued));
  check('...none parked on the waiting list', !pending.list().some((x) => x.series === 'Solo Leveling'));

  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log('\n[N] The site spells the title differently (Devils\' Crest, Aoashi)');
  {
    const awN = M('sites/aniwave_api');
    const r1 = awN.pickShow([{ title: "Devil's Crest", jp: '', id: '1' }, { title: "Devil's Crest: Recap", id: '2' }], "Devils' Crest", 1);
    check('"Devils\' Crest" (watch list) finds Aniwave\'s "Devil\'s Crest"', r1 && r1.id === '1', JSON.stringify(r1));
    const r2 = awN.pickShow([{ title: 'Ao Ashi Season 2', jp: '', id: '3' }, { title: 'Ao Ashi', id: '4' }], 'Aoashi', 2);
    check('"Aoashi" season 2 finds "Ao Ashi Season 2"', r2 && r2.id === '3', JSON.stringify(r2));
    check('a different show is still never taken ("Blue Box" for "Blue Lock")', awN.pickShow([{ title: 'Blue Box', id: '5' }], 'Blue Lock', 1) === null);
    check('short names are not squashed together ("Ao" vs "A O")', awN.pickShow([{ title: 'A O', id: '6' }], 'Ao', 1) === null);
    const q = awN.searchQueries("Devils' Crest");
    check('the search also tries "Devil\'s Crest" and the first word', q.includes("Devil's Crest") && q.includes('Devils') && q.includes('Devil'), JSON.stringify(q));
  }

  console.log('\n[DA] A dead address is not "no entry for this show"');
  {
    const awD = require('../src/main/sites/aniwave_api');
    const lines = [];
    awD._setGetForTests(async () => null);
    awD._setLastResponseForTests({ at: Date.now(), status: 404 });
    const url = await awProfile.findTitle({ title: 'Overgeared', season: 1, episode: 1, anime: true, mode: 'dub' }, {}, (m) => lines.push(m));
    check('DA: the log names the address and the HTTP error', url === null && lines.some((l) => /is not working \(HTTP 404\)/.test(l)) && !lines.some((l) => /No Aniwave entry/.test(l)), JSON.stringify(lines));
    lines.length = 0;
    awD._setGetForTests(async () => '<html></html>');
    awD._setLastResponseForTests({ at: Date.now(), status: 200 });
    await awProfile.findTitle({ title: 'Overgeared', season: 1, episode: 1, anime: true, mode: 'dub' }, {}, (m) => lines.push(m));
    check('DA: a working site without the show still says "No Aniwave entry"', lines.some((l) => /No Aniwave entry/.test(l)), JSON.stringify(lines));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('HARNESS ERROR:', e && e.stack || e);
  process.exit(1);
});
