'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { doorCounts } = require('../lib/personAccess');

test('door count = own rules + group doors, each door once', () => {
  const rules = [{ person_id: 1, door_id: 4 }, { person_id: 1, door_id: 8 }, { person_id: 3, door_id: 2 }];
  const groups = [
    { person_id: 1, door_id: 1 }, { person_id: 1, door_id: 4 },   // door 4 also by rule: counted once
    { person_id: 2, door_id: 1 }, { person_id: 2, door_id: 2 },   // groups only, no rules
  ];
  const c = doorCounts(rules, groups);
  assert.strictEqual(c.get(1), 3);
  assert.strictEqual(c.get(2), 2);
  assert.strictEqual(c.get(3), 1);
  assert.strictEqual(c.get(4), undefined); // no rules and no active cards → caller shows 0
});
