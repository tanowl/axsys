'use strict';
// Person uid generation.
//
// New people get a uid of the form `<prefix>-<NNN>` (e.g. EX1-032), where the
// prefix comes from their department (departments.prefix) and the number is one
// above the highest existing uid with that prefix. Existing people keep their
// uid; this only fills gaps for new ones.
const { query } = require('../db');

function formatUid(prefix, n) {
  return `${prefix}-${String(n).padStart(3, '0')}`;
}

// Highest numeric suffix among persons whose uid looks like `<prefix>-<digits>`,
// then +1 (zero-padded to 3). `prefix` is matched literally.
async function nextUidForPrefix(prefix) {
  const p = String(prefix || '').trim();
  if (!p) return null;
  // Remembered access (person_access_snapshot) is keyed by uid: skip those numbers
  // too, so a new person never picks up a removed person's doors and groups.
  const rows = await query(
    'SELECT uid FROM persons WHERE uid LIKE ? UNION SELECT uid FROM person_access_snapshot WHERE uid LIKE ?',
    [p + '-%', p + '-%']);
  const re = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-(\\d+)$');
  let max = 0;
  for (const r of rows) {
    const m = re.exec(String(r.uid).trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return formatUid(p, max + 1);
}

// Next uid for a department (by id or by its prefix).
async function nextUidForDepartment({ deptId, prefix }) {
  let p = prefix;
  if (!p && deptId) {
    const rows = await query('SELECT prefix FROM departments WHERE id=?', [deptId]);
    p = rows.length ? rows[0].prefix : null;
  }
  return nextUidForPrefix(p);
}

module.exports = { formatUid, nextUidForPrefix, nextUidForDepartment };
