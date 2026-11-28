'use strict';
const router = require('express').Router();
const { query, execute, transaction } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

// GET /api/groups — list all groups with door count and schedule
router.get('/', requireAuth, async (req, res) => {
  try {
    const groups = await query(`
      SELECT g.*, s.name AS schedule_name, s.color AS schedule_color,
        CAST(COUNT(DISTINCT gd.door_id) AS UNSIGNED) AS door_count,
        CAST(COUNT(DISTINCT pg.person_id) AS UNSIGNED) AS person_count
      FROM access_groups g
      LEFT JOIN schedules s ON s.id = g.schedule_id
      LEFT JOIN access_group_doors gd ON gd.group_id = g.id
      LEFT JOIN person_groups pg ON pg.group_id = g.id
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/groups/:id
router.get('/:id', requireAuth, async (req, res) => {
  try {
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

    group.persons = await query(`
      SELECT p.id, p.first_name, p.last_name, p.uid
      FROM person_groups pg
      JOIN persons p ON p.id = pg.person_id
      WHERE pg.group_id = ?
      ORDER BY p.last_name, p.first_name
    `, [group.id]);

    res.json(group);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/groups
router.post('/', requireAuth, async (req, res) => {
  const { name, description, schedule_id, color, door_ids = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/groups/:id
router.put('/:id', requireAuth, async (req, res) => {
  const { name, description, schedule_id, color, door_ids = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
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
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/groups/:id
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const [g] = await query('SELECT name FROM access_groups WHERE id=?', [req.params.id]);
    await execute('DELETE FROM access_groups WHERE id=?', [req.params.id]);
    await audit(req, 'Delete group', g?.name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/groups/:id/persons — add person to group
router.post('/:id/persons', requireAuth, async (req, res) => {
  const { person_id } = req.body;
  try {
    await execute('INSERT IGNORE INTO person_groups (person_id, group_id) VALUES (?,?)', [person_id, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/groups/:id/persons/:personId — remove person from group
router.delete('/:id/persons/:personId', requireAuth, async (req, res) => {
  try {
    await execute('DELETE FROM person_groups WHERE group_id=? AND person_id=?', [req.params.id, req.params.personId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/groups/person/:personId — get groups for a person
router.get('/person/:personId', requireAuth, async (req, res) => {
  try {
    const groups = await query(`
      SELECT g.*, s.name AS schedule_name, s.color AS schedule_color
      FROM person_groups pg
      JOIN access_groups g ON g.id = pg.group_id
      LEFT JOIN schedules s ON s.id = g.schedule_id
      WHERE pg.person_id = ?
      ORDER BY g.name
    `, [req.params.personId]);
    res.json(groups);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
