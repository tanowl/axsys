'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { diffBoard } = require('../lib/boardDrift');
const { planChanges } = require('../lib/syncApply');

const O = { tzMode: 'class', bitmask: true, endDateOnly: true };
const D = (pin, card, doorIds, tz = 1) => ({ pin, card, startTime: 0, endTime: 0, doors: doorIds.map(n => ({ doorId: n, authorizeDoorId: 1 << (n - 1), timezoneId: tz })) });
const U = (pin, card) => ({ pin: String(pin), cardNumber: card, startTime: 0, endTime: 0 });
const R = (pin, mask, tz = 1) => ({ pin: String(pin), timezoneId: tz, doorId: mask });
const plan = (desired, users, rules, protect) => planChanges(desired, users, diffBoard(desired, users, rules, O), protect);

test('plan: adds a missing card, removes an unwanted one, leaves idle records alone', () => {
  const p = plan([D(1, '10', [1])], [U(9, 77), U(8, 66)], [R(9, 1)]);   // pin 8 has no door rules: idle
  assert.deepEqual(p.changes.map(c => [c.action, c.pin]), [['delete', '9'], ['set', '1']]);
});

test('plan: a card number moves only after the pin that holds it has changed (4252101 / 4969174)', () => {
  const desired = [D(4252101, '10724299', [1]), D(4969174, '10647131', [1])];
  const users = [U(4252101, 10647131)];
  const rules = [R(4252101, 1)];
  const p = plan(desired, users, rules);
  assert.deepEqual(p.changes.map(c => c.pin), ['4252101', '4969174']);
  assert.equal(p.skipped.length, 0);
});

test('plan: a card still held by an unrelated pin is not written', () => {
  const p = plan([D(1, '10', [1])], [U(7, 10)], [R(7, 1)].concat([]), new Set(['7']));
  assert.equal(p.changes.length, 0);
  assert.match(p.skipped.map(s => s.reason).join('|'), /protected|already on the board/);
});

test('plan: hours-limited access is skipped until it is set up, never written', () => {
  const p = plan([D(1, '10', [1], 5), D(2, '20', [1])], [], []);
  assert.deepEqual(p.changes.map(c => c.pin), ['2']);
  assert.equal(p.skipped.length, 1); assert.match(p.skipped[0].reason, /hours-limited/);
});

test('plan: wrong doors on a wanted card are rewritten, an old card on a wanted pin is replaced', () => {
  const p = plan([D(1, '10', [1]), D(2, '20', [1])], [U(1, 10), U(2, 99)], [R(1, 3), R(2, 1)]);
  assert.deepEqual(p.changes.map(c => [c.action, c.pin]), [['set', '2'], ['set', '1']]);   // the card change goes first
});

test('plan: protected pins are never removed', () => {
  const p = plan([], [U(9, 77)], [R(9, 1)], new Set(['9']));
  assert.equal(p.changes.length, 0); assert.equal(p.skipped.length, 1);
});

const planMap = (desired, users, rules, tzMap, only) => planChanges(desired, users, diffBoard(desired, users, rules, { ...O, tzMap }), new Set(), tzMap, only);

test('plan: a set-up schedule is written with the BOARD schedule number, and plans no change when the board already matches', () => {
  const map = { 1: { 5: 4 }, 2: { 5: 4 } };   // on doors 1 and 2, AXSYS schedule 5 is the board's schedule 4
  const d = D(1, '10', [1, 2], 5);                    // pool gates on the AXSYS pool schedule
  const p = planMap([d], [], [], map);
  assert.deepEqual(p.changes.map(c => c.pin), ['1']);
  const ok = planMap([d], [U(1, 10)], [R(1, 3, 4)], map);   // board already has mask 3 on board window 4
  assert.equal(ok.changes.length, 0);
});

test('plan: a leftover 24/7 rule next to the right window is found and the card is rewritten', () => {
  const map = { 1: { 5: 4 }, 2: { 5: 4 } };
  const p = planMap([D(1, '10', [1, 2], 5)], [U(1, 10)], [R(1, 3, 4), R(1, 15, 1)], map);
  assert.deepEqual(p.changes.map(c => [c.action, c.pin]), [['set', '1']]);
  assert.match(p.changes[0].reason, /extra door access/);
});

test('plan: a schedule not set up for the door is skipped, and "only" limits the plan to the chosen pins', () => {
  const p = planMap([D(1, '10', [1], 9), D(2, '20', [1]), D(3, '30', [1])], [], [], { 1: { 5: 4 } }, ['3']);
  assert.deepEqual(p.changes.map(c => c.pin), ['3']);
  assert.equal(p.skipped.length, 1); assert.match(p.skipped[0].reason, /no schedule on the board/);
});
