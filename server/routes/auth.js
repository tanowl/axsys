'use strict';
const router  = require('../lib/asyncRouter').asyncRouter();
const bcrypt  = require('bcrypt');
const jwt     = require('jsonwebtoken');
const { query, execute } = require('../db');
const { signToken, endSessions, sessionStillValid, SECRET } = require('../middleware/auth');
const { audit }    = require('../middleware/audit');
const { sendPasswordReset } = require('../mailer');
const twoFactor = require('../lib/twoFactor');

// The session token and user record the web UI keeps after a full sign-in.
async function signedIn(req, user, detail) {
  await audit(req, 'Login', detail);
  return {
    token: signToken(user),
    user: { id: user.id, username: user.username, name: user.full_name, role: user.role },
  };
}

// Who is calling a /2fa endpoint: a signed-in session (Bearer), or someone between
// password and first sign-in who must set up two-step login (body.setup_token).
async function twoFactorCaller(req) {
  let id = null, viaSetup = false;
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    try {
      const p = jwt.verify(header.slice(7), SECRET);
      if (await sessionStillValid(p)) id = p.id;
    } catch (_) { /* fall through */ }
  }
  if (!id && req.body && req.body.setup_token) {
    const p = twoFactor.readStepToken(req.body.setup_token, 'mfa-setup');
    if (p) { id = p.id; viaSetup = true; }
  }
  const user = id ? await twoFactor.loadUser(id) : null;
  if (!user || !user.active || user.is_system) {
    const e = new Error(viaSetup ? 'The setup has expired - sign in again' : 'Sign in first'); e.status = 401; throw e;
  }
  return { user, viaSetup };
}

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
      'SELECT id, username, password, full_name, role, active, is_system, totp_enabled, token_version FROM sys_users WHERE username = ?',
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

    // Two-step login: the password alone is not enough. System accounts (the adapter) are exempt.
    if (!user.is_system && user.totp_enabled) {
      return res.json({ mfa_required: true, mfa_token: twoFactor.stepToken(user, 'mfa') });
    }
    if (!user.is_system && twoFactor.required()) {
      await audit(req, 'Two-step login setup started', `${username} (required on this site)`);
      return res.json({ mfa_setup_required: true, setup_token: twoFactor.stepToken(user, 'mfa-setup') });
    }

    return res.json(await signedIn(req, user, `${username} signed in`));
  } catch (err) {
    console.error('[Auth] Login error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/login/mfa  { mfa_token, code } - the second step: a code from the
// authenticator app, or one of the user's backup codes.
router.post('/login/mfa', async (req, res) => {
  const p = twoFactor.readStepToken(req.body && req.body.mfa_token, 'mfa');
  if (!p) return res.status(400).json({ error: 'The sign-in has expired - enter your password again', expired: true });
  const user = await twoFactor.loadUser(p.id);
  if (!user || !user.active) return res.status(400).json({ error: 'The sign-in has expired - enter your password again', expired: true });
  const how = await twoFactor.checkCode(user, req.body.code);
  if (!how) {
    await audit(req, 'Login failed', `${user.username}: wrong two-step code`);
    return res.status(400).json({ error: 'That code is not right' });
  }
  const left = how === 'backup' ? ` (backup code used, ${twoFactor.status(await twoFactor.loadUser(user.id)).backup_codes_left} left)` : '';
  res.json(await signedIn(req, user, `${user.username} signed in with two-step login${left}`));
});

// GET /api/auth/2fa - this user's two-step login status.
router.get('/2fa', async (req, res) => {
  const { user } = await twoFactorCaller(req);
  res.json(twoFactor.status(user));
});

// POST /api/auth/2fa/setup [{ setup_token }] - a new secret: QR code, and the key to type in by hand.
router.post('/2fa/setup', async (req, res) => {
  const { user } = await twoFactorCaller(req);
  res.json(await twoFactor.beginSetup(user));
});

// POST /api/auth/2fa/enable { code [, setup_token] } - confirm with the first code from the app.
// Returns the backup codes (shown once), and when finishing a sign-in, the session too.
router.post('/2fa/enable', async (req, res) => {
  const { user, viaSetup } = await twoFactorCaller(req);
  const backup_codes = await twoFactor.finishSetup(user, req.body && req.body.code);
  await audit(req, 'Two-step login turned on', user.username);
  const out = { ok: true, backup_codes };
  if (viaSetup) Object.assign(out, await signedIn(req, user, `${user.username} signed in (two-step login set up)`));
  res.json(out);
});

// POST /api/auth/2fa/backup-codes { code } - replace the backup codes (needs a current code).
router.post('/2fa/backup-codes', async (req, res) => {
  const { user, viaSetup } = await twoFactorCaller(req);
  if (viaSetup) return res.status(401).json({ error: 'Sign in first' });
  if (!(await twoFactor.checkCode(user, req.body && req.body.code))) return res.status(400).json({ error: 'That code is not right' });
  const backup_codes = await twoFactor.newBackupCodes(user);
  await audit(req, 'Two-step login backup codes replaced', user.username);
  res.json({ ok: true, backup_codes });
});

// POST /api/auth/2fa/disable { code } - turn two-step login off (not allowed when the site requires it).
router.post('/2fa/disable', async (req, res) => {
  const { user, viaSetup } = await twoFactorCaller(req);
  if (viaSetup) return res.status(401).json({ error: 'Sign in first' });
  if (twoFactor.required()) return res.status(409).json({ error: 'Two-step login is required on this site. An admin can reset it if the phone is lost.' });
  if (!(await twoFactor.checkCode(user, req.body && req.body.code))) return res.status(400).json({ error: 'That code is not right' });
  await twoFactor.turnOff(user.id);
  await audit(req, 'Two-step login turned off', user.username);
  res.json({ ok: true });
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
    await endSessions(rows[0].id);   // a reset password signs the account out everywhere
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
