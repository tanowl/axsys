'use strict';
// Reconnect scheduling in startController (index.js) after a board drops its session, with a
// stand-in board and a simulated clock. No network: C3Controller.prototype.connect is replaced.
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_PORT = '0';
process.env.BIND_HOST = '127.0.0.1';
process.env.CONTROLLERS = '';
process.env.HISTORY_SYNC = 'false';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';   // nothing listens: no events leave the test

const { test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { C3Controller } = require('../c3');

let script, attempts;
const realConnect = C3Controller.prototype.connect;

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  script = []; attempts = [];
  // Each attempt takes the next outcome: 'ok' = handshake done, 'refuse' = ECONNREFUSED.
  // A refusal fires the same events a real socket does (error, then close) before rejecting.
  C3Controller.prototype.connect = async function () {
    attempts.push(Date.now());
    const outcome = script.shift() || 'refuse';
    if (outcome === 'ok') { this.connected = true; this.emit('connected', this.name); return true; }
    this.emit('error', { controller: this.name, error: 'connect ECONNREFUSED' });
    this.emit('disconnected', this.name);
    throw new Error('connect ECONNREFUSED');
  };
  C3Controller.prototype.syncTime = async () => {};
  C3Controller.prototype.pollCatchUp = async () => {};
});

afterEach(() => {
  mock.timers.reset();
  C3Controller.prototype.connect = realConnect;
});

// Let pending promise callbacks run between timer ticks.
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
async function tick(ms, step = 100) {
  for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settle(); }
}

function start(name = 'B board') {
  const { startController } = require('../index');
  const c = startController({ name, ip: '127.0.0.9', port: 4370, serial: '' });
  return c;
}

test('drop, refused 3 times, accepted: retries every 1 s from 1 s after the drop', async () => {
  script = ['ok', 'refuse', 'refuse', 'refuse', 'ok'];
  const c = start();
  await tick(100);                                   // first connect fires immediately
  assert.equal(attempts.length, 1);
  const dropAt = Date.now();
  c.connected = false;
  c.emit('disconnected', c.name);                    // the board ends the session (FIN)
  await tick(6000);
  assert.deepEqual(attempts.slice(1).map(t => t - dropAt), [1000, 2000, 3000, 4000]);
  c.stopAdapter();
});

test('refused through the whole window: falls back to 10 s, 20 s, ...', async () => {
  script = ['ok'];                                   // then refuses for ever
  const c = start('B board 2');
  await tick(100);
  const dropAt = Date.now();
  c.connected = false;
  c.emit('disconnected', c.name);
  await tick(100000, 500);
  const rel = attempts.slice(1).map(t => t - dropAt);
  const fast = rel.filter(t => t <= 30000);
  assert.ok(fast.length >= 29 && fast.length <= 31, `about 30 fast retries, got ${fast.length}`);
  const gaps = rel.slice(fast.length - 1).map((t, i, a) => (i ? t - a[i - 1] : null)).slice(1);
  assert.deepEqual(gaps.slice(0, 3), [10000, 20000, 40000]);
  c.stopAdapter();
});

test('a board that never came up keeps the plain doubling backoff', async () => {
  script = [];                                       // refuses from the start
  const c = start('B board 3');
  await tick(40000, 500);
  assert.deepEqual(attempts.map(t => t - attempts[0]), [0, 5000, 15000, 35000]);
  c.stopAdapter();
});
