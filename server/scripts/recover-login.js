'use strict';
/**
 * Break-glass account recovery, for when nobody can sign in as an admin
 * (lost phone, no backup codes, forgotten password). Needs shell access to the
 * server, which is the proof of authority.
 *
 *   docker exec axsys-api node scripts/recover-login.js <username>
 *       → turns off two-step login; the user sets it up again at next sign-in
 *   docker exec axsys-api node scripts/recover-login.js <username> --password
 *       → also sets a new random password and prints it once
 *
 * Either way every existing session of that user is signed out, and the
 * action is written to the audit log.
 */
require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { query, execute, pool } = require('../db');
const { turnOff } = require('../lib/twoFactor');
const { endSessions } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

(async () => {
  const username = process.argv[2];
  const newPassword = process.argv.includes('--password');
  if (!username || username.startsWith('-')) {
    console.error('Usage: node scripts/recover-login.js <username> [--password]');
    process.exit(2);
  }
  let code = 0;
  try {
    const [user] = await query('SELECT id, username, is_system FROM sys_users WHERE username = ?', [username]);
    if (!user) throw new Error(`No user called "${username}"`);
    if (user.is_system) throw new Error(`"${username}" is a system account; it does not sign in with a password`);

    await turnOff(user.id);
    let password = null;
    if (newPassword) {
      password = crypto.randomBytes(9).toString('base64url');
      await execute('UPDATE sys_users SET password = ?, active = 1 WHERE id = ?', [await bcrypt.hash(password, 10), user.id]);
    }
    await endSessions(user.id);
    await audit({ user: { username: 'server console', role: 'System' } },
      'Recovered login from server console', `${user.username}: two-step turned off${password ? ', new password set' : ''}`);

    console.log(`Two-step login turned off for ${user.username}; all their sessions are signed out.`);
    if (password) console.log(`New password: ${password}\nAsk them to change it after signing in.`);
    console.log('They will be asked to set up the authenticator again at next sign-in (when REQUIRE_2FA=true).');
  } catch (err) {
    console.error(`Failed: ${err.message}`);
    code = 1;
  } finally {
    try { await pool.end(); } catch (_) { /* ignore */ }
    process.exit(code);
  }
})();
