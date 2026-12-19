'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const bt = require('../lib/boardTypes');

test('board types match the devices.type ENUM in schema.sql', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  const table = sql.match(/CREATE TABLE[^(]*devices\s*\(([\s\S]*?)\n\)/i);
  assert.ok(table, 'devices table found in schema.sql');
  const m = table[1].match(/\btype\s+ENUM\(([^)]*)\)/i);
  assert.ok(m, 'type ENUM found');
  const enumTypes = m[1].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
  assert.deepEqual([...enumTypes].sort(), [...bt.ALL_TYPES].sort());
});

test('every C3 model is a ZKTeco board, MQTT and OSDP are not', () => {
  for (const t of ['C3-400', 'C3-200', 'C3-100']) assert.ok(bt.isZk(t), t);
  assert.ok(!bt.isZk('MQTT'));
  assert.ok(!bt.isZk('OSDP'));
  assert.ok(!bt.isZk('nonsense'));
  assert.deepEqual(bt.ZK_TYPES, ['C3-400', 'C3-200', 'C3-100']);
});

test('types are matched case-insensitively and trimmed', () => {
  assert.equal(bt.normType(' c3-200 '), 'C3-200');
  assert.equal(bt.normType('mqtt'), 'MQTT');
  assert.equal(bt.normType(''), null);
  assert.equal(bt.normType(null), null);
});

test('features', () => {
  assert.ok(bt.supports('C3-100', 'cards'));
  assert.ok(bt.supports('MQTT', 'unlock'));
  assert.ok(!bt.supports('MQTT', 'keepOpen'));
  assert.ok(!bt.supports('OSDP', 'unlock'));
  assert.deepEqual(bt.typesWith('cards'), bt.ZK_TYPES);
  assert.equal(bt.boardType('C3-200').doors, 2);
});

test('only supported types are offered', () => {
  const list = bt.publicList();
  assert.equal(list.length, bt.ALL_TYPES.length);
  assert.equal(list.find(t => t.type === 'OSDP').supported, false);
  assert.ok(list.filter(t => t.supported).every(t => t.family));
});

test('placeholders', () => {
  assert.equal(bt.placeholders(['a', 'b', 'c']), '?, ?, ?');
});
