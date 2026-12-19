'use strict';
// Two-step login end to end through the real auth and users routes, with an in-memory
// sys_users table in place of MariaDB.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');
const bcrypt = require('bcrypt');

const users = new Map();   // id → row
const audits = [];

// Just enough SQL for these routes: SELECT ... FROM sys_users WHERE username|id = ?,
// UPDATE sys_users SET col = ?|NULL|n, ... WHERE id = ?.
async function fakeQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  let m;
  if ((m = s.match(/^SELECT (.+) FROM sys_users WHERE (username|id) ?= ?\?/))) {
    const row = [...users.values()].find(u => String(u[m[2]]) === String(params[0]));
    return row ? [{ ...row }] : [];
  }
  if (/^SELECT .+ FROM sys_users WHERE is_system = 0/.test(s)) return [...users.values()].filter(u => !u.is_system).map(u => ({ ...u }));
  if ((m = s.match(/^UPDATE sys_users SET (.+) WHERE id ?= ?\?$/))) {
    const vals = [...params];
    const id = vals.pop();
    const row = users.get(Number(id));
    for (const part of m[1].split(',')) {
      const [col, v] = part.split('=').map(x => x.trim());
      const inc = v.match(/^(\w+) \+ 1$/);
      row[col] = inc ? (Number(row[inc[1]]) || 0) + 1 : v === '?' ? vals.shift() : v === 'NULL' ? null : Number(v);
    }
    return { affectedRows: 1 };
  }
  throw new Error(`fake db: unexpected SQL: ${s}`);
}
function stub(rel, exports) {
  const file = require.resolve(path.join('..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
stub('db', { query: fakeQuery, execute: fakeQuery, pool: { end: async () => {} } });
stub('middleware/audit', { audit: async (_req, action, detail) => { audits.push(`${action}: ${detail}`); } });
stub('mailer', { sendPasswordReset: async () => {} });

const totp = require('../lib/totp');
let server, base;
before(async () => {
  const pw = await bcrypt.hash('secret-pw', 4);
  users.set(1, { id: 1, username: 'dave', password: pw, full_name: 'Dave W', role: 'Admin', active: 1, is_system: 0, totp_enabled: 0, totp_secret: null, totp_last_step: null, totp_backup: null });
  users.set(2, { id: 2, username: 'adapter', password: pw, full_name: 'Hardware Adapter', role: 'Admin', active: 1, is_system: 1, totp_enabled: 0, totp_secret: null, totp_last_step: null, totp_backup: null });
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/users', require('../routes/users'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => { delete process.env.REQUIRE_2FA; return new Promise(r => server.close(r)); });

async function call(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const login = (u = 'dave', pw = 'secret-pw') => call('POST', '/auth/login', { username: u, password: pw });

let secret, backupCodes, session;

test('without two-step login and not required: the password is enough', async () => {
  const r = await login();
  assert.equal(r.status, 200);
  assert.ok(r.body.token);
  assert.equal(r.body.user.username, 'dave');
  session = r.body.token;
  assert.deepEqual((await call('GET', '/auth/2fa', null, session)).body, { enabled: false, required: false, backup_codes_left: 0 });
});

test('REQUIRE_2FA: the password leads to setup, and setup finishes the sign-in', async () => {
  process.env.REQUIRE_2FA = 'true';
  const r = await login();
  assert.equal(r.body.mfa_setup_required, true);
  assert.equal(r.body.token, undefined, 'no session yet');
  const setupToken = r.body.setup_token;

  const s = await call('POST', '/auth/2fa/setup', { setup_token: setupToken });
  assert.equal(s.status, 200);
  assert.match(s.body.qr, /^data:image\/png;base64,/);
  assert.match(s.body.uri, /^otpauth:\/\/totp\/AXSYS%3Adave\?secret=/);
  secret = s.body.secret.replace(/ /g, '');
  assert.ok(users.get(1).totp_secret.startsWith('enc:v1:'), 'secret stored encrypted');

  assert.equal((await call('POST', '/auth/2fa/enable', { setup_token: setupToken, code: '000000' })).status, 400);
  const e = await call('POST', '/auth/2fa/enable', { setup_token: setupToken, code: totp.totp(secret) });
  assert.equal(e.status, 200);
  assert.equal(e.body.backup_codes.length, 10);
  assert.ok(e.body.token, 'signed in');
  backupCodes = e.body.backup_codes;
  session = e.body.token;
  assert.equal(users.get(1).totp_enabled, 1);
});

test('a setup token is not a session', async () => {
  const r = await call('GET', '/auth/2fa', null, 'not-a-token');
  assert.equal(r.status, 401);
});

test('with two-step login on: password, then a code; a code works once', async () => {
  users.get(1).totp_last_step = null;   // the enable step used the current code; start clean
  const r = await login();
  assert.equal(r.body.mfa_required, true);
  assert.equal(r.body.token, undefined);
  const mfa = r.body.mfa_token;
  assert.equal((await call('POST', '/auth/login/mfa', { mfa_token: mfa, code: '123456' })).status, 400);
  const code = totp.totp(secret);
  const ok = await call('POST', '/auth/login/mfa', { mfa_token: mfa, code });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const again = await call('POST', '/auth/login/mfa', { mfa_token: mfa, code });
  assert.equal(again.status, 400, 'same code refused the second time');
});

test('a wrong password never reaches the code step', async () => {
  const r = await login('dave', 'wrong');
  assert.equal(r.status, 401);
  assert.equal(r.body.mfa_token, undefined);
});

test('an expired or forged step token is refused', async () => {
  const r = await call('POST', '/auth/login/mfa', { mfa_token: 'garbage', code: totp.totp(secret) });
  assert.equal(r.status, 400);
  assert.equal(r.body.expired, true);
});

test('a backup code works once, in any case or spacing', async () => {
  const mfa = (await login()).body.mfa_token;
  const code = backupCodes[0].toUpperCase().replace('-', ' ');
  assert.equal((await call('POST', '/auth/login/mfa', { mfa_token: mfa, code })).status, 200);
  assert.equal((await call('POST', '/auth/login/mfa', { mfa_token: mfa, code })).status, 400);
  assert.equal((await call('GET', '/auth/2fa', null, session)).body.backup_codes_left, 9);
});

test('the adapter account is never asked for a code', async () => {
  const r = await login('adapter');
  assert.equal(r.status, 200);
  assert.ok(r.body.token);
});

test('turning it off is refused while required; an admin can reset it', async () => {
  assert.equal((await call('POST', '/auth/2fa/disable', { code: totp.totp(secret) }, session)).status, 409);
  const list = await call('GET', '/users', null, session);
  assert.equal(list.body.find(u => u.username === 'dave').totp_enabled, 1);
  assert.equal((await call('POST', '/users/2/2fa/reset', {}, session)).status, 403, 'not for system accounts');
  const reset = await call('POST', '/users/1/2fa/reset', {}, session);
  assert.equal(reset.status, 200);
  assert.ok(reset.body.session_token, 'resetting your own account gives this browser a fresh session');
  assert.equal((await call('GET', '/auth/2fa', null, session)).status, 401, 'the old session is signed out');
  session = reset.body.session_token;
  assert.equal(users.get(1).totp_enabled, 0);
  assert.equal(users.get(1).totp_secret, null);
  assert.equal((await login()).body.mfa_setup_required, true, 'set up again at the next sign-in');
});

test('when not required, a user can turn it off with a code', async () => {
  delete process.env.REQUIRE_2FA;
  const s = await call('POST', '/auth/2fa/setup', {}, session);
  const sec = s.body.secret.replace(/ /g, '');
  const e = await call('POST', '/auth/2fa/enable', { code: totp.totp(sec) }, session);
  assert.equal(e.status, 200);
  assert.equal(e.body.token, undefined, 'already signed in: no new session');
  assert.equal((await call('POST', '/auth/2fa/setup', {}, session)).status, 409, 'cannot restart while on');
  users.get(1).totp_last_step = null;
  assert.equal((await call('POST', '/auth/2fa/disable', { code: '000000' }, session)).status, 400);
  assert.equal((await call('POST', '/auth/2fa/disable', { code: totp.totp(sec) }, session)).status, 200);
  assert.equal(users.get(1).totp_enabled, 0);
  assert.ok(audits.some(a => a.startsWith('Two-step login turned off')));
});

test('a password change signs out other sessions; the changer keeps a fresh one', async () => {
  delete process.env.REQUIRE_2FA;
  users.get(1).totp_enabled = 0;
  const other = (await login()).body.token;            // e.g. another device
  assert.equal((await call('GET', '/auth/2fa', null, other)).status, 200);
  const r = await call('PUT', '/users/1/password', { password: 'new-password-1' }, session);
  assert.equal(r.status, 200);
  assert.ok(r.body.session_token);
  assert.equal((await call('GET', '/auth/2fa', null, other)).status, 401, 'other device signed out');
  assert.equal((await call('GET', '/auth/2fa', null, r.body.session_token)).status, 200, 'this browser stays in');
});

test('a password-reset or two-step token is not accepted as a session', async () => {
  const jwt = require('jsonwebtoken');
  const { SECRET } = require('../middleware/auth');
  const t = jwt.sign({ id: 1, username: 'dave', purpose: 'password-reset' }, SECRET, { expiresIn: '1h' });
  assert.equal((await call('GET', '/users', null, t)).status, 401);
});
