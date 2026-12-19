'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

router.get('/', requireAuth, async (req, res) => {
  res.json(await query(`
    SELECT r.*, dev.name AS device_name, d.name AS door_name
    FROM readers r
    LEFT JOIN devices dev ON dev.id = r.device_id
    LEFT JOIN doors   d   ON d.id   = r.door_id
    ORDER BY r.name
  `));
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_id, reader_num, ip, direction } = req.body;
  if (!name || !device_id || !door_id) return res.status(400).json({ error: 'name, device_id, door_id required' });
  const r = await execute(
    'INSERT INTO readers (name, device_id, door_id, reader_num, ip, direction) VALUES (?, ?, ?, ?, ?, ?)',
    [name, device_id, door_id, reader_num || 1, ip || null, direction || 'in']
  );
  await audit(req, 'Added reader', name);
  res.status(201).json({ id: Number(r.insertId) });
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { name, device_id, door_id, reader_num, ip, direction } = req.body;
  await execute(
    'UPDATE readers SET name=?, device_id=?, door_id=?, reader_num=?, ip=?, direction=? WHERE id=?',
    [name, device_id, door_id, reader_num, ip || null, direction, req.params.id]
  );
  await audit(req, 'Edited reader', name);
  res.json({ ok: true });
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  await execute('DELETE FROM readers WHERE id=?', [req.params.id]);
  await audit(req, 'Deleted reader', `id:${req.params.id}`);
  res.json({ ok: true });
});

module.exports = router;
