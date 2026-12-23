'use strict';
// Reconnect timing after a board drops its session (reconnectPolicy.js), with a simulated clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reconnectPolicy } = require('../reconnectPolicy');

const P = () => reconnectPolicy({ fastWindowMs: 30000, fastMs: 1000 });

// Simulate: session drops at t=0, the board refuses `refusals` attempts, then accepts.
// Returns the times (ms after the drop) of every connect attempt.
function attemptsAfterDrop(policy, variant, refusals) {
  let t = policy.afterDrop({ variant });
  let backoff = 5000;                 // set by the last successful connect
  const at = [t];
  for (let i = 0; i < refusals; i++) {
    const next = policy.afterFailure({ now: t, droppedAt: 0, backoff });
    backoff = next.backoff; t += next.delay; at.push(t);
  }
  return at;
}

test('variant B: first retry 1 s after the drop, then every 1 s while refused', () => {
  assert.deepEqual(attemptsAfterDrop(P(), 'B', 4), [1000, 2000, 3000, 4000, 5000]);
});

test('the bgweb case: board refuses for about 10 s, back within about 11 s (was +13 s, with a 16-26 s gap)', () => {
  const at = attemptsAfterDrop(P(), 'B', 10);
  assert.equal(at[at.length - 1], 11000);
});

test('variant A keeps its 3 s first retry', () => {
  assert.equal(P().afterDrop({ variant: 'A' }), 3000);
});

test('refused past the window: back to the doubling backoff', () => {
  const p = P();
  let t = 1000, backoff = 5000;
  const delays = [];
  while (t < 200000) {
    const next = p.afterFailure({ now: t, droppedAt: 0, backoff });
    backoff = next.backoff; t += next.delay; delays.push(next.delay);
  }
  const slow = delays.slice(delays.findIndex(d => d > 1000));
  assert.deepEqual(slow.slice(0, 4), [10000, 20000, 40000, 60000]);
  assert.ok(delays.filter(d => d === 1000).length <= 30, 'at most one fast retry per second for 30 s');
});

test('a board that has not been up since start uses the doubling backoff, no fast retries', () => {
  const p = P();
  assert.deepEqual(p.afterFailure({ now: 0, droppedAt: null, backoff: 0 }), { delay: 5000, backoff: 5000 });
  assert.deepEqual(p.afterFailure({ now: 5000, droppedAt: null, backoff: 5000 }), { delay: 10000, backoff: 10000 });
  assert.deepEqual(p.afterFailure({ now: 0, droppedAt: null, backoff: 60000 }), { delay: 60000, backoff: 60000 });
});

test('settings come from the environment, with safe defaults', () => {
  process.env.ZK_FAST_RETRY_MS = '500'; process.env.ZK_FAST_RETRY_WINDOW_MS = 'nonsense';
  const p = reconnectPolicy();
  delete process.env.ZK_FAST_RETRY_MS; delete process.env.ZK_FAST_RETRY_WINDOW_MS;
  assert.equal(p.fastMs, 500);
  assert.equal(p.fastWindowMs, 30000);
});

test('fast connect timeout: 2 s for a variant B board inside the window, else the normal one', () => {
  const p = reconnectPolicy({ fastWindowMs: 30000, fastMs: 1000, fastConnectTimeoutMs: 2000 });
  assert.equal(p.connectTimeout({ now: 5000, droppedAt: 0, variant: 'B' }), 2000);
  assert.equal(p.connectTimeout({ now: 31000, droppedAt: 0, variant: 'B' }), null, 'past the window');
  assert.equal(p.connectTimeout({ now: 5000, droppedAt: null, variant: 'B' }), null, 'never up since start: adapter start');
  assert.equal(p.connectTimeout({ now: 5000, droppedAt: 0, variant: 'A' }), null, 'variant A keeps its handshake time');
  const off = reconnectPolicy({ fastConnectTimeoutMs: 0 });
  assert.equal(off.connectTimeout({ now: 5000, droppedAt: 0, variant: 'B' }), null, '0 = off');
});

test('in the window, attempts start at most fastMs apart: a 2 s timeout is retried at once', () => {
  const p = P();
  assert.equal(p.afterFailure({ now: 5000, droppedAt: 0, backoff: 5000, attemptMs: 0 }).delay, 1000, 'refused: 1 s');
  assert.equal(p.afterFailure({ now: 5000, droppedAt: 0, backoff: 5000, attemptMs: 2000 }).delay, 0, 'timed out: at once');
  assert.equal(p.afterFailure({ now: 5000, droppedAt: 0, backoff: 5000, attemptMs: 400 }).delay, 600);
});
