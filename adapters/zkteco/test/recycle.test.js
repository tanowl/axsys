'use strict';
// Planned session recycle (sessionRecycle.js + startController) with a stand-in variant B board
// and a simulated clock. No network: connect() is replaced by one that hands each session a fake
// socket; everything above it (socket wiring, session adoption, the command queue, openDoor's
// token, polling and de-dup) is the real code.
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_PORT = '0';
process.env.BIND_HOST = '127.0.0.1';
process.env.CONTROLLERS = '';
process.env.HISTORY_SYNC = 'false';
process.env.POLL_INTERVAL_MS = '3600000';       // no background polls: the test drives every poll
process.env.ZK_A_POLL_MS = '3600000';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';
process.env.ZK_RECYCLE_BOARDS = 'B listed,B busy,B fails,B open,B events,B fin,10.0.0.77,A listed';
process.env.ZK_RECYCLE_AFTER_MS = '600000';     // 10 min
process.env.ZK_RECYCLE_RETRY_MS = '60000';
process.env.ZK_RECYCLE_QUIET_MS = '5000';

const { test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const axios = require('axios');
const { C3Controller, CMD, buildFrame } = require('../c3');
const { recycleConfig, busyReason } = require('../sessionRecycle');

// Status events (System Online / Offline) go out through axios.post: record them.
const posted = [];
axios.post = async (url, body) => { if (body && body.event_type) posted.push(body.event_type); return { data: {} }; };
axios.get = async () => ({ data: [] });

const realConnect = C3Controller.prototype.connect;
const realSyncTime = C3Controller.prototype.syncTime;
let script, sockets, variantFor, nextPoll, holdId;

const IDLE = () => { const r = Buffer.alloc(16); r[10] = 0xff; return r; };          // no-event record
const SWIPE = (card, door = 1) => { const r = Buffer.alloc(16); r.writeUInt32LE(card, 0); r.writeUInt32LE(card, 4); r[8] = 4; r[9] = door; r[10] = 0; r.writeUInt32LE(1000 + card, 12); return r; };

// A fake board socket. Every poll / control frame is answered with an 0xC8 reply echoing the
// session token; polls carry whatever records `nextPoll(sock)` returns (default: idle).
function fakeSocket(id) {
  const s = new EventEmitter();
  Object.assign(s, { id, writes: [], held: [], writable: true, destroyed: false, setTimeout() {} });
  s.release = () => { holdId = null; for (const f of s.held.splice(0)) s.emit('data', f); };
  s.write = b => {
    const f = Buffer.from(b);
    s.writes.push(f);
    const cmd = f[2], token = f.subarray(5, 9);
    let reply = null;
    if (cmd === CMD.POLL) reply = Buffer.concat([token, ...(nextPoll(s) || [IDLE()])]);
    else if (cmd === CMD.CONTROL_OUTPUT) reply = token;
    if (!reply) return true;
    const frame = buildFrame(CMD.RESPONSE, reply);
    if (s.id === holdId) s.held.push(frame);      // answered only when the test releases it
    else queueMicrotask(() => s.emit('data', frame));
    return true;
  };
  s.destroy = () => {
    if (s.destroyed) return;
    s.destroyed = true; s.writable = false;
    queueMicrotask(() => s.emit('close', false));
  };
  s.fin = () => { s.emit('end'); s.destroy(); };   // the board ends the session
  return s;
}
const cmds = s => s.writes.map(w => w[2]);

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  script = []; sockets = []; variantFor = () => 'B'; nextPoll = () => null; holdId = null;
  posted.length = 0;
  // 'ok' = logged-in session on a new fake socket; 'refuse' = ECONNREFUSED.
  C3Controller.prototype.connect = async function () {
    const outcome = script.shift() || 'ok';
    if (outcome === 'refuse') {
      this.emit('error', { controller: this.name, error: 'connect ECONNREFUSED' });
      this.emit('disconnected', this.name);
      throw new Error('connect ECONNREFUSED');
    }
    const sock = fakeSocket(sockets.length + 1);
    sock.ctl = this;                              // which controller object opened it
    sockets.push(sock);
    this.socket = sock;
    this._wireSocket(sock, Date.now(), null);
    this.variant = variantFor(this.name);
    this._sessionId = Buffer.from([0x50 + sock.id, 0x00]);
    this._msgSeq = Buffer.from([0x00, 0x10]);
    this.connected = true;
    this.emit('connected', this.name);
    return true;
  };
  C3Controller.prototype.syncTime = async () => {};
  C3Controller.prototype.readDeviceInfo = async () => null;   // the firmware read at connect
});

afterEach(() => {
  mock.timers.reset();
  C3Controller.prototype.connect = realConnect;
  C3Controller.prototype.syncTime = realSyncTime;
});

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
async function tick(ms, step = 100) {
  for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settle(); }
}
function start(name, ip = '127.0.0.9') {
  const { startController } = require('../index');
  return startController({ name, ip, port: 4370, serial: '' });
}
const MIN = 60000;

test('config: off by default, listed by name or IP, defaults', () => {
  const off = recycleConfig({});
  assert.equal(off.listed({ name: 'x', ip: '1.2.3.4' }), false);
  assert.equal(off.afterMs, 50 * MIN);
  const on = recycleConfig({ ZK_RECYCLE_BOARDS: 'Doors 1-4, 192.168.1.193' });
  assert.equal(on.listed({ name: 'Doors 1-4', ip: '192.168.1.192' }), true);
  assert.equal(on.listed({ name: 'Garage', ip: '192.168.1.193' }), true);
  assert.equal(on.listed({ name: 'Pool', ip: '192.168.1.191' }), false);
  assert.equal(recycleConfig({ ZK_RECYCLE_BOARDS: 'all' }).listed({ name: 'any', ip: 'x' }), true);
});

test('recycles a listed B board at the configured age: new session first, then the old one closes', async () => {
  const c = start('B listed');
  await tick(100);
  assert.equal(sockets.length, 1);
  const [old] = sockets;
  await tick(10 * MIN - 200);
  assert.equal(sockets.length, 1, 'nothing before 10 minutes');
  await tick(1000);
  assert.equal(sockets.length, 2, 'second session logged in');
  const fresh = sockets[1];
  assert.equal(c.socket, fresh, 'the live controller now uses the new session');
  assert.ok(c.connected);
  assert.ok(cmds(fresh).includes(CMD.POLL), 'the new session was verified with a poll');
  assert.deepEqual(cmds(old).slice(-1), [CMD.DISCONNECT], 'goodbye sent on the old session');
  await tick(500);
  assert.ok(old.destroyed, 'old socket closed');
  // The old socket closing must not count as a drop: no reconnect, no third session.
  await tick(5000);
  assert.equal(sockets.length, 2);
  // And again 10 minutes later.
  await tick(10 * MIN);
  assert.equal(sockets.length, 3);
  assert.ok(!posted.includes('System Offline'), `no Offline posted (${posted})`);
  assert.ok(posted.filter(p => p === 'System Online').length <= 1, `at most the first Online (${posted})`);
  c.stopAdapter();
});

test('listed by IP works; unlisted and variant A boards are never recycled', async () => {
  variantFor = name => (name === 'A listed' ? 'A' : 'B');
  const byIp = start('B by ip', '10.0.0.77');
  const unlisted = start('B unlisted');
  const a = start('A listed');
  await tick(100);
  await tick(10 * MIN + 2000, 1000);
  // A recycle opens its new session from a throwaway controller, then the live one adopts it.
  const recycledFor = live => sockets.filter(s => s.ctl !== live && s.ctl.name === live.name).length;
  assert.equal(recycledFor(byIp), 1, 'listed by IP: recycled');
  assert.equal(recycledFor(unlisted), 0, 'not listed: never');
  assert.equal(recycledFor(a), 0, 'variant A: never');
  unlisted.stopAdapter(); a.stopAdapter(); byIp.stopAdapter();
});

test('waits for a quiet moment: not while a command is in flight or just after an open', async () => {
  const c = start('B busy');
  await tick(1000);                               // start-up catch-up poll done
  assert.equal(busyReason(c, { quietMs: 5000 }), null);
  // a long command holds the queue from 9:58 to 10:12
  await tick(10 * MIN - 2000);
  let release;
  c._runExclusive(() => new Promise(r => { release = r; }));
  assert.equal(busyReason(c, {}), 'command in flight');
  await tick(14000);
  assert.equal(sockets.length, 1, 'no recycle while busy');
  release();
  c._lastOpenAt = Date.now();                     // and a door opened just now
  await tick(4000);
  assert.equal(sockets.length, 1, 'no recycle within 5 s of an open');
  await tick(6000);
  assert.equal(sockets.length, 2, 'recycled once quiet');
  c.stopAdapter();
});

test('new session fails to log in: the old one is kept and the recycle is retried later', async () => {
  const c = start('B fails');
  await tick(100);
  const [old] = sockets;
  script = ['refuse'];                            // the recycle's connect is refused
  await tick(10 * MIN + 1000);
  assert.equal(c.socket, old, 'still on the old session');
  assert.ok(c.connected && !old.destroyed);
  assert.ok(!cmds(old).includes(CMD.DISCONNECT));
  // the refusal emitted disconnected/error on the throwaway controller only: no reconnect of the live board
  assert.equal(sockets.length, 1);
  await tick(60 * 1000);                          // retry after ZK_RECYCLE_RETRY_MS
  assert.equal(sockets.length, 2);
  assert.equal(c.socket, sockets[1]);
  assert.ok(!posted.includes('System Offline'));
  c.stopAdapter();
});

test('an open during the swap waits, then goes out on the new session with its token', async () => {
  const c = start('B open');
  await tick(100);
  const [old] = sockets;
  holdId = 2;                                     // the new session's verification poll waits for release
  await tick(10 * MIN + 100);
  const fresh = sockets[1];
  assert.ok(fresh && cmds(fresh).includes(CMD.POLL), 'swap in progress (verification poll sent)');
  const opened = c.openDoor(2, 5);                // a phone open arrives mid-swap
  await tick(500);
  assert.ok(!cmds(old).includes(CMD.CONTROL_OUTPUT), 'not sent on the old session');
  assert.ok(!cmds(fresh).includes(CMD.CONTROL_OUTPUT), 'held until the swap is done');
  fresh.release();
  await tick(1000);
  assert.equal(await opened, true);
  const frame = fresh.writes.find(w => w[2] === CMD.CONTROL_OUTPUT);
  assert.ok(frame, 'open sent on the new session');
  assert.deepEqual([...frame.subarray(5, 7)], [...c._sessionId], 'carries the new session id');
  assert.equal(frame[10], 2, 'door 2');
  c.stopAdapter();
});

test('records: none lost or read twice across the swap', async () => {
  const c = start('B events');
  const got = [];
  c.on('event', ev => got.push(ev.cardNumber));
  await tick(100);
  // Old session: swipe 11. New session's first poll re-delivers 11 and brings 12.
  nextPoll = s => (s.id === 1 ? [SWIPE(11)] : [SWIPE(11), SWIPE(12)]);
  const p1 = c.pollEvents(); await tick(1000); await p1;
  await tick(10 * MIN);
  assert.equal(c.socket, sockets[1]);
  nextPoll = () => null;
  await tick(1000);
  assert.deepEqual(got.map(String), ['11', '12']);
  // only the new session is polled from here on
  const oldPolls = cmds(sockets[0]).filter(x => x === CMD.POLL).length;
  const p2 = c.pollEvents(); await tick(1000); await p2;
  assert.equal(cmds(sockets[0]).filter(x => x === CMD.POLL).length, oldPolls);
  c.stopAdapter();
});

test('a real FIN on the new session after a recycle goes through the normal reconnect path', async () => {
  const c = start('B fin');
  await tick(100);
  await tick(10 * MIN + 1000);
  assert.equal(sockets.length, 2);
  const at = Date.now();
  sockets[1].fin();                               // the board ends the recycled session
  await tick(100);
  assert.equal(c.connected, false);
  await tick(1500);
  assert.equal(sockets.length, 3, 'reconnected about 1 s after the drop');
  assert.ok(c.connected && c.socket === sockets[2]);
  assert.ok(Date.now() - at < 2000);
  c.stopAdapter();
});

test('watchdog: a connect attempt that never settles is abandoned and retried', async () => {
  let calls = 0;
  C3Controller.prototype.connect = function () { calls++; return calls === 1 ? new Promise(() => {}) : Promise.resolve(true); };
  const c = start('B stuck');
  await tick(100);
  assert.equal(calls, 1);
  await tick(100000, 1000);                       // deadline 60 s + 15 s, checked every 30 s
  assert.equal(calls, 2, 'retried once the attempt was stuck past its deadline');
  c.stopAdapter();
});
