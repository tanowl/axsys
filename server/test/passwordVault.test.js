'use strict';
const { test } = require('node:test');
const assert  = require('node:assert');
const { encryptSecret, decryptSecret, isEncrypted, PREFIX } = require('../lib/passwordVault');

test('encrypt→decrypt round-trips the plaintext', () => {
  const stored = encryptSecret('1234');
  assert.ok(stored.startsWith(PREFIX), 'stored value is marked as encrypted');
  assert.ok(!stored.includes('1234'), 'plaintext does not appear in the stored blob');
  assert.equal(decryptSecret(stored), '1234');
});

test('each encryption uses a fresh IV (same input → different blob)', () => {
  const a = encryptSecret('4321');
  const b = encryptSecret('4321');
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), '4321');
  assert.equal(decryptSecret(b), '4321');
});

test('empty/null input stores nothing and decrypts to empty', () => {
  assert.equal(encryptSecret(''), null);
  assert.equal(encryptSecret(null), null);
  assert.equal(encryptSecret(undefined), null);
  assert.equal(decryptSecret(null), '');
  assert.equal(decryptSecret(''), '');
});

test('legacy plaintext values pass through unchanged (migration window)', () => {
  assert.equal(decryptSecret('4321'), '4321');
  assert.equal(isEncrypted('4321'), false);
  assert.equal(isEncrypted(encryptSecret('4321')), true);
});

test('tampered ciphertext fails closed and returns empty', () => {
  const stored = encryptSecret('9999');
  // Split the way decryptSecret does (after the prefix): [iv, authTag, ciphertext]
  const body = stored.slice(PREFIX.length).split(':');
  const ct = Buffer.from(body[2], 'base64');
  ct[0] ^= 0xff; // flip a byte in the ciphertext
  const tampered = `${PREFIX}${body[0]}:${body[1]}:${ct.toString('base64')}`;
  assert.equal(decryptSecret(tampered), '', 'auth-tag failure must not yield plaintext');
});
