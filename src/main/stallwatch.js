'use strict';
// Event-loop freeze detector. The engine answers the plugin from the same
// thread that scans library drives; while that thread is held by synchronous
// work (a slow network share, a big folder walk) NOTHING answers, and the
// plugin shows the engine as offline although it is running. This measures
// how late a 1-second timer fires: a timer due at t that fires at t + 20 s
// means the engine was frozen for 20 s. Each freeze over FREEZE_MS is logged
// with what the engine was busy with (doing()), and kept for /api/health.

const TICK_MS = 1000;
const FREEZE_MS = 5000;
const KEEP_MS = 24 * 3600 * 1000;

let timer = null;
let log = () => {};
const freezes = []; // { at, secs, doing }
const busy = new Map(); // id -> label
let nextId = 1;

// Mark what the engine is doing; call the returned function when done.
// Cheap: a label in a map.
function doing(label) {
  const id = nextId++;
  busy.set(id, String(label || '').slice(0, 160));
  return () => { busy.delete(id); };
}

function current() {
  return [...busy.values()].join('; ') || 'nothing labelled (downloads / page discovery / API calls)';
}

function record(lagMs, now = Date.now()) {
  const f = { at: now, secs: Math.round(lagMs / 1000), doing: current() };
  freezes.push(f);
  while (freezes.length && now - freezes[0].at > KEEP_MS) freezes.shift();
  if (freezes.length > 200) freezes.splice(0, freezes.length - 200);
  try {
    log(`[engine] froze for ${f.secs} s - nothing could answer, so the plugin may have shown the engine offline. Busy with: ${f.doing}.`);
  } catch (e) {
    // logging is best-effort
  }
  return f;
}

function start(onLog) {
  if (onLog) log = onLog;
  if (timer) return;
  let due = Date.now() + TICK_MS;
  timer = setInterval(() => {
    const now = Date.now();
    const lag = now - due;
    due = now + TICK_MS;
    if (lag >= FREEZE_MS) record(lag, now);
  }, TICK_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function summary(now = Date.now()) {
  const recent = freezes.filter((f) => now - f.at <= KEEP_MS);
  const worst = recent.reduce((a, f) => (!a || f.secs > a.secs ? f : a), null);
  return { count24h: recent.length, last: recent[recent.length - 1] || null, worst, busyNow: busy.size ? current() : '' };
}

module.exports = { start, stop, doing, summary, _record: record, FREEZE_MS };
