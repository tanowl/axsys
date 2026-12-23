'use strict';
// A phone open that arrives while its board is reconnecting (variant B boards reset about hourly,
// ~16 s gap): POST /unlock holds it until the board is back, up to ZK_OPEN_WAIT_MS from when AXSYS
// received it (receivedAt), and never sends it after that. Real adapter HTTP server, real
// C3Controller (command queue, deadline check, CONTROL_OUTPUT frame) on a fake socket.
process.env.ZK_ADAPTER_TEST = '1';
process.env.CONTROLLERS = '';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';   // never reached
process.env.ZK_OPEN_WAIT_MS = '1500';                    // default 20 s; short here

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { C3Controller, CMD, buildFrame } = require('../c3');

let mod, base;
before(async () => {
  mod = require('../index.js');
  await new Promise(r => mod.adapterServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mod.adapterServer.address().port}`;
});
after(() => { try { mod.adapterServer.close(); } catch (_) {} });

// A variant B board whose sessions are fake sockets that ACK every CONTROL_OUTPUT frame.
let board, opens;
function session(c) {
  const s = new EventEmitter();
  Object.assign(s, { writable: true, destroyed: false, setTimeout() {} });
  s.write = b => {
    const f = Buffer.from(b);
    if (f[2] === CMD.CONTROL_OUTPUT) {
      opens.push({ at: Date.now(), door: f[10] });
      setImmediate(() => { if (c.socket === s) c._onData(buildFrame(CMD.RESPONSE, f.subarray(5, 9))); });
    }
    return true;
  };
  s.destroy = () => { s.destroyed = true; s.writable = false; };
  return s;
}
const up = c => { c.socket = session(c); c.variant = 'B'; c._sessionId = Buffer.from([1, 2]); c._msgSeq = Buffer.from([0, 0x10]); c.connected = true; };
const down = c => { if (c.socket) c.socket.destroy(); c.socket = null; c.connected = false; };

beforeEach(() => {
  opens = [];
  mod.controllers.clear();
  board = new C3Controller({ name: 'Gate', ip: '10.0.0.5' });
  board.on('error', () => {});
  mod.controllers.set(board.name, board);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function unlock(body) {
  const t0 = Date.now();
  const res = await fetch(`${base}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ controllerSn: 'Gate', doorNumber: 3, ...body }) });
  return { status: res.status, body: await res.json(), ms: Date.now() - t0 };
}

test('connected board: the open goes out at once', async () => {
  up(board);
  const r = await unlock({});
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(opens.length, 1);
  assert.equal(opens[0].door, 3, 'CONTROL_OUTPUT for door 3');
});

test('open at the start of a reset: held, then sent once the board is back', async () => {
  down(board);                                    // the board has just dropped
  setTimeout(() => up(board), 700);               // ...and is back 0.7 s later
  const r = await unlock({ receivedAt: Date.now() });
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(opens.length, 1);
  assert.ok(r.ms >= 600 && r.ms < 1500, `held until reconnect (${r.ms} ms)`);
});

test('hold expires: not sent at all, 503 board reconnecting, and nothing reaches the board later', async () => {
  down(board);
  setTimeout(() => up(board), 1900);              // back only after the 1.5 s hold
  const r = await unlock({ receivedAt: Date.now() });
  assert.equal(r.status, 503);
  assert.equal(r.body.reason, 'reconnecting');
  assert.match(r.body.error, /board reconnecting/);
  assert.ok(r.ms >= 1400 && r.ms < 1900, `answered at the deadline (${r.ms} ms)`);
  await sleep(800);                               // the board is back now
  assert.ok(board.connected);
  assert.equal(opens.length, 0, 'the open was never sent');
});

test('the deadline is absolute from receivedAt: time spent before the adapter counts', async () => {
  down(board);
  setTimeout(() => up(board), 400);
  const r = await unlock({ receivedAt: Date.now() - 1300 });   // 1.3 s of the 1.5 s already gone
  assert.equal(r.status, 503);
  assert.ok(r.ms < 400, `gave up when the hold ran out, not 1.5 s after arrival (${r.ms} ms)`);
  await sleep(300);
  assert.equal(opens.length, 0);
});

test('queued behind another command past the deadline: dropped, not sent', async () => {
  up(board);
  let release;
  board._runExclusive(() => new Promise(r => { release = r; }));   // e.g. a history pull holds the session
  setTimeout(() => release(), 1800);
  const r = await unlock({ receivedAt: Date.now() });
  assert.equal(r.status, 503);
  assert.equal(r.body.reason, 'reconnecting');
  assert.ok(r.ms < 1750, `answered at the deadline, not when the queue freed (${r.ms} ms)`);
  await sleep(500);                               // the queue has freed by now
  assert.equal(opens.length, 0, 'nothing written after the deadline');
});

test('session drops between the wait and the send: waits for the next session within the deadline', async () => {
  up(board);
  board.socket.writable = false;                  // gone, but `connected` not yet cleared
  setTimeout(() => { down(board); setTimeout(() => up(board), 300); }, 100);
  const r = await unlock({ receivedAt: Date.now() });
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(opens.length, 1);
});

test('a frame written just before the deadline is not reported as failed', async () => {
  up(board);
  // The board takes 0.8 s to ACK an open sent 1 s into the 1.5 s hold.
  const write = board.socket.write;
  board.socket.write = b => { if (b[2] === CMD.CONTROL_OUTPUT) { opens.push({ at: Date.now(), door: b[10] }); setTimeout(() => board._onData(buildFrame(CMD.RESPONSE, Buffer.from(b).subarray(5, 9))), 800); return true; } return write(b); };
  let release;
  board._runExclusive(() => new Promise(r => { release = r; }));
  setTimeout(() => release(), 1000);
  const r = await unlock({ receivedAt: Date.now() });
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(opens.length, 1);
  assert.ok(r.ms >= 1700, `waited for the ACK past the deadline (${r.ms} ms)`);
});

test('no receivedAt (the Unlock button): the hold runs from arrival', async () => {
  down(board);
  setTimeout(() => up(board), 500);
  const r = await unlock({});
  assert.equal(r.status, 200);
  assert.equal(opens.length, 1);
});
