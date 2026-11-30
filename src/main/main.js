'use strict';

// Closing the terminal that launched the app breaks stdout. console.log then
// emits EPIPE on the next tick (the try/catch around the log cannot see it),
// and Electron shows that as an uncaught-exception dialog while downloads
// continue. Swallow the broken-pipe error and leave every other stream error.
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
      throw err;
    });
  }
}

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const config = require('./config');
const sniffer = require('./sniffer');
const vpn = require('./vpn');
const discoverwindow = require('./discoverwindow');

// --engine: headless service mode (Jellyfin build plan Part 1).
// No main window; the HTTP API in src/main/api.js is the control surface,
// the VPN requirement is mandatory, and the queue + watcher still run.
const engineMode = process.argv.slice(1).includes('--engine');
const manager = require('./queue');
const bulk = require('./bulk');
const organizer = require('./organizer');
const sites = require('./sites');
const pending = require('./pending');
const schedule = require('./schedule');
const watcher = require('./watcher');

if (!app || typeof app.commandLine === 'undefined') {
  console.error(
    'Electron started as Node instead of the desktop app (require("electron").app is missing).'
  );
  console.error(
    'This usually means ELECTRON_RUN_AS_NODE is set (Cursor/VS Code terminals). Use `npm start`.'
  );
  process.exit(1);
}

// Linux-only Chromium flags. Windows keeps the stock GPU + <webview> path.
const linuxBrowser = process.platform === 'linux' ? require('./linuxbrowser') : null;
// Chromium's sandbox stays ON: the app browses untrusted streaming sites.
// On Linux it needs unprivileged user namespaces or a setuid-root
// chrome-sandbox helper; only where neither is available (or as root, or
// when forced with WVD_NO_SANDBOX=1) is it turned off, and that is logged.
function linuxSandboxBlocker() {
  if (process.env.WVD_NO_SANDBOX === '1') return 'WVD_NO_SANDBOX=1 is set';
  if (typeof process.getuid === 'function' && process.getuid() === 0) return 'running as root';
  const read = (p) => {
    try {
      return fs.readFileSync(p, 'utf8').trim();
    } catch (e) {
      return null;
    }
  };
  let suidHelper = false;
  try {
    const st = fs.statSync(path.join(path.dirname(process.execPath), 'chrome-sandbox'));
    suidHelper = st.uid === 0 && (st.mode & 0o4000) !== 0;
  } catch (e) {
    suidHelper = false;
  }
  if (suidHelper) return null;
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0') return 'unprivileged user namespaces are disabled';
  if (read('/proc/sys/user/max_user_namespaces') === '0') return 'user namespaces are disabled';
  if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1') {
    return 'AppArmor restricts unprivileged user namespaces (Ubuntu 24.04+)';
  }
  return null;
}
const sandboxBlocker = process.platform === 'linux' ? linuxSandboxBlocker() : null;
if (sandboxBlocker) {
  app.commandLine.appendSwitch('no-sandbox');
  console.warn(
    `[startup] Chromium sandbox OFF: ${sandboxBlocker}. Pages from streaming sites run without it - ` +
      'install a setuid chrome-sandbox or enable user namespaces to turn it back on.'
  );
}

if (linuxBrowser) {
  // GPU process only (AMD/Mesa video paths); renderers stay sandboxed.
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('ozone-platform-hint', 'x11');
  app.commandLine.appendSwitch('ozone-platform', 'x11');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  // Keep GPU compositing (needed to draw frames). Decode in software so AMD
  // VAAPI / Mesa overlays do not present a black video layer.
  app.commandLine.appendSwitch('disable-accelerated-video-decode');
  app.commandLine.appendSwitch('disable-accelerated-video-encode');
  app.commandLine.appendSwitch('disable-gpu-memory-buffer-video-frames');
  // Cross-origin player iframes often fail to start media under site isolation
  // in Electron's BrowserView. Windows <webview> does not need this.
  app.commandLine.appendSwitch('disable-site-isolation-trials');
  try {
    const st = fs.statfsSync('/dev/shm');
    const bytes = Number(st.bavail) * Number(st.bsize);
    if (bytes > 0 && bytes < 256 * 1024 * 1024) {
      app.commandLine.appendSwitch('disable-dev-shm-usage');
    }
  } catch (e) {
    // leave /dev/shm enabled
  }
}

// Suppress noisy Chromium ERROR logs (e.g. WebRTC "Failed to resolve address
// for stun.cloudflare.com" - harmless when STUN/DNS is blocked by the VPN).
app.commandLine.appendSwitch('log-level', '3');

// Allow video to start without a user gesture. This is essential for the hidden
// bulk windows (no one clicks play there) AND fixes some players that otherwise
// refuse to begin in the visible browser.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Keep offscreen discovery windows from suspending media / timers.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// Windows Chromium marks off-screen / covered windows as occluded and freezes
// their media pipeline. Bulk discovery uses an off-screen window, so without
// this, stream resolution never fires on Windows while the same code works on Linux.
const disabledFeatures = [
  'CalculateNativeWinOcclusion',
  'ThirdPartyCookiePhaseout',
  'TrackingProtection3pcd',
  // One-shot peakstorm /s/ playlists are spent by Chrome speculation prefetch
  // before HLS.js can play them.
  'SpeculationRulesPrefetch',
  'Prerender2'
];
if (process.platform === 'linux') {
  disabledFeatures.push(
    'VaapiVideoDecoder',
    'VaapiVideoEncoder',
    'VaapiVideoDecodeLinuxGL',
    // Nested player iframes otherwise become OOPIF processes whose media
    // never attributes to the discovery window on Linux.
    'IsolateOrigins',
    'site-per-process'
  );
}
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));
// Cloudflare's check stays on "Just a moment..." while this Blink flag is set,
// which is the default for an Electron app. The check still runs; it can finish.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

// A realistic Chrome User-Agent. Many video hosts/players serve a broken page or
// refuse to play when they see Electron's default UA. We derive the real bundled
// Chromium version so it looks like ordinary Chrome.
const CHROME_VERSION = (process.versions.chrome || '124.0.0.0');
const CHROME_UA =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36`;
// Default UA for any webContents that does not override it.
app.userAgentFallback = CHROME_UA;

let mainWindow = null;
let rendererReady = false;
const pendingSends = [];
const logLines = [];

function createWindow() {
  rendererReady = false;
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0f1115',
    title: 'WebVideoDownloader',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The preload only uses contextBridge/ipcRenderer: works sandboxed.
      sandbox: true,
      webviewTag: true
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    const queued = pendingSends.splice(0, pendingSends.length);
    for (const { channel, payload } of queued) {
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (linuxBrowser) linuxBrowser.attach(mainWindow, CHROME_UA);
  mainWindow.maximize();
  mainWindow.on('closed', () => {
    rendererReady = false;
    mainWindow = null;
  });
}

function send(channel, payload) {
  if (channel === 'queue:log') {
    logLines.push(payload);
    if (logLines.length > 500) logLines.shift();
  }
  const canSend = mainWindow && !mainWindow.isDestroyed() && rendererReady;
  if (!canSend) {
    if (channel !== 'queue:log') {
      pendingSends.push({ channel, payload });
      if (pendingSends.length > 600) pendingSends.shift();
    }
    return;
  }
  mainWindow.webContents.send(channel, payload);
}

function wireEvents() {
  sniffer.on('detected', (d) => send('sniffer:detected', d));
  vpn.on('status', (s) => {
    send('vpn:status', s);
    if (!s.connected) {
      // Part 3: tear down in-flight discovery/player windows the moment the
      // tunnel drops so pages abort instead of timing out one by one. The
      // queue treats the resulting failure as a hold (no retry consumed).
      try {
        discoverwindow.destroyAll();
      } catch (e) {
        // ignore
      }
    }
  });
  manager.on('update', (items) => send('queue:update', items));
  manager.on('log', (msg) => send('queue:log', { ts: Date.now(), msg }));
  manager.on('stopped', (info) => send('queue:stopped', info));
  schedule.on('update', (items) => send('schedule:update', items));
}

function wireIpc() {
  if (linuxBrowser) {
    linuxBrowser.setLogger((payload) => send('queue:log', payload));
    linuxBrowser.wireIpc();
  }

  ipcMain.handle('choose-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose download folder',
      properties: ['openDirectory', 'createDirectory']
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('default-download-dir', () => app.getPath('downloads'));

  ipcMain.handle('sniffer-list', (_e, webContentsId) => sniffer.list(webContentsId));

  ipcMain.handle('sniffer-clear', (_e, webContentsId) => {
    sniffer.clear(webContentsId);
    return true;
  });

  // Single (manual) download of an already-detected stream. SFlix sniffed
  // playlists usually cannot be fetched, so those go through discovery instead
  // (same path as Aniwave episode downloads).
  ipcMain.handle('download-single', (_e, { detection, meta, outputRoot, pageUrl, mode }) => {
    const onLog = (msg) => send('queue:log', { ts: Date.now(), msg });
    const watchUrl = String(pageUrl || '').trim();
    const profile = watchUrl ? sites.resolve(watchUrl) : null;
    if (profile && profile.id === 'sflix' && watchUrl) {
      const u = String((detection && detection.url) || '');
      const usable = /\.m3u8|\.mp4(\?|$)|\/_stream(?:\?|$)|\/hls\//i.test(u);
      if (!usable) {
        return bulk.queueOne(
          {
            url: watchUrl,
            series: (meta && (meta.series || meta.name)) || 'Video',
            season: meta && meta.season,
            episode: meta && meta.episode,
            mode: mode || 'dub',
            outputRoot
          },
          onLog
        );
      }
    }
    const label =
      (meta && (meta.series || meta.name)) +
      (meta && meta.episode ? ` - Episode ${meta.episode}` : '');
    // A direct download of an already-detected stream: it does NOT run the
    // sub/dub picker (the user already chose the server in the player), so log
    // what we're saving instead of leaving the Activity Log blank until done.
    send('queue:log', {
      ts: Date.now(),
      msg: `Direct download queued: ${label || 'video'} - ${(detection && detection.url) || 'detected stream'}`
    });
    manager.add({
      label: label || 'Manual download',
      series: (meta && (meta.series || meta.name)) || 'Video',
      season: meta && meta.season,
      episode: meta && meta.episode,
      outputRoot,
      discover: async () => detection
    });
    return true;
  });

  ipcMain.handle('download-episode', (_e, payload) => {
    const onLog = (msg) => send('queue:log', { ts: Date.now(), msg });
    return bulk.queueOne(payload || {}, onLog);
  });

  ipcMain.handle('bulk-start', (_e, { entries, outputRoot }) => {
    const onLog = (msg) => send('queue:log', { ts: Date.now(), msg });
    return bulk.startBatch(entries, outputRoot, onLog);
  });

  ipcMain.handle('queue-pause', () => manager.pause());
  ipcMain.handle('queue-resume', () => manager.resume());
  ipcMain.handle('queue-stop', () => {
    try {
      require('./discoverwindow').destroyAll();
    } catch (e) {
      // ignore
    }
    for (const w of BrowserWindow.getAllWindows()) {
      if (w === mainWindow || w.isDestroyed()) continue;
      try {
        w.destroy();
      } catch (e) {
        // ignore
      }
    }
    return manager.stopAll('Stopped by user');
  });
  ipcMain.handle('queue-remove', (_e, ids) => {
    manager.removeByIds(ids);
    return true;
  });
  ipcMain.handle('queue-clear', () => {
    manager.clearAll();
    return true;
  });
  ipcMain.handle('queue-snapshot', () => manager.snapshot());
  ipcMain.handle('queue-log-snapshot', () => logLines.slice());
  ipcMain.handle('queue-log-clear', () => {
    logLines.length = 0;
    return true;
  });
  ipcMain.handle('vpn-status', () => ({ connected: vpn.isConnected() }));

  // Scheduled series (auto-pull new episodes weekly).
  ipcMain.handle('schedule-list', () => schedule.list());
  ipcMain.handle('schedule-add', (_e, spec) => {
    const { template, season } = bulk.entryTemplate({ baseUrl: spec.baseUrl, season: spec.season });
    return schedule.add({
      series: spec.series,
      season: season,
      mode: spec.mode || 'dub',
      template,
      baseUrl: spec.baseUrl,
      outputRoot: spec.outputRoot
    });
  });
  ipcMain.handle('schedule-remove', (_e, key) => {
    schedule.remove(key);
    return true;
  });
  ipcMain.handle('schedule-check', () => watcher.checkSchedules());
}

app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() !== 'webview') return;
  try {
    contents.setBackgroundThrottling(false);
  } catch (err) {
    // ignore
  }
});

app.whenReady().then(() => {
  // Ensure the shared session exists and looks like normal Chrome to sites.
  const ses = session.fromPartition(config.sessionPartition);
  ses.setUserAgent(CHROME_UA);
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media' || permission === 'fullscreen' || permission === 'pointerLock') {
      return callback(true);
    }
    callback(false);
  });
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    details.requestHeaders['User-Agent'] = CHROME_UA;
    details.requestHeaders['Sec-CH-UA-Platform'] = '"Windows"';
    details.requestHeaders['Sec-CH-UA-Mobile'] = '?0';
    const purpose = String(
      details.requestHeaders['Sec-Purpose'] ||
        details.requestHeaders['sec-purpose'] ||
        details.requestHeaders['Purpose'] ||
        details.requestHeaders['purpose'] ||
        ''
    );
    if (/prefetch|prerender/i.test(purpose) && /peakstorm|\.m3u8/i.test(details.url || '')) {
      console.log(`[net] cancelled prefetch ${String(details.url).slice(0, 80)}`);
      return cb({ cancel: true });
    }
    cb({ requestHeaders: details.requestHeaders });
  });
  sites.init(app.getPath('userData'));
  // Single-use player partitions from earlier runs are dead weight (each kept
  // up to ~300 MB of cache; thousands piled up). The listing is taken now,
  // before any discovery run can create or use one, then deleted in the
  // background so startup is not held up.
  discoverwindow
    .sweepOneShotPartitions(app.getPath('userData'))
    .then(({ removed, failed }) => {
      if (removed || failed) {
        console.log(`[startup] removed ${removed} leftover player partition(s)` + (failed ? `, ${failed} could not be removed` : ''));
      }
    })
    .catch(() => {});
  require('./downloader')
    .sweepStaleHlsCaches()
    .then((n) => {
      if (n) console.log(`[startup] removed ${n} stale HLS segment cache(s)`);
    })
    .catch(() => {});
  pending.load();
  schedule.load();
  sniffer.attach();
  // In engine mode the VPN is mandatory no matter what config says (Part 3).
  vpn.start(engineMode ? { forced: true } : {});
  wireEvents();
  wireIpc();
  if (engineMode) {
    console.log('[engine] engine mode: no UI window; waiting for the HTTP API to start.');
  } else {
    createWindow();
  }
  if (linuxBrowser) {
    try {
      const st = fs.statfsSync('/dev/shm');
      const mb = Math.round((Number(st.bavail) * Number(st.bsize)) / 1024 / 1024);
      if (mb < 256) {
        send('queue:log', {
          ts: Date.now(),
          msg:
            `Linux /dev/shm is only ${mb} MB. Video decode will fail if the app was started from Cursor. Run from a normal terminal: npm start`
        });
      }
    } catch (e) {
      // ignore
    }
  }

  const onLog = (msg) => send('queue:log', { ts: Date.now(), msg });

  // By default the engine starts with an EMPTY queue: episodes you removed or
  // that failed do not come back on the next run, and any leftover manifest is
  // cleared. Set download.persistQueueAcrossRestarts to true to resume in-flight
  // downloads across a restart instead (the old behaviour).
  if (config.download.persistQueueAcrossRestarts) {
    // Rebuild each item's live discover()/onUnavailable() here (main can see
    // bulk/pending, avoiding a circular require inside the queue module).
    manager.restore((rec) => {
    const meta = { series: rec.series, season: rec.season, episode: rec.episode };
    const floor = (sites.resolve(rec.url || rec.baseUrl || '') || {}).minHeight || 0;
    // SFlix files under 1080p have to come back through discovery. Skipping
    // them here would drop the episode URL and leave the short copy in place.
    if (!floor) {
      try {
        if (organizer.existingEpisodeFile(rec.outputRoot, meta)) return { skip: true };
      } catch (e) {
        // fall through and re-queue
      }
    }
    const spec = {
      label: rec.label,
      series: rec.series,
      season: rec.season,
      episode: rec.episode,
      outputRoot: rec.outputRoot,
      template: rec.template,
      baseUrl: rec.baseUrl,
      mode: rec.mode,
      tmdb: rec.tmdb || null,
      numbering: rec.numbering || 'tmdb',
      anime: !!rec.anime,
      library: rec.library || null,
      minHeight: rec.minHeight
    };
    const skipSources = (Array.isArray(rec.skipSources) ? rec.skipSources : [])
      .map((s) => String(s || '').trim())
      .filter((s) => s && !/vidfast|server\s*2/i.test(s));
    return {
      // (it) = the queue's live item: later flags (skip the source site) live there.
      discover: bulk.makeDiscover(rec.url, onLog, rec.mode, (it) => {
        const live = it || rec;
        return {
          skipSources: (it && it.skipSources) || skipSources,
          anime: !!live.anime,
          minHeight: live.minHeight,
          series: live.series,
          season: live.season,
          episode: live.episode,
          tmdb: live.tmdb,
          numbering: live.numbering,
          skipSourceSite: !!(it && (it._wrongAudio || it._skipVidsrcPages)), skipSourceWhy: it && it._wrongAudio ? 'audio' : 'missing'
        };
      }),
      skipSources,
      onUnavailable: () => pending.add(spec)
    };
    });
  } else {
    manager.clearPersistedQueue();
  }

  // Start the daily watcher for pending dubbed episodes. No extra log sink:
  // the watcher emits every line on the queue's 'log' event, which
  // wireEvents() already forwards to the window - passing onLog here showed
  // each watcher line twice.
  watcher.start();
  // Logs every freeze of the engine (and what it was busy with): a frozen
  // engine answers nothing, and the plugin shows it as offline.
  try { require('./stallwatch').start((m) => manager._log(m)); } catch (e) { /* diagnostics only */ }
  // Vidsrc's own steps, checked every few hours (Overview > Sources).
  // Vidsrc's API token through a real browser when its pages stop showing it.
  try { require('./vidsrcbrowser').register(); } catch (e) { /* optional */ }
  try { require('./vidsrchealth').start(); } catch (e) { /* status only */ }
  // Copies saved below their quality floor: checked weekly for a better one.
  try { require('./upgrades').start((m) => manager._log(m)); } catch (e) { /* optional */ }
  // One summary line a day in the activity log.
  {
    const t = setInterval(() => { try { manager.logDailySummary(); } catch (e) { /* ignore */ } }, 24 * 3600 * 1000);
    if (t.unref) t.unref();
  }
  // Engine mode: daily staging cleanup (copies already in the library, old leftovers).
  if (engineMode) {
    try { require('./service').startStagingAutoClean(); } catch (e) { /* optional */ }
  }

  // Engine mode: once the queue + watcher are up, open the HTTP API (Part 1).
  if (engineMode) {
    require('./api')
      .start()
      .then(({ port }) => {
        console.log(
          `[engine] ready: API listening on port ${port}. ` +
            `The API key is in engine.json under the app data folder (see README).`
        );
      })
      .catch((e) => {
        console.error('[engine] API failed to start: ' + e.message);
        process.exit(1);
      });
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  try {
    manager.persist();
  } catch (e) {
    // ignore
  }
});

// Engine mode must survive stray async errors: one bad promise in a discovery
// job must not take down the API, the queue or the watcher. Log loudly and
// keep running (the queue's own retry logic picks the job back up).
if (engineMode) {
  process.on('uncaughtException', (err) => {
    console.error('[engine] uncaughtException (surviving):', (err && err.stack) || err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[engine] unhandledRejection (surviving):', (reason && reason.stack) || reason);
  });
}

app.on('window-all-closed', () => {
  // Engine mode is a headless SERVICE: discover windows come and go (a job
  // opens one; it closes when done, when a page dies, or when someone clicks
  // its X), but the HTTP API, queue and watcher must keep running. Quitting
  // here is what silently killed the engine whenever the last window closed.
  if (engineMode) return;
  vpn.stop();
  watcher.stop();
  if (process.platform !== 'darwin') app.quit();
});
