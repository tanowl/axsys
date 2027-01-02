'use strict';
require('dotenv').config();

const axios = require('axios');
const { C3Controller } = require('./c3');
const { createControlServer, waitConnected } = require('./controlServer');
const { c3Routes } = require('./c3Routes');
const { statusReporter } = require('./statusReporter');
const { recycleConfig, busyReason, recycleSession } = require('./sessionRecycle');
const { reconnectPolicy } = require('./reconnectPolicy');
const { clockConfig, scheduleDailyClockSet } = require('./clockSchedule');
const addressBook = require('./addressBook');
const { isPrivate } = require('./boardAddress');
const ADDRESS_FILE = process.env.ZK_ADDRESS_FILE || '/data/board-addresses.json';
const CLOCK = clockConfig();
const RECONNECT = reconnectPolicy();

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
const RECYCLE = recycleConfig();
// Belt and braces: every WATCHDOG_MS, a board that is down with no retry pending (or with a connect
// attempt stuck past its deadline) gets one. The connect fix makes this unreachable in theory.
const WATCHDOG_MS = parseInt(process.env.ZK_WATCHDOG_MS || '30000', 10);
const ATTEMPT_STUCK_MS = parseInt(process.env.ZK_CONNECT_DEADLINE_MS || '60000', 10) + 15000;

function startController(cfg) {
  const controller = new C3Controller({
    name: cfg.name, ip: cfg.ip, port: cfg.port, serial: cfg.serial, password: cfg.password,
  });
  controllers.set(cfg.name, controller);

  let backoff = 0;    // first attempt fires immediately
  let timer   = null;
  // Online / Offline reporting, debounced (statusReporter.js). Starts unknown, so a board that
  // never connects after an adapter restart is still reported offline.
  const status = statusReporter({
    post: type => postEvent({ event_type: type, door_name: cfg.name, device_ip: cfg.ip, is_alarm: false, is_unknown: false }),
  });
  const markOnline = () => status.markOnline();
  const markOffline = () => status.markOffline();

  let stopped = false;
  let attempting = false;  // a connect attempt is in flight: its own catch decides the next delay
  let droppedAt = null;    // when the last good session ended (fast retries for a while after)
  let wasUp = false;       // the current/last socket completed the handshake
  let attemptStartedAt = 0;
  // Session recycle (sessionRecycle.js): only for listed boards, only once they show variant B.
  const recycleListed = RECYCLE.listed(cfg);
  let recycleTimer = null, recycling = false, droppedDuringRecycle = false, warnedRecycleA = false;
  let sessionStartedAt = null;
  // `replace`: cancel a pending retry and use this delay instead (the failed attempt's own
  // error/close events must not pick the delay).
  const scheduleReconnect = (delay, replace = false) => {
    if (stopped) return;
    if (timer) { if (!replace) return; clearTimeout(timer); timer = null; }
    timer = setTimeout(async () => {
      timer = null;
      attempting = true;
      attemptStartedAt = Date.now();
      // Short handshake timeout right after a variant B board drops (reconnectPolicy.js).
      const timeoutMs = RECONNECT.connectTimeout({ now: attemptStartedAt, droppedAt, variant: controller.variant });
      try {
        await controller.connect(timeoutMs ? { timeoutMs } : undefined);
        backoff = 5000;
      } catch (err) {
        console.error(`[C3] ${cfg.name} connect failed: ${err.message}`);
        markOffline();
        const next = RECONNECT.afterFailure({ now: Date.now(), droppedAt, backoff, attemptMs: Date.now() - attemptStartedAt });
        backoff = next.backoff;
        scheduleReconnect(next.delay, true);
      } finally {
        attempting = false;
      }
    }, delay != null ? delay : backoff);
  };

  let historyScheduled = false;
  controller.on('connected', name => {
    const gap = droppedAt != null ? ` - reconnected after ${((Date.now() - droppedAt) / 1000).toFixed(1)} s` : '';
    console.log(`[C3] ${name} connected (${cfg.ip}:${cfg.port}) serial=${cfg.serial || '?'}${gap}`);
    droppedAt = null;
    wasUp = true;
    sessionStartedAt = Date.now();
    if (recycleListed) {
      if (controller.variant === 'B') armRecycle(RECYCLE.afterMs);
      else if (!warnedRecycleA) {
        warnedRecycleA = true;
        console.warn(`[C3] ${name} is listed in ZK_RECYCLE_BOARDS but is variant ${controller.variant}: sessions are not recycled on variant A boards`);
      }
    }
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
    // Board clock: once the session has polled (the poll's idle record carries the board's time),
    // set the clock if it is more than ZK_CLOCK_MAX_DRIFT_S out (clockSchedule.js). Usually sends
    // nothing. Not in an A board's short start-up session, which disconnects by design.
    if (CLOCK.enabled && !ADAPTER_READ_ONLY) {
      const t = setTimeout(() => {
        const startup = controller.variant === 'A' && A_ZKBIO_STYLE && !controller._aMaintDone;
        if (controller.connected && !startup && sessionStartedAt && Date.now() - sessionStartedAt >= 7000) {
          controller.checkClock({ maxDriftS: CLOCK.maxDriftS }).catch(() => {});
        }
      }, 8000);
      if (t.unref) t.unref();
    }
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
        controller.syncTime().then(() => controller.readDeviceInfo()).then(() => controller.pollCatchUp()).then(() => {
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
      aInit.then(() => controller.readDeviceInfo()).then(() => controller.pollCatchUp()).catch(err =>
        console.error(`[C3] ${name} poll failed: ${err.message}`));
    } else {
      controller.syncTime().catch(() => {});
      controller.pollCatchUp().catch(err =>
        console.error(`[C3] ${name} poll failed: ${err.message}`));
      // Firmware version, once per adapter run (B boards reset about hourly; ask ZKTeco whether
      // newer firmware stops that). Not at once: opens held during the reset go out right after
      // the reconnect and must not queue behind it.
      if (!controller.firmware) {
        const t = setTimeout(() => { if (controller.connected) controller.readDeviceInfo().catch(() => {}); }, 15000);
        if (t.unref) t.unref();
      }
    }
  });
  controller.on('disconnected', name => {
    if (stopped) return;
    if (recycling) {
      // The old session ended while its replacement was logging in: the swap goes ahead, and if it
      // fails the drop is handled when the recycle finishes. Nothing else to do here.
      console.warn(`[C3] ${name} disconnected during a session recycle`);
      droppedDuringRecycle = true;
      return;
    }
    clearRecycle();
    console.warn(`[C3] ${name} disconnected`);
    markOffline();
    if (attempting) return;            // a failed attempt: its catch schedules the retry
    if (wasUp) { wasUp = false; if (droppedAt == null) droppedAt = Date.now(); }
    // A session that was up just ended (B boards: about hourly). Retry quickly; variant A
    // boards end their sessions by design and keep a moderate 3 s cadence (reconnectPolicy.js).
    scheduleReconnect(RECONNECT.afterDrop({ variant: controller.variant }));
  });
  controller.on('error', ({ controller: name, error }) => {
    console.error(`[C3] ${name} error: ${error}`);
    if (attempting || recycling) return; // the attempt's catch / the recycle's end handles it
    scheduleReconnect();
  });
  controller.on('event', ev => {
    handleControllerEvent(controller, ev).catch(err =>
      console.error('[C3] Failed to process event:', err.message));
  });

  // Used when the board is removed or re-addressed in AXSYS: no more reconnects, clean disconnect.
  // ── Planned session recycle (variant B, make-before-break) ──
  function clearRecycle() { if (recycleTimer) { clearTimeout(recycleTimer); recycleTimer = null; } }
  function armRecycle(delay) {
    clearRecycle();
    if (stopped || !recycleListed) return;
    recycleTimer = setTimeout(tryRecycle, delay);
    if (recycleTimer.unref) recycleTimer.unref();
  }
  async function tryRecycle() {
    recycleTimer = null;
    if (stopped || recycling || !controller.connected || controller.variant !== 'B') return;
    const busy = busyReason(controller, { historyBusy: historyBusy.has(cfg.name), quietMs: RECYCLE.quietMs });
    if (busy) { armRecycle(RECYCLE.busyRetryMs); return; }  // wait for a quiet moment
    const ageMin = ((Date.now() - (sessionStartedAt || Date.now())) / 60000).toFixed(1);
    recycling = true;
    droppedDuringRecycle = false;
    try {
      const r = await recycleSession(controller, {
        create: c => new C3Controller(c),
        proceed: () => !stopped,
      });
      sessionStartedAt = Date.now();
      controller._connectedAt = sessionStartedAt;
      console.log(`[C3] ${cfg.name} recycled session (age ${ageMin} min, overlap ${(r.overlapMs / 1000).toFixed(1)} s)`);
      armRecycle(RECYCLE.afterMs);
    } catch (err) {
      console.warn(`[C3] ${cfg.name} session recycle failed, keeping the current session: ${err.message}`);
      armRecycle(RECYCLE.retryMs);
    } finally {
      recycling = false;
    }
    if (!stopped && !controller.connected) {
      // The old session ended during a recycle that then failed: the normal drop path.
      console.warn(`[C3] ${cfg.name} disconnected`);
      clearRecycle();
      markOffline();
      if (wasUp) { wasUp = false; if (droppedAt == null) droppedAt = Date.now(); }
      scheduleReconnect(RECONNECT.afterDrop({ variant: controller.variant }));
    }
  }

  let watchdog = null;
  const watch = () => {
    watchdog = setTimeout(() => {
      if (stopped) return;
      if (!recycling && !controller.connected && !timer) {
        if (attempting && Date.now() - attemptStartedAt > ATTEMPT_STUCK_MS) {
          console.error(`[C3] ${cfg.name} watchdog: connect attempt stuck for ${Math.round((Date.now() - attemptStartedAt) / 1000)} s - retrying`);
          attempting = false;
        }
        if (!attempting) {
          console.warn(`[C3] ${cfg.name} watchdog: down with no retry pending - retrying now`);
          scheduleReconnect(0);
        }
      }
      watch();
    }, WATCHDOG_MS);
    if (watchdog.unref) watchdog.unref();
  };
  watch();

  controller.forgetStatus = () => status.forget();
  controller.stopAdapter = () => {
    stopped = true;
    clearRecycle();
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (timer) { clearTimeout(timer); timer = null; }
    status.stop();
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

// The Board setup page has recorded board `serial` at `ip`. Normally that is a change in the devices
// table, so follow it now instead of within the minute. In env-only mode the table is ignored: only
// a board already in CONTROLLERS, matched by serial, is moved (addressBook.js).
async function moveBoard(serial, ip) {
  const forget = () => { for (const c of controllers.values()) if (c.ip === ip && c.forgetStatus) c.forgetStatus(); };
  if (!BOARDS_ENV_ONLY) { await reconcileControllers(); forget(); return { followed: true }; }
  const env = parseControllers(process.env.CONTROLLERS);
  if (!isPrivate(ip) || !addressBook.setAddress(ADDRESS_FILE, env, serial, ip)) {
    return { followed: false, reason: `this machine only connects to the boards listed in CONTROLLERS, and ${serial || 'this board'} is not one of them` };
  }
  const entry = env.find(c => c.serial === serial);
  const cur = runningCfg.get(entry.name);
  const cfg = { ...(cur ? cur.cfg : { ...entry, password: ZK_PASSWORD }), ip };
  if (!cur || cur.cfg.ip !== ip) {
    console.log(`[C3] ${entry.name} (serial ${serial}) moved to ${ip} on the Board setup page - reconnecting`);
    const c = controllers.get(entry.name); if (c && c.stopAdapter) c.stopAdapter();
    controllers.delete(entry.name);
    startController(cfg); runningCfg.set(entry.name, { cfg, source: 'env' });
  }
  forget();
  return { followed: true };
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
// Endpoints: c3Routes.js. Board lookup, 404 / 503 / 423, errors, /devices, /health: controlServer.js.
// Safe by default: until ADAPTER_READ_ONLY=false is set, AXSYS cannot change anything on the
// boards. Flip it off only once card add/delete have been tested.
const ADAPTER_READ_ONLY = process.env.ADAPTER_READ_ONLY !== 'false';

const adapterServer = createControlServer({
  routes: c3Routes({ syncHistory, boards: () => [...controllers.values()], moveBoard }),
  boards: () => controllers.values(),
  findBoard: p => findController(p.controllerSn) || findController(p.controllerIp),
  isReadOnly: () => ADAPTER_READ_ONLY,
  label: 'ZKTeco',
  // How long a door open is held while its board reconnects, from when AXSYS received the request.
  // Keep it below the server's call timeout (ZK_UNLOCK_CALL_TIMEOUT_MS) and Unlockr's wait: docs/UNLOCKR.md.
  openWaitMs: parseInt(process.env.ZK_OPEN_WAIT_MS || '20000', 10),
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
  const env = parseControllers(process.env.CONTROLLERS);
  controllerConfigs = await resolveControllerSerials(BOARDS_ENV_ONLY ? addressBook.applyAddresses(env, addressBook.load(ADDRESS_FILE)) : env);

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

  scheduleDailyClockSet({ cfg: CLOCK, boards: () => [...controllers.values()], allowed: () => !ADAPTER_READ_ONLY });
  if (CLOCK.enabled && ADAPTER_READ_ONLY) console.warn('[Clock] board clocks will NOT be set: adapter is read-only (ADAPTER_READ_ONLY)');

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

if (process.env.ZK_ADAPTER_TEST) module.exports = { importHistory, syncHistory, toApiEvent, adapterServer, planControllers, BOARDS_ENV_ONLY, controllers, runningCfg, startController, moveBoard };

if (!process.env.ZK_ADAPTER_TEST) main().catch(err => {   // tests import the module without starting the adapter
  console.error('[C3] Fatal:', err);
  process.exit(1);
});
