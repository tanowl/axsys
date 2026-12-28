'use strict';
// Access group membership. It belongs to the CARD: card_groups (token_id, group_id) is the
// source of truth, and tokens.group_id mirrors one of a card's groups. The boards are given
// the doors of both (lib/boardProvision), so both are read and written here together.
// Every function takes a connection, so the caller decides the transaction. The ones that write
// use only locking reads: after a plain read, MariaDB 11.8 refuses (error 1020) to lock a row
// that someone else has changed since.

const marks = list => list.map(() => '?').join(',');

// One row per card and group it holds.
const MEMBERSHIP = `(SELECT token_id, group_id FROM card_groups
  UNION SELECT id AS token_id, group_id FROM tokens WHERE group_id IS NOT NULL)`;

// Replace the set of access groups attached to a token (card_groups join table).
// Accepts an array of group ids; a token can belong to any combination of groups.
async function replaceTokenGroups(conn, tokenId, groupIds) {
  await conn.query('DELETE FROM card_groups WHERE token_id = ?', [tokenId]);
  for (const gid of groupIds || []) {
    if (!gid) continue;
    await conn.query('INSERT IGNORE INTO card_groups (token_id, group_id) VALUES (?,?)', [tokenId, gid]);
  }
  // Keep the legacy single group_id in sync with the first assigned group so
  // existing consumers that read tokens.group_id keep working.
  await conn.query('UPDATE tokens SET group_id = ? WHERE id = ?', [(groupIds && groupIds[0]) || null, tokenId]);
}

// Lock these people's cards and return them with their groups, the mirrored one first
// (so replaceTokenGroups leaves tokens.group_id as it was unless that group is the one removed).
async function lockCards(conn, personIds) {
  if (!personIds.length) return [];
  const cards = await conn.query(
    `SELECT id, person_id, status, group_id FROM tokens WHERE person_id IN (${marks(personIds)}) ORDER BY id FOR UPDATE`, personIds);
  if (!cards.length) return [];
  const rows = await conn.query(
    `SELECT token_id, group_id FROM card_groups WHERE token_id IN (${marks(cards)}) ORDER BY group_id FOR UPDATE`, cards.map(c => c.id));
  const byCard = new Map(cards.map(c => [c.id, new Set(c.group_id ? [c.group_id] : [])]));
  for (const r of rows) byCard.get(r.token_id).add(r.group_id);
  return cards.map(c => ({ id: c.id, person_id: c.person_id, active: c.status === 'active', groups: [...byCard.get(c.id)] }));
}

const person = p => ({ id: p.id, uid: p.uid, name: `${p.first_name || ''} ${p.last_name || ''}`.trim() });

// Put the group on every active card of each person. Everyone asked for comes back in
// exactly one list: added, already (nothing to do), no_active_card or not_found.
async function addPeople(conn, groupId, personIds) {
  const [group] = await conn.query('SELECT id, name FROM access_groups WHERE id = ? LOCK IN SHARE MODE', [groupId]);
  if (!group) return null;
  const people = await conn.query(
    `SELECT id, uid, first_name, last_name FROM persons WHERE id IN (${marks(personIds)}) ORDER BY last_name, first_name LOCK IN SHARE MODE`, personIds);
  const known = new Set(people.map(p => p.id));
  const out = { group, added: [], already: [], no_active_card: [], not_found: personIds.filter(id => !known.has(id)) };
  const cards = (await lockCards(conn, people.map(p => p.id))).filter(c => c.active);
  for (const p of people) {
    const mine = cards.filter(c => c.person_id === p.id);
    const todo = mine.filter(c => !c.groups.includes(group.id));
    for (const c of todo) await replaceTokenGroups(conn, c.id, [...c.groups, group.id]);
    if (!mine.length) out.no_active_card.push(person(p));
    else if (!todo.length) out.already.push(person(p));
    else out.added.push({ ...person(p), cards: todo.length });
  }
  return out;
}

// Take the group off all of a person's cards, active or not.
async function removePerson(conn, groupId, personId) {
  const [group] = await conn.query('SELECT id, name FROM access_groups WHERE id = ? LOCK IN SHARE MODE', [groupId]);
  const [p] = await conn.query('SELECT id, uid, first_name, last_name FROM persons WHERE id = ? LOCK IN SHARE MODE', [personId]);
  if (!group || !p) return null;
  const held = (await lockCards(conn, [p.id])).filter(c => c.groups.includes(group.id));
  for (const c of held) await replaceTokenGroups(conn, c.id, c.groups.filter(g => g !== group.id));
  return { group, person: person(p), cards: held.length };
}

// Everyone with a card in the group. Cards that are not active are included, because they
// get the access back when reactivated and they stop the group being deleted.
async function listMembers(conn, groupId) {
  return conn.query(`
    SELECT p.id, p.uid, p.first_name, p.last_name,
      CAST(COUNT(*) AS UNSIGNED) AS cards,
      CAST(SUM(CASE WHEN t.status = 'active' THEN 1 ELSE 0 END) AS UNSIGNED) AS active_cards,
      (SELECT CAST(COUNT(*) AS UNSIGNED) FROM tokens a WHERE a.person_id = p.id AND a.status = 'active') AS person_active_cards
    FROM ${MEMBERSHIP} m
    JOIN tokens t  ON t.id = m.token_id
    JOIN persons p ON p.id = t.person_id
    WHERE m.group_id = ?
    GROUP BY p.id, p.uid, p.first_name, p.last_name
    ORDER BY p.last_name, p.first_name, p.uid`, [groupId]);
}

module.exports = { MEMBERSHIP, replaceTokenGroups, addPeople, removePerson, listMembers };
