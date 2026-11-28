'use strict';
const router = require('express').Router();
const { query } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.get('/', requireAuth, async (req, res) => {
  const { limit=100, offset=0, username, from, to } = req.query;
  // Coerce pagination to safe integers (see routes/events.js).
  const lim = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  const where = ['1=1'];
  const params = [];
  if (username) { where.push('username = ?'); params.push(username); }
  if (from)     { where.push('ts >= ?');      params.push(from); }
  if (to)       { where.push('ts <= ?');      params.push(to + ' 23:59:59'); }
  try {
    const total = await query(`SELECT COUNT(*) AS cnt FROM audit_log WHERE ${where.join(' AND ')}`, params);
    const rows  = await query(
      `SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ? OFFSET ?`,
      [...params, lim, off]
    );
    res.json({ total: Number(total[0].cnt), rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
