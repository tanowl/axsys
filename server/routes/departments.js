'use strict';
const router = require('express').Router();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

router.get('/', requireAuth, async (req, res) => {
  try { res.json(await query('SELECT * FROM departments ORDER BY name')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, prefix, zk_number } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const r = await execute(
      'INSERT INTO departments (name, prefix, zk_number) VALUES (?,?,?)',
      [name, prefix || null, zk_number || null]
    );
    await audit(req, 'Added department', name);
    res.status(201).json({ id: Number(r.insertId) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Edit a department — name, uid prefix and/or ZK department number.
router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT * FROM departments WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const cur = rows[0];
    const name      = req.body.name      !== undefined ? req.body.name      : cur.name;
    const prefix    = req.body.prefix    !== undefined ? (req.body.prefix || null)    : cur.prefix;
    const zk_number = req.body.zk_number !== undefined ? (req.body.zk_number || null) : cur.zk_number;
    await execute('UPDATE departments SET name=?, prefix=?, zk_number=? WHERE id=?',
      [name, prefix, zk_number, req.params.id]);
    await audit(req, 'Updated department', name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await query('SELECT name FROM departments WHERE id=?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    await execute('DELETE FROM departments WHERE id=?', [req.params.id]);
    await audit(req, 'Deleted department', rows[0].name);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
