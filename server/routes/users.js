'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { query, execute } = require('../db');
const { requireAuth, requireAdmin, endSessions, endOtherSessions } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  // System accounts (e.g. `adapter`, used by the hardware adapters) are
  // machine identities managed from .env — they must not appear in the
  // human-facing user list.
  res.json(await query('SELECT id, username, full_name, email, role, active, totp_enabled, created_at FROM sys_users WHERE is_system = 0 ORDER BY username'));
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
  const { username, password, full_name, role, email } = req.body;
  if (!username || !password || !full_name) return res.status(400).json({ error: 'username, password, full_name required' });
  if (String(username).toLowerCase() === 'adapter') return res.status(400).json({ error: 'adapter is a reserved system account' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const r = await execute(
      'INSERT INTO sys_users (username, password, full_name, email, role) VALUES (?, ?, ?, ?, ?)',
      [username, hash, full_name, email || null, role || 'Operator']
    );
    await audit(req, 'Created system user', `${username} (${role || 'Operator'})`);
    res.status(201).json({ id: Number(r.insertId) });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Username already exists' });
    res.status(500).json({ error: e.message });
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  const { full_name, role, password, email } = req.body;
  const rows = await query('SELECT is_system FROM sys_users WHERE id=?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  if (rows[0].is_system) return res.status(403).json({ error: 'System accounts are managed from .env and cannot be edited here' });
  if (password) {
    const hash = await bcrypt.hash(password, 10);
    await execute('UPDATE sys_users SET full_name=?, role=?, email=?, password=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [full_name, role, email || null, hash, req.params.id]);
  } else {
    await execute('UPDATE sys_users SET full_name=?, role=?, email=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
      [full_name, role, email || null, req.params.id]);
  }
  await audit(req, 'Update user', `id:${req.params.id}`);
  // A new password signs the user out on every other device.
  res.json({ ok: true, ...(password ? await endOtherSessions(req, req.params.id) : {}) });
});

router.put('/:id/password', requireAuth, requireAdmin, async (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const rows = await query('SELECT is_system FROM sys_users WHERE id=?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  if (rows[0].is_system) return res.status(403).json({ error: 'System accounts are managed from .env and cannot be edited here' });
  const hash = await bcrypt.hash(password, 10);
  await execute('UPDATE sys_users SET password=?, updated_at=CURRENT_TIMESTAMP WHERE id=?', [hash, req.params.id]);
  await audit(req, 'Changed password', `user id:${req.params.id}`);
  res.json({ ok: true, ...(await endOtherSessions(req, req.params.id)) });
});

// POST /api/users/:id/reset-code  (admin) — issue a one-time password reset
// code the user redeems on the login screen. The raw code is returned once
// and shown to the admin; only its SHA-256 is stored.
router.post('/:id/reset-code', requireAuth, requireAdmin, async (req, res) => {
  const rows = await query('SELECT id, username, is_system FROM sys_users WHERE id = ?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  if (rows[0].is_system) return res.status(403).json({ error: 'System accounts are managed from .env and cannot be edited here' });
  const user = rows[0];

  // 8 chars from an unambiguous alphabet (no 0/O/1/I/L)
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

  const ttlMin  = parseInt(process.env.RESET_CODE_TTL_MINUTES || '30', 10);
  const expires = new Date(Date.now() + ttlMin * 60 * 1000);
  const codeHash = crypto.createHash('sha256').update(code).digest('hex');

  // Any previously issued, still-unused codes for this user become invalid.
  await execute('UPDATE password_resets SET used=1, used_at=CURRENT_TIMESTAMP WHERE user_id=? AND used=0', [user.id]);
  await execute(
    'INSERT INTO password_resets (user_id, code_hash, expires_at, created_by) VALUES (?, ?, ?, ?)',
    [user.id, codeHash, expires, req.user.id]
  );
  await audit(req, 'Generated password reset code', `${user.username} (expires ${expires.toISOString()})`);
  res.json({ code, expires_at: expires.toISOString() });
});

// POST /api/users/:id/2fa/reset  (admin) — turn a user's two-step login off, e.g. after a lost
// phone. If the site requires it (REQUIRE_2FA), they set it up again at their next sign-in.
router.post('/:id/2fa/reset', requireAuth, requireAdmin, async (req, res) => {
  const rows = await query('SELECT id, username, is_system FROM sys_users WHERE id = ?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  if (rows[0].is_system) return res.status(403).json({ error: 'System accounts do not use two-step login' });
  await require('../lib/twoFactor').turnOff(rows[0].id);
  await audit(req, 'Reset two-step login', rows[0].username);
  res.json({ ok: true, ...(await endOtherSessions(req, rows[0].id)) });   // signed out everywhere (lost phone)
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  const rows = await query('SELECT username, is_system FROM sys_users WHERE id=?', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  if (rows[0].is_system) return res.status(403).json({ error: 'System accounts cannot be deleted — remove them via .env/bootstrap' });
  await endSessions(req.params.id);
  await execute('DELETE FROM sys_users WHERE id=?', [req.params.id]);
  await audit(req, 'Deleted system user', rows[0].username);
  res.json({ ok: true });
});

module.exports = router;
