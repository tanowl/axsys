'use strict';
require('dotenv').config();

const http  = require('http');
const axios = require('axios');
const { C3Controller } = require('./c3');

const API_URL          = process.env.AXSYS_API_URL   || 'http://127.0.0.1:3001/api';
const ADAPTER_PORT     = parseInt(process.env.ADAPTER_PORT     || '3002');
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '5000');
const ZK_PASSWORD      = process.env.ZK_PASSWORD || '';

// ── Controller config ──────────────────────────────────────────────────────
// CONTROLLERS=Name:IP:Port:Serial,Name:IP:Port:Serial   (port defaults to 4370)
// Serial (e.g. DGD0000000000000003) is required for card-swipe polling — it is
// printed on the board sticker and stored as serial_number in the AXSYS
// devices table. It can be omitted here if the devices table has it; the
// adapter then resolves it from the API.
function parseControllers(str) {
  return String(str || '').split(',').map(s => s.trim()).filter(Boolean).map(part => {
    const [name, ip, port, serial] = part.split(':').map(s => s.trim());
    return { name, ip, port: parseInt(port, 10) || 4370, serial: serial || '' };
  }).filter(c => c.name && c.ip);
}

// Fill in missing serials from the AXSYS devices table (serial_number column).
let deviceCache = { list: [], at: 0 };
async function getDevices() {
  if (Date.now() - deviceCache.at < 30000 && deviceCache.list.length) return deviceCache.list;
  try {
    const res = await authFetch(() => axios.get(`${API_URL}/devices`, { headers: apiHeaders() }));
    deviceCache = { list: res.data || [], at: Date.now() };
  } catch { /* keep last known list */ }
  return deviceCache.list;
}

async function resolveControllerSerials(configs) {
  const devices = await getDevices();
  const byIp = new Map(), byName = new Map();
  const pwdByIp = new Map(), pwdByName = new Map();
  for (const d of devices) {
    if (d.serial_number) {
      byIp.set(d.ip, d.serial_number);
      byName.set(d.name, d.serial_number);
    }
    // Only the adapter user sees the plaintext password (GET /devices masks it
    // for humans). A per-device password overrides the site-wide ZK_PASSWORD.
    if (d.password) {
      pwdByIp.set(d.ip, d.password);
      pwdByName.set(d.name, d.password);
    }
  }
  return configs.map(c => ({
    ...c,
    serial: c.serial || byIp.get(c.ip) || byName.get(c.name) || '',
    password: pwdByIp.get(c.ip) || pwdByName.get(c.name) || ZK_PASSWORD,
  }));
}

let controllerConfigs = [];
const controllers = new Map(); // name → C3Controller instance

// ── API client ─────────────────────────────────────────────────────────────
let _token = '';
let _loginInFlight = null; // de-dupe concurrent logins (several events can 401 at once)

// Log in and cache the token. Never left dangling: concurrent callers share the
// in-flight login and re-raise on failure so the 401-handling caller can decide
// what to do. The 10s retry keeps the token self-healing after a transient blip.
async function apiLogin() {
  if (_loginInFlight) return _loginInFlight;
  _loginInFlight = (async () => {
    try {
      const res = await axios.post(`${API_URL}/auth/login`, {
        username: process.env.AXSYS_USERNAME || 'adapter',
        password: process.env.AXSYS_PASSWORD || '',
      });
      _token = res.data.token;
      console.log('[API] Authenticated with AXSYS API');
    } catch (err) {
      console.error('[API] Login failed:', err.message);
      setTimeout(apiLogin, 10000);
      throw err;
    } finally {
      _loginInFlight = null;
    }
  })();
  return _loginInFlight;
}

function apiHeaders() {
  return { Authorization: `Bearer ${_token}`, 'Content-Type': 'application/json' };
}

// Run an authenticated call, transparently re-authenticating and retrying once
// when the JWT has expired (AXSYS tokens live 8h). Without this, a stale token
// silently broke door attribution (findDoor saw an empty door cache → door name
// fell back to "<board> Door N"), card attribution (findPerson got a 401 and
// treated the card as unknown in reports) and posted duplicate events.
// Non-401 failures are re-thrown for the caller's existing catch to handle.
async function authFetch(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err.response?.status === 401) {
      await apiLogin();
      return await fn();
    }
    throw err;
  }
}

async function postEvent(event) {
  try {
    await authFetch(() => axios.post(`${API_URL}/events`, event, { headers: apiHeaders() }));
  } catch (err) {
    console.error('[API] Failed to post event:', err.message);
  }
}

// Proactively refresh the token before it expires so live event attribution
// never waits on a 401 round-trip. The expiry is 8h; refresh hourly.
setInterval(() => { apiLogin().catch(() => {}); }, 60 * 60 * 1000).unref();

// ── Door / person / enrolment lookups (cached) ─────────────────────────────
let doorCache = { list: [], at: 0 };
async function getDoors() {
  if (Date.now() - doorCache.at < 30000 && doorCache.list.length) return doorCache.list;
  try {
    const res = await authFetch(() => axios.get(`${API_URL}/doors`, { headers: apiHeaders() }));
    doorCache = { list: res.data || [], at: Date.now() };
  } catch { /* keep last known list */ }
  return doorCache.list;
}

function findDoor(controller, doorNumber) {
  return doorCache.list.find(d =>
    d.door_number === doorNumber &&
    (d.device_ip === controller.ip ||
     d.device_sn === controller.name ||
     d.device_name === controller.name ||
     d.device_name === controller.serial ||
     d.controller_sn === controller.serial)
  );
}

const personCache = new Map(); // pin|card → { person, at }
async function findPerson(pin, cardNumber) {
  // Try PIN first, then the card number — the C3-400 protocol Pin is the
  // per-card pin (tokens.pin), and the board returns both pin + cardno on a
  // swipe, so either key resolves the person.
  for (const key of [pin, cardNumber]) {
    if (!key) continue;
    const hit = personCache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.person;

    let person = null;
    try {
      const res = await authFetch(() => axios.get(`${API_URL}/persons/by-pin/${encodeURIComponent(key)}`, { headers: apiHeaders() }));
      if (res.data) {
        person = {
          id:   res.data.id,
          name: `${res.data.first_name} ${res.data.last_name}`,
          uid:  res.data.uid,
        };
      }
    } catch { /* try next key */ }
    // Only cache a positive hit. Caching a miss pins the card to "not found" for
    // 60s, so a transient failure (or a card registered meanwhile) would keep a
    // valid card off the reports even after the next API call succeeds.
    if (person) {
      personCache.set(key, { person, at: Date.now() });
      return person;
    }
  }
  return null;
}

let enrolCache = { list: [], at: 0 };
async function getEnrolReaders() {
  if (Date.now() - enrolCache.at < 30000 && enrolCache.list.length) return enrolCache.list;
  try {
    const res = await authFetch(() => axios.get(`${API_URL}/enrol/readers`, { headers: apiHeaders() }));
    enrolCache = { list: res.data || [], at: Date.now() };
  } catch { /* keep last known list */ }
  return enrolCache.list;
}

async function injectEnrolCard(readerId, cardNumber) {
  try {
    await authFetch(() => axios.post(`${API_URL}/enrol/inject`,
      { reader_id: readerId, card_number: cardNumber },
      { headers: apiHeaders() }
    ));
    console.log(`[Enrol] Card ${cardNumber} captured on reader ${readerId}`);
  } catch (err) {
    console.error('[Enrol] Failed to inject card:', err.message);
  }
}

// ── Event deduplication ─────────────────────────────────────────────────────
// DATA QUERY … filter=NewRecord has the board track its own cursor, but a
// reconnect or an overlapping poll can still re-deliver a record. Drop events
// seen recently to keep the event log clean.
const seenEvents = new Map();  // key → first-seen timestamp
const SEEN_TTL_MS = 60000;     // remember each record for 1 minute
const SEEN_MAX    = 1000;

function isDuplicateEvent(ev) {
  const now = Date.now();
  for (const [k, t] of seenEvents) {
    if (now - t > SEEN_TTL_MS) seenEvents.delete(k);
  }
  const key = `${ev.controller}|${ev.pin || ''}|${ev.cardNumber || ''}|${ev.door}|${ev.eventType}|${ev.ts}`;
  if (seenEvents.has(key)) return true;
  if (seenEvents.size >= SEEN_MAX) seenEvents.clear();
  seenEvents.set(key, now);
  return false;
}

// ── RTLog event → AXSYS event ──────────────────────────────────────────────
async function handleControllerEvent(controller, ev) {
  if (isDuplicateEvent(ev)) return;
  const doors = await getDoors();
  const enrolReaders = await getEnrolReaders();

  // Enrolment reader capture? (readers store their controller's ip in `ip`)
  const enrolReader = enrolReaders.find(r =>
    r.ip === controller.ip ||
    r.controller_sn === controller.name ||
    r.controller_sn === controller.serial
  );
  if (enrolReader && ev.cardNumber) {
    console.log(`[C3] ${controller.name} → card ${ev.cardNumber} captured by enrolment reader ${enrolReader.name}`);
    await injectEnrolCard(enrolReader.id, ev.cardNumber);
    return;
  }

  const door   = findDoor(controller, ev.door);
  const person = await findPerson(ev.pin, ev.cardNumber);

  console.log(`[C3] ${controller.name} → PIN:${ev.pin || '—'} Card:${ev.cardNumber || '—'} Door:${ev.door || '?'} ${ev.eventType} [ev=${ev.rawEventType} raw=${ev.raw || '-'}]`);

  await postEvent(toApiEvent(controller, ev, door, person));
}

// Shape one board event for the AXSYS events API (live and stored-history rows).
function toApiEvent(controller, ev, door, person) {
  return {
    event_type:  ev.eventType,
    door_id:     door?.id ?? null,
    // system records (Device Start) belong to the controller, not a door
    door_name:   door?.name ?? (ev.isSystem ? controller.name : `${controller.name} Door ${ev.door || 1}`),
    person_id:   person?.id ?? null,
    person_name: person?.name ?? null,
    person_uid:  person?.uid ?? null,
    // Always record the raw card/UID so card swipes are auditable; the person
    // link (person_id) is still resolved above for known cards.
    card_number: ev.cardNumber || null,
    is_alarm:    ev.isAlarm ? 1 : 0,
    is_unknown:  ev.isUnknown ? 1 : 0,
    // identity of the board record: a swipe seen live and again in the stored log is kept once
    source_key:  ev.sourceKey || null,
  };
}

// ── Stored transaction history (the board's own log) ────────────────────────
// The live poll only sees swipes while a session is open, so boards (A variant
// especially) lose events. Each board keeps every transaction in its own log:
//  * startup  – read the whole log READ-ONLY (never touches the board's read
//               marker) and import the last HISTORY_BACKFILL_DAYS days.
//  * nightly  – pull only what is new since the board's read marker (NewRecord,
//               the same query ZKBio runs at 21:00), store it, THEN tell the board
//               to advance the marker. If storing fails the marker stays put.
//  AXSYS drops anything it already has (unique source_key), so overlap is harmless.
// Variant A boards allow a single TCP connection: while ZKBio's java.exe is
// connected the pull fails and is retried.
const HISTORY_SYNC          = process.env.HISTORY_SYNC !== 'false';
const HISTORY_BACKFILL_DAYS = parseInt(process.env.HISTORY_BACKFILL_DAYS || '30', 10);
const HISTORY_PULL_HOUR     = parseInt(process.env.HISTORY_PULL_HOUR || '2', 10);   // nightly, in the container's TZ (set TZ, or this is UTC)
const HISTORY_USE_MARKER    = process.env.HISTORY_USE_MARKER !== 'false';           // false = never advance board markers
const IMPORT_BATCH          = 500;
const historyBusy = new Set();

function pad2(n) { return String(n).padStart(2, '0'); }
function localStamp(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// records → AXSYS events → POST /events/import (batched). Throws if any batch fails.
let importChain = Promise.resolve();   // one history import at a time: parallel batches from several boards can deadlock the events table
function importHistory(controller, records, opts) {
  const run = importChain.then(() => importHistoryRun(controller, records, opts));
  importChain = run.catch(() => {});
  return run;
}
const apiErr = err => (err && err.response && err.response.data && err.response.data.error) ? `${err.message}: ${err.response.data.error}` : (err && err.message);
async function importHistoryRun(controller, records, { since = null } = {}) {
  await getDoors();
  const rows = since ? records.filter(r => r.ts >= since) : records;
  const seen = new Map(); // identical board records within one pull get a #n suffix so none is lost
  // Per-run lookup memo, misses included: one pull can hold the same unknown card
  // thousands of times, and findPerson deliberately never caches a miss (right for
  // live swipes, wasteful here). Scoped to this run, so a later pull sees new cards.
  const people = new Map();
  const events = [];
  for (const r of rows) {
    const ev = controller.historyEvent(r);
    const n = (seen.get(ev.sourceKey) || 0) + 1;
    seen.set(ev.sourceKey, n);
    const door = ev.isSystem ? null : findDoor(controller, ev.door);
    let person = null;
    if (!ev.isSystem && (ev.cardNumber || ev.pin)) {
      const key = `${ev.pin || ''}|${ev.cardNumber || ''}`;
      if (!people.has(key)) people.set(key, await findPerson(ev.pin, ev.cardNumber));
      person = people.get(key);
    }
    const api = toApiEvent(controller, ev, door, person);
    if (n > 1) api.source_key = `${api.source_key}#${n}`;
    api.ts = ev.ts;
    events.push(api);
  }
  let inserted = 0, duplicates = 0, rejected = 0;
  for (let i = 0; i < events.length; i += IMPORT_BATCH) {
    let res;
    for (let attempt = 1; ; attempt++) {   // import is idempotent (source_key), so a failed batch can simply be sent again
      try {
        res = await authFetch(() => axios.post(`${API_URL}/events/import`,
          { events: events.slice(i, i + IMPORT_BATCH) }, { headers: apiHeaders(), timeout: 120000 }));
        break;
      } catch (err) {
        const st = err.response && err.response.status;
        if (attempt >= 4 || (st && st < 500)) { err.message = apiErr(err); throw err; }
        console.warn(`[History] ${controller.name} import batch ${i / IMPORT_BATCH + 1} failed (${apiErr(err)}) - retry ${attempt}/3`);
        await new Promise(r => setTimeout(r, 1000 * attempt));
      }
    }
    inserted += res.data.inserted || 0; duplicates += res.data.duplicates || 0; rejected += res.data.rejected || 0;
  }
  return { rows: rows.length, inserted, duplicates, rejected };
}

// mode: 'backfill' (read-only full pull, last N days) | 'new' (NewRecord + commit)
async function syncHistory(controller, mode, attempts = 3) {
  if (historyBusy.has(controller.name)) return { skipped: 'busy' };
  historyBusy.add(controller.name);
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        if (!(await waitConnected(controller, 60000))) throw new Error('not connected');
        const started = Date.now();
        let result;
        if (mode === 'new' && HISTORY_USE_MARKER) {
          let stats = null;
          await controller.pullHistory({
            newOnly: true, timeoutMs: 30000,
            commit: async rows => { stats = await importHistory(controller, rows); },
          });
          result = stats || { rows: 0, inserted: 0, duplicates: 0, rejected: 0 };
        } else {
          const since = localStamp(new Date(Date.now() - HISTORY_BACKFILL_DAYS * 86400000));
          const { records, skipped } = await controller.pullHistory({ timeoutMs: 30000 });
          result = { ...(await importHistory(controller, records, { since })), boardRecords: records.length, skipped };
        }
        console.log(`[History] ${controller.name} ${mode}: ${JSON.stringify(result)} in ${Date.now() - started} ms`);
        return result;
      } catch (err) {
        console.error(`[History] ${controller.name} ${mode} attempt ${attempt}/${attempts} failed: ${err.message}`);
        if (attempt < attempts) await new Promise(r => setTimeout(r, 30000 * attempt));
      }
    }
    return { failed: true };
  } finally {
    historyBusy.delete(controller.name);
  }
}

// Nightly pull per board, staggered by 2 minutes per board so they do not all hit the API at once.
function scheduleNightlyHistory(controller, index) {
  const next = new Date();
  next.setHours(HISTORY_PULL_HOUR, index * 2, 0, 0);
  if (next.getTime() <= Date.now() + 60000) next.setDate(next.getDate() + 1);
  setTimeout(async () => {
    await syncHistory(controller, 'new');
    scheduleNightlyHistory(controller, index);
  }, next.getTime() - Date.now()).unref();
  console.log(`[History] ${controller.name}: next nightly pull ${localStamp(next)}`);
}

// ── Controller lifecycle (connect + reconnect with backoff) ───────────────
function startController(cfg) {
  const controller = new C3Controller({
    name: cfg.name, ip: cfg.ip, port: cfg.port, serial: cfg.serial, password: cfg.password,
  });
  controllers.set(cfg.name, controller);

  let online  = false;
  let backoff = 0;    // first attempt fires immediately
  let timer   = null;
  // Debounce Online/Offline events so the constant reconnect churn of the
  // variant-A boards (which drop the session after each request) doesn't flood
  // the event log/reports with a System Online/Offline pair every few seconds.
  // A state only posts an event once it has been stable for CHURN_MS.
  const CHURN_MS = 60000;
  let stableSince = Date.now(); // when the current `online` state began
  let pendingEvent = null;      // { type, at } awaiting the stable window
  let churnTimer = null;

  const clearChurn = () => { if (churnTimer) { clearTimeout(churnTimer); churnTimer = null; } };
  const settleChurn = () => {
    clearChurn();
    if (pendingEvent) {
      postEvent({ event_type: pendingEvent.type, door_name: cfg.name, device_ip: cfg.ip, is_alarm: false, is_unknown: false });
      pendingEvent = null;
    }
  };
  const markOnline = () => {
    if (!online) {
      online = true;
      stableSince = Date.now();
      pendingEvent = { type: 'System Online' };
      clearChurn();
      churnTimer = setTimeout(settleChurn, CHURN_MS);
    }
  };
  const markOffline = () => {
    if (online) {
      online = false;
      // If the controller was only up briefly (churn), don't surface an
      // Offline immediately — only if a genuine outage settles.
      if (Date.now() - stableSince < CHURN_MS) {
        clearChurn(); pendingEvent = null; // drop the brief blip entirely
      } else {
        pendingEvent = { type: 'System Offline' };
        clearChurn();
        churnTimer = setTimeout(settleChurn, CHURN_MS);
      }
    }
  };

  let stopped = false;
  const scheduleReconnect = (delay) => {
    if (timer || stopped) return;
    timer = setTimeout(async () => {
      timer = null;
      try {
        await controller.connect();
        backoff = 5000;
      } catch (err) {
        console.error(`[C3] ${cfg.name} connect failed: ${err.message}`);
        backoff = Math.min(Math.max(backoff * 2, 5000), 60000); // 5s → 10s → … → 60s
        scheduleReconnect();
      }
    }, delay != null ? delay : backoff);
  };

  let historyScheduled = false;
  controller.on('connected', name => {
    console.log(`[C3] ${name} connected (${cfg.ip}:${cfg.port}) serial=${cfg.serial || '?'}`);
    if (HISTORY_SYNC && !historyScheduled) {
      historyScheduled = true;
      // let the first live polls settle, then backfill once and arm the nightly pull
      setTimeout(() => syncHistory(controller, 'backfill').catch(() => {}), 20000 + controllers.size * 15000).unref();
      scheduleNightlyHistory(controller, controllers.size);
    }
    backoff = 5000;
    // ZKBio sends the CMD 0x04 `CMPT` time handshake on every session establish
    // (verified in remoteopen.pcapng: same 04 CMPT step on .110 and .105 at
    // connect). The boards expect it as part of the session — omitting it appears
    // to make variant A / re-challenge boards (e.g. .102, .110) tear the session
    // down. syncTime() sends the raw `CMPT` frame to match ZKBio.
    markOnline();
    // First poll after the adapter starts reads the FULL transaction log
    // (filter=All), not NewRecord. The board's NewRecord cursor is shared with
    // every other client (e.g. ZKBio Access): if another client already
    // consumed the log, NewRecord returns nothing and the adapter would never
    // see any swipes. The catch-up recovers those records and moves the cursor
    // to the end; after that, only filter=NewRecord is polled so the history is
    // not re-imported on reconnect. Poll immediately — some boards only keep
    // the session open for a couple of seconds, so the first poll must not
    // wait for the interval.
    controller._connectedAt = Date.now();
    if (controller.variant === 'A' && A_ZKBIO_STYLE) {
      // ZKBio's A-board session (captured): connect, auth, schema, CMPT, then ONLY an empty 0x0B poll every
      // ~2.57 s on one long-lived connection - no log pull on the live session (the CMPT exchange is kept - it is part of the session start).
      // So the clock sync + catch-up run once in a short maintenance session, which ends with a clean
      // disconnect; the reconnect after it is the steady poll-only session.
      if (!controller._aMaintDone && (controller._aMaintTries || 0) < 3) {
        controller._aMaintTries = (controller._aMaintTries || 0) + 1;
        controller.syncTime().then(() => controller.pollCatchUp()).then(() => {
          controller._aMaintDone = true;
          console.log(`[C3] ${name} start-up sync done - reconnecting for steady polling`);
        }).catch(err => console.error(`[C3] ${name} start-up sync failed: ${err.message}`))
          .then(() => { try { controller.disconnect(); } catch (_) {} });
      } else {
        // steady session: ZKBio still sends the CMPT handshake on every session start (captured); without it
        // the A boards close the session within a few seconds. syncTime() is just that CMPT exchange.
        controller.syncTime().catch(() => {});
      }
    } else if (controller.variant === 'A') {
      // Legacy A start: clock handshake, then catch-up poll on the same session.
      const aInit = process.env.ZK_A_FULL_INIT !== 'false' ? controller.syncTime() : Promise.resolve();
      aInit.then(() => controller.pollCatchUp()).catch(err =>
        console.error(`[C3] ${name} poll failed: ${err.message}`));
    } else {
      controller.syncTime().catch(() => {});
      controller.pollCatchUp().catch(err =>
        console.error(`[C3] ${name} poll failed: ${err.message}`));
    }
  });
  controller.on('disconnected', name => {
    if (stopped) return;
    console.warn(`[C3] ${name} disconnected`);
    markOffline();
    // Variant-A boards drop the session moments after connect, so reconnect at
    // a moderate cadence (3s) to keep event capture responsive without flooding
    // the network/board with near-continuous connections.
    scheduleReconnect(3000);
  });
  controller.on('error', ({ controller: name, error }) => {
    console.error(`[C3] ${name} error: ${error}`);
    scheduleReconnect();
  });
  controller.on('event', ev => {
    handleControllerEvent(controller, ev).catch(err =>
      console.error('[C3] Failed to process event:', err.message));
  });

  // Used when the board is removed or re-addressed in AXSYS: no more reconnects, clean disconnect.
  controller.stopAdapter = () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    clearChurn();
    try { controller.disconnect(); } catch (_) {}
  };

  scheduleReconnect();
  return controller;
}

// ── Boards follow the AXSYS devices list ───────────────────────────────────
// Boards named in CONTROLLERS are always run. Any ZKTeco device in the AXSYS devices table is run
// too, and its ip / serial / comm password override a CONTROLLERS entry of the same name. So adding,
// re-addressing or replacing a board in the UI takes effect without editing .env or restarting.
// ADAPTER_BOARDS=env-only (set on test machines that hold a copy of the production DB): run only the
// boards in CONTROLLERS and ignore the devices table entirely, so restored production board records
// can never be contacted. Unset or "all" = follow the devices table. Any other value is treated as
// env-only, so a typo fails safe.
const BOARDS_MODE = String(process.env.ADAPTER_BOARDS || '').trim().toLowerCase();
const BOARDS_ENV_ONLY = !(BOARDS_MODE === '' || BOARDS_MODE === 'all');
const ZK_DEVICE_TYPES = ['C3-400', 'C3-200', 'C3-100'];
const sameCfg = (a, b) => a.ip === b.ip && a.port === b.port && (a.serial || '') === (b.serial || '') && (a.password || '') === (b.password || '');

// Pure: decide what to start / stop / restart. `running` is a Map name → { cfg, source }.
function planControllers(envConfigs, devices, running, defaultPassword = '', envOnly = false) {
  if (envOnly) devices = [];
  const want = new Map();
  for (const c of envConfigs) want.set(c.name, { cfg: { ...c }, source: 'env' });
  for (const d of devices || []) {
    if (!ZK_DEVICE_TYPES.includes(String(d.type || '').toUpperCase()) || !d.name || !d.ip) continue;
    const prev = want.get(d.name);
    const base = prev ? prev.cfg : { name: d.name, port: 4370 };
    want.set(d.name, {
      source: prev ? 'env' : 'db',
      cfg: { ...base, name: d.name, ip: d.ip, serial: d.serial_number || base.serial || '', password: d.password || base.password || defaultPassword },
    });
  }
  const start = [], restart = [], stop = [];
  for (const [name, w] of want) {
    const cur = running.get(name);
    if (!cur) start.push(w);
    else if (!sameCfg(cur.cfg, w.cfg)) restart.push(w);
  }
  for (const [name, cur] of running) if (!want.has(name) && cur.source === 'db') stop.push(name);
  return { start, restart, stop };
}

const runningCfg = new Map(); // name → { cfg, source }
let reconciling = false;
async function reconcileControllers() {
  if (reconciling) return;
  reconciling = true;
  try {
    let devices;
    try {
      const res = await authFetch(() => axios.get(`${API_URL}/devices`, { headers: apiHeaders() }));
      devices = res.data || [];
      deviceCache = { list: devices, at: Date.now() };
    } catch (err) { return; } // API unreachable: leave everything as it is
    const plan = planControllers(parseControllers(process.env.CONTROLLERS), devices, runningCfg, ZK_PASSWORD, BOARDS_ENV_ONLY);
    for (const name of plan.stop) {
      console.log(`[C3] ${name} removed from AXSYS - disconnecting`);
      const c = controllers.get(name); if (c && c.stopAdapter) c.stopAdapter();
      controllers.delete(name); runningCfg.delete(name);
    }
    for (const w of plan.restart) {
      console.log(`[C3] ${w.cfg.name} settings changed in AXSYS (${w.cfg.ip}, serial ${w.cfg.serial || '?'}) - reconnecting`);
      const c = controllers.get(w.cfg.name); if (c && c.stopAdapter) c.stopAdapter();
      controllers.delete(w.cfg.name);
      startController(w.cfg); runningCfg.set(w.cfg.name, w);
    }
    for (const w of plan.start) {
      console.log(`[C3] ${w.cfg.name} added in AXSYS (${w.cfg.ip}, serial ${w.cfg.serial || '?'}) - connecting`);
      startController(w.cfg); runningCfg.set(w.cfg.name, w);
    }
  } finally { reconciling = false; }
}

function findController(sn) {
  if (!sn) return null;
  return [...controllers.values()].find(c => c.name === sn || c.ip === sn || c.serial === sn) || null;
}

// ── Poll boards for new card swipes (DATA QUERY … filter=NewRecord) ──────
// The C3-400 protocol is client-initiated: the board tracks its own NewRecord
// cursor, so no index bookkeeping is needed here. The very first poll after
// the adapter starts uses filter=All to re-read the full log and re-arm the
// cursor (see pollCatchUp()); reconnects poll NewRecord only.
// Variant A boards close any session that is idle for ~3 s (measured: every session ended 3.0 s after
// the last command; the vendor SDK never leaves one quiet for more than ~2.6 s). The poll is the
// keep-alive, so A boards are polled every A_POLL_MS (default 1.5 s); B boards keep POLL_INTERVAL_MS.
const A_ZKBIO_STYLE = process.env.ZK_A_ZKBIO_STYLE !== 'false';   // default: mimic ZKBio's A-board session
const A_POLL_MS = parseInt(process.env.ZK_A_POLL_MS || (A_ZKBIO_STYLE ? '2570' : '1500'), 10);
const pollBoards = onlyA => {
  for (const c of controllers.values()) {
    if (onlyA && A_ZKBIO_STYLE && (!c._aMaintDone && (c._aMaintTries || 0) < 3 || Date.now() - (c._connectedAt || 0) < 2500)) continue; // maintenance session / ZKBio waits ~2.5 s after CMPT
    if (c.connected && (c.variant === 'A') === onlyA) c.pollEvents().catch(err =>
      console.error(`[C3] ${c.name} poll failed: ${err.message}`));
  }
};
setInterval(() => pollBoards(false), POLL_INTERVAL_MS);
setInterval(() => pollBoards(true), A_POLL_MS);

// ── Adapter control server (called by the AXSYS API) ──────────────────────
function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Wait for a controller to be connected, up to `timeoutMs`. The variant-A
// boards (.110) drop the session after each request, so a push arriving during
// a disconnect window would otherwise 503 and fail. Poll for a brief connected
// window instead of failing immediately. Resolves true if connected.
async function waitConnected(controller, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (controller.connected) return true;
    await new Promise(r => setTimeout(r, 400));
  }
  return controller.connected;
}

// GET /door-mode — read a door's keep-open state back from the board. Query
// params: ?controllerSn=, &controllerIp=, &doorNumber=. Returns the live board
// state; `keep_open` is null when the board didn't answer (fall back to the DB).
// GET /history?controllerIp=…|controllerSn=…[&since=YYYY-MM-DD][&summary=1]
// READ-ONLY: pulls the board's own stored transaction log (the same table ZKBio
// downloads nightly) without touching the board's read marker or any setting.
// Variant B is verified; variant A (single-connection boards) is unverified and needs ZKBio stopped.
// Default response is a summary; add since= to get rows.
async function getHistory(req, res) {
  const q = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
  const controller = findController(q.controllerSn) || findController(q.controllerIp);
  if (!controller) return sendJson(res, 404, { error: `Controller ${q.controllerSn || q.controllerIp} not configured` });
  if (!(await waitConnected(controller))) {
    return sendJson(res, 503, { error: `Controller ${q.controllerSn || q.controllerIp} not connected` });
  }
  try {
    const started = Date.now();
    const { records, skipped, total } = await controller.pullHistory({ timeoutMs: 30000 });
    const since = q.since ? `${q.since} 00:00:00` : null;
    const rows = since ? records.filter(r => r.ts >= since) : [];
    console.log(`[History] ${controller.name}: ${records.length} records (${total} bytes, ${skipped} skipped) in ${Date.now() - started} ms`);
    return sendJson(res, 200, {
      controller: controller.name,
      count: records.length,
      skipped,
      first: records[0]?.ts || null,
      last: records[records.length - 1]?.ts || null,
      since: q.since || null,
      rows: q.summary === '1' ? undefined : rows,
    });
  } catch (err) {
    console.error(`[History] ${controller.name} failed: ${err.message}`);
    return sendJson(res, 502, { error: err.message });
  }
}

async function getDoorMode(req, res) {
  const { controllerSn, controllerIp, doorNumber } = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
  const controller = findController(controllerSn) || findController(controllerIp);
  if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
  if (!(await waitConnected(controller))) {
    return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
  }
  const keepOpenTz = await controller.getKeepOpen(Number(doorNumber) || 1);
  const keepOpen = keepOpenTz === null ? null : keepOpenTz > 0;
  console.log(`[Control] Door ${doorNumber} keep-open → ${controllerSn || controllerIp} → ${keepOpenTz === null ? 'unknown/no answer' : keepOpenTz}`);
  return sendJson(res, 200, { keep_open: keepOpen, tz: keepOpenTz });
}

// Safe by default: until ADAPTER_READ_ONLY=false is set, AXSYS cannot change anything on
// the boards - no cards, door settings, schedules or board options, no clear. What still
// works: door open (/unlock), monitoring, stored-log pulls (/history*) and the board clock
// sync that runs on connect. Flip it off only once card add/delete have been tested.
const ADAPTER_READ_ONLY = process.env.ADAPTER_READ_ONLY !== 'false';
const WRITE_PATHS = new Set(['/door-mode', '/door-options', '/board-options', '/user', '/user/delete', '/timezone', '/clear']);

const adapterServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (ADAPTER_READ_ONLY && req.method === 'POST' && WRITE_PATHS.has(url.pathname)) {
    req.resume();
    console.warn(`[Control] BLOCKED POST ${url.pathname}: adapter is read-only (set ADAPTER_READ_ONLY=false to allow board writes)`);
    return sendJson(res, 423, { error: 'ZKTeco adapter is read-only (ADAPTER_READ_ONLY); nothing was written to the board' });
  }

  // POST /unlock — open a door
  // POST|GET /door-mode — set (POST) or read (GET) a door's normally-open state
  // POST /door-options — program a door's access-control options (verify mode, APB, first/multi-card)
  // POST /board-options — program board-level options (AntiPassback, InterLock)
  // POST /user   — push a card to a board's whitelist (+ optional timezone definitions)
  // POST /user/delete — remove a card from a board's whitelist
  // POST /timezone — program a timezone definition (schedule → board timezone table)
  // POST /clear  — wipe the board's user table (event records kept)

  if (req.method === 'GET' && url.pathname === '/door-mode') {
    return getDoorMode(req, res);
  }

  // GET /user?controllerIp|controllerSn=...&pin=N — read one user row back from the board (read-only)
  if (req.method === 'GET' && url.pathname === '/user') {
    const q = url.searchParams;
    const controller = findController(q.get('controllerSn')) || findController(q.get('controllerIp'));
    if (!controller) return sendJson(res, 404, { error: 'controller not configured' });
    try {
      const user = await controller.readUser(Number(q.get('pin')));
      return sendJson(res, 200, { found: !!user, user });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  // GET /timezones?controllerIp|controllerSn=... — every schedule stored on the board (read-only)
  if (req.method === 'GET' && url.pathname === '/timezones') {
    const q = url.searchParams;
    const controller = findController(q.get('controllerSn')) || findController(q.get('controllerIp'));
    if (!controller) return sendJson(res, 404, { error: 'controller not configured' });
    if (!(await waitConnected(controller))) return sendJson(res, 503, { error: `Controller ${controller.name} not connected` });
    try {
      const t = await controller.readAllTimezones();
      return sendJson(res, 200, { controller: controller.name, complete: t.complete, timezones: t.timezones });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  // GET /users?controllerIp|controllerSn=... — every card and door rule stored on the board (read-only)
  if (req.method === 'GET' && url.pathname === '/users') {
    const q = url.searchParams;
    const controller = findController(q.get('controllerSn')) || findController(q.get('controllerIp'));
    if (!controller) return sendJson(res, 404, { error: 'controller not configured' });
    if (!(await waitConnected(controller))) return sendJson(res, 503, { error: `Controller ${controller.name} not connected` });
    try {
      const u = await controller.readAllUsers();
      const a = await controller.readAllAuthorize();
      return sendJson(res, 200, { controller: controller.name, complete: u.complete && a.complete,
        users: u.users, rules: a.rules });
    } catch (err) {
      return sendJson(res, 502, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/history') {
    return getHistory(req, res);
  }

  // POST /history/sync {controllerIp|controllerSn, mode:'new'|'backfill'} — run a pull now (fire and forget)
  if (req.method === 'POST' && url.pathname === '/history/sync') {
    let body = '';
    await new Promise(resolve => { req.on('data', c => body += c); req.on('end', resolve); });
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
    const controller = findController(payload.controllerSn) || findController(payload.controllerIp);
    if (!controller) return sendJson(res, 404, { error: 'controller not configured' });
    const mode = payload.mode === 'backfill' ? 'backfill' : 'new';
    syncHistory(controller, mode, 1).catch(() => {});
    return sendJson(res, 202, { started: mode, controller: controller.name });
  }

  if (req.method === 'POST' && (url.pathname === '/unlock' || url.pathname === '/door-mode' || url.pathname === '/door-options' || url.pathname === '/board-options' || url.pathname === '/user' || url.pathname === '/user/delete' || url.pathname === '/timezone' || url.pathname === '/clear')) {
    let body = '';
    await new Promise(resolve => { req.on('data', c => body += c); req.on('end', resolve); });
    try {
      const payload = JSON.parse(body);

      if (url.pathname === '/unlock') {
        const { controllerSn, controllerIp, doorNumber, seconds } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        const ok = await controller.openDoor(Number(doorNumber) || 1, Number(seconds) || 5);
        console.log(`[Control] Unlock ${controllerSn} door ${doorNumber} → ${ok ? 'ok' : 'rejected'}`);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/door-mode') {
        const { controllerSn, controllerIp, doorNumber, open, tz } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        // tz: board KeepOpenTimeZone id — 1 (default) = continuous 24/7 open,
        // N >= 2 = intraday override window for timezone N (reverts outside it).
        const ok = await controller.setKeepOpen(Number(doorNumber) || 1, !!open, tz == null ? 1 : Number(tz));
        console.log(`[Control] Door ${doorNumber} ${open ? `keep-open tz ${tz == null ? 1 : tz}` : 'secure'} → ${controllerSn || controllerIp} → ${ok ? 'ok' : 'rejected'}`);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/door-options') {
        // Program arbitrary door/board SET OPTIONS keys (the caller supplies the
        // exact key names, e.g. Door1VerifyType, Door1InTimeAPB,
        // Door1FirstCardOpenDoor, Door1MultiCardOpenDoor, AntiPassback,
        // InterLock). Merged onto the known-good baseline so unrelated fields
        // are not reset (see c3.js buildDoorOptions).
        const { controllerSn, controllerIp, doorNumber, options } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        const merged = C3Controller.buildDoorOptions(Number(doorNumber) || 1, options || {});
        const ok = await controller.setDoorOptions(merged);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/board-options') {
        // Board-wide SET OPTIONS keys (no door baseline): AntiPassback,
        // InterLock, etc. Sent verbatim so a board-level change cannot reset a
        // door's custom options.
        const { controllerSn, controllerIp, options } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        const ok = await controller.setDoorOptions(options || {});
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/user') {
        const { controllerSn, controllerIp, pin, name, card, privilege, password, doors, timezones, startTime, endTime } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn} not connected` });
        }
        const ok = await controller.setUser({
          pin: Number(pin), cardNumber: card, name: name || 'User', group: Number(privilege) || 0,
          password: password || '',
          startTime: Number(startTime) || 0, endTime: Number(endTime) || 0,
          doors: Array.isArray(doors) ? doors : [],
          timezones: Array.isArray(timezones) ? timezones : [],
        });
        console.log(`[Control] User ${pin} → ${controllerSn} → ${ok ? 'ok' : 'rejected'}`);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/timezone') {
        const { controllerSn, controllerIp, timezoneId, days } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        // syncTimezone returns true only on a clean board ACK (0); variant-A
        // boards often echo/stay silent for the ASCII timezone write, which
        // must surface as a failure so the replace report is honest.
        const ok = await controller.syncTimezone(Number(timezoneId), days || {});
        console.log(`[Control] Timezone ${timezoneId} → ${controllerSn || controllerIp} → ${ok ? 'ok' : 'rejected'}`);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/user/delete') {
        const { controllerSn, controllerIp, pin } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        const ok = await controller.deleteUser(Number(pin));
        console.log(`[Control] Delete user ${pin} → ${controllerSn} → ${ok ? 'ok' : 'rejected'}`);
        return sendJson(res, ok ? 200 : 400, { ok });
      }

      if (url.pathname === '/clear') {
        const { controllerSn, controllerIp } = payload;
        const controller = findController(controllerSn) || findController(controllerIp);
        if (!controller) return sendJson(res, 404, { error: `Controller ${controllerSn || controllerIp} not configured` });
        if (!(await waitConnected(controller))) {
          return sendJson(res, 503, { error: `Controller ${controllerSn || controllerIp} not connected` });
        }
        const result = await controller.clearData();
        console.log(`[Control] Clear ${controllerSn || controllerIp} → ${result.cleared} user(s) deleted`);
        return sendJson(res, 200, result);
      }
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  // GET/POST /devices — list configured controllers and their state
  if (url.pathname === '/devices') {
    const list = [...controllers.values()].map(c => ({
      name: c.name, ip: c.ip, port: c.port,
      connected: c.connected,
      lastSeen: c.lastSeen ? c.lastSeen.toISOString() : null,
    }));
    return sendJson(res, 200, list);
  }

  // GET/POST /health — liveness for the main API
  if (url.pathname === '/health') {
    return sendJson(res, 200, {
      status: 'ok',
      controllers: controllers.size,
      connected: [...controllers.values()].filter(c => c.connected).length,
    });
  }

  sendJson(res, 404, { error: 'Not found' });
});

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  // Resolving serials from the AXSYS devices table needs an authenticated
  // GET /devices — log in BEFORE building controller configs. apiLogin()
  // retries internally on failure, so poll the token for up to ~30s to ride
  // out a slow API boot.
  apiLogin().catch(() => {});
  for (let i = 0; i < 30 && !_token; i++) await new Promise(r => setTimeout(r, 1000));

  // Serial numbers come from CONTROLLERS (Name:IP:Port:Serial) or, failing
  // that, are resolved from the AXSYS devices table (serial_number column).
  // Board passwords are resolved the same way: devices.password wins, else the
  // site-wide ZK_PASSWORD, else none.
  controllerConfigs = await resolveControllerSerials(parseControllers(process.env.CONTROLLERS));

  console.log('\n  AXSYS ZKTeco C3-400 Adapter');
  console.log(`  Controllers: ${controllerConfigs.map(c => `${c.name} (${c.ip}:${c.port}) serial=${c.serial || '?'} pwd=${c.password ? 'set' : 'none'}`).join(', ') || 'NONE — set CONTROLLERS in .env'}`);
  console.log(`  Boards:      ${BOARDS_ENV_ONLY ? 'CONTROLLERS only - devices table ignored (ADAPTER_BOARDS=env-only)' : 'CONTROLLERS + every ZKTeco device in AXSYS'}`);
  if (BOARDS_ENV_ONLY && BOARDS_MODE !== 'env-only') console.warn(`[C3] ADAPTER_BOARDS="${BOARDS_MODE}" is not "env-only" or "all" - treating it as env-only`);
  console.log(`  Poll:        every ${POLL_INTERVAL_MS}ms`);
  console.log(`  Control port: ${ADAPTER_PORT}  (AXSYS API connects here)`);
  console.log(`  API:         ${API_URL}\n`);

  for (const cfg of controllerConfigs) {
    if (!cfg.serial) {
      console.warn(`[C3] ${cfg.name}: no serial number — card-swipe polling disabled for this controller. ` +
        `Add it to CONTROLLERS (Name:IP:Port:Serial) or set serial_number on the device in AXSYS.`);
    }
    startController(cfg);
    runningCfg.set(cfg.name, { cfg, source: 'env' });
  }
  // Pick up boards added / changed / removed in the AXSYS UI (first check shortly after start).
  // Not in env-only mode: the board list is fixed by CONTROLLERS.
  if (!BOARDS_ENV_ONLY) {
    setInterval(() => reconcileControllers().catch(err => console.error('[C3] device reconcile failed:', err.message)), 60000).unref();
    setTimeout(() => reconcileControllers().catch(() => {}), 15000).unref();
  }

  console.log(ADAPTER_READ_ONLY
    ? '[Control] READ-ONLY mode: card/door/schedule/board writes are blocked (door open and monitoring work)'
    : '[Control] WRITE mode: AXSYS may change cards, doors, schedules and options on the boards');
  const BIND_HOST = process.env.BIND_HOST || '0.0.0.0'; // 0.0.0.0 so the API container can reach us
  adapterServer.listen(ADAPTER_PORT, BIND_HOST, () => {
    console.log(`[Control] Listening on ${BIND_HOST}:${ADAPTER_PORT}`);
  });

  if (!controllerConfigs.length) {
    console.warn('[C3] No CONTROLLERS configured — set CONTROLLERS=Name:IP:Port:Serial in .env and restart.');
  }
}

// Clean shutdown: tell every board we are leaving (CMD 0x02) so it frees its session straight away -
// an A board allows one connection and otherwise holds the dead one until it times out. Without a
// handler Node ignores SIGTERM as the container's PID 1 and Docker kills it after 10 s (exit 137).
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Control] ${sig} received - disconnecting boards and exiting`);
  for (const c of controllers.values()) { try { c.stopAdapter ? c.stopAdapter() : c.disconnect(); } catch (_) {} }
  try { adapterServer.close(); } catch (_) {}
  setTimeout(() => process.exit(0), 800).unref();
}
if (!process.env.ZK_ADAPTER_TEST) {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (process.env.ZK_ADAPTER_TEST) module.exports = { importHistory, syncHistory, toApiEvent, adapterServer, planControllers, BOARDS_ENV_ONLY };

process.on('SIGINT', () => {
  console.log('\n[C3] Shutting down…');
  for (const c of controllers.values()) c.disconnect();
  adapterServer.close();
  process.exit(0);
});

if (!process.env.ZK_ADAPTER_TEST) main().catch(err => {   // tests import the module without starting the adapter
  console.error('[C3] Fatal:', err);
  process.exit(1);
});
