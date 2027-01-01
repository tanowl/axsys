'use strict';
// Access group members: counts, bulk add / remove, safe delete, and access remembered over
// Clear personnel. Runs the real SQL on an in-memory SQLite database (the few MariaDB-only
// words are translated below), so no MariaDB or board is needed.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

let db, failOn = null, inTx = false;
const audits = [], syncs = [];

function run(sql, params = []) {
  if (failOn && failOn(sql, params)) throw new Error('test failure');
  const s = sql.replace(/INSERT IGNORE/g, 'INSERT OR IGNORE').replace(/ FOR UPDATE| LOCK IN SHARE MODE/g, '').replace(/AS UNSIGNED/g, 'AS INTEGER');
  const st = db.prepare(s);
  if (/^\s*SELECT/i.test(s)) return st.all(...params).map(r => ({ ...r }));
  const r = st.run(...params);
  return { affectedRows: Number(r.changes), insertId: Number(r.lastInsertRowid) };
}
const query = async (sql, params) => run(sql, params);
async function transaction(fn) {
  db.exec('BEGIN'); inTx = true;
  try { const out = await fn({ query }); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { inTx = false; }
}

function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('db', { query, execute: query, transaction, pool: {} });
stub('middleware/auth', { requireAuth: (_q, _s, n) => n(), requireAdmin: (_q, _s, n) => n() });
stub('middleware/audit', { audit: async (_req, action, detail) => { audits.push([action, detail]); } });
stub('lib/syncApply', { requestSync: reason => { assert.ok(!inTx, 'sync is asked for after the commit'); syncs.push(reason); }, maxAuto: () => 25 });
const { restoreAccess, buildSnapshots } = require('../lib/personAccess');
const { MEMBERSHIP } = require('../lib/cardGroups');

let server, base;
before(async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/groups', require('../routes/groups'));
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/groups`;
});
after(() => new Promise(r => server.close(r)));

const POOL = 1, GARAGE = 2, EMPTY = 3;
beforeEach(() => {
  audits.length = 0; syncs.length = 0; failOn = null;
  db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schedules (id INTEGER PRIMARY KEY, name TEXT, color TEXT);
    CREATE TABLE devices (id INTEGER PRIMARY KEY, name TEXT, type TEXT, sync_apply INTEGER);
    INSERT INTO devices VALUES (1,'Pool board','C3-200',1),(2,'Store board','C3-400',0),(3,'Relay','MQTT',0);
    CREATE TABLE doors (id INTEGER PRIMARY KEY, name TEXT, device_id INTEGER);
    CREATE TABLE access_groups (id INTEGER PRIMARY KEY, name TEXT, description TEXT, schedule_id INTEGER, color TEXT);
    CREATE TABLE access_group_doors (group_id INTEGER REFERENCES access_groups(id) ON DELETE CASCADE, door_id INTEGER);
    CREATE TABLE persons (id INTEGER PRIMARY KEY, uid TEXT, first_name TEXT, last_name TEXT);
    CREATE TABLE tokens (id INTEGER PRIMARY KEY, person_id INTEGER, number TEXT, status TEXT, group_id INTEGER REFERENCES access_groups(id) ON DELETE SET NULL);
    CREATE TABLE card_groups (token_id INTEGER, group_id INTEGER REFERENCES access_groups(id) ON DELETE CASCADE, PRIMARY KEY (token_id, group_id));
    CREATE TABLE access_rules (person_id INTEGER, door_id INTEGER, schedule_id INTEGER, access_level TEXT);
    CREATE TABLE person_access_snapshot (uid TEXT PRIMARY KEY, groups_json TEXT, rules_json TEXT);
    INSERT INTO doors VALUES (1,'Pool gate',1),(2,'Pool store',2),(3,'Garage',3);
    INSERT INTO access_groups (id, name) VALUES (1,'Swimming Pool'),(2,'Garage'),(3,'Empty');
    INSERT INTO access_group_doors VALUES (1,1),(1,2),(2,3);
    INSERT INTO persons VALUES (1,'U-1','Jo','Smith'),(2,'U-2','Al','Brown'),(3,'U-3','Cy','Green'),(4,'U-4','Di','White');
    -- Jo: two active cards and a lost one. Al: one active. Cy: only an inactive card. Di: no cards.
    INSERT INTO tokens VALUES (11,1,'1001','active',2),(12,1,'1002','active',NULL),(13,1,'1003','lost',1),(21,2,'2001','active',1),(31,3,'3001','inactive',1);
    INSERT INTO card_groups VALUES (11,2),(13,1),(21,1),(31,1);
  `);
});

async function call(method, p, body) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const groupsOf = token => run('SELECT group_id FROM card_groups WHERE token_id = ? ORDER BY group_id', [token]).map(r => r.group_id);
const mirror = token => run('SELECT group_id FROM tokens WHERE id = ?', [token])[0].group_id;

test('the count is people with an active card in the group, whatever the number of doors', async () => {
  await call('POST', `/${POOL}/persons`, { person_ids: [1] });
  const { body } = await call('GET', '/');
  const by = Object.fromEntries(body.map(g => [g.name, [g.person_count, g.card_count, g.door_count]]));
  // Pool: Jo (2 cards) and Al (1); Cy's inactive card and Jo's lost one don't count.
  assert.deepEqual(by, { 'Swimming Pool': [2, 3, 2], Garage: [1, 1, 1], Empty: [0, 0, 0] });
});

test('members list: everyone holding the group, with active and other cards apart', async () => {
  const { body } = await call('GET', `/${POOL}/persons`);
  assert.deepEqual(body.map(m => [m.uid, m.cards, m.active_cards, m.person_active_cards]), [['U-2', 1, 1, 1], ['U-3', 1, 0, 0], ['U-1', 1, 0, 2]]);
  assert.equal((await call('GET', '/99/persons')).status, 404);
});

test('bulk add: every active card, one sync, everyone accounted for', async () => {
  const { status, body } = await call('POST', `/${POOL}/persons`, { person_ids: [1, 2, 3, 4, 99, 1] });
  assert.equal(status, 200);
  assert.deepEqual(body.added, [{ id: 1, uid: 'U-1', name: 'Jo Smith', cards: 2 }]);
  assert.deepEqual(body.already.map(p => p.uid), ['U-2']);
  assert.deepEqual(body.no_active_card.map(p => p.name), ['Cy Green', 'Di White']);
  assert.deepEqual(body.not_found, [99]);
  assert.deepEqual([groupsOf(11), groupsOf(12), groupsOf(13)], [[1, 2], [1], [1]]);
  assert.equal(mirror(11), GARAGE);   // unchanged: the card already had a group
  assert.equal(mirror(12), POOL);
  assert.equal(syncs.length, 1);
  assert.deepEqual(audits, [['Added group member', 'Added Jo Smith to Swimming Pool (U-1, 2 cards)']]);
});

test('adding many people still asks for one sync', async () => {
  for (let i = 100; i < 200; i++) {
    run('INSERT INTO persons VALUES (?,?,?,?)', [i, `X-${i}`, 'P', String(i)]);
    for (let c = 0; c < 3; c++) run("INSERT INTO tokens VALUES (?,?,?,'active',NULL)", [i * 10 + c, i, `9${i}${c}`]);
  }
  const { body } = await call('POST', `/${POOL}/persons`, { person_ids: Array.from({ length: 100 }, (_, i) => i + 100) });
  assert.equal(body.added.length, 100);
  assert.equal(audits.length, 100);
  assert.deepEqual(body.boards, { cards_changed: 300, limit: 25, needs_approval: ['Pool board'], sync_off: ['Store board'] });
  assert.equal(syncs.length, 1);
});

test('nothing to add: no sync and no audit', async () => {
  const { body } = await call('POST', `/${POOL}/persons`, { person_ids: [2, 3] });
  assert.deepEqual([syncs.length, audits.length], [0, 0]);
  assert.deepEqual([body.boards.needs_approval, body.boards.sync_off], [[], []]);
});

test('a failure part-way changes nothing', async () => {
  failOn = (sql, p) => /INSERT IGNORE INTO card_groups/.test(sql) && p[0] === 12;
  assert.equal((await call('POST', `/${POOL}/persons`, { person_ids: [1] })).status, 500);
  assert.deepEqual([groupsOf(11), groupsOf(12)], [[2], []]);
  assert.deepEqual([syncs.length, audits.length], [0, 0]);
});

test('a change cancelled by the database is tried again', async () => {
  let n = 0;
  const once = Object.assign(new Error('Deadlock'), { errno: 1213 });
  failOn = sql => { if (/INSERT IGNORE INTO card_groups/.test(sql) && n++ === 0) throw once; return false; };
  assert.equal((await call('POST', `/${POOL}/persons`, { person_ids: [1] })).status, 200);
  assert.deepEqual([groupsOf(11), groupsOf(12), syncs.length, audits.length], [[1, 2], [1], 1, 1]);
});

test('bad requests are refused', async () => {
  for (const b of [{}, { person_ids: [] }, { person_ids: ['x'] }, { person_id: 1 }]) {
    assert.equal((await call('POST', `/${POOL}/persons`, b)).status, 400);
  }
  assert.equal((await call('POST', '/99/persons', { person_ids: [1] })).status, 404);
});

test('remove: off every card including inactive ones, other groups kept, mirror in step', async () => {
  await call('POST', `/${POOL}/persons`, { person_ids: [1] });
  syncs.length = 0; audits.length = 0;
  const { body } = await call('DELETE', `/${POOL}/persons/1`);
  assert.equal(body.cards, 3);
  assert.deepEqual([body.boards.needs_approval, body.boards.sync_off], [[], ['Store board']]);   // 3 cards: under the limit
  assert.deepEqual([groupsOf(11), groupsOf(12), groupsOf(13)], [[2], [], []]);
  assert.deepEqual([mirror(11), mirror(12), mirror(13)], [GARAGE, null, null]);
  assert.equal(syncs.length, 1);
  assert.deepEqual(audits, [['Removed group member', 'Removed Jo Smith from Swimming Pool (U-1, 3 cards)']]);
});

test('removing the mirrored group moves the mirror to one the card still has', async () => {
  await call('POST', `/${POOL}/persons`, { person_ids: [1] });
  await call('DELETE', `/${GARAGE}/persons/1`);
  assert.deepEqual([groupsOf(11), mirror(11)], [[POOL], POOL]);
});

test('delete is refused while any card is in the group, then allowed', async () => {
  const no = await call('DELETE', `/${POOL}`);
  assert.equal(no.status, 409);
  assert.deepEqual([no.body.people, no.body.cards], [3, 3]);
  assert.match(no.body.error, /Swimming Pool can't be deleted: 3 people \(3 cards/);
  assert.equal(syncs.length, 0);
  // Only an inactive card left: the count shows 0, but it is still refused.
  await call('DELETE', `/${POOL}/persons/1`); await call('DELETE', `/${POOL}/persons/2`);
  assert.equal((await call('DELETE', `/${POOL}`)).status, 409);
  await call('DELETE', `/${POOL}/persons/3`);
  assert.equal((await call('DELETE', `/${POOL}`)).status, 200);
  assert.equal((await call('DELETE', `/${POOL}`)).status, 404);
});

test('a card with only the mirrored group_id counts as a member and can be removed', async () => {
  run('DELETE FROM card_groups WHERE token_id = 21');   // boards still grant tokens.group_id
  assert.equal((await call('DELETE', `/${POOL}`)).body.people, 3);
  await call('DELETE', `/${POOL}/persons/2`);
  assert.equal(mirror(21), null);
});

test('after Clear personnel, groups return only to the same card number', async () => {
  const groups = run(`SELECT t.person_id, t.number AS card, m.group_id FROM ${MEMBERSHIP} m JOIN tokens t ON t.id = m.token_id ORDER BY t.id, m.group_id`);
  const snap = buildSnapshots(run('SELECT id, uid FROM persons'), groups, []).find(s => s.uid === 'U-1');
  run('INSERT INTO person_access_snapshot VALUES (?,?,?)', [snap.uid, JSON.stringify(snap.groups), '[]']);
  run('DELETE FROM card_groups WHERE token_id IN (11,12,13)'); run('DELETE FROM tokens WHERE person_id = 1');
  run("INSERT INTO tokens VALUES (51,1,'1001','active',NULL),(52,1,'7777','active',NULL),(53,1,'1003','active',3)");
  assert.deepEqual(await restoreAccess({ query }, 1, 'U-1'), { groups: 1, rules: 0 });
  assert.deepEqual([groupsOf(51), groupsOf(52)], [[GARAGE], []]);   // the new number gets nothing
  assert.deepEqual([groupsOf(53), mirror(53)], [[], EMPTY]);        // already had a group: left alone
  assert.equal(run('SELECT COUNT(*) AS n FROM person_access_snapshot')[0].n, 0);
});
