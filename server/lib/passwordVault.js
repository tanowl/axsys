'use strict';
// Encrypt-at-rest for recoverable secrets — currently the ZKTeco board/device
// comm passwords (devices.password).
//
// System user passwords are one-way bcrypt hashes (routes/auth.js) and never
// touch this module. Only secrets the API must hand back to the hardware
// adapters in plaintext need reversible encryption, and that plaintext is
// revealed to exactly one consumer: the `adapter` API user (routes/devices.js).
//
// AES-256-GCM with a random 12-byte IV per value, keyed by DEVICE_PASSWORD_KEY
// from the environment. Stored as:
//   enc:v1:<base64(iv)>:<base64(authTag)>:<base64(ciphertext)>
// The `enc:v1:` prefix doubles as a format marker: values without it are
// legacy plaintext rows (migrated once by server/bootstrap.js) and are
// returned as-is so nothing breaks mid-upgrade.
//
// ⚠ Key rotation invalidates every stored value (AES-GCM has no KMS/re-key):
// after changing DEVICE_PASSWORD_KEY, re-enter each device's password in the
// UI. When unset, the key is derived from JWT_SECRET (already required in
// docker-compose) so out-of-the-box deployments still get real at-rest
// protection; set DEVICE_PASSWORD_KEY for a dedicated key.
const crypto = require('crypto');

const PREFIX = 'enc:v1:';
const ALGO   = 'aes-256-gcm';

function deriveKey() {
  if (process.env.DEVICE_PASSWORD_KEY) {
    return crypto.createHash('sha256').update(process.env.DEVICE_PASSWORD_KEY).digest();
  }
  // Fall back to JWT_SECRET when a dedicated key is not configured (still a
  // real, per-deployment secret — compose requires it). The final fallback is
  // the same dev constant middleware/auth.js uses for JWT_SECRET.
  const raw = process.env.JWT_SECRET || 'dev-secret-change-in-production';
  if (!process.env.DEVICE_PASSWORD_KEY && !/dev-secret-change-in-production/.test(raw)) {
    console.warn('[passwordVault] DEVICE_PASSWORD_KEY not set — deriving encryption key from JWT_SECRET. Set DEVICE_PASSWORD_KEY in .env for a dedicated key.');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

const KEY = deriveKey();

function encryptSecret(plaintext) {
  if (plaintext == null || plaintext === '') return null;
  const iv     = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, KEY, iv);
  const ct     = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag    = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

// Returns the plaintext, or '' when the value is missing/undecryptable (e.g.
// the key changed). Legacy plaintext rows pass through unchanged.
function decryptSecret(stored) {
  if (stored == null || stored === '') return '';
  if (!stored.startsWith(PREFIX)) return String(stored);
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    console.error('[passwordVault] malformed encrypted value (wrong DEVICE_PASSWORD_KEY?)');
    return '';
  }
  try {
    const decipher = crypto.createDecipheriv(ALGO, KEY, Buffer.from(parts[0], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
  } catch (err) {
    console.error('[passwordVault] decrypt failed — DEVICE_PASSWORD_KEY changed since this value was stored:', err.message);
    return '';
  }
}

function isEncrypted(stored) {
  return typeof stored === 'string' && stored.startsWith(PREFIX);
}

module.exports = { encryptSecret, decryptSecret, isEncrypted, PREFIX };
