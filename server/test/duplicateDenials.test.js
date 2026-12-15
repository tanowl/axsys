'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { matchSql, purgeSql, removeForEvent, purge, WINDOW_S, RECENT_DAYS } = require('../lib/duplicateDenials');

test('matchSql anchors on the stored event only (keeps the primary key usable)', () => {
  assert.match(matchSql('Access Granted'), /AND g\.id = \?$/);
  assert.match(matchSql('Access Denied'), /AND d\.id = \?$/);
  assert.doesNotMatch(matchSql('Access Denied'), / OR /);
});

test('pair rule: denial vs grant, same card, another door, within the window', () => {
  const s = matchSql('Access Denied');
  assert.match(s, /d\.event_type = 'Access Denied'/);
  assert.match(s, /g\.event_type = 'Access Granted'/);
  assert.match(s, /g\.card_number = d\.card_number/);
  assert.match(s, /g\.door_id <> d\.door_id/);
  assert.match(s, new RegExp(`INTERVAL ${WINDOW_S} SECOND`));
  assert.doesNotMatch(s, /shared_receiver|JOIN doors/, 'no per-door setting');
});

test('purgeSql: recent window by default, whole log for the one-off', () => {
  assert.match(purgeSql(false), /^DELETE d FROM events d/);
  assert.match(purgeSql(false), new RegExp(`INTERVAL ${RECENT_DAYS} DAY$`));
  assert.doesNotMatch(purgeSql(true), /DAY$/);
});

test('purge: first run cleans the whole log and records it; later runs sweep recent only', async () => {
  const done = new Set(), sqls = [];
  const query = async (sql, p) => (done.has(p[0]) ? [{ 1: 1 }] : []);
  const execute = async (sql, p) => {
    sqls.push(sql);
    if (/INSERT IGNORE INTO app_settings/.test(sql)) done.add(p[0]);
    return { affectedRows: 3 };
  };
  assert.deepEqual(await purge(execute, query), { removed: 3, full: true });
  assert.doesNotMatch(sqls[0], /DAY$/);
  sqls.length = 0;
  assert.deepEqual(await purge(execute, query), { removed: 3, full: false });
  assert.match(sqls[0], /DAY$/);
  assert.equal(sqls.length, 1);
});

test('removeForEvent: other event types do nothing', async () => {
  let calls = 0;
  const fn = async () => { calls++; return []; };
  assert.deepEqual(await removeForEvent(fn, fn, 5, 'Door Opened (button/remote)'), []);
  assert.deepEqual(await removeForEvent(fn, fn, 0, 'Access Denied'), []);
  assert.equal(calls, 0);
});

test('removeForEvent: deletes what the match finds and returns the ids', async () => {
  const seen = [];
  const query = async (sql, p) => { seen.push(['q', p]); return [{ id: 7 }, { id: 9 }]; };
  const execute = async (sql, p) => { seen.push(['x', sql, p]); return { affectedRows: p.length }; };
  assert.deepEqual(await removeForEvent(execute, query, 9, 'Access Granted'), [7, 9]);
  assert.deepEqual(seen[0], ['q', [9]]);
  assert.match(seen[1][1], /DELETE FROM events WHERE id IN \(\?,\?\)/);
  assert.deepEqual(seen[1][2], [7, 9]);
});
