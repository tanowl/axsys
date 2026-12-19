'use strict';
const router  = require('../lib/asyncRouter').asyncRouter();
const bcrypt  = require('bcrypt');
const jwt     = require('jsonwebtoken');
const { query, execute } = require('../db');
const { signToken, SECRET } = require('../middleware/auth');
const { audit }    = require('../middleware/audit');
const { sendPasswordReset } = require('../mailer');

// Base URL for emailed links: APP_URL overrides request detection (which
// respects the X-Forwarded-* headers set by the Traefik ingress).
function resetBaseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.get('host')}`;
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  try {
    const rows = await query(
      'SELECT id, username, password, full_name, role, active FROM sys_users WHERE username = ?',
      [username]
    );

    if (!rows.length) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = rows[0];

    if (!user.active) {
      return res.status(403).json({ error: 'Account disabled' });
    }

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = signToken(user);
    await audit(req, 'Login', `${username} signed in`);

    return res.json({
      token,
      user: {
        id:       user.id,
        username: user.username,
        name:     user.full_name,
        role:     user.role,
      },
    });
  } catch (err) {
    console.error('[Auth] Login error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/forgot-password
// Body: { identifier } — a username or email address.
// Always returns the same generic success so the endpoint can't be used to
// enumerate which accounts exist. If SMTP isn't configured the link is logged
// to the API console instead of emailed (development mode).
router.post('/forgot-password', async (req, res) => {
  const identifier = String(req.body.identifier || '').trim();
  if (!identifier) {
    return res.status(400).json({ error: 'Username or email required' });
  }

  try {
    const rows = await query(
      'SELECT id, username, full_name, email, active FROM sys_users WHERE username = ? OR email = ? ORDER BY id LIMIT 1',
      [identifier, identifier]
    );
    const user = rows[0];

    if (user && user.active && user.email) {
      const token = jwt.sign(
        { id: user.id, username: user.username, purpose: 'password-reset' },
        SECRET,
        { expiresIn: '1h' }
      );
      const link = `${resetBaseUrl(req)}/?token=${encodeURIComponent(token)}`;
      await sendPasswordReset(user, link);
      await audit(req, 'Password reset requested', `${user.username} (email ${user.email})`);
    } else if (user && !user.active) {
      await audit(req, 'Password reset blocked', `${user.username} (account disabled)`);
    } else if (user) {
      console.log(`[Auth] Reset requested for ${user.username} but account has no email address`);
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('[Auth] Forgot-password error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/reset-password
// Body: { token, password } — token comes from the emailed reset link.
router.post('/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token) {
    return res.status(400).json({ error: 'Reset token required' });
  }
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch (_) {
    return res.status(400).json({ error: 'Reset link is invalid or has expired — request a new one' });
  }
  if (payload.purpose !== 'password-reset' || !payload.id) {
    return res.status(400).json({ error: 'Reset link is invalid or has expired — request a new one' });
  }

  try {
    const rows = await query('SELECT id, username, active FROM sys_users WHERE id = ?', [payload.id]);
    if (!rows.length || !rows[0].active) {
      return res.status(400).json({ error: 'Reset link is invalid or has expired — request a new one' });
    }

    const hash = await bcrypt.hash(password, 10);
    await execute('UPDATE sys_users SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [hash, rows[0].id]);
    await audit(req, 'Password reset completed', `${rows[0].username} reset password via email link`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Auth] Reset-password error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/logout  (client just discards token; we log it)
router.post('/logout', async (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (token) {
    // Optionally decode without verify to get username for audit
    try {
      const p   = jwt.decode(token);
      if (p) await audit(req, 'Logout', `${p.username} signed out`);
    } catch (_) {}
  }
  res.json({ ok: true });
});

module.exports = router;
