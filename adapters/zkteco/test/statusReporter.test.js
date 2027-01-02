'use strict';
// Online/Offline reporting with a simulated clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { statusReporter } = require('../statusReporter');

function rig() {
  let t = 0;
  const timers = new Map();
  let id = 0;
  const posted = [];
  const r = statusReporter({
    post: type => posted.push(`${t / 1000}s ${type}`),
    churnMs: 60000,
    now: () => t,
    setTimer: (fn, ms) => { timers.set(++id, { fn, at: t + ms }); return id; },
    clearTimer: h => timers.delete(h),
  });
  const advance = ms => {
    const end = t + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      t = next[1].at; timers.delete(next[0]); next[1].fn();
    }
    t = end;
  };
  return { r, posted, advance };
}

test('a board that never connects after a restart is reported offline (the .201 bug)', () => {
  const { r, posted, advance } = rig();
  r.markOffline();                 // first connect attempt fails
  advance(30000); r.markOffline(); // retries keep failing
  advance(40000);
  assert.deepEqual(posted, ['60s System Offline']);
  advance(600000); r.markOffline();
  assert.equal(posted.length, 1, 'reported once');
});

test('a board that connects soon after start is only reported online', () => {
  const { r, posted, advance } = rig();
  r.markOffline();
  advance(10000); r.markOnline();
  advance(120000);
  assert.deepEqual(posted, ['70s System Online']);
});

test('a short drop after a stable connection is not reported', () => {
  const { r, posted, advance } = rig();
  r.markOnline(); advance(120000);
  r.markOffline(); advance(5000); r.markOnline(); advance(120000);
  assert.deepEqual(posted, ['60s System Online']);   // no second Online: AXSYS never saw it go offline
});

test('variant-A churn (drops after a few seconds) never floods the log', () => {
  const { r, posted, advance } = rig();
  for (let i = 0; i < 50; i++) { r.markOnline(); advance(3000); r.markOffline(); advance(3000); }
  assert.deepEqual(posted, []);
});

test('a real outage after a stable connection is reported once', () => {
  const { r, posted, advance } = rig();
  r.markOnline(); advance(120000);
  r.markOffline(); advance(61000);
  assert.deepEqual(posted, ['60s System Online', '180s System Offline']);
});

test('stop() cancels anything pending', () => {
  const { r, posted, advance } = rig();
  r.markOffline(); r.stop(); advance(120000);
  assert.deepEqual(posted, []);
});

test('hourly session end with a quick reconnect posts nothing (variant B)', () => {
  const { r, posted, advance } = rig();
  r.markOnline(); advance(3600000);
  for (let h = 0; h < 3; h++) { r.markOffline(); advance(4000); r.markOnline(); advance(3600000); }
  assert.deepEqual(posted, ['60s System Online']);
});

test('back online after a reported outage posts Online again', () => {
  const { r, posted, advance } = rig();
  r.markOnline(); advance(120000);
  r.markOffline(); advance(90000);
  r.markOnline(); advance(90000);
  assert.deepEqual(posted, ['60s System Online', '180s System Offline', '270s System Online']);
});

test('a board that comes back for a moment and then dies is reported offline, once', () => {
  let fire = null; const posts = [];
  const r = statusReporter({ post: t => posts.push(t), setTimer: fn => { fire = fn; return 1; }, clearTimer: () => { fire = null; } });
  r.markOnline(); fire();                                   // stable online
  r.markOffline(); r.markOnline(); r.markOffline();          // a blip, then gone for good
  assert.ok(fire, 'an offline report is waiting'); fire();
  assert.deepEqual(posts, ['System Online', 'System Offline']);
  fire = null;
  r.markOnline(); r.markOffline();                           // up for a moment only
  assert.equal(fire, null);
  assert.equal(posts.length, 2, 'not reported offline twice');
  r.markOnline(); fire();
  assert.equal(posts.at(-1), 'System Online');
});

test('after forget(), a board already reported offline is reported offline again if it drops', () => {
  let fire = null; const posts = [];
  const r = statusReporter({ post: t => posts.push(t), setTimer: fn => { fire = fn; return 1; }, clearTimer: () => { fire = null; } });
  r.markOffline(); fire(); fire = null;
  r.markOnline(); r.forget(); r.markOffline();
  assert.ok(fire); fire();
  assert.deepEqual(posts, ['System Offline', 'System Offline']);
});
