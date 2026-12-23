'use strict';
// Daily board clock set. The C3 clocks drift (variant B boards by minutes a month), which puts
// event times and time-zone rules out, so once a day, at a quiet hour, each board's clock is
// set to the site's local time (C3Controller.setClock).
//
//   ZK_CLOCK_SET=1          on (default) / 0 off: daily set and the on-connect check
//   ZK_CLOCK_SET_AT=03:30   when, in the container's TZ (SITE_TZ)
//   ZK_CLOCK_MAX_DRIFT_S=30 on connect, set the clock only if it is further out than this
//
// Boards are done one at a time, a few seconds apart. A board that is offline, mid-reset or busy
// (a command in flight, e.g. a door open) is skipped and tried again every 5 minutes until the
// window (1 hour) closes; then a warning names the boards still not set.

function clockConfig(env = process.env) {
  const at = /^(\d{1,2}):(\d{2})$/.exec(String(env.ZK_CLOCK_SET_AT || '03:30').trim());
  const hour = at ? Math.min(23, Number(at[1])) : 3;
  const minute = at ? Math.min(59, Number(at[2])) : 30;
  const drift = Number(env.ZK_CLOCK_MAX_DRIFT_S);
  return {
    enabled: !['0', 'false', 'off', 'no'].includes(String(env.ZK_CLOCK_SET ?? '1').trim().toLowerCase()),
    hour, minute,
    maxDriftS: Number.isFinite(drift) && drift > 0 ? drift : 30,
    windowMs: 60 * 60000,
    retryMs: 5 * 60000,
    gapMs: 3000,
  };
}

const sleepReal = ms => new Promise(res => { const t = setTimeout(res, ms); if (t.unref) t.unref(); });

// One window: every board in boards() (re-read each round, so boards added or removed in AXSYS
// are followed). Resolves with { done: [results], missed: [names] }. Never throws.
async function runClockWindow({ boards, windowMs = 3600000, retryMs = 300000, gapMs = 3000,
  now = Date.now, sleep = sleepReal, log = console } = {}) {
  const start = now();
  const done = [];
  const finished = new Set();
  for (let round = 0; ; round++) {
    const left = [];
    let first = true;
    for (const b of boards()) {
      if (finished.has(b.name)) continue;
      let why = !b.connected ? 'offline' : null;
      if (!why && b.isIdle && !b.isIdle()) {
        await sleep(500);                        // a poll is usually done within this
        if (b.isIdle && !b.isIdle()) why = 'busy';
      }
      if (why) { left.push(`${b.name} (${why})`); continue; }
      if (!first) await sleep(gapMs);
      first = false;
      let r;
      try { r = await b.setClock({ reason: 'daily' }); } catch (err) { r = { board: b.name, ok: false, error: err.message }; }
      if (r && r.ok) { finished.add(b.name); done.push(r); } else left.push(`${b.name} (${(r && r.error) || 'failed'})`);
    }
    if (!left.length) return { done, missed: [] };
    if (now() - start + retryMs > windowMs) {
      log.warn(`[Clock] daily clock set: not done on ${left.join(', ')} - window closed, next try tomorrow`);
      return { done, missed: left };
    }
    log.log(`[Clock] daily clock set: retrying in ${Math.round(retryMs / 60000)} min: ${left.join(', ')}`);
    await sleep(retryMs);
  }
}

// Next run time (local, the container's TZ) after `from`.
function nextRunAt(cfg, from = new Date()) {
  const next = new Date(from);
  next.setHours(cfg.hour, cfg.minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

// Arm the daily run. `boards()` lists the controllers; `allowed()` is checked at run time
// (false while the adapter is read-only).
function scheduleDailyClockSet({ cfg = clockConfig(), boards, allowed = () => true, log = console }) {
  if (!cfg.enabled) { log.log('[Clock] daily board clock set off (ZK_CLOCK_SET=0)'); return null; }
  let timer = null;
  const arm = () => {
    const at = nextRunAt(cfg);
    timer = setTimeout(async () => {
      if (allowed()) {
        await runClockWindow({ boards, windowMs: cfg.windowMs, retryMs: cfg.retryMs, gapMs: cfg.gapMs, log });
      } else {
        log.warn('[Clock] daily board clock set skipped: adapter is read-only (ADAPTER_READ_ONLY)');
      }
      arm();
    }, at.getTime() - Date.now());
    if (timer.unref) timer.unref();
    log.log(`[Clock] next daily board clock set ${at.toString().slice(0, 24)}`);
  };
  arm();
  return { stop: () => clearTimeout(timer) };
}

module.exports = { clockConfig, runClockWindow, nextRunAt, scheduleDailyClockSet };
