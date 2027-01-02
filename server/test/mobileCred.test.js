'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const m = require('../lib/mobileCred');

const phone = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });

test('certificate layout matches the reader (door_proto.h)', () => {
  const issuer = m.newIssuerKey();
  const p = phone();
  const pub = m.publicRaw(p.privateKey);
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 4);
  const cert = m.buildCert({ issuerKey: issuer, credId: 42, wiegand: (250 << 16) | 1, notAfter: 4102444800, siteId: 3, phonePub: pub });
  assert.equal(cert.length, 144);
  // Fixed offsets the ESP32 reads: ver 0, cred_id 1, wiegand 5, not_after 9, site 13, key 15, sig 80.
  assert.equal(cert[0], 1);
  assert.equal(cert.readUInt32BE(1), 42);
  assert.equal(cert.readUInt32BE(5), 16384001);
  assert.equal(cert.readUInt32BE(9), 4102444800);
  assert.equal(cert.readUInt16BE(13), 3);
  assert.deepEqual(cert.subarray(15, 80), pub);
  const c = m.parseCert(cert);
  assert.ok(m.verifyRaw(crypto.createPublicKey(issuer), c.body, c.sig), 'issuer signature verifies');
  assert.equal(c.sig.length, 64, 'raw r||s, not DER');
});

test('a changed certificate no longer verifies', () => {
  const issuer = m.newIssuerKey();
  const cert = m.buildCert({ issuerKey: issuer, credId: 1, wiegand: 5, notAfter: 1, siteId: 1, phonePub: m.publicRaw(phone().privateKey) });
  cert[6] ^= 1;
  const c = m.parseCert(cert);
  assert.equal(m.verifyRaw(crypto.createPublicKey(issuer), c.body, c.sig), false);
});

test('the phone challenge signature is the format WebCrypto makes', () => {
  // The reader verifies ECDSA-SHA256 raw r||s over "AXSYS-BLE-v1" || reader_id || nonce || cred_id.
  const p = phone();
  const msg = Buffer.concat([Buffer.from('AXSYS-BLE-v1'), crypto.randomBytes(16), crypto.randomBytes(16), Buffer.from([0, 0, 0, 7])]);
  const sig = m.signRaw(p.privateKey, msg);
  assert.equal(sig.length, 64);
  assert.ok(m.verifyRaw(m.phoneKeyFromRaw(m.publicRaw(p.privateKey)), msg, sig));
});

test('phone keys must be real P-256 points', () => {
  assert.throws(() => m.phoneKeyFromRaw('04' + '00'.repeat(64)));
  assert.throws(() => m.phoneKeyFromRaw('02' + '11'.repeat(32)));       // compressed: not accepted
  assert.throws(() => m.phoneKeyFromRaw('abcd'));
  const hex = m.publicRaw(phone().privateKey).toString('hex');
  assert.ok(m.phoneKeyFromRaw(hex));
});

test('issuer key round-trips through the .env line and PEM', () => {
  const k = m.newIssuerKey();
  const line = m.issuerKeyLine(k);
  assert.ok(!line.includes('\n'));
  assert.deepEqual(m.publicRaw(m.parseIssuerKey(line)), m.publicRaw(k));
  const pem = k.export({ format: 'pem', type: 'pkcs8' }).replace(/\n/g, '\\n');
  assert.deepEqual(m.publicRaw(m.parseIssuerKey(pem)), m.publicRaw(k));
  assert.equal(m.parseIssuerKey(''), null);
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
  assert.throws(() => m.parseIssuerKey(rsa.export({ format: 'der', type: 'pkcs8' }).toString('base64')), /P-256/);
});

test('config reads the environment and reports a bad key instead of throwing', () => {
  const c = m.config({});
  assert.equal(c.issuerKey, null);
  assert.equal(c.facility, 250);
  assert.equal(c.siteId, 1);
  assert.equal(m.config({ MOBILE_ISSUER_KEY: 'not a key' }).issuerKey, null);
  assert.ok(m.config({ MOBILE_ISSUER_KEY: 'not a key' }).error);
  assert.equal(m.config({ MOBILE_FACILITY: '999' }).facility, 250, 'out of range falls back');
  assert.equal(m.config({ MOBILE_FACILITY: '12', MOBILE_SITE_ID: '7' }).facility, 12);
  assert.equal(c.geofence, null, 'no geofence unless configured');
  assert.equal(m.config({ MOBILE_SITE_LAT: '52.1' }).geofence, null, 'needs both');
  assert.equal(m.config({ MOBILE_SITE_LAT: '95', MOBILE_SITE_LNG: '1' }).geofence, null);
  assert.deepEqual(m.config({ MOBILE_SITE_LAT: '52.1', MOBILE_SITE_LNG: '-1.25' }).geofence, { lat: 52.1, lng: -1.25, radius_m: 300 });
  assert.equal(m.config({ MOBILE_SITE_LAT: '0', MOBILE_SITE_LNG: '0', MOBILE_SITE_RADIUS: '50' }).geofence.radius_m, 300, 'radius floor');
});

test('wiegandOf accepts only 24-bit decimal numbers', () => {
  assert.equal(m.wiegandOf('16384001'), 16384001);
  assert.equal(m.wiegandOf(' 5 '), 5);
  assert.equal(m.wiegandOf('16777215'), 16777215);
  assert.equal(m.wiegandOf('16777216'), null);
  assert.equal(m.wiegandOf('12AB'), null);
  assert.equal(m.wiegandOf(''), null);
  assert.equal(m.cardLabel(16384001), '250:00001');
});

test('pickPhoneNumber: random, never a used one, null when full', () => {
  const lo = 250 << 16;
  const all = Array.from({ length: 0xFFFF - 999 }, (_, i) => lo + 1000 + i);
  const last = lo + 40000;
  assert.equal(m.pickPhoneNumber(new Set(all.filter(n => n !== last)), 250), last, 'the only one left');
  assert.equal(m.pickPhoneNumber(new Set(all), 250), null);
  const picks = new Set(Array.from({ length: 20 }, () => m.pickPhoneNumber(new Set(), 250)));
  assert.ok(picks.size > 15, 'not in a row');
});

test('setup codes last two days unless set otherwise', () => {
  assert.equal(m.config({}).codeMinutes, 2880);
  assert.equal(m.config({ MOBILE_ENROL_MINUTES: '30' }).codeMinutes, 30);
});

test('certificate end never passes the card expiry date', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  assert.equal(m.certNotAfter(null, now, 365), Math.floor(now / 1000) + 365 * 86400);
  assert.equal(m.certNotAfter('2027-01-31', now, 365), Date.parse('2027-01-31T23:59:59Z') / 1000);
  assert.equal(m.certNotAfter(new Date('2030-01-01T00:00:00Z'), now, 30), Math.floor(now / 1000) + 30 * 86400);
});

test('enrolment codes are random and stored only as a hash', () => {
  const a = m.newEnrolCode();
  const b = m.newEnrolCode();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(m.hashCode(a), m.hashCode(` ${a} `));
  assert.equal(m.hashCode(a).length, 64);
});
