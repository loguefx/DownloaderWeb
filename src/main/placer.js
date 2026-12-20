'use strict';

// Library-aware storage (Jellyfin build plan, Part 5).
//
// The user picks a LIBRARY, not a drive. Each job carries the library's
// current folder list from Jellyfin; when a drive fills up, a new folder is
// added to that library in Jellyfin and nothing else changes.
//
// Flow: the engine downloads + verifies into its local staging folder, then
// placeItem() picks a drive and moves the file there:
//   1. drop folders that are not mounted / not writable / not marker-signed
//      (a dropped NAS share leaves an empty local folder at the mount point -
//      the marker file stops files silently landing there);
//   2. a folder "has room" when free space >= file size + the reserve;
//   3. existing series: the folder that already holds the show wins (a series
//      stays on one drive while it has room);
//   4. new series/movie: first folder with room in library order ("fill in
//      order") or the one with the most free space ("spread out");
//   5. nothing fits -> NO_SPACE: the file stays in staging, the queue retries.
//
// After a successful placement the Jellyfin per-folder refresh is called
// (POST /Library/Media/Updated) so only that folder is scanned.

const fs = require('fs');
const path = require('path');
const engineconfig = require('./engineconfig');
const jellyfin = require('./jellyfin');
const organizer = require('./organizer');
const library = require('./library');

const MARKER = '.mediadownloader';

function normSep(p) {
  return String(p || '').replace(/\//g, path.sep).replace(/\\+/g, path.sep);
}

// Jellyfin path -> engine path via the longest matching prefix mapping.
function toEnginePath(p, mappings) {
  const list = (mappings || engineconfig.get().pathMappings || []).filter(
    (m) => m && m.jellyfin && m.engine
  );
  const s = normSep(p);
  const sorted = list
    .map((m) => ({ j: normSep(m.jellyfin), e: normSep(m.engine) }))
    .sort((a, b) => b.j.length - a.j.length);
  for (const m of sorted) {
    const j = m.j;
    if (s === j) return m.e;
    const withSep = j.endsWith(path.sep) ? j : j + path.sep;
    if (s.startsWith(withSep)) return m.e + s.slice(j.length);
  }
  return p;
}

// Engine path -> the path JELLYFIN sees (the reverse of toEnginePath), using
// the longest matching engine-side prefix. The result uses the Jellyfin side's
// separator style ("/mnt/disk1/anime/Show" for a Linux server even when the
// engine runs on Windows). Unmapped paths come back unchanged.
function toJellyfinPath(p, mappings) {
  const list = (mappings || engineconfig.get().pathMappings || []).filter(
    (m) => m && m.jellyfin && m.engine
  );
  const s = normSep(p);
  const sorted = list
    .map((m) => ({ j: String(m.jellyfin), e: normSep(m.engine) }))
    .sort((a, b) => b.e.length - a.e.length);
  for (const m of sorted) {
    const e = m.e.endsWith(path.sep) && m.e.length > 1 ? m.e.slice(0, -1) : m.e;
    let rest = null;
    if (s === e) rest = '';
    else if (s.startsWith(e + path.sep)) rest = s.slice(e.length + 1);
    if (rest == null) continue;
    const jsep = m.j.includes('\\') && !m.j.includes('/') ? '\\' : '/';
    const j = m.j.replace(/[\\/]+$/, '');
    return rest ? j + jsep + rest.split(path.sep).join(jsep) : j;
  }
  return p;
}

// "A:\\Anime" or "\\\\nas\\share" on Linux/macOS is not an absolute path but a
// legal RELATIVE file name: mkdir would quietly create a local folder with
// that name, and finished files would land there instead of on the NAS.
function isForeignPath(folder, platform = process.platform) {
  return platform !== 'win32' && /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/.test(String(folder || ''));
}

function freeBytes(folder) {
  try {
    const st = fs.statfsSync(folder);
    return Number(st.bavail) * Number(st.bsize);
  } catch (e) {
    return 0;
  }
}

function totalBytes(folder) {
  try {
    const st = fs.statfsSync(folder);
    return Number(st.blocks) * Number(st.bsize);
  } catch (e) {
    return 0;
  }
}

// A folder is usable when it exists, is writable, and carries the marker file
// that was created once in each library folder.
function folderReady(folder) {
  if (isForeignPath(folder)) return { ready: false, reason: 'not mounted' };
  try {
    if (!fs.statSync(folder).isDirectory()) return { ready: false, reason: 'not a directory' };
    fs.accessSync(folder, fs.constants.W_OK);
    if (!fs.existsSync(path.join(folder, MARKER))) return { ready: false, reason: 'missing .mediadownloader marker file' };
    // A mount that reports a total size of 0 (FUSE / some network mounts do
    // not pass statfs through) has UNKNOWN free space, not none.
    const total = totalBytes(folder);
    const free = freeBytes(folder);
    return { ready: true, free, freeUnknown: total === 0 && free === 0 };
  } catch (e) {
    return { ready: false, reason: e.code === 'ENOENT' ? 'not mounted' : e.code || 'not writable' };
  }
}

// Creates the marker file in every given folder (run once per library folder).
function ensureMarkers(folders) {
  const out = [];
  for (const f of folders || []) {
    try {
      if (isForeignPath(f)) throw new Error('a Windows-style path with no path mapping to this machine');
      // Off Windows a missing folder means the share is not mounted; creating
      // it would sign a folder on the local disk as a library drive.
      if (process.platform !== 'win32' && !fs.existsSync(f)) throw new Error('not mounted');
      fs.mkdirSync(f, { recursive: true });
      const marker = path.join(f, MARKER);
      if (!fs.existsSync(marker)) {
        fs.writeFileSync(marker, JSON.stringify({ created: new Date().toISOString(), app: 'webvideodownloader' }));
      }
      out.push({ folder: f, ok: true });
    } catch (e) {
      out.push({ folder: f, ok: false, reason: e.message });
    }
  }
  return out;
}

// Picks the drive folder for one finished file. `lib` is the job's library
// object ({ name, locations }). Returns { folder, free } or null when nothing
// fits (caller raises NO_SPACE).
function pickFolder(lib, meta, sizeBytes, opts = {}) {
  const cfg = engineconfig.get();
  const reserve = opts.reserveBytes != null ? opts.reserveBytes : cfg.reserveBytes || 0;
  const locations = (lib && lib.locations) || [];
  if (!locations.length) return null;

  const folders = [];
  for (const loc of locations) {
    const enginePath = toEnginePath(loc, cfg.pathMappings);
    const ready = folderReady(enginePath);
    folders.push({ jellyfin: loc, folder: enginePath, ready: ready.ready, reason: ready.reason, free: ready.free || 0, freeUnknown: !!ready.freeUnknown });
  }
  const hasRoom = (f) => f.freeUnknown || f.free >= sizeBytes + reserve;

  const usable = folders.filter((f) => f.ready);
  // Existing series: the folder that already holds the show keeps it (Part 5.3).
  const existing = usable.find((f) => {
    try {
      // existingSeriesFolder also finds "Show (2019)" / accent variants, so
      // a show is not split across drives over a folder-name difference.
      return (
        organizer.existingEpisodeFile(f.folder, meta) != null ||
        organizer.existingSeriesFolder(f.folder, meta) != null
      );
    } catch (e) {
      return false;
    }
  });
  if (existing && hasRoom(existing)) {
    return { folder: existing.folder, free: existing.free, freeUnknown: existing.freeUnknown };
  }

  // Known free space first; a mount that cannot report it is used only
  // when no drive with known room is left.
  const withRoom = usable.filter(hasRoom).sort((a, b) => Number(a.freeUnknown) - Number(b.freeUnknown));
  if (!withRoom.length) return null;
  if (withRoom[0].freeUnknown) return { folder: withRoom[0].folder, free: 0, freeUnknown: true };
  if (cfg.fillMode === 'spread') {
    withRoom.sort((a, b) => b.free - a.free);
    return { folder: withRoom[0].folder, free: withRoom[0].free };
  }
  return { folder: withRoom[0].folder, free: withRoom[0].free }; // library order
}

// Verify a library's drive folders without downloading anything.
//
// For every location this reports: the engine path it resolves to, whether it
// is a mounted, writable directory carrying the marker, and a real
// write + read-back round-trip of a tiny file. That round-trip is the proof a
// finished file will actually land here (it catches a dropped/mismatched share
// that a plain "is it mounted" check would miss).
//
// Returns { name, ok, folders: [...] }; `ok` is true when at least one folder
// is writable AND the round-trip succeeded.
async function verifyLibrary(lib, opts = {}) {
  const cfg = engineconfig.get();
  const doRoundTrip = opts.roundTrip !== false;
  const probeName = '.mediadownloader-verify-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  const locations = (lib && lib.locations) || [];
  const folders = [];
  let anyOk = false;

  for (const loc of locations) {
    const enginePath = toEnginePath(loc, cfg.pathMappings);
    let ready = folderReady(enginePath);
    const entry = {
      jellyfin: loc,
      engine: enginePath,
      exists: false,
      isDir: false,
      writable: false,
      marker: false,
      freeBytes: 0,
      totalBytes: 0,
      roundTrip: { ok: false, path: null, error: doRoundTrip ? null : 'skipped' },
      reason: ready.reason || null
    };
    try {
      const st = fs.statSync(enginePath);
      entry.exists = true;
      entry.isDir = st.isDirectory();
    } catch (e) {
      // not mounted / not present: leave exists=false
    }

    // If the folder exists and is writable but the marker is missing,
    // create it now (this is what "Verify" is for — prepare the drive).
    if (entry.exists && entry.isDir && !entry.marker && ready.reason === 'missing .mediadownloader marker file') {
      try {
        fs.accessSync(enginePath, fs.constants.W_OK);
        const markerPath = path.join(enginePath, MARKER);
        if (!fs.existsSync(markerPath)) {
          fs.writeFileSync(markerPath, JSON.stringify({ created: new Date().toISOString(), app: 'webvideodownloader' }));
        }
        // Re-check: the marker should now be present.
        ready = folderReady(enginePath);
        entry.reason = ready.reason || null;
      } catch (e) {
        // Folder is not writable; leave as-is.
      }
    }

    entry.writable = ready.ready;
    try {
      entry.marker = fs.existsSync(path.join(enginePath, MARKER));
    } catch (e) {
      // ignore
    }
    entry.freeBytes = freeBytes(enginePath);
    entry.totalBytes = totalBytes(enginePath);

    if (doRoundTrip && ready.ready) {
      const probe = path.join(enginePath, probeName);
      let ok = false;
      let err = null;
      try {
        fs.writeFileSync(probe, 'webvideodownloader-verify');
        const back = fs.readFileSync(probe, 'utf8');
        ok = back === 'webvideodownloader-verify';
      } catch (e) {
        err = e.code || e.message;
      } finally {
        try { fs.unlinkSync(probe); } catch (e) { /* already gone */ }
      }
      entry.roundTrip = { ok, path: probe, error: ok ? null : err };
      if (ok) anyOk = true;
    }
    folders.push(entry);
  }

  return { name: (lib && lib.name) || '', ok: anyOk, folders };
}

// Why each of a library's folders could not take a file of sizeBytes - the
// "is full" message said nothing else, and a folder is also skipped when it
// is not mounted, not writable, has no marker file, or keeps less than the
// reserve free (50 GB by default: a drive with 30 GB free counted as full).
const GB = 1024 ** 3;
// Is this engine running as administrator (Windows)? A mapped network drive
// (net use / File Explorer "Map network drive") belongs to the normal,
// non-administrator sign-in: an administrator program does not see its
// drive letter at all. Asked once ("net session" needs admin to succeed).
let elevated = null;
function isElevated() {
  if (process.platform !== 'win32') return false;
  if (elevated == null) {
    try {
      elevated = require('child_process').spawnSync('net', ['session'], { windowsHide: true, timeout: 5000 }).status === 0;
    } catch (e) {
      elevated = false;
    }
  }
  return elevated;
}
function folderReasons(lib, sizeBytes) {
  const cfg = engineconfig.get();
  const reserve = cfg.reserveBytes || 0;
  const out = [];
  for (const loc of (lib && lib.locations) || []) {
    const enginePath = toEnginePath(loc, cfg.pathMappings);
    const r = folderReady(enginePath);
    const shown = enginePath === loc ? loc : `${loc} (= ${enginePath} on the engine PC)`;
    let why;
    if (!r.ready) {
      why = r.reason === 'missing .mediadownloader marker file'
        ? 'no .mediadownloader marker file (run Verify for this library in the plugin\'s Settings - it creates it)'
        : r.reason === 'not mounted'
          ? (enginePath === loc && /^\//.test(loc) && process.platform === 'win32'
            ? 'a Jellyfin path with no path mapping to this PC (add one in the plugin\'s Settings > Path mappings)'
            : (process.platform === 'win32' && /^[A-Za-z]:/.test(enginePath) && isElevated()
              ? `drive ${enginePath.slice(0, 2).toUpperCase()} is not visible to the engine: it runs as administrator, and Windows hides mapped network drives from administrator programs (re-run scripts\\service\\install-task.ps1 from this update - it runs the engine as you, not as administrator)`
              : (process.platform !== 'win32' && enginePath === loc && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(loc)
                ? 'a Windows-style Jellyfin path with no path mapping to this Linux machine (add one in the plugin\'s Settings > Path mappings, e.g. A:\\Anime -> /mnt/a/Anime)'
                : process.platform !== 'win32'
                  ? 'not found / not mounted on the engine machine (is the share mounted - see /etc/fstab - and readable by the user the engine runs as?)'
                  : 'not found / not mounted on the engine PC')))
          : `not usable (${r.reason})`;
    } else if (r.freeUnknown) {
      why = 'usable (free space not reported)';
    } else if (r.free < sizeBytes + reserve) {
      why = `${(r.free / GB).toFixed(1)} GB free, but it must keep ${(reserve / GB).toFixed(0)} GB free (the reserve in the plugin's Settings) plus this ${(sizeBytes / GB).toFixed(1)} GB file`;
    } else {
      why = `has room (${(r.free / GB).toFixed(1)} GB free)`;
    }
    out.push(`${shown}: ${why}`);
  }
  return out;
}

function noSpaceError(lib, sizeBytes = 0) {
  let reasons = [];
  try { reasons = folderReasons(lib, sizeBytes); } catch (e) { reasons = []; }
  const name = (lib && lib.name) || 'Library';
  const err = new Error(
    reasons.length
      ? `No "${name}" folder can take it - ${reasons.join('; ')}`
      : `${name} has no folders - add one in Jellyfin`
  );
  err.code = 'NO_SPACE';
  err.reasons = reasons;
  return err;
}

// Places item.finalPath (finished + verified in staging) onto a library drive.
// The library drive + path where this episode's neighbors already sit, when
// that drive is ready and has room; null otherwise (normal placement).
function neighborTarget(job, meta, episodeName, sizeBytes) {
  const cfg = engineconfig.get();
  const reserve = cfg.reserveBytes || 0;
  if (!(meta && Number(meta.episode) > 0)) return null;
  for (const loc of (job && job.locations) || []) {
    let root = '';
    try { root = toEnginePath(loc, cfg.pathMappings); } catch (e) { root = ''; }
    if (!root) continue;
    const ready = folderReady(root);
    if (!ready.ready || !(ready.freeUnknown || ready.free >= sizeBytes + reserve)) continue;
    let p = null;
    try { p = organizer.neighborStylePath(root, meta, episodeName); } catch (e) { p = null; }
    if (p) return { folder: root, path: p, free: ready.free || 0, freeUnknown: !!ready.freeUnknown };
  }
  return null;
}

// Throws NO_SPACE when nothing fits; the file stays in staging.
async function placeItem(item, stagedPath) {
  const job = item && item.library;
  if (!job || !Array.isArray(job.locations) || !job.locations.length) {
    // No library on this job: the file already sits where the job asked.
    return { placed: false, reason: 'no-library' };
  }
  const staged = stagedPath || item.finalPath;
  if (!staged || !fs.existsSync(staged)) {
    throw new Error('placer: staged file missing: ' + staged);
  }
  const size = fs.statSync(staged).size;
  // The TMDB id finds a library folder tagged with it under any name ("Can
  // You Keep a Secret? [tmdb-262141]"); alt = the episode's other identities
  // (absolute number, TMDB pair), worked out by the queue's library check.
  const meta = { series: item.series, season: item.season, episode: item.episode };
  if (/^\d+$/.test(String(item.tmdb || '').trim())) meta.tmdb = String(item.tmdb).trim();
  if (item.presenceAlt) meta.alt = item.presenceAlt;
  // Filling a gap: the drive and folder that hold its neighbors, named like
  // them (organizer.neighborStylePath), so Jellyfin lists it in order.
  const styled = neighborTarget(job, meta, item.episodeName || '', size);
  const pick = styled || pickFolder(job, meta, size);
  if (!pick) {
    library.audit('no-space', staged, job.name || 'library', { bytes: size });
    throw noSpaceError(job, size);
  }
  if (pick.freeUnknown) {
    library.audit('free-space-unknown', staged, `${pick.folder} does not report its free space; placed without the reserve check`);
  }
  const finalPath = styled ? styled.path : organizer.expectedPath(pick.folder, meta, '.mp4');
  const cfg = engineconfig.get();
  if (styled) library.audit('named-like-neighbors', finalPath, `${item.series} S${item.season}E${item.episode}`);

  // Already on the target drive? (episode name lets a hand-named file count)
  const already = organizer.existingEpisodeFile(pick.folder, meta, null, item.episodeName || '');
  let replacePath = null;
  if (already) {
    const probed = await require('./verify').verifyFile(already);
    const floor = item.minHeight || 0;
    if (probed.probeOk && (!floor || probed.height >= floor)) {
      // Already in the library at good quality (same path or different path):
      // drop the staging copy and report done.
      try {
        fs.unlinkSync(staged);
      } catch (e) {
        // ignore
      }
      library.audit('already-in-library', finalPath, staged);
      return { placed: true, finalPath: already, existing: true, folder: pick.folder };
    }
    // Low quality or unreadable: only replace if the engine placed it.
    if (library.isOurs(already)) replacePath = already;
  }

  await library.safePlace({ partPath: staged, finalPath, replacePath });
  library.audit('placed-on-library', finalPath, `library=${job.name || ''}`, { folder: pick.folder });

  // Tell Jellyfin to scan just this folder (Part 2: library refresh).
  await refreshJellyfin(cfg, finalPath);
  return { placed: true, finalPath, folder: pick.folder };
}

// Tell Jellyfin to scan just the new file's folder (POST
// /Library/Media/Updated). The folder is translated to the path Jellyfin
// sees. Failures are reported, never fatal: the file is safely on disk and
// Jellyfin's own scheduled scan still finds it.
async function refreshJellyfin(cfg, finalPath) {
  const { base, key } = jellyfin.settings();
  if (!base || !key) return false;
  const folder = toJellyfinPath(path.dirname(finalPath), cfg && cfg.pathMappings);
  const r = await jellyfin.notifyCreated(folder);
  if (!r.ok) {
    library.audit('jellyfin-refresh-failed', finalPath, r.reason || 'error', { folder });
  }
  return r.ok;
}

module.exports = {
  MARKER,
  toEnginePath,
  toJellyfinPath,
  freeBytes,
  totalBytes,
  folderReady,
  isForeignPath,
  ensureMarkers,
  pickFolder,
  folderReasons,
  placeItem,
  verifyLibrary,
  refreshJellyfin
};
