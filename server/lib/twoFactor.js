'use strict';
// Two-step login: per-user TOTP secret (Microsoft Authenticator etc.) and backup codes.
//
// Flow (routes/auth.js):
//   password OK, two-step on       → { mfa_required, mfa_token }      → POST /auth/login/mfa { mfa_token, code }
//   password OK, off, REQUIRE_2FA  → { mfa_setup_required, setup_token } → /auth/2fa/setup + /auth/2fa/enable
//   system accounts (the adapter) never use two-step login.
// mfa_token / setup_token are 5-minute JWTs that only these endpoints accept.
const jwt = require('jsonwebtoken');
const { SECRET } = require('../middleware/auth');
const { encryptSecret, decryptSecret } = require('./passwordVault');
const totp = require('./totp');

const query = (...a) => require('../db').query(...a);
const execute = (...a) => require('../db').execute(...a);

const ISSUER = () => process.env.TOTP_ISSUER || 'AXSYS';
const required = () => process.env.REQUIRE_2FA === 'true';
const STEP_TOKEN_TTL = '5m';

// ── Short-lived step tokens ──
const stepToken = (user, purpose) => jwt.sign({ id: user.id, username: user.username, purpose }, SECRET, { expiresIn: STEP_TOKEN_TTL });
function readStepToken(token, purpose) {
  try {
    const p = jwt.verify(String(token || ''), SECRET);
    return p.purpose === purpose && p.id ? p : null;
  } catch { return null; }
}

async function loadUser(id) {
  return (await query(
    'SELECT id, username, full_name, role, active, is_system, totp_secret, totp_enabled, totp_last_step, totp_backup, token_version FROM sys_users WHERE id = ?',
    [id]))[0] || null;
}

const backupHashes = user => { try { return JSON.parse(user.totp_backup || '[]'); } catch { return []; } };

// Check a 6-digit code or a backup code against a user with two-step login on.
// Returns 'totp' | 'backup' | null, and records it so it cannot be used again.
async function checkCode(user, code) {
  if (!user || !user.totp_enabled || !user.totp_secret) return null;
  const step = totp.verify(decryptSecret(user.totp_secret), code, {
    lastStep: user.totp_last_step == null ? null : Number(user.totp_last_step),
  });
  if (step != null) {
    await execute('UPDATE sys_users SET totp_last_step = ? WHERE id = ?', [step, user.id]);
    return 'totp';
  }
  const hashes = backupHashes(user);
  const i = totp.matchBackup(hashes, code);
  if (i >= 0) {
    hashes.splice(i, 1);
    await execute('UPDATE sys_users SET totp_backup = ? WHERE id = ?', [JSON.stringify(hashes), user.id]);
    return 'backup';
  }
  return null;
}

// Start (or restart) setting up: a new secret, stored but not yet on.
async function beginSetup(user) {
  if (user.totp_enabled) { const e = new Error('Two-step login is already on. Turn it off first to set it up again.'); e.status = 409; throw e; }
  const secret = totp.generateSecret();
  await execute('UPDATE sys_users SET totp_secret = ?, totp_last_step = NULL WHERE id = ?', [encryptSecret(secret), user.id]);
  const uri = totp.otpauthUri({ issuer: ISSUER(), account: user.username, secret });
  const qr = await require('qrcode').toDataURL(uri, { margin: 1, width: 220 });
  return { secret: totp.formatSecret(secret), uri, qr };
}

// Finish setting up: the first code from the app proves it was scanned. Returns the backup codes.
async function finishSetup(user, code) {
  if (user.totp_enabled) { const e = new Error('Two-step login is already on'); e.status = 409; throw e; }
  if (!user.totp_secret) { const e = new Error('Start the setup first'); e.status = 400; throw e; }
  const step = totp.verify(decryptSecret(user.totp_secret), code);
  if (step == null) { const e = new Error('That code is not right. Check the phone\'s clock and try the newest code.'); e.status = 400; throw e; }
  const codes = totp.generateBackupCodes();
  await execute('UPDATE sys_users SET totp_enabled = 1, totp_last_step = ?, totp_backup = ? WHERE id = ?',
    [step, JSON.stringify(codes.map(totp.hashBackup)), user.id]);
  return codes;
}

async function newBackupCodes(user) {
  const codes = totp.generateBackupCodes();
  await execute('UPDATE sys_users SET totp_backup = ? WHERE id = ?', [JSON.stringify(codes.map(totp.hashBackup)), user.id]);
  return codes;
}

async function turnOff(userId) {
  await execute('UPDATE sys_users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = NULL, totp_backup = NULL WHERE id = ?', [userId]);
}

const status = user => ({
  enabled: !!user.totp_enabled,
  required: required(),
  backup_codes_left: user.totp_enabled ? backupHashes(user).length : 0,
});

module.exports = {
  required, stepToken, readStepToken, loadUser, checkCode, beginSetup, finishSetup, newBackupCodes, turnOff, status,
};
