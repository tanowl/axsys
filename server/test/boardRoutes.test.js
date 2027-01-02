'use strict';
// Route-level checks that the door and device routes send the right requests to the
// adapters through lib/drivers. The database, auth, audit and adapter transport are
// replaced with fakes, so no MariaDB, adapter or board is needed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');

// ── fakes, installed in the require cache before any route loads ──
const devices = new Map();   // id → devices row
const doors   = new Map();   // id → doors row (device_id)
const schedules = new Map(); // id → { id, days }
const adapterCalls = [];
const executed = [];
let adapterReply = () => ({ status: 200, body: { ok: true } });

function fakeQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ');
  if (/FROM doors d LEFT JOIN devices dev/.test(s)) {
    const d = doors.get(Number(params[0]));
    if (!d) return [];
    const dev = devices.get(d.device_id) || {};
    return [{ ...d, device_name: dev.name ?? null, device_ip: dev.ip ?? null, device_type: dev.type ?? null }];
  }
  if (/FROM devices WHERE id ?= ?\?/.test(s)) {
    const dev = devices.get(Number(params[0]));
    return dev ? [{ ...dev }] : [];
  }
  if (/FROM schedules WHERE id = \?/.test(s)) {
    const sc = schedules.get(Number(params[0]));
    return sc ? [sc] : [];
  }
  return [];   // UPDATEs and anything else
}

function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('db', { query: async (...a) => fakeQuery(...a), execute: async (sql, p) => { executed.push([sql.replace(/\s+/g, ' '), p]); return { affectedRows: 1, insertId: 1 }; }, transaction: async fn => fn({}), pool: { end: async () => {} } });
stub('middleware/auth', { requireAuth: (req, _res, next) => { req.user = { id: 1, username: 'test', role: 'Admin' }; next(); }, requireAdmin: (_q, _s, n) => n(), signToken: () => '', SECRET: 'x' });
stub('middleware/audit', { audit: async () => {} });
const record = adapter => async (p, body, method = 'POST', timeoutMs) => {
  adapterCalls.push({ adapter, path: p, body, method, timeoutMs });
  return adapterReply({ adapter, path: p, body, method });
};
stub('lib/syncApply', { requestSync: () => {} });
stub('adapterClient', { zkCall: record('zk'), mqttCall: record('mqtt'), callAdapter: async () => { throw new Error('use lib/drivers'); } });

let server, base;
before(async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/devices', require('../routes/devices'));
  app.use('/api/doors', require('../routes/doorcontrol'));
  app.use('/api/doors', require('../routes/doors'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => new Promise(r => server.close(r)));

beforeEach(() => {
  adapterCalls.length = 0;
  adapterReply = () => ({ status: 200, body: { ok: true } });
  devices.clear(); doors.clear(); schedules.clear();
  devices.set(1, { id: 1, name: 'Gate', ip: '10.0.0.5', type: 'C3-200' });
  devices.set(2, { id: 2, name: 'Pool relay', ip: 'mqtt://x', type: 'MQTT' });
  devices.set(3, { id: 3, name: 'Reader', ip: '10.0.0.9', type: 'OSDP' });
  doors.set(10, { id: 10, name: 'Front gate', door_number: 2, device_id: 1 });
  doors.set(20, { id: 20, name: 'Pool', door_number: 1, device_id: 2 });
  doors.set(30, { id: 30, name: 'Loose door', door_number: 1, device_id: null });
  schedules.set(5, { id: 5, days: { Mon: { enabled: true, start: '08:00', end: '17:00' } } });
});

async function call(method, p, body) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('unlock a ZKTeco door: board target and port number', async () => {
  const r = await call('POST', '/doors/10/unlock', { seconds: 8 });
  assert.equal(r.status, 200);
  // 23 s: outlasts the adapter's hold while the board reconnects (ZK_OPEN_WAIT_MS, 20 s)
  assert.deepEqual(adapterCalls, [{ adapter: 'zk', path: '/unlock', method: 'POST', timeoutMs: 23000,
    body: { controllerSn: 'Gate', controllerIp: '10.0.0.5', doorNumber: 2, seconds: 8 } }]);
});

test('unlock an MQTT door: by door name, through the MQTT adapter', async () => {
  const r = await call('POST', '/doors/20/unlock', {});
  assert.equal(r.status, 200);
  assert.deepEqual(adapterCalls.map(c => [c.adapter, c.path, c.body]), [['mqtt', '/unlock', { doorName: 'Pool', seconds: 5 }]]);
});

test('unlock a door with no controller: refused, nothing sent', async () => {
  const r = await call('POST', '/doors/30/unlock', {});
  assert.equal(r.status, 422);
  assert.equal(adapterCalls.length, 0);
});

test('an adapter error is passed through', async () => {
  adapterReply = () => ({ status: 503, body: { error: 'Controller Gate not connected' } });
  const r = await call('POST', '/doors/10/unlock', {});
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'Controller Gate not connected');
});

test('intraday keep-open writes the time zone first, then the door mode', async () => {
  const r = await call('POST', '/doors/10/mode', { open: true, tz: 5 });
  assert.equal(r.status, 200);
  assert.deepEqual(adapterCalls.map(c => c.path), ['/timezone', '/door-options']);
  assert.equal(adapterCalls[0].body.timezoneId, 5);
  assert.deepEqual(adapterCalls[1].body, { controllerSn: 'Gate', controllerIp: '10.0.0.5', doorNumber: 2, options: { Door2Drivertime: 5, Door2VerifyType: 4, Door2InTimeAPB: 0, Door2KeepOpenTimeZone: 5 } });
});

test('securing or opening a door keeps its other settings', async () => {
  Object.assign(doors.get(10), { unlock_seconds: 20, keep_open: 1, keep_open_tz: 5, apb_timeout: 30, first_card_open: 1 });
  await call('POST', '/doors/10/mode', { open: false });
  await call('POST', '/doors/10/mode', { open: true });
  const rest = { Door2Drivertime: 20, Door2VerifyType: 4, Door2InTimeAPB: 30, Door2FirstCardOpenDoor: 1 };
  assert.deepEqual(adapterCalls.map(c => c.body.options), [{ ...rest, Door2KeepOpenTimeZone: 0 }, { ...rest, Door2KeepOpenTimeZone: 1 }]);
});

test('unlock uses the door\'s own time unless one is given', async () => {
  doors.get(10).unlock_seconds = 20;
  doors.get(20).unlock_seconds = 8;
  await call('POST', '/doors/10/unlock', {});
  await call('POST', '/doors/10/unlock', { seconds: 3 });
  await call('POST', '/doors/20/unlock', {});
  assert.deepEqual(adapterCalls.map(c => c.body.seconds), [20, 3, 8]);
});

test('editing a door sends every setting and reports whether the board took them', async () => {
  Object.assign(doors.get(10), { unlock_seconds: 20, keep_open: 1, keep_open_tz: null });
  const ok = await call('PUT', '/doors/10', { name: 'Front gate', device_id: 1, door_number: 2, unlock_seconds: 20 });
  assert.deepEqual(ok.body, { ok: true, board: { ok: true } });
  assert.deepEqual(adapterCalls[0].body.options, { Door2Drivertime: 20, Door2VerifyType: 4, Door2InTimeAPB: 0,
    Door2KeepOpenTimeZone: 1, Door2FirstCardOpenDoor: 0, Door2MultiCardOpenDoor: 0 });
  adapterReply = () => ({ status: 503, body: { error: 'Controller Gate not connected' } });
  const off = await call('PUT', '/doors/10', { name: 'Front gate', device_id: 1, door_number: 2, unlock_seconds: 20 });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.board, { ok: false, error: 'Controller Gate not connected' });
  const mqtt = await call('PUT', '/doors/20', { name: 'Pool', device_id: 2, door_number: 1, unlock_seconds: 8 });
  assert.equal(mqtt.body.board, null);
});

test('a bad unlock time is refused and nothing is sent', async () => {
  for (const unlock_seconds of [0, 255, -1, 2.5, 'abc', true]) {
    assert.equal((await call('PUT', '/doors/10', { name: 'x', device_id: 1, door_number: 2, unlock_seconds })).status, 400, String(unlock_seconds));
    assert.equal((await call('POST', '/doors', { name: 'x', device_id: 1, unlock_seconds })).status, 400, String(unlock_seconds));
  }
  assert.equal(adapterCalls.length, 0);
});

test('keep-open on an MQTT door is refused without calling an adapter', async () => {
  const r = await call('POST', '/doors/20/mode', { open: true });
  assert.equal(r.status, 422);
  assert.equal(adapterCalls.length, 0);
});

test('read door mode: ZKTeco is asked, MQTT is not', async () => {
  adapterReply = () => ({ status: 200, body: { keep_open: true, tz: 1 } });
  const zk = await call('GET', '/doors/10/mode');
  assert.deepEqual(zk.body, { door: 'Front gate', keep_open: true, tz: 1 });
  assert.equal(adapterCalls[0].path, '/door-mode?controllerSn=Gate&controllerIp=10.0.0.5&doorNumber=2');
  const mq = await call('GET', '/doors/20/mode');
  assert.deepEqual(mq.body, { door: 'Pool', keep_open: null, tz: null });
  assert.equal(adapterCalls.length, 1);
});

test('device types list', async () => {
  const r = await call('GET', '/devices/types');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map(t => t.type), ['C3-400', 'C3-200', 'C3-100', 'MQTT', 'OSDP']);
});

test('clear a C3-200 board: wipe with the long timeout', async () => {
  adapterReply = () => ({ status: 200, body: { cleared: 4, rulesCleared: 9 } });
  const r = await call('POST', '/devices/1/clear', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, cleared: 4, rulesCleared: 9 });
  assert.equal(adapterCalls[0].path, '/clear');
  assert.equal(adapterCalls[0].timeoutMs, 10 * 60 * 1000);
});

test('board-only actions are refused for MQTT and OSDP devices', async () => {
  for (const id of [2, 3]) {
    for (const [m, p] of [['POST', 'clear'], ['GET', 'check'], ['POST', 'replace'], ['POST', 'sync/check'], ['GET', 'sync/plan']]) {
      const r = await call(m, `/devices/${id}/${p}`, m === 'GET' ? undefined : {});
      assert.equal(r.status, 400, `${m} ${p} on device ${id}`);
    }
  }
  assert.equal(adapterCalls.length, 0);
  assert.equal((await call('POST', '/devices/99/clear', {})).status, 404);
});

test('a new device must be a supported model', async () => {
  assert.equal((await call('POST', '/devices', { name: 'X', ip: '1.2.3.4', type: 'OSDP' })).status, 400);
  assert.equal((await call('POST', '/devices', { name: 'X', ip: '1.2.3.4', type: 'C3-999' })).status, 400);
});

test('editing a board keeps its real status; an MQTT device takes the one given', async () => {
  devices.get(1).status = 'online'; devices.get(2).status = 'online';
  executed.length = 0;
  await call('PUT', '/devices/1', { name: 'Gate', ip: '10.0.0.5', type: 'C3-200', door_count: 2, status: 'offline' });
  await call('PUT', '/devices/2', { name: 'Pool relay', ip: 'mqtt://x', type: 'MQTT', door_count: 1, status: 'offline' });
  assert.deepEqual(executed.filter(e => e[0].startsWith('UPDATE devices SET name')).map(e => e[1][4]), ['online', 'offline']);
});
