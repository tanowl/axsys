'use strict';
// nextUidForPrefix / nextUidForDepartment against a stubbed database.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const persons = ['1WR-001', '1WR-050', 'CON-012', 'CON-013', 'X-1'];
const snapshot = ['CON-014'];                  // a removed person's remembered access
const depts = { 1: '1WR', 2: 'CON', 3: null };
const file = require.resolve(path.join('..', 'db'));
require.cache[file] = { id: file, filename: file, loaded: true, exports: {
  query: async (sql, args) => {
    if (/FROM departments/.test(sql)) return depts[args[0]] !== undefined ? [{ prefix: depts[args[0]] }] : [];
    const like = args[0].slice(0, -1);
    return [...persons, ...snapshot].filter(u => u.startsWith(like)).map(uid => ({ uid }));
  },
} };
const { nextUidForPrefix, nextUidForDepartment } = require('../lib/personUid');

test('next number is one above the highest in use', async () => {
  assert.equal(await nextUidForPrefix('1WR'), '1WR-051');
  assert.equal(await nextUidForPrefix('BGN'), 'BGN-001');
});

test('numbers kept for remembered access are not handed out again', async () => {
  assert.equal(await nextUidForPrefix('CON'), 'CON-015');
});

test('a department is numbered from its prefix; none without one', async () => {
  assert.equal(await nextUidForDepartment({ deptId: 1 }), '1WR-051');
  assert.equal(await nextUidForDepartment({ deptId: 3 }), null);
  assert.equal(await nextUidForDepartment({ deptId: 9 }), null);
});
