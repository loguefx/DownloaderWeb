'use strict';
// A frozen engine answers nothing (the plugin shows "offline"): each freeze
// is logged with what the engine was busy with, and kept for /api/health.
const path = require('path');
const sw = require(path.join(__dirname, '..', 'src', 'main', 'stallwatch.js'));

let passed = 0;
let failed = 0;
const check = (name, cond, extra) => {
  if (cond) { passed += 1; console.log(`  ok    ${name}`); } else { failed += 1; console.log(`  FAIL  ${name}${extra ? ' -- ' + extra : ''}`); }
};

async function main() {
  const logs = [];
  sw.start((m) => logs.push(m));
  const done = sw.doing('daily check: "Devils\' Crest"');
  check('what the engine is busy with is reported', /Devils' Crest/.test(sw.summary().busyNow));
  // Hold the thread for 6 s, as a slow network drive does.
  const until = Date.now() + 6000;
  while (Date.now() < until) { /* frozen */ }
  await new Promise((r) => setTimeout(r, 1500));
  done();
  const s = sw.summary();
  check('a 6 s freeze is caught and logged with what it was doing', s.count24h === 1 && s.last.secs >= 5 && /Devils' Crest/.test(s.last.doing) && logs.some((l) => /froze for \d+ s.*Devils' Crest/.test(l)), JSON.stringify([s, logs]));
  check('the label is gone once that work is done', sw.summary().busyNow === '');
  await new Promise((r) => setTimeout(r, 1500));
  check('normal running is not a freeze', sw.summary().count24h === 1);
  sw.stop();
  {
    const { explain } = require('./engine-supervisor.js');
    check('supervisor: exit -1 (Stop-Process / End task) is a kill, not a crash', /killed from outside/.test(explain(4294967295)) && !/CRASHED/.test(explain(4294967295)));
    check('supervisor: a real access violation is still a crash', /CRASHED/.test(explain(0xC0000005)));
    check('supervisor (Linux): SIGKILL names the out-of-memory killer, not a crash', /out-of-memory/.test(explain(null, 'SIGKILL', 'linux')) && !/CRASHED/.test(explain(null, 'SIGKILL', 'linux')));
    check('supervisor (Linux): SIGSEGV is a crash', /CRASHED/.test(explain(null, 'SIGSEGV', 'linux')));
    check('supervisor (Linux): SIGTERM is a stop, not a crash', /not a crash/.test(explain(null, 'SIGTERM', 'linux')));
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('HARNESS ERROR:', (e && e.stack) || e); process.exit(1); });
