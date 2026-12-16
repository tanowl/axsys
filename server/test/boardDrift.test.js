'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { diffBoard } = require('../lib/boardDrift');

const want = (pin, card, doors, extra = {}) => ({ pin, card, startTime: 0, endTime: 0, doors, ...extra });

test('diffBoard: in sync', () => {
  const d = diffBoard([want(5, '111', [{ authorizeDoorId: 1, timezoneId: 1 }])],
    [{ pin: '5', cardNumber: 111, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 1, doorId: 1 }]);
  assert.equal(d.inSync, true); assert.equal(d.ok, 1);
});

test('diffBoard: missing, extra and mismatched cards', () => {
  const d = diffBoard(
    [want(1, '10', [{ authorizeDoorId: 1, timezoneId: 1 }]), want(2, '20', [{ authorizeDoorId: 1, timezoneId: 1 }, { authorizeDoorId: 2, timezoneId: 2 }]), want(3, '30', [])],
    [{ pin: '2', cardNumber: 99, startTime: 0, endTime: 0 }, { pin: '9', cardNumber: 77, startTime: 0, endTime: 0 }, { pin: '3', cardNumber: 30, startTime: 0, endTime: 0 }],
    [{ pin: '2', timezoneId: 1, doorId: 1 }, { pin: '2', timezoneId: 1, doorId: 4 }, { pin: '3', timezoneId: 1, doorId: 3 }, { pin: '9', timezoneId: 1, doorId: 1 }]);
  assert.deepEqual(d.missing, [{ pin: '1', card: '10' }]);
  assert.deepEqual(d.extra, [{ pin: '9', card: '77', stale: false }]);
  const m2 = d.mismatched.find(x => x.pin === '2').problems.join('|');
  assert.match(m2, /card on board 99/); assert.match(m2, /missing door access 2@2/); assert.match(m2, /extra door access 4@1/);
  assert.match(d.mismatched.find(x => x.pin === '3').problems.join('|'), /extra door access 3@1/);
  assert.equal(d.inSync, false);
});

test('diffBoard: AXSYS second-based dates compare as YYYYMMDD', () => {
  const { toZktecoTimestamp } = require('../lib/zkTime');
  const start = toZktecoTimestamp('2026-11-18'), end = toZktecoTimestamp('2027-11-17', { endOfDay: true });
  const d = diffBoard([want(7, '5', [], { startTime: start, endTime: end })], [{ pin: '7', cardNumber: 5, startTime: 20261118, endTime: 20271117 }], []);
  assert.equal(d.inSync, true);
});

test('diffBoard: pool-board layout (card in pin field, real pin in password) is read the right way round', () => {
  const d = diffBoard([want(101, '14457007', [{ authorizeDoorId: 5, timezoneId: 1 }])],
    [{ pin: '14457007', cardNumber: 0, password: '101', startTime: 0, endTime: 0 }], [{ pin: '101', timezoneId: 1, doorId: 5 }]);
  assert.equal(d.inSync, false);                    // a swapped record has CardNo 0: it can never match a swipe
  assert.equal(d.inert, 1);
  assert.equal(d.missing.length, 1);                // so the card is really missing from the board
});

test('diffBoard: tzMode class ignores timezone numbering but not 24/7 vs window', () => {
  const same = diffBoard([want(5, '1', [{ authorizeDoorId: 1, timezoneId: 9 }])], [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 4, doorId: 1 }], { tzMode: 'class' });
  assert.equal(same.inSync, true);
  const diff = diffBoard([want(5, '1', [{ authorizeDoorId: 1, timezoneId: 1 }])], [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 4, doorId: 1 }], { tzMode: 'class' });
  assert.equal(diff.inSync, false);
});

test('diffBoard: a board record with no door rules is idle, an old card left on a wanted pin is stale drift', () => {
  const d = diffBoard([want(5, '100', [{ authorizeDoorId: 1, timezoneId: 1 }])],
    [{ pin: '5', cardNumber: 100, startTime: 0, endTime: 0 }, { pin: '5', cardNumber: 99, startTime: 0, endTime: 0 }, { pin: '8', cardNumber: 7, startTime: 0, endTime: 0 }],
    [{ pin: '5', timezoneId: 1, doorId: 1 }]);
  assert.equal(d.idle, 1);                         // pin 8: on the board but opens nothing
  assert.equal(d.extra.length, 1);                 // old card 99 on pin 5 shares pin 5's door rules
  assert.equal(d.extra[0].stale, true);
});

test('diffBoard: board door rules are bit masks (3 = doors 1+2, 12 = doors 3+4, 15 = all)', () => {
  const o = { tzMode: 'class', bitmask: true, endDateOnly: true };
  const doors = n => n.map(x => ({ doorId: x, authorizeDoorId: 1 << (x - 1), timezoneId: 1 }));
  const ok = diffBoard([want(5, '1', doors([3, 4]), { startTime: 99999999 })], [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 1, doorId: 12 }], o);
  assert.equal(ok.inSync, true);              // 12 = doors 3 and 4; the start date is ignored
  const bad = diffBoard([want(5, '1', doors([1, 2]), {})], [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 1, doorId: 15 }], o);
  assert.equal(bad.inSync, false);            // all four on the board, only two wanted
  assert.match(bad.mismatched[0].problems.join('|'), /extra door access 3@24\/7, 4@24\/7/);
});

test('diffBoard: door rules for a pin with no working record are reported as orphans', () => {
  const d = diffBoard([want(5, '1', [{ authorizeDoorId: 1, timezoneId: 1 }])], [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }],
    [{ pin: '5', timezoneId: 1, doorId: 1 }, { pin: '3158066', timezoneId: 1, doorId: 15 }]);
  assert.equal(d.orphanRules, 1); assert.deepEqual(d.orphanPins, ['3158066']); assert.equal(d.inSync, true);
});

test('diffBoard: unwired spare relays can be left out of the comparison', () => {
  const o = { tzMode: 'class', bitmask: true, endDateOnly: true, ignoreDoors: [3, 4] };
  const d = diffBoard([want(5, '1', [{ doorId: 1, authorizeDoorId: 1, timezoneId: 1 }, { doorId: 2, authorizeDoorId: 2, timezoneId: 1 }])],
    [{ pin: '5', cardNumber: 1, startTime: 0, endTime: 0 }], [{ pin: '5', timezoneId: 1, doorId: 15 }], o);
  assert.equal(d.inSync, true);   // 15 = all four relays; 3 and 4 are spares
});

test('diffBoard: a stray space in the AXSYS card number is not a difference', () => {
  const d = diffBoard([want(501, '1234567 ', [{ authorizeDoorId: 1, timezoneId: 1 }])],
    [{ pin: '501', cardNumber: 1234567, startTime: 0, endTime: 0 }], [{ pin: '501', timezoneId: 1, doorId: 1 }]);
  assert.equal(d.inSync, true); assert.deepEqual(d.mismatched, []);
});
