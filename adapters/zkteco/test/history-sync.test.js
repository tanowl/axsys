'use strict';
// End-to-end check of the stored-history import against a mock AXSYS API:
// real board records (captured from a live board) → events → POST /events/import.
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_PORT = '0';
process.env.BIND_HOST = '127.0.0.1';
process.env.CONTROLLERS = '';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const posted = [];
let failImport = false;
const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/auth/login')) return res.end(JSON.stringify({ token: 't' }));
    if (req.url.endsWith('/doors')) {
      return res.end(JSON.stringify([{ id: 7, name: 'Garage Gate', door_number: 1, device_ip: '10.9.9.5' }]));
    }
    if (req.url.includes('/persons/by-pin/')) {
      return res.end(JSON.stringify(req.url.endsWith('/307') ? { id: 3, first_name: 'Ann', last_name: 'Lee', uid: 'U3' } : null));
    }
    if (req.url.endsWith('/events/import')) {
      if (failImport) { res.statusCode = 500; return res.end('{}'); }
      const events = JSON.parse(body).events;
      posted.push(...events);
      return res.end(JSON.stringify({ inserted: events.length, duplicates: 0, rejected: 0 }));
    }
    res.statusCode = 404; res.end('{}');
  });
});

let mod, C3Controller, records;
before(async () => {
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  process.env.AXSYS_API_URL = `http://127.0.0.1:${api.address().port}/api`;
  ({ C3Controller } = require('../c3'));
  mod = require('../index.js');
  const { parseHistoryRecords } = require('../c3');
  const fr = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures', 'newrecord-b-inline.hex'), 'utf8').trim(), 'hex');
  records = parseHistoryRecords(fr.subarray(5 + 4, 5 + fr.readUInt16LE(3))).records;
});
after(() => { try { mod.adapterServer.close(); } catch (_) {} api.close(); });

function board(overrides = {}) {
  const c = new C3Controller({ name: 'Gate Board', ip: '10.9.9.5', serial: 'DGD0000000000000001' });
  c.connected = true;
  c.pullHistory = async ({ newOnly, commit } = {}) => {
    if (newOnly && commit) await commit(records);
    return { records, skipped: 0, total: 1 };
  };
  return Object.assign(c, overrides);
}

test('importHistory converts real board records into API events with keys and board time', async () => {
  posted.length = 0;
  const stats = await mod.importHistory(board(), records);
  assert.equal(stats.rows, 251);
  assert.equal(stats.inserted, 251);
  const first = posted[0];
  assert.equal(first.ts, '2026-11-16 21:50:24');
  assert.equal(first.event_type, 'Access Granted');
  assert.equal(first.card_number, '2715796');
  assert.equal(first.door_id, 7);
  assert.equal(first.door_name, 'Garage Gate');
  assert.equal(first.person_id, 3);            // PIN 307 resolves to Ann Lee
  assert.equal(first.source_key, 'DGD0000000000000001:863819424:2715796:1:0');
  // every row carries a unique key (identical same-second rows get #n)
  assert.equal(new Set(posted.map(e => e.source_key)).size, 251);
});

test('importHistory honours the since cutoff', async () => {
  posted.length = 0;
  const stats = await mod.importHistory(board(), records, { since: '2026-11-17 00:00:00' });
  assert.ok(stats.rows > 0 && stats.rows < 251);
  assert.ok(posted.every(e => e.ts >= '2026-11-17 00:00:00'));
});

test('a live swipe and the same record from the stored log share one source_key', () => {
  const c = board({ variant: 'A' }); // variant A frames carry no session token
  const live = [];
  c.on('event', e => live.push(e));
  // the live 16-byte record layout for the first stored row
  const rec = Buffer.alloc(16);
  rec.writeUInt32LE(2715796, 0); rec.writeUInt32LE(307, 4);
  rec[8] = 4; rec[9] = 1; rec[10] = 0; rec[11] = 0; rec.writeUInt32LE(863819424, 12);
  c._parseRtRecords(Buffer.concat([rec]));
  assert.equal(live.length, 1);
  assert.equal(live[0].sourceKey, c.historyEvent(records[0]).sourceKey);
});

test('nightly sync stores rows before the board marker is advanced; a failed store leaves it', async () => {
  const order = [];
  const c = board();
  c.pullHistory = async ({ newOnly, commit }) => {
    assert.equal(newOnly, true);
    try { await commit(records); order.push('stored'); } catch (e) { order.push('rollback'); throw e; }
    order.push('marker-advanced');
    return { records, skipped: 0, total: 1 };
  };
  posted.length = 0;
  let res = await mod.syncHistory(c, 'new', 1);
  assert.deepEqual(order, ['stored', 'marker-advanced']);
  assert.equal(res.inserted, 251);

  order.length = 0; failImport = true;
  res = await mod.syncHistory(c, 'new', 1);
  failImport = false;
  assert.deepEqual(order, ['rollback']);
  assert.equal(res.failed, true);
});

test('read-only mode (the default) blocks board writes but not door open', async () => {
  await new Promise(r => mod.adapterServer.listen(0, '127.0.0.1', r));
  const port = mod.adapterServer.address().port;
  const post = (p, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } },
      res => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    r.on('error', reject); r.end(JSON.stringify(body));
  });
  for (const p of ['/user', '/user/delete', '/timezone', '/clear', '/door-mode', '/door-options', '/board-options']) {
    const res = await post(p, { controllerIp: '10.9.9.5', pin: 1 });
    assert.equal(res.status, 423, p);
    assert.match(res.body, /read-only/);
  }
  // door open is not blocked (unconfigured controller → 404, not 423)
  assert.equal((await post('/unlock', { controllerIp: '10.9.9.5', doorNumber: 1 })).status, 404);
  await new Promise(r => mod.adapterServer.close(r));
});

test('planControllers: boards follow the AXSYS devices list', () => {
  const env = [{ name: 'Pool', ip: '10.0.0.1', port: 4370, serial: 'S1' }];
  const running = new Map([['Pool', { cfg: { name: 'Pool', ip: '10.0.0.1', port: 4370, serial: 'S1', password: '' }, source: 'env' }]]);
  const dev = (o) => ({ type: 'C3-400', ...o });
  // nothing changed -> nothing to do
  let p = mod.planControllers(env, [dev({ name: 'Pool', ip: '10.0.0.1', serial_number: 'S1' })], running);
  assert.deepEqual([p.start.length, p.restart.length, p.stop.length], [0, 0, 0]);
  // a new board added in the UI is started (port defaults, site password applies)
  p = mod.planControllers(env, [dev({ name: 'Pool', ip: '10.0.0.1', serial_number: 'S1' }), dev({ name: 'New', ip: '10.0.0.9', serial_number: 'S9' })], running, 'pw');
  assert.equal(p.start.length, 1);
  assert.deepEqual(p.start[0].cfg, { name: 'New', port: 4370, ip: '10.0.0.9', serial: 'S9', password: 'pw' });
  // replacing a board (new serial / ip) restarts it, and a device record overrides the .env entry
  p = mod.planControllers(env, [dev({ name: 'Pool', ip: '10.0.0.7', serial_number: 'S2' })], running);
  assert.equal(p.restart.length, 1);
  assert.equal(p.restart[0].cfg.ip, '10.0.0.7'); assert.equal(p.restart[0].cfg.serial, 'S2');
  // MQTT devices are ignored; a UI-added board that disappears is stopped; .env boards are never stopped
  running.set('New', { cfg: { name: 'New', ip: '10.0.0.9', port: 4370, serial: 'S9', password: '' }, source: 'db' });
  p = mod.planControllers(env, [dev({ name: 'Door', ip: 'mqtt://x', type: 'MQTT' })], running);
  assert.deepEqual(p.stop, ['New']);
  assert.equal(p.start.length, 0);
});

test('planControllers: env-only mode never runs boards from the devices table', () => {
  const env = [{ name: 'Test', ip: '10.0.0.201', port: 4370, serial: 'T1' }];
  const running = new Map([['Test', { cfg: { name: 'Test', ip: '10.0.0.201', port: 4370, serial: 'T1', password: 'pw' }, source: 'env' }]]);
  const dev = (o) => ({ type: 'C3-400', ...o });
  // restored production boards, including one that reuses the .env board's name with a live IP
  const devices = [dev({ name: 'Live 1', ip: '10.0.0.191', serial_number: 'L1' }), dev({ name: 'Test', ip: '10.0.0.195', serial_number: 'L5' })];
  const p = mod.planControllers(env, devices, running, 'pw', true);
  const targets = [...p.start, ...p.restart].map(w => `${w.cfg.name}@${w.cfg.ip}`);
  assert.ok(targets.every(t => t === 'Test@10.0.0.201'), `unexpected boards: ${targets}`);
  assert.equal(p.start.length, 0);
  assert.deepEqual(p.stop, []);
  // nothing running yet: only the .env board is planned
  const fresh = mod.planControllers(env, devices, new Map(), 'pw', true);
  assert.deepEqual(fresh.start.map(w => `${w.cfg.name}@${w.cfg.ip}`), ['Test@10.0.0.201']);
  // the same input in normal mode would have started / re-addressed boards
  const n = mod.planControllers(env, devices, running, 'pw');
  assert.ok(n.start.length + n.restart.length > 0);
  // default (ADAPTER_BOARDS unset in tests) keeps following the devices table
  assert.equal(mod.BOARDS_ENV_ONLY, false);
});
