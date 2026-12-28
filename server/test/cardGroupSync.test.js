'use strict';
// Personnel changes that must reach the boards straight away: a card's groups, and deleting a person.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');

const syncs = [];
const card = { number: '1001', status: 'active', issued_date: null, expiry_date: null, pin_password: null, pin: 5, schedule_override_id: null };
let current, people = [];
function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
const query = async sql => (/FROM card_groups/.test(sql) ? [{ group_id: 1 }, { group_id: 2 }] : /FROM tokens WHERE id=/.test(sql) ? [current]
  : /FROM persons WHERE id = \?/.test(sql) ? people : []);
stub('db', { query, execute: query, transaction: async fn => fn({ query }), pool: {} });
stub('middleware/auth', { requireAuth: (_q, _s, n) => n(), requireAdmin: (_q, _s, n) => n() });
stub('middleware/audit', { audit: async () => {} });
stub('lib/syncApply', { requestSync: r => syncs.push(r) });

let server, root, base;
before(async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/p', require('../routes/persons'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  root = `http://127.0.0.1:${server.address().port}/p`; base = `${root}/1/tokens/9`;
});
after(() => new Promise(r => server.close(r)));
beforeEach(() => { syncs.length = 0; current = { ...card }; });
const save = async body => {
  const r = await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'card', ...card, ...body }) });
  assert.equal(r.status, 200); await r.json();
  await new Promise(done => setImmediate(done));
};

test('adding, removing or swapping a group updates the boards', async () => {
  for (const group_ids of [[1, 2, 3], [1], [], [1, 3]]) {
    syncs.length = 0; await save({ group_ids });
    assert.equal(syncs.length, 1, `groups ${group_ids}`);
  }
});
test('the same groups in another order, or none sent, does not', async () => {
  await save({ group_ids: [2, 1] }); await save({ label: 'Fob' });
  assert.equal(syncs.length, 0);
});
test('deleting a person updates the boards; an unknown person does not', async () => {
  const del = async () => { const r = await fetch(`${root}/1`, { method: 'DELETE' }); await r.json(); await new Promise(done => setImmediate(done)); return r.status; };
  people = [];
  assert.deepEqual([await del(), syncs.length], [404, 0]);
  people = [{ first_name: 'Jo', last_name: 'Smith', uid: 'U-1' }];
  assert.deepEqual([await del(), syncs], [200, ['person deleted']]);
});
