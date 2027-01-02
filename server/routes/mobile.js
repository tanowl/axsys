'use strict';
// Phone credentials for the BLE door reader (docs/BLE-READER.md, docs/BLE-PILOT.md).
//
// Staff (signed in):
//   GET  /api/mobile/config                  is it set up; issuer public key and the reader's serial command
//   GET  /api/mobile/next-number             a random unused number in the phone facility, for a new phone token
//   GET  /api/mobile/tokens/:tid             enrolment state of one phone token
//   POST /api/mobile/tokens/:tid/enrol-code  one-time code + QR for the phone page
//   POST /api/mobile/tokens/:tid/move        new number + code, for a different phone; the old phone stops working
// The phone (no sign-in; the one-time code is the authority):
//   POST /api/mobile/enrol                   { code, public_key, device_name } -> certificate
//   POST /api/mobile/renew                   { certificate, signature } -> new certificate, same phone and number
//
// A number is given to one phone, once (lib/mobileNumbers). The reader can't revoke a certificate,
// so another phone always means another number: the boards stop accepting the old one.
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const router = require('../lib/asyncRouter').asyncRouter();
const { query, execute, transaction } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const mc = require('../lib/mobileCred');
const { everIssued, pickFreeNumber } = require('../lib/mobileNumbers');
const { MEMBERSHIP } = require('../lib/cardGroups');

const PATH_PREFIX = process.env.PATH_PREFIX || '/axsys';

let cfg = mc.config();
if (cfg.error) console.error(`[mobile] MOBILE_ISSUER_KEY ignored: ${cfg.error}`);
// Tests swap the settings without touching the environment.
function setConfigForTest(c) { cfg = c; }

function notSetUp(res) {
  return res.status(503).json({ error: 'Phone credentials are not set up on this server (MOBILE_ISSUER_KEY)' });
}

// Signed-in staff who may change cards (the same rule as the Personnel screen).
function requireEditor(req, res, next) {
  if (!['Admin', 'Operator'].includes(req.user && req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  next();
}

async function phoneToken(tid) {
  const rows = await query(
    `SELECT t.id, t.person_id, t.type, t.number, t.status, t.expiry_date, t.label, p.first_name, p.active AS person_active
     FROM tokens t JOIN persons p ON p.id = t.person_id WHERE t.id = ?`, [tid]);
  return rows[0] || null;
}

// The phone currently enrolled for this token's CURRENT number (a credential for an old number doesn't count).
async function enrolledFor(token) {
  const w = mc.wiegandOf(token.number);
  const rows = await query('SELECT device_name, enrolled_at, not_after, wiegand, public_key FROM mobile_credentials WHERE token_id = ?', [token.id]);
  return rows.length && w !== null && Number(rows[0].wiegand) === w ? rows[0] : null;
}

// Where the phone page lives, for the QR code: the address the operator's browser is using
// (checked against this request's host), else APP_URL, else this request.
function phonePageBase(req) {
  const given = String((req.body && req.body.base_url) || '');
  try {
    const u = new URL(given);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && u.host === req.get('host')) {
      return `${u.origin}${u.pathname.replace(/\/?$/, '/')}`;
    }
  } catch (_) {}
  if (process.env.APP_URL) return `${process.env.APP_URL.replace(/\/$/, '')}/`;
  return `${req.protocol}://${req.get('host')}${PATH_PREFIX}/`;
}

router.get('/config', requireAuth, async (req, res) => {
  if (!cfg.issuerKey) return res.json({ enabled: false, error: cfg.error || null, facility: cfg.facility, site_id: cfg.siteId });
  const pub = mc.publicRaw(cfg.issuerKey).toString('hex');
  res.json({
    enabled: true, facility: cfg.facility, site_id: cfg.siteId, cert_days: cfg.certDays,
    issuer_public_key: pub,
    reader_commands: [`issuer ${pub}`, `site ${cfg.siteId}`],
  });
});

router.get('/next-number', requireAuth, requireEditor, async (req, res) => {
  const n = await pickFreeNumber(cfg.facility);
  if (n === null) return res.status(409).json({ error: `Phone facility ${cfg.facility} is full` });
  res.json({ number: String(n), facility_code: String(cfg.facility), label: mc.cardLabel(n) });
});

router.get('/tokens/:tid', requireAuth, async (req, res) => {
  const t = await phoneToken(req.params.tid);
  if (!t || t.type !== 'mobile') return res.status(404).json({ error: 'Phone token not found' });
  const cred = await enrolledFor(t);
  const pending = await query(
    'SELECT expires_at FROM mobile_enrol_codes WHERE token_id = ? AND wiegand = ? AND used_at IS NULL AND expires_at > NOW() ORDER BY id DESC LIMIT 1', [t.id, mc.wiegandOf(t.number)]);
  res.json({
    enabled: !!cfg.issuerKey,
    card: mc.wiegandOf(t.number) !== null ? mc.cardLabel(mc.wiegandOf(t.number)) : null,
    enrolled: !!cred,
    number_used: !!cred || await everIssued(t.number),   // a phone had this number: another one needs "move"
    device_name: cred ? cred.device_name : null,
    enrolled_at: cred ? cred.enrolled_at : null,
    not_after: cred ? cred.not_after : null,
    code_pending_until: pending.length ? pending[0].expires_at : null,
  });
});

// The phone token when it can be set up, else null with the refusal already sent.
async function setupToken(req, res) {
  const t = await phoneToken(req.params.tid);
  if (!t || t.type !== 'mobile') { res.status(404).json({ error: 'Phone token not found' }); return null; }
  if (t.status !== 'active' || !t.person_active) { res.status(400).json({ error: 'The card and the person must both be active' }); return null; }
  return t;
}

// A new one-time code for this card number. Only the newest code for a token works.
async function saveCode(conn, tokenId, wiegand, username) {
  const code = mc.newEnrolCode();
  await conn.query('DELETE FROM mobile_enrol_codes WHERE token_id = ? AND used_at IS NULL', [tokenId]);
  await conn.query(
    'INSERT INTO mobile_enrol_codes (token_id, wiegand, code_hash, expires_at, created_by) VALUES (?, ?, ?, NOW() + INTERVAL ? MINUTE, ?)',
    [tokenId, wiegand, mc.hashCode(code), cfg.codeMinutes, username || null]);
  return code;
}

async function codeReply(req, code) {
  const url = `${phonePageBase(req)}phone/#code=${code}`;
  return { code, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 240 }), minutes: cfg.codeMinutes };
}

router.post('/tokens/:tid/enrol-code', requireAuth, requireEditor, async (req, res) => {
  if (!cfg.issuerKey) return notSetUp(res);
  const t = await setupToken(req, res);
  if (!t) return;
  const wiegand = mc.wiegandOf(t.number);
  if (wiegand === null) {
    return res.status(400).json({ error: `Card number ${t.number} can't be sent by a phone reader (it must be 0-16777215)` });
  }
  if (await everIssued(wiegand)) {
    return res.status(409).json({ error: 'A phone has already been set up with this card number. Use "Move to new phone" to set up another one.' });
  }
  const code = await transaction(conn => saveCode(conn, t.id, wiegand, req.user.username));
  await audit(req, 'Phone enrolment code', `Token id:${t.id} card ${t.number}, valid ${cfg.codeMinutes} min`);
  res.json(await codeReply(req, code));
});

// Boards this card opens doors on that wait for someone to press "Apply changes now".
async function boardsNotAutomatic(t) {
  return (await query(`
    SELECT DISTINCT dev.name FROM doors d JOIN devices dev ON dev.id = d.device_id
    WHERE dev.sync_apply = 0 AND d.id IN (
      SELECT gd.door_id FROM access_group_doors gd JOIN ${MEMBERSHIP} m ON m.group_id = gd.group_id WHERE m.token_id = ?
      UNION SELECT door_id FROM access_rules WHERE person_id = ?)
    ORDER BY dev.name`, [t.id, t.person_id])).map(d => d.name);
}

// Another phone for the same card: new number (so the old phone stops) and a code, in one step.
// Access groups, hours, board pin, label and dates stay as they are.
router.post('/tokens/:tid/move', requireAuth, requireEditor, async (req, res) => {
  if (!cfg.issuerKey) return notSetUp(res);
  const t = await setupToken(req, res);
  if (!t) return;
  const n = await pickFreeNumber(cfg.facility);
  if (n === null) return res.status(409).json({ error: `Phone facility ${cfg.facility} is full` });
  const code = await transaction(async conn => {
    const r = await conn.query(
      'UPDATE tokens SET number = ?, facility_code = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND number = ?',
      [String(n), String(cfg.facility), t.id, t.number]);
    return Number(r.affectedRows) === 1 ? saveCode(conn, t.id, n, req.user.username) : null;
  });
  if (!code) return res.status(409).json({ error: 'This card was changed by someone else just now. Close this and try again.' });
  require('../lib/syncApply').requestSync('phone moved');   // the old number comes off the boards, the new one goes on
  await audit(req, 'Moved phone', `Token id:${t.id} card ${t.number} -> ${n}, code valid ${cfg.codeMinutes} min`);
  res.json({ ...await codeReply(req, code), number: String(n), card: mc.cardLabel(n), sync_off: await boardsNotAutomatic(t) });
});

// The phone page calls this without signing in, so it is rate limited and says as little as possible.
const enrolLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.MOBILE_ENROL_LIMIT) || 10,   // per address per 15 minutes
  message: { error: 'Too many attempts, please try again later' },
});

const BAD_CODE = 'This enrolment code is not valid. It may have expired or already been used: ask for a new one.';

router.post('/enrol', enrolLimiter, async (req, res) => {
  if (!cfg.issuerKey) return notSetUp(res);
  const { code, public_key: publicKey } = req.body || {};
  const deviceName = String((req.body && req.body.device_name) || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 64) || null;
  if (!code || !publicKey) return res.status(400).json({ error: 'code and public_key required' });
  let pub;
  try {
    pub = Buffer.from(String(publicKey).trim(), 'hex');
    mc.phoneKeyFromRaw(pub);
  } catch (_) {
    return res.status(400).json({ error: 'public_key must be a P-256 public key (130 hex digits starting 04)' });
  }

  const rows = await query(
    `SELECT c.id, c.token_id, c.wiegand FROM mobile_enrol_codes c
     WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at > NOW()`, [mc.hashCode(code)]);
  if (!rows.length) return res.status(400).json({ error: BAD_CODE });
  const t = await phoneToken(rows[0].token_id);
  const wiegand = t && mc.wiegandOf(t.number);
  if (!t || t.type !== 'mobile' || t.status !== 'active' || !t.person_active || wiegand === null
      || Number(rows[0].wiegand) !== wiegand) {          // the card has had a new number since
    return res.status(400).json({ error: BAD_CODE });
  }

  const notAfter = mc.certNotAfter(t.expiry_date, Date.now(), cfg.certDays);
  const cert = mc.buildCert({ issuerKey: cfg.issuerKey, credId: t.id, wiegand, notAfter, siteId: cfg.siteId, phonePub: pub });
  const used = await transaction(async conn => {
    // Spend the code first: of two phones racing with one code, only one gets a certificate.
    // It stays spent if the number turns out to have been used: it could never work.
    const r = await conn.query('UPDATE mobile_enrol_codes SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [rows[0].id]);
    if (Number(r.affectedRows) !== 1) return false;
    const fresh = await conn.query('INSERT IGNORE INTO mobile_numbers (wiegand, token_id) VALUES (?, ?)', [wiegand, t.id]);
    if (Number(fresh.affectedRows) !== 1) return false;
    await conn.query(
      `INSERT INTO mobile_credentials (token_id, public_key, wiegand, device_name, not_after, enrolled_at)
       VALUES (?, ?, ?, ?, FROM_UNIXTIME(?), NOW())
       ON DUPLICATE KEY UPDATE public_key = VALUES(public_key), wiegand = VALUES(wiegand),
         device_name = VALUES(device_name), not_after = VALUES(not_after), enrolled_at = NOW()`,
      [t.id, pub, wiegand, deviceName, notAfter]);
    return true;
  });
  if (!used) return res.status(400).json({ error: BAD_CODE });

  await audit(req, 'Enrolled phone', `Token id:${t.id} card ${t.number}${deviceName ? ` (${deviceName})` : ''}`);
  res.json({
    certificate: cert.toString('base64'),
    card: mc.cardLabel(wiegand),
    not_after: new Date(notAfter * 1000).toISOString(),
    site_id: cfg.siteId,
    geofence: cfg.geofence,
    name: t.first_name,
    label: t.label || null,
  });
});

// ── Renewal: the phone asks by itself before its certificate runs out (or after, if it was off) ──
const renewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.MOBILE_RENEW_LIMIT) || 60,   // per address: many phones share the building's Wi-Fi
  message: { error: 'Too many attempts, please try again later' },
});

router.post('/renew', renewLimiter, async (req, res) => {
  if (!cfg.issuerKey) return notSetUp(res);
  const { certificate, signature } = req.body || {};
  if (typeof certificate !== 'string' || typeof signature !== 'string') {
    return res.status(400).json({ error: 'certificate and signature required' });
  }
  const c = mc.checkRenewal({
    issuerKey: cfg.issuerKey, siteId: cfg.siteId,
    cert: Buffer.from(certificate, 'base64'), signature: Buffer.from(signature, 'base64'),
  });
  if (!c) return res.status(400).json({ error: 'This pass could not be checked' });

  // Only the phone set up now, for the number the card has now.
  const t = await phoneToken(c.credId);
  const cred = t && await enrolledFor(t);
  const notAfter = t ? mc.certNotAfter(t.expiry_date, Date.now(), cfg.certDays) : 0;
  const ok = t && t.type === 'mobile' && t.status === 'active' && t.person_active && cred
    && Number(cred.wiegand) === c.wiegand && c.phonePub.equals(Buffer.from(cred.public_key))
    && notAfter * 1000 > Date.now();
  if (!ok) return res.status(403).json({ error: 'This pass is no longer active: ask for a new setup code' });

  const cert = mc.buildCert({ issuerKey: cfg.issuerKey, credId: t.id, wiegand: c.wiegand, notAfter, siteId: cfg.siteId, phonePub: c.phonePub });
  await execute('UPDATE mobile_credentials SET not_after = FROM_UNIXTIME(?) WHERE token_id = ? AND wiegand = ?', [notAfter, t.id, c.wiegand]);
  await audit(req, 'Renewed phone pass', `Token id:${t.id} card ${t.number}, valid until ${new Date(notAfter * 1000).toISOString().slice(0, 10)}`);
  res.json({ certificate: cert.toString('base64'), not_after: new Date(notAfter * 1000).toISOString(), geofence: cfg.geofence });
});

module.exports = router;
module.exports.setConfigForTest = setConfigForTest;
module.exports.phonePageBase = phonePageBase;
