'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const t = require('../lib/totp');

// RFC 6238 Appendix B, SHA-1 key "12345678901234567890", 8 digits.
const RFC_KEY = Buffer.from('12345678901234567890');
const RFC = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
  [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];

test('HOTP/TOTP match the RFC 6238 test vectors', () => {
  for (const [secs, code] of RFC) assert.equal(t.hotp(RFC_KEY, Math.floor(secs / 30), 8), code, `t=${secs}`);
});

test('RFC 4226 HOTP vectors (6 digits)', () => {
  const want = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  want.forEach((code, i) => assert.equal(t.hotp(RFC_KEY, i), code));
});

test('base32 round trip, and the RFC key in base32', () => {
  assert.equal(t.base32Encode(RFC_KEY), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(t.base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), RFC_KEY);
  const s = t.generateSecret();
  assert.match(s, /^[A-Z2-7]{32}$/);
  assert.equal(t.base32Encode(t.base32Decode(s)), s);
});

test('verify accepts the current code and one step of drift, once', () => {
  const s = t.generateSecret();
  const ms = 1_800_000_000_000;
  const now = t.stepAt(ms);
  assert.equal(t.verify(s, t.totp(s, ms), { ms }), now);
  assert.equal(t.verify(s, t.totp(s, ms - 30_000), { ms }), now - 1, 'previous step accepted');
  assert.equal(t.verify(s, t.totp(s, ms + 30_000), { ms }), now + 1, 'next step accepted');
  assert.equal(t.verify(s, t.totp(s, ms - 90_000), { ms }), null, 'too old');
  assert.equal(t.verify(s, t.totp(s, ms), { ms, lastStep: now }), null, 'replay refused');
  assert.equal(t.verify(s, '12345', { ms }), null);
  assert.equal(t.verify(s, 'abcdef', { ms }), null);
  assert.equal(t.verify(s, ` ${t.totp(s, ms).slice(0, 3)} ${t.totp(s, ms).slice(3)} `, { ms }), now, 'spaces ignored');
});

test('otpauth URI', () => {
  const u = t.otpauthUri({ issuer: 'AXSYS', account: 'dave', secret: 'ABCD' });
  assert.equal(u, 'otpauth://totp/AXSYS%3Adave?secret=ABCD&issuer=AXSYS&algorithm=SHA1&digits=6&period=30');
  assert.equal(t.formatSecret('ABCDEFGHIJ'), 'ABCD EFGH IJ');
});

test('backup codes: random, hashed, matched loosely', () => {
  const codes = t.generateBackupCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  const hashes = codes.map(t.hashBackup);
  assert.equal(t.matchBackup(hashes, codes[3]), 3);
  assert.equal(t.matchBackup(hashes, codes[3].toUpperCase().replace('-', ' ')), 3);
  assert.equal(t.matchBackup(hashes, 'aaaaa-aaaaa'), -1);
  assert.equal(t.matchBackup(hashes, ''), -1);
});
