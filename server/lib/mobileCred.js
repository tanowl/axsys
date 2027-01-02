'use strict';
// Phone credentials for the BLE door reader (docs/BLE-READER.md).
//
// A phone is a `mobile` token: an ordinary 26-bit card number that the boards
// get through the normal sync. Enrolment binds that number to a key held on the
// phone by signing a small certificate with the AXSYS issuer key. The reader
// checks the certificate and a fresh challenge, then sends the number as a card
// swipe, so access decisions stay on the controller.
//
// The byte layout must match rf-wiegand-bridge src/ble/door_proto.h and
// tools/ble/doorproto.py: big-endian, ECDSA P-256 / SHA-256, raw r||s signatures.
//
//   certificate (144 B) = ver u8 | cred_id u32 | wiegand u32 | not_after u32 | site_id u16
//                         | phone public key 65 B (04||X||Y)  [80-byte body]
//                         | issuer signature 64 B over the body

const crypto = require('crypto');

const VERSION = 1;
const PUB_LEN = 65;
const BODY_LEN = 80;
const CERT_LEN = 144;
const MAX_WIEGAND = 0xFFFFFF;        // 26-bit Wiegand carries 24 data bits

// ── Issuer key ──────────────────────────────────────────────────────────────
// MOBILE_ISSUER_KEY: the P-256 private key as one line of base64 (PKCS#8 DER, from
// `node scripts/mobile-issuer.js` or `issue.py env`), or as PEM with \n escapes.
function parseIssuerKey(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const key = s.includes('BEGIN')
    ? crypto.createPrivateKey(s.replace(/\\n/g, '\n'))
    : crypto.createPrivateKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'pkcs8' });
  const d = key.asymmetricKeyDetails || {};
  if (key.asymmetricKeyType !== 'ec' || d.namedCurve !== 'prime256v1') {
    throw new Error('MOBILE_ISSUER_KEY must be an EC P-256 private key');
  }
  return key;
}

function newIssuerKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return privateKey;
}

function issuerKeyLine(privateKey) {
  return privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

// Uncompressed public point (65 bytes) of a private or public key.
function publicRaw(key) {
  const jwk = crypto.createPublicKey(key).export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
}

// A phone's 65-byte public key (hex or Buffer) as a KeyObject; throws when it is not a point on P-256.
function phoneKeyFromRaw(raw) {
  const b = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || '').trim(), 'hex');
  if (b.length !== PUB_LEN || b[0] !== 4) throw new Error('phone key must be 65 bytes, uncompressed (04…)');
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: b.subarray(1, 33).toString('base64url'), y: b.subarray(33).toString('base64url') },
    format: 'jwk',
  });
}

// ── Certificate ─────────────────────────────────────────────────────────────
function signRaw(privateKey, data) {
  return crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
}

function verifyRaw(publicKey, data, sig) {
  return crypto.verify('sha256', data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig);
}

function buildCert({ issuerKey, credId, wiegand, notAfter, siteId, phonePub }) {
  const pub = Buffer.isBuffer(phonePub) ? phonePub : Buffer.from(phonePub, 'hex');
  phoneKeyFromRaw(pub);                                       // refuses anything that is not a P-256 point
  if (!Number.isInteger(wiegand) || wiegand < 0 || wiegand > MAX_WIEGAND) throw new Error('card number out of 26-bit range');
  const body = Buffer.alloc(BODY_LEN);
  body.writeUInt8(VERSION, 0);
  body.writeUInt32BE(credId >>> 0, 1);
  body.writeUInt32BE(wiegand, 5);
  body.writeUInt32BE(notAfter >>> 0, 9);
  body.writeUInt16BE(siteId & 0xFFFF, 13);
  pub.copy(body, 15);
  return Buffer.concat([body, signRaw(issuerKey, body)]);
}

function parseCert(cert) {
  if (!Buffer.isBuffer(cert) || cert.length !== CERT_LEN) throw new Error(`certificate must be ${CERT_LEN} bytes`);
  return {
    ver: cert.readUInt8(0),
    credId: cert.readUInt32BE(1),
    wiegand: cert.readUInt32BE(5),
    notAfter: cert.readUInt32BE(9),
    siteId: cert.readUInt16BE(13),
    phonePub: cert.subarray(15, BODY_LEN),
    body: cert.subarray(0, BODY_LEN),
    sig: cert.subarray(BODY_LEN),
  };
}

// ── Numbers and dates ───────────────────────────────────────────────────────
// A token number as a 24-bit Wiegand value, or null when it can't be sent as one.
function wiegandOf(number) {
  const s = String(number ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n <= MAX_WIEGAND ? n : null;
}

function cardLabel(n) {
  return `${n >> 16}:${String(n & 0xFFFF).padStart(5, '0')}`;
}

// A random free number in the phone facility: with numbers in a row, the next resident's could be
// guessed and written to a blank card. `used` is a Set of numbers. Cards below 1000 are left for
// numbers typed by hand (bench phones). Returns null when the facility is full.
const FIRST_CARD = 1000;
function pickPhoneNumber(used, facility) {
  const free = [];
  for (let card = FIRST_CARD; card <= 0xFFFF; card++) {
    const n = (facility << 16) | card;
    if (!used.has(n)) free.push(n);
  }
  return free.length ? free[crypto.randomInt(free.length)] : null;
}

// Certificate end: `days` from now, but never past the card's own expiry date (end of that day, UTC).
// The board still enforces the expiry date itself; this only stops an old certificate outliving the card.
function certNotAfter(expiryDate, nowMs, days) {
  let end = Math.floor(nowMs / 1000) + days * 86400;
  if (expiryDate) {
    const d = expiryDate instanceof Date ? expiryDate.toISOString().slice(0, 10) : String(expiryDate).slice(0, 10);
    const t = Date.parse(`${d}T23:59:59Z`);
    if (Number.isFinite(t)) end = Math.min(end, Math.floor(t / 1000));
  }
  return end;
}

// ── Renewal ─────────────────────────────────────────────────────────────────
// The phone signs this with its own key: sha256("AXSYS-RENEW-v1" || certificate). No timestamp:
// a copied request only gets a pass for the same phone's key, which is no use without that phone.
const RENEW_DOMAIN = Buffer.from('AXSYS-RENEW-v1');

// The parsed certificate when it is one of ours and the sender holds its key, else null.
function checkRenewal({ issuerKey, siteId, cert, signature }) {
  try {
    const c = parseCert(cert);
    if (c.ver !== VERSION || c.siteId !== siteId || signature.length !== 64) return null;
    if (!verifyRaw(crypto.createPublicKey(issuerKey), c.body, c.sig)) return null;
    return verifyRaw(phoneKeyFromRaw(c.phonePub), Buffer.concat([RENEW_DOMAIN, cert]), signature) ? c : null;
  } catch (_) {
    return null;
  }
}

// ── Enrolment codes ─────────────────────────────────────────────────────────
// One-time codes: only their SHA-256 is stored, so a database dump can't enrol a phone.
function newEnrolCode() {
  return crypto.randomBytes(16).toString('base64url');
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code || '').trim()).digest('hex');
}

// ── Settings from the environment ───────────────────────────────────────────
function intEnv(env, name, def, min, max) {
  const n = parseInt(env[name], 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

// The site's area, sent to phones at enrolment so the app only watches for doors nearby.
// Null unless both MOBILE_SITE_LAT and MOBILE_SITE_LNG are set and valid.
function geofenceOf(env) {
  const lat = Number(env.MOBILE_SITE_LAT), lng = Number(env.MOBILE_SITE_LNG);
  if (!env.MOBILE_SITE_LAT || !env.MOBILE_SITE_LNG || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng, radius_m: intEnv(env, 'MOBILE_SITE_RADIUS', 300, 100, 5000) };
}

function config(env = process.env) {
  let issuerKey = null;
  let error = null;
  try {
    issuerKey = parseIssuerKey(env.MOBILE_ISSUER_KEY);
  } catch (err) {
    error = err.message;
  }
  return {
    issuerKey,
    error,
    siteId: intEnv(env, 'MOBILE_SITE_ID', 1, 0, 0xFFFF),
    facility: intEnv(env, 'MOBILE_FACILITY', 250, 0, 255),
    certDays: intEnv(env, 'MOBILE_CERT_DAYS', 365, 1, 3650),
    codeMinutes: intEnv(env, 'MOBILE_ENROL_MINUTES', 2 * 24 * 60, 1, 7 * 24 * 60),
    geofence: geofenceOf(env),
  };
}

module.exports = {
  VERSION, PUB_LEN, BODY_LEN, CERT_LEN, MAX_WIEGAND,
  parseIssuerKey, newIssuerKey, issuerKeyLine, publicRaw, phoneKeyFromRaw,
  signRaw, verifyRaw, buildCert, parseCert,
  wiegandOf, cardLabel, pickPhoneNumber, certNotAfter,
  RENEW_DOMAIN, checkRenewal, newEnrolCode, hashCode, config,
};
