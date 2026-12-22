'use strict';
// Remember each person's access (group memberships + door rules) by Person ID
// when personnel are cleared, and re-apply it when that Person ID comes back
// through an import or "Add person". Database only: nothing here talks to boards.

const CONFIRM_WORD = 'CLEAR PERSONNEL';

// Build the snapshot rows from raw table rows (pure, unit-tested).
function buildSnapshots(persons, groupRows, ruleRows) {
  const byId = new Map(persons.map(p => [p.id, { uid: p.uid, groups: [], rules: [] }]));
  for (const g of groupRows) { const s = byId.get(g.person_id); if (s) s.groups.push(g.group_id); }
  for (const r of ruleRows) {
    const s = byId.get(r.person_id);
    if (s) s.rules.push({ door_id: r.door_id, schedule_id: r.schedule_id, access_level: r.access_level });
  }
  return [...byId.values()].filter(s => s.uid && (s.groups.length || s.rules.length));
}

// conn: object with .query(sql, params). Returns { groups, rules } restored.
async function restoreAccess(conn, personId, uid) {
  const rows = await conn.query('SELECT groups_json, rules_json FROM person_access_snapshot WHERE uid = ?', [uid]);
  if (!rows.length) return { groups: 0, rules: 0 };
  const groups = JSON.parse(rows[0].groups_json || '[]');
  const rules  = JSON.parse(rows[0].rules_json  || '[]');
  let g = 0, r = 0;
  for (const gid of groups) {
    const x = await conn.query(
      `INSERT IGNORE INTO person_groups (person_id, group_id)
       SELECT ?, id FROM access_groups WHERE id = ?`, [personId, gid]);
    g += Number(x.affectedRows || 0);
  }
  for (const rule of rules) {
    const x = await conn.query(
      `INSERT INTO access_rules (person_id, door_id, schedule_id, access_level)
       SELECT ?, d.id, s.id, ? FROM doors d, schedules s WHERE d.id = ? AND s.id = ?
         AND NOT EXISTS (SELECT 1 FROM access_rules a WHERE a.person_id = ? AND a.door_id = d.id)`,
      [personId, rule.access_level || 'Level 1 – General', rule.door_id, rule.schedule_id, personId]);
    r += Number(x.affectedRows || 0);
  }
  await conn.query('DELETE FROM person_access_snapshot WHERE uid = ?', [uid]);
  return { groups: g, rules: r };
}

// How many doors each person can open: their own door rules plus the doors of
// the access groups on their ACTIVE cards, each door counted once. This is the
// same set personDoorGrants() sends to the boards (pure, unit-tested).
//   ruleRows:  [{ person_id, door_id }]   groupRows: [{ person_id, door_id }]
function doorCounts(ruleRows, groupRows) {
  const doors = new Map();
  for (const r of [...ruleRows, ...groupRows]) {
    if (!doors.has(r.person_id)) doors.set(r.person_id, new Set());
    doors.get(r.person_id).add(r.door_id);
  }
  return new Map([...doors].map(([id, set]) => [id, set.size]));
}

module.exports = { CONFIRM_WORD, buildSnapshots, restoreAccess, doorCounts };
