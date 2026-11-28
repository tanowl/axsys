'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { cleanImportEvent, importSql, importParams, MAX_BATCH } = require('../lib/eventImport');

const good = { event_type: 'Access Granted', door_name: 'Gate Board Door 1', card_number: '2715796',
  ts: '2026-11-16 21:50:24', source_key: 'DGD0000000000000001:863819424:2715796:1:0', is_alarm: 0, is_unknown: 0 };

test('accepts a well-formed board event', () => {
  const c = cleanImportEvent(good);
  assert.equal(c.ts, '2026-11-16 21:50:24');
  assert.equal(c.source_key, good.source_key);
  assert.equal(c.is_alarm, 0);
});

test('rejects rows without a key, with a bad timestamp or no type', () => {
  assert.equal(cleanImportEvent({ ...good, source_key: '' }), null);
  assert.equal(cleanImportEvent({ ...good, source_key: 'x'.repeat(97) }), null);
  assert.equal(cleanImportEvent({ ...good, ts: '2026-11-16T21:50:24Z' }), null);
  assert.equal(cleanImportEvent({ ...good, ts: undefined }), null);
  assert.equal(cleanImportEvent({ ...good, event_type: '' }), null);
  assert.equal(cleanImportEvent(null), null);
});

test('SQL placeholders match the parameter list', () => {
  const sql = importSql();
  assert.equal((sql.match(/\?/g) || []).length, importParams(cleanImportEvent(good)).length);
  assert.match(sql, /INSERT IGNORE/);
  assert.match(sql, /imported = 0/);   // only keyless live rows suppress an import
});

test('batch limit is bounded', () => assert.ok(MAX_BATCH >= 500 && MAX_BATCH <= 5000));
