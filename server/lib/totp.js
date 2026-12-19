'use strict';
// Time-based one-time codes (RFC 6238 TOTP, RFC 4226 HOTP) for two-step login.
// The 6-digit, 30-second, SHA-1 form every authenticator app supports
// (Microsoft Authenticator, Google Authenticator, 1Password, ...).
const crypto = require('crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('invalid base32 secret');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// A new random secret (160 bits, as RFC 4226 recommends), base32.
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function hotp(key, counter, digits = DIGITS, algo = 'sha1') {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algo, key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

// The code for a base32 secret at a time (ms).
const totp = (secret, ms = Date.now()) => hotp(base32Decode(secret), stepAt(ms));

// Check a code, allowing one step of clock drift either way. Returns the matching time
// step, or null. A step at or before `lastStep` is refused, so a code works only once.
function verify(secret, code, { ms = Date.now(), window = 1, lastStep = null } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secret);
  const now = stepAt(ms);
  for (let s = now - window; s <= now + window; s++) {
    if (lastStep != null && s <= lastStep) continue;
    const want = Buffer.from(hotp(key, s));
    if (crypto.timingSafeEqual(want, Buffer.from(c))) return s;
  }
  return null;
}

// otpauth:// link the authenticator app reads from the QR code.
function otpauthUri({ issuer, account, secret }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${q}`;
}

// The secret grouped in fours for typing in by hand.
const formatSecret = secret => secret.replace(/(.{4})/g, '$1 ').trim();

// ── Backup codes: one-time codes for a lost phone ──
// 10 codes of 10 characters (about 50 bits each), stored only as SHA-256 hashes.
const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';   // no 0/o, 1/l/i
const normBackup = code => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hashBackup = code => crypto.createHash('sha256').update(normBackup(code)).digest('hex');

function generateBackupCodes(n = 10) {
  const codes = [];
  for (let i = 0; i < n; i++) {
    let s = '';
    for (const b of crypto.randomBytes(10)) s += BACKUP_ALPHABET[b % BACKUP_ALPHABET.length];
    codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return codes;
}

// Index of the stored hash a backup code matches, or -1.
function matchBackup(hashes, code) {
  if (normBackup(code).length !== 10) return -1;
  const h = hashBackup(code);
  return (hashes || []).findIndex(x => x === h);
}

module.exports = {
  generateSecret, totp, verify, hotp, base32Encode, base32Decode, otpauthUri, formatSecret, stepAt,
  generateBackupCodes, hashBackup, matchBackup, STEP_SECONDS,
};
