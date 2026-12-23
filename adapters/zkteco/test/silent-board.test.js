'use strict';
// A board that stops answering while its TCP session still looks open (traffic blocked in production,
// 2026-12-23: nothing logged for 70 s). After ZK_POLL_MISS_LIMIT (3) polls in a row with no reply
// the adapter treats it as down: the socket is destroyed and the normal reconnect path runs.
// Real C3Controller polling (_poll0B's 3 s timeout) and startController; fake sockets, simulated clock.
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_PORT = '0';
process.env.BIND_HOST = '127.0.0.1';
process.env.CONTROLLERS = '';
process.env.HISTORY_SYNC = 'false';
process.env.POLL_INTERVAL_MS = '3600000';       // the test drives every poll
process.env.ZK_A_POLL_MS = '3600000';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';

const { test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const axios = require('axios');
const { C3Controller, CMD, buildFrame } = require('../c3');

axios.post = async () => ({ data: {} });
axios.get = async () => ({ data: [] });

const realConnect = C3Controller.prototype.connect;
let sockets, connects, silent;
const IDLE = () => { const r = Buffer.alloc(16); r[10] = 0xff; return r; };

function fakeSocket(id) {
  const s = new EventEmitter();
  Object.assign(s, { id, writable: true, destroyed: false, setTimeout() {} });
  s.write = b => {
    const f = Buffer.from(b);
    if (f[2] === CMD.POLL && !silent) queueMicrotask(() => s.emit('data', buildFrame(CMD.RESPONSE, Buffer.concat([f.subarray(5, 9), IDLE()]))));
    return true;
  };
  s.destroy = () => { if (s.destroyed) return; s.destroyed = true; s.writable = false; queueMicrotask(() => s.emit('close', false)); };
  return s;
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  sockets = []; connects = []; silent = false;
  C3Controller.prototype.connect = async function (opts = {}) {
    connects.push({ at: Date.now(), timeoutMs: opts.timeoutMs ?? null });
    if (silent) { await new Promise(r => setTimeout(r, opts.timeoutMs || 10000)); throw new Error('no reply while connecting'); }
    const sock = fakeSocket(sockets.length + 1);
    sockets.push(sock);
    this.socket = sock;
    this._wireSocket(sock, Date.now(), null);
    this.variant = 'B';
    this._sessionId = Buffer.from([0x50, 0]);
    this._msgSeq = Buffer.from([0, 0x10]);
    this._pollMisses = 0;
    this.connected = true;
    this.emit('connected', this.name);
    return true;
  };
  C3Controller.prototype.syncTime = async () => {};
  C3Controller.prototype.readDeviceInfo = async () => null;
});
afterEach(() => { mock.timers.reset(); C3Controller.prototype.connect = realConnect; });

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
async function tick(ms, step = 100) { for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settle(); } }
async function poll(c) { const p = c.pollEvents(); await tick(3200); await p; }

test('3 unanswered polls: socket destroyed, board marked down, normal reconnect', async () => {
  const { startController } = require('../index');
  const c = startController({ name: 'Pool', ip: '127.0.0.9', port: 4370, serial: '' });
  await tick(500);
  assert.equal(sockets.length, 1);
  await poll(c);                                     // answered
  assert.equal(c._pollMisses, 0);

  silent = true;                                     // traffic blocked
  let downs = 0;
  c.on('disconnected', () => downs++);
  await poll(c); await poll(c);
  assert.equal(c._pollMisses, 2);
  assert.ok(c.connected, 'two misses: still up');
  assert.ok(!sockets[0].destroyed);
  await poll(c);                                     // third miss
  assert.ok(sockets[0].destroyed, 'socket destroyed');
  assert.equal(c.connected, false, 'marked down: door opens wait or fail instead of queueing on a dead socket');
  assert.equal(downs, 1, 'the normal disconnect path ran');

  const before = connects.length;
  await tick(1500);
  assert.equal(connects.length, before + 1, 'reconnect attempted ~1 s after');
  assert.equal(connects[connects.length - 1].timeoutMs, 2000, 'with the fast connect timeout');

  silent = false;                                    // block lifted
  await tick(5000);
  assert.ok(c.connected, 'back up');
  assert.equal(c._pollMisses, 0);
  c.stopAdapter();
});

test('an answered poll resets the count: occasional misses never drop the session', async () => {
  const { startController } = require('../index');
  const c = startController({ name: 'Doors', ip: '127.0.0.10', port: 4370, serial: '' });
  await tick(500);
  for (let i = 0; i < 4; i++) {
    silent = true; await poll(c); await poll(c);
    silent = false; await poll(c);
  }
  assert.ok(c.connected);
  assert.equal(sockets.length, 1);
  c.stopAdapter();
});
