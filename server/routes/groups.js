'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const { query, transaction } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { MEMBERSHIP, addPeople, removePerson, listMembers } = require('../lib/cardGroups');
const { supports } = require('../lib/boardTypes');

// Two people changing the same cards at once can make MariaDB cancel one of the transactions
// (1213 deadlock, 1020 changed since read). Nothing was written, so run it again.
async function retrying(fn) {
  for (let attempt = 1; ; attempt++) {
    try { return await transaction(fn); }
    catch (e) { if (![1213, 1020].includes(e.errno) || attempt >= 4) throw e; }
  }
}

// Boards that won't take a change to this many of the group's cards by themselves: automatic
// sync is off, or it is over the limit and waits for an admin. An upper estimate, because a card
// that already opens the same doors through another group needs no write.
async function boardsToApply(groupId, cards) {
  const limit = require('../lib/syncApply').maxAuto();
  const boards = (await query(`
    SELECT DISTINCT dev.id, dev.name, dev.type, dev.sync_apply
    FROM access_group_doors gd JOIN doors d ON d.id = gd.door_id JOIN devices dev ON dev.id = d.device_id
    WHERE gd.group_id = ? ORDER BY dev.name`, [groupId])).filter(b => supports(b.type, 'cards'));
  return {
    cards_changed: cards, limit,
    needs_approval: cards > limit ? boards.filter(b => Number(b.sync_apply)).map(b => b.name) : [],
    sync_off: cards > 0 ? boards.filter(b => !Number(b.sync_apply)).map(b => b.name) : [],
  };
}

// GET /api/groups — list all groups with door count, schedule and members.
// Members are people with an ACTIVE card in the group, like the Personnel Access column.
router.get('/', requireAuth, async (req, res) => {
  const groups = await query(`
    SELECT g.*, s.name AS schedule_name, s.color AS schedule_color,
      CAST(COUNT(DISTINCT gd.door_id) AS UNSIGNED) AS door_count,
      CAST(COUNT(DISTINCT t.person_id) AS UNSIGNED) AS person_count,
      CAST(COUNT(DISTINCT t.id) AS UNSIGNED) AS card_count
    FROM access_groups g
    LEFT JOIN schedules s ON s.id = g.schedule_id
    LEFT JOIN access_group_doors gd ON gd.group_id = g.id
    LEFT JOIN ${MEMBERSHIP} m ON m.group_id = g.id
    LEFT JOIN tokens t ON t.id = m.token_id AND t.status = 'active'
    GROUP BY g.id
    ORDER BY g.name
  `);

  // Fetch doors for each group
  for (const g of groups) {
    g.doors = await query(`
      SELECT d.id, d.name, dev.name AS device_name
      FROM access_group_doors gd
      JOIN doors d ON d.id = gd.door_id
      LEFT JOIN devices dev ON dev.id = d.device_id
      WHERE gd.group_id = ?
      ORDER BY d.name
    `, [g.id]);
  }

  res.json(groups);
});

// GET /api/groups/:id
router.get('/:id', requireAuth, async (req, res) => {
  const [group] = await query(`
    SELECT g.*, s.name AS schedule_name
    FROM access_groups g
    LEFT JOIN schedules s ON s.id = g.schedule_id
    WHERE g.id = ?
  `, [req.params.id]);
  if (!group) return res.status(404).json({ error: 'Not found' });

  group.doors = await query(`
    SELECT d.id, d.name, dev.name AS device_name
    FROM access_group_doors gd
    JOIN doors d ON d.id = gd.door_id
    LEFT JOIN devices dev ON dev.id = d.device_id
    WHERE gd.group_id = ?
    ORDER BY d.name
  `, [group.id]);

  group.persons = await listMembers({ query }, group.id);

  res.json(group);
});

// POST /api/groups
router.post('/', requireAuth, async (req, res) => {
  const { name, description, schedule_id, color, door_ids = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const result = await transaction(async conn => {
    const r = await conn.query(
      'INSERT INTO access_groups (name, description, schedule_id, color) VALUES (?,?,?,?)',
      [name, description || null, schedule_id || null, color || 'indigo']
    );
    const groupId = Number(r.insertId);
    for (const doorId of door_ids) {
      await conn.query('INSERT INTO access_group_doors (group_id, door_id) VALUES (?,?)', [groupId, doorId]);
    }
    return groupId;
  });
  await audit(req, 'Create group', name);
  res.status(201).json({ id: Number(result) });
});

// PUT /api/groups/:id
router.put('/:id', requireAuth, async (req, res) => {
  const { name, description, schedule_id, color, door_ids = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  await transaction(async conn => {
    await conn.query(
      'UPDATE access_groups SET name=?, description=?, schedule_id=?, color=? WHERE id=?',
      [name, description || null, schedule_id || null, color || 'indigo', req.params.id]
    );
    await conn.query('DELETE FROM access_group_doors WHERE group_id=?', [req.params.id]);
    for (const doorId of door_ids) {
      await conn.query('INSERT INTO access_group_doors (group_id, door_id) VALUES (?,?)', [req.params.id, doorId]);
    }
  });
  await audit(req, 'Update group', name);
  res.json({ ok: true });
  require('../lib/syncApply').requestSync('group changed');   // its doors / schedule apply to every card in it
});

// DELETE /api/groups/:id — refused while any card (active or not) is in the group.
router.delete('/:id', requireAuth, async (req, res) => {
  const out = await retrying(async conn => {
    const [g] = await conn.query('SELECT id, name FROM access_groups WHERE id=? FOR UPDATE', [req.params.id]);
    if (!g) return null;
    const [n] = await conn.query(`
      SELECT CAST(COUNT(DISTINCT t.person_id) AS UNSIGNED) AS people, CAST(COUNT(*) AS UNSIGNED) AS cards
      FROM ${MEMBERSHIP} m JOIN tokens t ON t.id = m.token_id WHERE m.group_id = ?`, [g.id]);
    const people = Number(n.people), cards = Number(n.cards);
    if (!cards) await conn.query('DELETE FROM access_groups WHERE id=?', [g.id]);
    return { name: g.name, people, cards };
  });
  if (!out) return res.status(404).json({ error: 'Not found' });
  if (out.cards) {
    return res.status(409).json({
      error: `${out.name} can't be deleted: ${out.people} ${out.people === 1 ? 'person' : 'people'} (${out.cards} card${out.cards === 1 ? '' : 's'}, including any not active) would lose access. Remove them on the group's Members tab first.`,
      people: out.people, cards: out.cards,
    });
  }
  await audit(req, 'Delete group', out.name);
  res.json({ ok: true });
  require('../lib/syncApply').requestSync('group deleted');
});

// GET /api/groups/:id/persons — people with a card in the group
router.get('/:id/persons', requireAuth, async (req, res) => {
  const [g] = await query('SELECT id FROM access_groups WHERE id=?', [req.params.id]);
  if (!g) return res.status(404).json({ error: 'Not found' });
  res.json(await listMembers({ query }, g.id));
});

// POST /api/groups/:id/persons { person_ids: [...] } — put the group on all of these people's
// active cards. One transaction and one board sync, however many people.
router.post('/:id/persons', requireAuth, async (req, res) => {
  const given = req.body && req.body.person_ids;
  const ids = Array.isArray(given) ? [...new Set(given.map(Number))] : [];
  if (!ids.length || !ids.every(n => Number.isInteger(n) && n > 0)) {
    return res.status(400).json({ error: 'person_ids must be a list of person ids' });
  }
  const out = await retrying(conn => addPeople(conn, req.params.id, ids));
  if (!out) return res.status(404).json({ error: 'Not found' });
  if (out.added.length) require('../lib/syncApply').requestSync('group members added');
  for (const p of out.added) await audit(req, 'Added group member', `Added ${p.name} to ${out.group.name} (${p.uid}, ${p.cards} card${p.cards === 1 ? '' : 's'})`);
  const { group, ...lists } = out;
  res.json({ ok: true, ...lists, boards: await boardsToApply(group.id, out.added.reduce((n, p) => n + p.cards, 0)) });
});

// DELETE /api/groups/:id/persons/:personId — take the group off all of a person's cards
router.delete('/:id/persons/:personId', requireAuth, async (req, res) => {
  const out = await retrying(conn => removePerson(conn, req.params.id, req.params.personId));
  if (!out) return res.status(404).json({ error: 'Not found' });
  if (out.cards) {
    require('../lib/syncApply').requestSync('group member removed');
    await audit(req, 'Removed group member', `Removed ${out.person.name} from ${out.group.name} (${out.person.uid}, ${out.cards} card${out.cards === 1 ? '' : 's'})`);
  }
  res.json({ ok: true, cards: out.cards, boards: await boardsToApply(out.group.id, out.cards) });
});

// GET /api/groups/person/:personId — get the groups on any of a person's cards
router.get('/person/:personId', requireAuth, async (req, res) => {
  const groups = await query(`
    SELECT g.*, s.name AS schedule_name, s.color AS schedule_color
    FROM access_groups g
    LEFT JOIN schedules s ON s.id = g.schedule_id
    WHERE g.id IN (SELECT m.group_id FROM ${MEMBERSHIP} m JOIN tokens t ON t.id = m.token_id WHERE t.person_id = ?)
    ORDER BY g.name
  `, [req.params.personId]);
  res.json(groups);
});

module.exports = router;
