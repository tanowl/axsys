'use strict';
// AXSYS phone door page: Chrome on Android, Web Bluetooth.
//
// The phone holds an ECDSA P-256 key made here (the private half can't be exported)
// and a certificate from AXSYS binding that key to a card number. At the door it
// reads the reader's challenge, signs it, and sends certificate + signature; the
// reader checks both and sends the card number to the controller.
// Byte formats: rf-wiegand-bridge src/ble/door_proto.h, axsys server/lib/mobileCred.js.

const SVC = 'a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0001';
const CHALLENGE = 'a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0002';
const RESPONSE = 'a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0003';
const RESULT = 'a7d0c001-5e1f-4b7a-9c3e-2f6b8d4a0004';
const DOMAIN = new TextEncoder().encode('AXSYS-BLE-v1');
const CERT_LEN = 144;
const RESULT_WAIT_MS = 6000;

const RESULTS = {
  0: [true, 'Sent to the door', 'The door should open now.'],
  1: [true, 'Door opened', ''],
  2: [false, 'Not allowed at this door right now', 'Check with the office if you think this is wrong.'],
  3: [false, 'This phone\'s pass isn\'t accepted here', 'It was not issued for this site. Ask the office.'],
  4: [false, 'This phone\'s pass has expired', 'Ask the office for a new one.'],
  5: [false, 'That took too long', 'Tap Open again.'],
  6: [false, 'Security check failed', 'Tap Open again. If it keeps happening, set this phone up again.'],
  7: [false, 'Too far from the door', 'Move closer and tap Open again.'],
  8: [false, 'The door is busy', 'Wait a second and try again.'],
  9: [false, 'This door isn\'t set up yet', 'Tell the office.'],
};

const $ = id => document.getElementById(id);

// ── Storage (IndexedDB keeps the CryptoKey objects themselves) ─────────────
function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('axsys-door', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kv(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
const kvGet = k => kv('readonly', s => s.get(k));
const kvPut = (k, v) => kv('readwrite', s => s.put(v, k));
const kvDel = k => kv('readwrite', s => s.delete(k));

// ── Bytes ───────────────────────────────────────────────────────────────────
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const b64ToBytes = s => Uint8Array.from(atob(s.replace(/\s+/g, '')), c => c.charCodeAt(0));
const be32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const cardLabel = n => `${n >>> 16}:${String(n & 0xFFFF).padStart(5, '0')}`;

function parseCert(bytes) {
  if (bytes.length !== CERT_LEN || bytes[0] !== 1) throw new Error('That is not a door certificate.');
  return {
    credId: be32(bytes, 1), wiegand: be32(bytes, 5) & 0xFFFFFF, notAfter: be32(bytes, 9),
    siteId: (bytes[13] << 8) | bytes[14], phonePub: bytes.slice(15, 80),
  };
}

// ── Key ─────────────────────────────────────────────────────────────────────
async function phoneKeys() {
  let keys = await kvGet('keys');
  if (!keys) {
    // extractable=false: the private key can be used for signing but never read out of the browser.
    keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    await kvPut('keys', keys);
  }
  return keys;
}
async function publicRaw(keys) {
  return new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));   // 65 bytes, 04||X||Y
}

async function saveCert(certBytes, extra = {}) {
  const c = parseCert(certBytes);
  const pub = await publicRaw(await phoneKeys());
  if (hex(c.phonePub) !== hex(pub)) throw new Error('That certificate was made for a different phone.');
  await kvPut('cred', { cert: certBytes, ...extra, savedAt: Date.now() });
}

// ── Status line ─────────────────────────────────────────────────────────────
function show(kind, text, small = '') {
  const el = $('status');
  el.className = `status ${kind}`;
  el.textContent = text;
  if (small) { const s = document.createElement('small'); s.textContent = small; el.appendChild(s); }
}

// ── Enrolment with a one-time code from AXSYS ───────────────────────────────
function codeFromUrl() {
  const m = /(?:^|[#&])code=([A-Za-z0-9_-]+)/.exec(location.hash);
  return m ? m[1] : null;
}

async function enrol() {
  const code = codeFromUrl();
  $('btn-enrol').disabled = true;
  show('busy', 'Setting up…');
  try {
    const keys = await phoneKeys();
    const r = await fetch(new URL('../api/mobile/enrol', location.href), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, public_key: hex(await publicRaw(keys)), device_name: deviceName() }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `The server said ${r.status}`);
    await saveCert(b64ToBytes(body.certificate), { name: body.name || '', label: body.label || '' });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    history.replaceState(null, '', location.pathname);      // the code is spent: don't leave it in history
    show('ok', 'This phone is set up', 'Tap Open door at the door.');
  } catch (err) {
    show('bad', 'Setup didn\'t work', err.message);
  } finally {
    $('btn-enrol').disabled = false;
    render();
  }
}

// ── Renewal: a pass with under 30 days left is replaced, quietly, when the page opens ──
const RENEW_DAYS = 30;
async function renewIfDue() {
  const cred = await kvGet('cred');
  const keys = await kvGet('keys');
  if (!cred || !keys) return;
  const old = parseCert(cred.cert);
  if (old.notAfter - Date.now() / 1000 > RENEW_DAYS * 86400) return;
  const b64 = b => btoa(String.fromCharCode(...b));
  const msg = concat(new TextEncoder().encode('AXSYS-RENEW-v1'), cred.cert);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, msg));
  const r = await fetch(new URL('../api/mobile/renew', location.href), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ certificate: b64(cred.cert), signature: b64(sig) }),
  });
  if (!r.ok) return;                         // offline or cancelled: the old pass runs to its end
  await saveCert(b64ToBytes((await r.json()).certificate), { name: cred.name, label: cred.label });
  show('', '');
  render();
}

function deviceName() {
  const ua = navigator.userAgentData;
  const model = ua && ua.platform ? ua.platform : '';
  return `${model || 'Phone'} (Chrome)`.slice(0, 64);
}

// ── Opening a door ──────────────────────────────────────────────────────────
function waitForResult(chr) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chr.removeEventListener('characteristicvaluechanged', on); reject(new Error('timeout')); }, RESULT_WAIT_MS);
    function on(e) {
      clearTimeout(timer);
      chr.removeEventListener('characteristicvaluechanged', on);
      resolve(e.target.value.getUint8(0));
    }
    chr.addEventListener('characteristicvaluechanged', on);
  });
}

async function openDoor() {
  const cred = await kvGet('cred');
  const keys = await kvGet('keys');
  if (!cred || !keys) return render();
  const btn = $('btn-open');
  btn.disabled = true;
  let gatt = null;
  try {
    // Ask Chrome straight away, while the tap still counts as a user gesture. (Finding a known
    // reader first with getDevices/watchAdvertisements hung on a real phone: not used for now.)
    show('busy', 'Pick the door in the list…');
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SVC] }] });

    show('busy', `Connecting to ${device.name || 'the door'}…`);
    const t0 = performance.now();
    gatt = await device.gatt.connect();
    const svc = await gatt.getPrimaryService(SVC);
    const [chChr, respChr, resChr] = await Promise.all([
      svc.getCharacteristic(CHALLENGE), svc.getCharacteristic(RESPONSE), svc.getCharacteristic(RESULT),
    ]);
    await resChr.startNotifications();          // before writing, so the answer can't be missed
    const result = waitForResult(resChr);

    const dv = await chChr.readValue();
    const ch = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    if (ch.length !== 34 || ch[0] !== 1) throw new Error('This door speaks a different version.');
    const readerId = ch.slice(1, 17);
    const nonce = ch.slice(18, 34);
    const credIdBytes = cred.cert.slice(1, 5);
    const msg = concat(DOMAIN, readerId, nonce, credIdBytes);
    // WebCrypto ECDSA signatures are raw r||s (64 bytes): the format the reader verifies.
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, msg));
    const resp = concat(cred.cert, sig);
    if (respChr.writeValueWithResponse) await respChr.writeValueWithResponse(resp);
    else await respChr.writeValue(resp);

    const code = await result;
    const ms = Math.round(performance.now() - t0);
    const [ok, text, small] = RESULTS[code] || [false, `Unexpected answer (${code})`, ''];
    show(ok ? 'ok' : 'bad', text, [small, `${ms} ms`].filter(Boolean).join(' · '));
    if (ok && navigator.vibrate) navigator.vibrate(80);
  } catch (err) {
    if (err && err.name === 'NotFoundError') show('', '');                         // chooser closed: say nothing
    else if (err && err.message === 'timeout') show('bad', 'No answer from the door', 'Move closer and tap Open again.');
    else if (err && err.name === 'NetworkError') show('bad', 'Couldn\'t connect to the door', 'Move closer and tap Open again.');
    else show('bad', 'Something went wrong', err && err.message ? err.message : String(err));
  } finally {
    if (gatt && gatt.connected) gatt.disconnect();
    btn.disabled = false;
  }
}

// ── Pilot: certificate by hand (issue.py) ───────────────────────────────────
async function showKey() {
  const ta = $('phone-key');
  ta.value = hex(await publicRaw(await phoneKeys()));
  ta.hidden = false;
  ta.select();
}

async function saveManualCert() {
  try {
    await saveCert(b64ToBytes($('cert-in').value.trim()));
    $('cert-in').value = '';
    show('ok', 'Certificate saved');
  } catch (err) {
    show('bad', 'Certificate not saved', err.message);
  }
  render();
}

async function forget() {
  if (!confirm('Remove the door pass from this phone? You will need a new setup code to use it again.')) return;
  await kvDel('cred');
  await kvDel('keys');
  show('', '');
  render();
}

// Hands the one-time code to the Android app; the app makes its own key and spends the code itself.
// Without the app installed, Chrome follows the fallback to the download.
function appLink(code) {
  const api = new URL('../api/mobile/enrol', location.href).href;
  const q = `api=${encodeURIComponent(api)}&code=${encodeURIComponent(code)}`;
  const fallback = new URL('axsys-door.apk', location.href).href;
  return /Android/i.test(navigator.userAgent)
    ? `intent://enrol?${q}#Intent;scheme=axsysdoor;package=io.github.tanowl.axsys.door;S.browser_fallback_url=${encodeURIComponent(fallback)};end`
    : `axsysdoor://enrol?${q}`;
}

// ── Page state ──────────────────────────────────────────────────────────────
async function render() {
  const hasBle = !!(navigator.bluetooth && window.isSecureContext);
  const cred = await kvGet('cred').catch(() => null);
  $('no-ble').hidden = hasBle;
  $('ready').hidden = !(hasBle && cred);
  const code = codeFromUrl();
  $('setup').hidden = !!cred && !code;       // a fresh code shows setup even here, e.g. to move to the app
  $('setup-code').hidden = !code;
  $('setup-nocode').hidden = !!code;
  if (code) $('app-link').href = appLink(code);
  $('btn-forget').hidden = !cred;

  const info = $('info');
  info.replaceChildren();
  const row = (k, v) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; info.append(dt, dd); };
  if (cred) {
    const c = parseCert(cred.cert);
    $('who').textContent = [cred.name, cred.label].filter(Boolean).join(' · ') || `Card ${cardLabel(c.wiegand)}`;
    row('Card', cardLabel(c.wiegand));
    row('Valid until', new Date(c.notAfter * 1000).toLocaleDateString());
    row('Pass id', String(c.credId));
    row('Site', String(c.siteId));
    if (Date.now() / 1000 > c.notAfter) show('bad', 'This phone\'s pass has expired', 'Ask the office for a new one.');
  } else {
    $('who').textContent = '';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('btn-enrol').addEventListener('click', enrol);
  $('btn-open').addEventListener('click', openDoor);
  $('btn-showkey').addEventListener('click', showKey);
  $('btn-savecert').addEventListener('click', saveManualCert);
  $('btn-forget').addEventListener('click', forget);
  window.addEventListener('hashchange', render);
  render();
  renewIfDue().catch(() => {});
});
