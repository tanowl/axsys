'use strict';
// Phone enrolment routes (routes/mobile.js) against an in-memory fake database:
// code -> certificate, single use, one phone per card number, refusals.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const mc = require('../lib/mobileCred');
process.env.MOBILE_ENROL_LIMIT = '1000';   // the tests make more enrol calls than the real limit allows

// ── fake database ──
const tokens = new Map();        // id -> { id, person_id, type, number, status, expiry_date, label, first_name, person_active }
let creds = new Map();           // token_id -> { public_key, wiegand, device_name, not_after, enrolled_at }
let codes = [];                  // { id, token_id, code_hash, expires_ms, used }
let nextCodeId = 1;

function fakeQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  if (/FROM tokens t JOIN persons p ON p.id = t.person_id WHERE t.id = \?/.test(s)) {
    const t = tokens.get(Number(params[0]));
    return t ? [{ ...t }] : [];
  }
  if (/FROM mobile_credentials WHERE token_id = \?/.test(s)) {
    const c = creds.get(Number(params[0]));
    return c ? [{ ...c }] : [];
  }
  if (/FROM mobile_enrol_codes WHERE token_id = \? AND used_at IS NULL AND expires_at > NOW\(\)/.test(s)) {
    return codes.filter(c => c.token_id === Number(params[0]) && !c.used && c.expires_ms > Date.now())
      .map(c => ({ expires_at: new Date(c.expires_ms) }));
  }
  if (/FROM mobile_enrol_codes c WHERE c.code_hash = \?/.test(s)) {
    return codes.filter(c => c.code_hash === params[0] && !c.used && c.expires_ms > Date.now())
      .map(c => ({ id: c.id, token_id: c.token_id }));
  }
  if (/^SELECT number FROM tokens WHERE number REGEXP/.test(s)) {
    return [...tokens.values()].filter(t => /^\d+$/.test(t.number) && Number(t.number) >= params[0] && Number(t.number) <= params[1])
      .map(t => ({ number: t.number }));
  }
  if (/^DELETE FROM mobile_enrol_codes WHERE token_id = \? AND used_at IS NULL/.test(s)) {
    codes = codes.filter(c => !(c.token_id === Number(params[0]) && !c.used));
    return { affectedRows: 1 };
  }
  if (/^INSERT INTO mobile_enrol_codes/.test(s)) {
    codes.push({ id: nextCodeId++, token_id: Number(params[0]), code_hash: params[1], expires_ms: Date.now() + params[2] * 60000, used: false });
    return { affectedRows: 1 };
  }
  if (/^UPDATE mobile_enrol_codes SET used_at = NOW\(\) WHERE id = \? AND used_at IS NULL/.test(s)) {
    const c = codes.find(x => x.id === Number(params[0]) && !x.used);
    if (c) c.used = true;
    return { affectedRows: c ? 1 : 0 };
  }
  if (/^INSERT INTO mobile_credentials/.test(s)) {
    creds.set(Number(params[0]), { public_key: params[1], wiegand: params[2], device_name: params[3], not_after: new Date(params[4] * 1000), enrolled_at: new Date() });
    return { affectedRows: 1 };
  }
  throw new Error(`unexpected SQL in test: ${s}`);
}

function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('db', {
  query: async (...a) => fakeQuery(...a), execute: async (...a) => fakeQuery(...a),
  transaction: async fn => fn({ query: async (...a) => fakeQuery(...a) }), pool: { end: async () => {} },
});
let role = 'Operator';
stub('middleware/auth', { requireAuth: (req, _res, next) => { req.user = { id: 1, username: 'test', role }; next(); }, requireAdmin: (_q, _s, n) => n(), SECRET: 'x' });
stub('middleware/audit', { audit: async () => {} });

const issuer = mc.newIssuerKey();
const baseCfg = { issuerKey: issuer, error: null, siteId: 4, facility: 250, certDays: 365, codeMinutes: 30 };
let routes, server, base;

before(async () => {
  const express = require('express');
  routes = require('../routes/mobile');
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/mobile', routes);
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/mobile`;
});
after(() => new Promise(r => server.close(r)));

beforeEach(() => {
  tokens.clear();
  tokens.set(10, { id: 10, person_id: 1, type: 'mobile', number: '16384001', status: 'active', expiry_date: null, label: 'Phone', first_name: 'Sam', person_active: 1 });
  tokens.set(11, { id: 11, person_id: 1, type: 'card', number: '1117180', status: 'active', expiry_date: null, label: null, first_name: 'Sam', person_active: 1 });
  creds = new Map();
  codes = [];
  role = 'Operator';
  routes.setConfigForTest({ ...baseCfg });
});

async function call(method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const phoneKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pubHex = k => mc.publicRaw(k.privateKey).toString('hex');

test('code -> certificate the reader accepts', async () => {
  const c = await call('POST', '/tokens/10/enrol-code', { base_url: `${base.replace('/api/mobile', '')}/axsys/` });
  assert.equal(c.status, 200);
  assert.match(c.body.url, /\/axsys\/phone\/#code=[A-Za-z0-9_-]{22}$/);
  assert.match(c.body.qr, /^data:image\/png;base64,/);

  const k = phoneKey();
  const e = await call('POST', '/enrol', { code: c.body.code, public_key: pubHex(k), device_name: 'Pixel 8' });
  assert.equal(e.status, 200);
  assert.equal(e.body.card, '250:00001');
  const cert = mc.parseCert(Buffer.from(e.body.certificate, 'base64'));
  assert.equal(cert.credId, 10);
  assert.equal(cert.wiegand, 16384001);
  assert.equal(cert.siteId, 4);
  assert.deepEqual(cert.phonePub, mc.publicRaw(k.privateKey));
  assert.ok(mc.verifyRaw(crypto.createPublicKey(issuer), cert.body, cert.sig));
  assert.equal(creds.get(10).device_name, 'Pixel 8');
});

test('a code works once', async () => {
  const c = await call('POST', '/tokens/10/enrol-code', {});
  assert.equal((await call('POST', '/enrol', { code: c.body.code, public_key: pubHex(phoneKey()) })).status, 200);
  const again = await call('POST', '/enrol', { code: c.body.code, public_key: pubHex(phoneKey()) });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /not valid/);
});

test('only the newest code for a token works', async () => {
  const first = await call('POST', '/tokens/10/enrol-code', {});
  const second = await call('POST', '/tokens/10/enrol-code', {});
  assert.equal((await call('POST', '/enrol', { code: first.body.code, public_key: pubHex(phoneKey()) })).status, 400);
  assert.equal((await call('POST', '/enrol', { code: second.body.code, public_key: pubHex(phoneKey()) })).status, 200);
});

test('one phone per card number; a new number allows a new phone', async () => {
  const c = await call('POST', '/tokens/10/enrol-code', {});
  await call('POST', '/enrol', { code: c.body.code, public_key: pubHex(phoneKey()) });
  const blocked = await call('POST', '/tokens/10/enrol-code', {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /Replace card/);

  tokens.get(10).number = '16384002';               // Replace card: the old phone's number is dropped from the boards
  const status = await call('GET', '/tokens/10');
  assert.equal(status.body.enrolled, false);
  assert.equal((await call('POST', '/tokens/10/enrol-code', {})).status, 200);
});

test('refusals: not a phone token, inactive, bad key, number too big, not set up, no edit role', async () => {
  assert.equal((await call('POST', '/tokens/11/enrol-code', {})).status, 404);
  tokens.get(10).status = 'lost';
  assert.equal((await call('POST', '/tokens/10/enrol-code', {})).status, 400);
  tokens.get(10).status = 'active';

  const c = await call('POST', '/tokens/10/enrol-code', {});
  assert.equal((await call('POST', '/enrol', { code: c.body.code, public_key: '04' + '00'.repeat(64) })).status, 400);
  tokens.get(10).person_active = 0;                    // person deactivated after the code was made
  assert.equal((await call('POST', '/enrol', { code: c.body.code, public_key: pubHex(phoneKey()) })).status, 400);
  tokens.get(10).person_active = 1;

  tokens.get(10).number = '16777216';
  assert.equal((await call('POST', '/tokens/10/enrol-code', {})).status, 400);
  tokens.get(10).number = '16384001';

  role = 'Viewer';
  assert.equal((await call('POST', '/tokens/10/enrol-code', {})).status, 403);
  role = 'Operator';

  routes.setConfigForTest({ ...baseCfg, issuerKey: null });
  assert.equal((await call('POST', '/tokens/10/enrol-code', {})).status, 503);
  assert.equal((await call('POST', '/enrol', { code: 'x', public_key: pubHex(phoneKey()) })).status, 503);
  assert.equal((await call('GET', '/config')).body.enabled, false);
});

test('config gives the reader commands; next number skips numbers in use', async () => {
  const cfg = await call('GET', '/config');
  assert.equal(cfg.body.enabled, true);
  assert.deepEqual(cfg.body.reader_commands, [`issuer ${mc.publicRaw(issuer).toString('hex')}`, 'site 4']);
  const n = await call('GET', '/next-number');
  assert.equal(n.body.number, '16384002');
  assert.equal(n.body.label, '250:00002');
});

test('the QR link uses the browser address only when it is this host', () => {
  const req = (host, baseUrl) => ({ body: { base_url: baseUrl }, get: () => host, protocol: 'https' });
  assert.equal(routes.phonePageBase(req('door.example', 'https://door.example/axsys/')), 'https://door.example/axsys/');
  assert.equal(routes.phonePageBase(req('door.example', 'https://door.example/axsys')), 'https://door.example/axsys/');
  const saved = process.env.APP_URL;
  delete process.env.APP_URL;
  assert.equal(routes.phonePageBase(req('door.example', 'https://evil.example/')), 'https://door.example/axsys/');
  assert.equal(routes.phonePageBase(req('door.example', 'javascript:alert(1)')), 'https://door.example/axsys/');
  if (saved !== undefined) process.env.APP_URL = saved;
});
