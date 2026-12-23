'use strict';
// The adapter's HTTP API (what the AXSYS server's lib/drivers/zkteco.js calls), against a fake
// board: right board method, arguments and status for every endpoint, plus 404 / 503 / errors.
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_READ_ONLY = 'false';
process.env.CONTROLLERS = '';
process.env.AXSYS_API_URL = 'http://127.0.0.1:9/api';   // never reached by these tests
process.env.ZK_OPEN_WAIT_MS = '1500';                    // the door-open hold (default 20 s), short for the tests

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

let mod, base;
before(async () => {
  mod = require('../index.js');
  await new Promise(r => mod.adapterServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mod.adapterServer.address().port}`;
});
after(() => { try { mod.adapterServer.close(); } catch (_) {} });

// A fake board that records every call.
let calls, board, lastOpenOpts;
function fakeBoard(overrides = {}) {
  const rec = (name, ret) => async (...args) => { calls.push([name, ...args]); return typeof ret === 'function' ? ret(...args) : ret; };
  return {
    name: 'Gate', ip: '10.0.0.5', port: 4370, serial: 'DGD1', connected: true, lastSeen: null,
    // the third argument (the hold's { deadline, cancelled }) is checked in open-hold.test.js
    openDoor: async (door, secs, opts) => { calls.push(['openDoor', door, secs]); lastOpenOpts = opts; return true; },
    setKeepOpen: rec('setKeepOpen', true),
    getKeepOpen: rec('getKeepOpen', 3),
    setDoorOptions: rec('setDoorOptions', true),
    setUser: rec('setUser', true),
    deleteUser: rec('deleteUser', true),
    readUser: rec('readUser', pin => (pin === 401 ? { pin: 401, cardNumber: '123' } : null)),
    readAllUsers: rec('readAllUsers', { complete: true, users: [{ pin: 401 }] }),
    readAllAuthorize: rec('readAllAuthorize', { complete: true, rules: [{ pin: 401, doorId: 1 }] }),
    readAllTimezones: rec('readAllTimezones', { complete: true, timezones: [{ id: 2 }] }),
    syncTimezone: rec('syncTimezone', true),
    clearData: rec('clearData', { cleared: 3, rulesCleared: 5 }),
    pullHistory: rec('pullHistory', { records: [{ ts: '2026-12-01 10:00:00' }], skipped: 0, total: 10 }),
    ...overrides,
  };
}
beforeEach(() => {
  calls = [];
  mod.controllers.clear();
  board = fakeBoard();
  mod.controllers.set(board.name, board);
});

async function req(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const T = { controllerSn: 'Gate', controllerIp: '10.0.0.5' };

test('POST /unlock opens the door for the given seconds', async () => {
  const r = await req('POST', '/unlock', { ...T, doorNumber: 2, seconds: 7 });
  assert.deepEqual(r, { status: 200, body: { ok: true } });
  assert.deepEqual(calls, [['openDoor', 2, 7]]);
  assert.ok(lastOpenOpts.deadline > Date.now(), 'sent with a deadline');
});

test('a board is found by IP when the name does not match', async () => {
  const r = await req('POST', '/unlock', { controllerSn: 'Other name', controllerIp: '10.0.0.5', doorNumber: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [['openDoor', 1, 5]]);
});

test('a rejected command is a 400', async () => {
  board.openDoor = async () => false;
  assert.deepEqual(await req('POST', '/unlock', { ...T, doorNumber: 1 }), { status: 400, body: { ok: false } });
});

test('POST /door-mode sets keep-open (tz defaults to 1)', async () => {
  await req('POST', '/door-mode', { ...T, doorNumber: 3, open: true });
  await req('POST', '/door-mode', { ...T, doorNumber: 3, open: false, tz: 0 });
  assert.deepEqual(calls, [['setKeepOpen', 3, true, 1], ['setKeepOpen', 3, false, 0]]);
});

test('GET /door-mode reads keep-open back', async () => {
  const r = await req('GET', '/door-mode?controllerSn=Gate&controllerIp=10.0.0.5&doorNumber=2');
  assert.deepEqual(r, { status: 200, body: { keep_open: true, tz: 3 } });
  board.getKeepOpen = async () => null;
  assert.deepEqual((await req('GET', '/door-mode?controllerSn=Gate&doorNumber=2')).body, { keep_open: null, tz: null });
});

test('POST /door-options merges onto the door baseline; /board-options is sent as is', async () => {
  await req('POST', '/door-options', { ...T, doorNumber: 2, options: { Door2VerifyType: 4 } });
  await req('POST', '/board-options', { ...T, options: { AntiPassback: 1 } });
  assert.equal(calls[0][0], 'setDoorOptions');
  assert.equal(calls[0][1].Door2VerifyType, 4);
  assert.ok(Object.keys(calls[0][1]).length > 1, 'baseline keys included');
  assert.deepEqual(calls[1], ['setDoorOptions', { AntiPassback: 1 }]);
});

test('POST /user writes a card with its fields normalised', async () => {
  await req('POST', '/user', { ...T, pin: '401', card: '123', name: 'Token 9', privilege: 0, password: '', startTime: 5, endTime: 6, doors: [{ doorId: 1 }] });
  assert.deepEqual(calls, [['setUser', { pin: 401, cardNumber: '123', name: 'Token 9', group: 0, password: '', startTime: 5, endTime: 6, doors: [{ doorId: 1 }], timezones: [] }]]);
});

test('POST /user/delete, /timezone, /clear', async () => {
  assert.equal((await req('POST', '/user/delete', { ...T, pin: 401 })).status, 200);
  assert.equal((await req('POST', '/timezone', { ...T, timezoneId: '4', days: { Mon: {} } })).status, 200);
  assert.deepEqual(await req('POST', '/clear', T), { status: 200, body: { cleared: 3, rulesCleared: 5 } });
  assert.deepEqual(calls, [['deleteUser', 401], ['syncTimezone', 4, { Mon: {} }], ['clearData']]);
});

test('GET /user, /users, /timezones read the board', async () => {
  assert.deepEqual((await req('GET', '/user?controllerSn=Gate&pin=401')).body, { found: true, user: { pin: 401, cardNumber: '123' } });
  assert.deepEqual((await req('GET', '/user?controllerSn=Gate&pin=7')).body, { found: false, user: null });
  assert.deepEqual((await req('GET', '/users?controllerSn=Gate')).body,
    { controller: 'Gate', complete: true, users: [{ pin: 401 }], rules: [{ pin: 401, doorId: 1 }] });
  assert.deepEqual((await req('GET', '/timezones?controllerIp=10.0.0.5')).body, { controller: 'Gate', complete: true, timezones: [{ id: 2 }] });
});

test('GET /history summary and rows', async () => {
  const s = await req('GET', '/history?controllerSn=Gate&summary=1');
  assert.equal(s.status, 200);
  assert.equal(s.body.count, 1);
  assert.equal(s.body.rows, undefined);
  const r = await req('GET', '/history?controllerSn=Gate&since=2026-11-30');
  assert.equal(r.body.rows.length, 1);
});

test('POST /history/sync starts a pull', async () => {
  const r = await req('POST', '/history/sync', { ...T, mode: 'backfill' });
  assert.deepEqual(r, { status: 202, body: { started: 'backfill', controller: 'Gate' } });
});

test('unknown board → 404 on every board endpoint', async () => {
  const X = { controllerSn: 'Nope', controllerIp: '1.1.1.1' };
  for (const p of ['/unlock', '/door-mode', '/door-options', '/board-options', '/user', '/user/delete', '/timezone', '/clear', '/history/sync']) {
    assert.equal((await req('POST', p, X)).status, 404, `POST ${p}`);
  }
  for (const p of ['/door-mode', '/user', '/users', '/timezones', '/history']) {
    assert.equal((await req('GET', `${p}?controllerSn=Nope`)).status, 404, `GET ${p}`);
  }
  assert.equal(calls.length, 0);
});

test('a board error is reported, not left hanging', async () => {
  board.readAllUsers = async () => { throw new Error('board went away'); };
  assert.deepEqual(await req('GET', '/users?controllerSn=Gate'), { status: 502, body: { error: 'board went away' } });
  board.getKeepOpen = async () => { throw new Error('session closed'); };   // used to leave the request hanging
  assert.deepEqual(await req('GET', '/door-mode?controllerSn=Gate&doorNumber=1'), { status: 502, body: { error: 'session closed' } });
  board.setUser = async () => { throw new Error('bad frame'); };
  assert.deepEqual(await req('POST', '/user', { ...T, pin: 1 }), { status: 400, body: { error: 'bad frame' } });
});

test('invalid JSON is a 400', async () => {
  assert.equal((await req('POST', '/unlock', '{nope')).status, 400);
});

test('/devices, /health and unknown paths', async () => {
  assert.deepEqual((await req('GET', '/devices')).body, [{ name: 'Gate', ip: '10.0.0.5', port: 4370, connected: true, firmware: null, lastSeen: null }]);
  assert.deepEqual((await req('GET', '/health')).body, { status: 'ok', controllers: 1, connected: 1 });
  assert.equal((await req('GET', '/nothing')).status, 404);
});

test('a board that stays offline → 503 after the wait', { timeout: 20000 }, async () => {
  board.connected = false;
  const t0 = Date.now();
  const r = await req('POST', '/unlock', { ...T, doorNumber: 1 });
  assert.equal(r.status, 503);
  assert.equal(r.body.reason, 'reconnecting');
  assert.ok(Date.now() - t0 >= 1400, 'held for ZK_OPEN_WAIT_MS');
  assert.equal(calls.length, 0);
});

test('GET /params reads the named device parameters', async () => {
  board.variant = 'B';
  board.readParams = async names => { calls.push(['readParams', names]); return { FirmVer: 'AC Ver 4.7.8.3033', LockCount: '4' }; };
  const r = await req('GET', '/params?controllerSn=Gate&names=FirmVer,LockCount,Nope');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { controller: 'Gate', variant: 'B', firmware: 'AC Ver 4.7.8.3033', params: { FirmVer: 'AC Ver 4.7.8.3033', LockCount: '4' }, missing: ['Nope'] });
  assert.deepEqual(calls, [['readParams', ['FirmVer', 'LockCount', 'Nope']]]);
});

test('POST /clock sets one board by IP (query or body), or every board with none named', async () => {
  const set = name => async () => { calls.push(['setClock', name]); return { board: name, ok: true, before: -510, after: 0 }; };
  board.setClock = set('Gate');
  const other = { name: 'Pool', ip: '10.0.0.6', connected: true, setClock: set('Pool') };
  const down = { name: 'Shed', ip: '10.0.0.7', connected: false, setClock: set('Shed') };
  mod.controllers.set('Pool', other); mod.controllers.set('Shed', down);
  const one = await req('POST', '/clock?controllerIp=10.0.0.6');
  assert.deepEqual(one, { status: 200, body: { results: [{ board: 'Pool', ok: true, before: -510, after: 0 }] } });
  const all = await req('POST', '/clock', {});
  assert.equal(all.status, 207);
  assert.deepEqual(all.body.results.map(r => [r.board, r.ok]), [['Gate', true], ['Pool', true], ['Shed', false]]);
  assert.deepEqual(calls, [['setClock', 'Pool'], ['setClock', 'Gate'], ['setClock', 'Pool']]);
  assert.equal((await req('POST', '/clock', { controllerIp: '10.9.9.9' })).status, 404);
});
