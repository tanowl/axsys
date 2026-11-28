'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { classify } = require('../lib/boardCleanup');
test('classify: inert and orphan are found, wanted/working/protected pins never are', () => {
  const users = [
    { pin: '165', cardNumber: 7143481, password: '' },            // working card
    { pin: '7080615', cardNumber: 0, password: '60484' },         // inert (card in pin)
    { pin: '9999999', cardNumber: 0, password: '300' },           // inert
    { pin: '8944052', cardNumber: 0, password: '902' },           // inert but AXSYS wants this pin
    { pin: '5551234', cardNumber: 0, password: '400' }];          // inert but protected
  const rules = [{ pin: '165', doorId: 3 }, { pin: '7080615', doorId: 7 }, { pin: '777', doorId: 1 }, { pin: '777', doorId: 2 }, { pin: '8944052', doorId: 1 }, { pin: '300', doorId: 1 }];
  const r = classify(users, rules, new Set(['8944052']), new Set(['5551234']));
  assert.deepEqual(r.inert.map(x => x.pin), ['7080615', '9999999']);
  assert.deepEqual(r.orphan.map(x => [x.pin, x.rules]), [['777', 2], ['300', 1]]);
});
