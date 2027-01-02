'use strict';
// Remote door opens requested over MQTT, e.g. from the Unlockr phone app (github.com/jeremyvisser/unlockr).
//
// Unlockr publishes a fixed message to a topic per door and waits for a reply
// on a second topic. AXSYS listens on
//     <prefix>/door/<doorId>/open      (any payload, e.g. ON)
// opens that door through its controller (the same board.unlock as the Unlock
// button: on a C3 a network "control device" command, so no card number), and
// answers on
//     <prefix>/door/<doorId>/result    ON when the board confirmed, else FAIL: <reason>
//
// Safeguards:
//   - Only doors listed in MQTT_UNLOCK_DOORS (e.g. "1-3,9-16") can be opened.
//   - The opens run as the AXSYS user MQTT_UNLOCK_USER (default "unlockr").
//     Deactivate or delete that user in User Management and every request is
//     refused: a kill switch. Each open is in the audit log under that user.
//   - Retained messages are ignored, so a stray retained "open" can't open a
//     door each time AXSYS reconnects. The session is clean, so requests sent
//     while AXSYS was down are dropped rather than replayed later.
//   - A repeat request for the same door within MQTT_UNLOCK_DEBOUNCE_MS opens nothing: it
//     gets the same reply as the request it repeats (ON or FAIL), sent once that one is
//     answered, so a quick second press on the phone doesn't time out and show "failed".
//   - Board reconnecting (C3 variant B boards reset about hourly, ~16 s each): the adapter holds
//     the open until the board is back, up to ZK_OPEN_WAIT_MS (20 s) from when the message got
//     here, and never sends it later. Then the reply is FAIL: board reconnecting. The server's
//     call to the adapter waits a little longer (ZK_UNLOCK_CALL_TIMEOUT_MS, 23 s), and Unlockr
//     must wait longer still (~25 s). See docs/UNLOCKR.md.
//
// Health ping (Unlockr's "Test: MQTT Ping"): any message on <prefix>/ping is
// answered on <prefix>/ping/result with ON when the zkteco adapter answers and
// at least one board is connected, else FAIL: adapter unreachable / FAIL: no
// boards connected. Nothing is opened, so no user check and no audit entry;
// retained messages are ignored, and a repeat within the debounce gets the
// previous ping's reply, as for opens.
//
// Off unless MQTT_URL is set. See docs/UNLOCKR.md.

const { unlockSeconds } = require('./doorOptions');

const DEFAULT_PREFIX = 'axsys';

// "1-3, 9, 12-16" → Set {1,2,3,9,12,13,14,15,16}. Bad parts are an error, not skipped.
function parseDoorList(text) {
  const ids = new Set();
  for (const raw of String(text || '').split(',')) {
    const part = raw.trim();
    if (!part) continue;
    const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`MQTT_UNLOCK_DOORS: "${part}" is not a door id or range`);
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    if (to < from) throw new Error(`MQTT_UNLOCK_DOORS: range "${part}" runs backwards`);
    for (let i = from; i <= to; i++) ids.add(i);
  }
  return ids;
}

// Door id from "<prefix>/door/<id>/open", or null if the topic isn't one.
function doorIdFromTopic(topic, prefix = DEFAULT_PREFIX) {
  const m = String(topic).match(/^(.+)\/door\/(\d+)\/open$/);
  return m && m[1] === prefix ? Number(m[2]) : null;
}

/**
 * Builds the request handler. Everything outside comes in through deps:
 *   loadDoor(id)          → doors row with device_* fields, or null
 *   loadUser(username)    → { id, username, role, active } or null
 *   forDoor(door)         → board driver or null
 *   supports(type, feat)  → bool
 *   audit(req, action, detail)
 *   publish(topic, message)
 *   health()              → adapter GET /health: { status, body: { connected, ... } }
 *   now()                 → ms (for the debounce)
 * cfg: { prefix, doors:Set, username, seconds, debounceMs, log }
 */
function makeHandler(deps, cfg) {
  const prefix = cfg.prefix || DEFAULT_PREFIX;
  const debounceMs = cfg.debounceMs ?? 3000;
  const log = cfg.log || console;
  const now = deps.now || Date.now;
  // door id → { t: ms of the last accepted request, answer: Promise of its reply message }
  const lastOpen = new Map();
  let lastPing = { t: -Infinity, answer: null };

  // A repeat within the debounce: send the reply the earlier request got (or will get).
  async function repeatReply(prev, reply) {
    const msg = await prev.answer.catch(err => `FAIL: ${err.message}`);
    await reply(msg);
    return { ignored: 'repeat', reply: msg };
  }

  // The adapter's health → { ok, reason }. Logs a failure; publishes nothing.
  async function checkHealth() {
    let res;
    try {
      res = await deps.health();
    } catch (err) {
      log.warn(`[mqtt-unlock] ping: adapter unreachable (${err.message})`);
      return { ok: false, reason: 'adapter unreachable' };
    }
    if (!res || res.status !== 200 || !res.body || typeof res.body !== 'object') {
      log.warn(`[mqtt-unlock] ping: adapter unreachable (status ${res && res.status})`);
      return { ok: false, reason: 'adapter unreachable' };
    }
    if (!(Number(res.body.connected) > 0)) {
      log.warn(`[mqtt-unlock] ping: no boards connected (${Number(res.body.controllers) || 0} configured)`);
      return { ok: false, reason: 'no boards connected' };
    }
    return { ok: true };
  }

  async function ping(packet) {
    if (packet.retain) return { ignored: 'retained' };
    const reply = msg => deps.publish(`${prefix}/ping/result`, msg);
    const t = now();
    if (t - lastPing.t < debounceMs) return repeatReply(lastPing, reply);
    const check = checkHealth();
    lastPing = { t, answer: check.then(r => r.ok ? 'ON' : `FAIL: ${r.reason}`) };
    const result = await check;
    await reply(await lastPing.answer);
    return result;
  }

  // Opens a door already checked as allowed → { result, msg } where msg is the reply to send.
  async function openDoor(doorId, door, board, user, t) {
    const fail = reason => {
      log.warn(`[mqtt-unlock] door ${doorId} refused: ${reason}`);
      return { result: { ok: false, reason }, msg: `FAIL: ${reason}` };
    };
    let result;
    try {
      result = await board.unlock({ doorNumber: door.door_number, doorName: door.name, seconds: unlockSeconds(door, cfg.seconds), receivedAt: t });
    } catch (err) {
      return fail(`controller unreachable (${err.message})`);
    }
    const req = { user: { id: user.id, username: user.username, role: user.role }, ip: null };
    if (result.status !== 200) {
      await deps.audit(req, 'Remote unlock failed', `${door.name} (id:${doorId}) · via MQTT · status ${result.status}`);
      // 503: the board was not connected in time (reconnecting); nothing was sent to it.
      if (result.status === 503) return fail('board reconnecting');
      return fail(`controller refused (status ${result.status})`);
    }
    await deps.audit(req, 'Remote unlock', `${door.name} (id:${doorId}) · via MQTT`);
    log.log(`[mqtt-unlock] opened ${door.name} (id:${doorId})`);
    return { result: { ok: true }, msg: 'ON' };
  }

  return async function handle(topic, payload, packet = {}) {
    if (topic === `${prefix}/ping`) {
      try {
        return await ping(packet);
      } catch (err) {
        log.warn(`[mqtt-unlock] ping failed: ${err.message}`);
        await deps.publish(`${prefix}/ping/result`, `FAIL: ${err.message}`);
        return { ok: false, reason: err.message };
      }
    }
    const doorId = doorIdFromTopic(topic, prefix);
    if (doorId == null) return { ignored: 'topic' };
    if (packet.retain) {
      log.warn(`[mqtt-unlock] ignored a retained open for door ${doorId}: clear it on the broker`);
      return { ignored: 'retained' };
    }

    const reply = msg => deps.publish(`${prefix}/door/${doorId}/result`, msg);
    const refuse = async reason => {
      log.warn(`[mqtt-unlock] door ${doorId} refused: ${reason}`);
      await reply(`FAIL: ${reason}`);
      return { ok: false, reason };
    };

    const t = now();   // when the request got here: the adapter's hold is counted from this
    const prev = lastOpen.get(doorId);
    if (prev && t - prev.t < debounceMs) {
      log.log(`[mqtt-unlock] door ${doorId}: repeat within ${debounceMs} ms, answered as the request before it`);
      return repeatReply(prev, reply);
    }

    if (!cfg.doors.has(doorId)) return refuse('door not enabled for remote open');

    const user = await deps.loadUser(cfg.username);
    if (!user || !user.active) return refuse(`AXSYS user "${cfg.username}" is missing or inactive`);

    const door = await deps.loadDoor(doorId);
    if (!door) return refuse('no such door');
    const board = deps.forDoor(door);
    if (!board || !deps.supports(door.device_type, 'unlock')) return refuse(`${door.name} has no controller AXSYS can open it with`);

    const opening = openDoor(doorId, door, board, user, t);
    lastOpen.set(doorId, { t, answer: opening.then(o => o.msg) });
    const { result, msg } = await opening;
    await reply(msg);
    return result;
  };
}

// Reads the settings from the environment. Returns null when MQTT_URL is unset.
function configFromEnv(env = process.env) {
  if (!env.MQTT_URL) return null;
  const doors = parseDoorList(env.MQTT_UNLOCK_DOORS);
  if (!doors.size) throw new Error('MQTT_URL is set but MQTT_UNLOCK_DOORS lists no doors');
  return {
    url:        env.MQTT_URL,
    username:   env.MQTT_UNLOCK_USER || 'unlockr',
    mqttUser:   env.MQTT_USERNAME || undefined,
    mqttPass:   env.MQTT_PASSWORD || undefined,
    prefix:     env.MQTT_TOPIC_PREFIX || DEFAULT_PREFIX,
    doors,
    seconds:    Number(env.MQTT_UNLOCK_SECONDS) || 5,
    debounceMs: env.MQTT_UNLOCK_DEBOUNCE_MS != null && env.MQTT_UNLOCK_DEBOUNCE_MS !== '' ? Number(env.MQTT_UNLOCK_DEBOUNCE_MS) : 3000,
  };
}

// Connects and listens. Never throws: a bad setting or broker is logged and
// the rest of AXSYS carries on.
function start(env = process.env) {
  let cfg;
  try {
    cfg = configFromEnv(env);
  } catch (err) {
    console.error(`[mqtt-unlock] not started: ${err.message}`);
    return null;
  }
  if (!cfg) return null;

  const mqtt = require('mqtt');
  const { query } = require('../db');
  const { loadDoor } = require('./lookups');
  const { forDoor } = require('./drivers');
  const { supports } = require('./boardTypes');
  const { audit } = require('../middleware/audit');
  const { zkCall } = require('../adapterClient');

  const client = mqtt.connect(cfg.url, {
    username: cfg.mqttUser,
    password: cfg.mqttPass,
    clientId: `axsys-unlock-${Math.random().toString(16).slice(2, 8)}`,
    clean: true,
    reconnectPeriod: 5000,
    keepalive: 30,
  });

  const handle = makeHandler({
    loadDoor,
    loadUser: async name => (await query('SELECT id, username, role, active FROM sys_users WHERE username = ?', [name]))[0] || null,
    forDoor,
    supports,
    audit,
    health: () => zkCall('/health', null, 'GET', 3000),
    publish: (topic, msg) => new Promise(res => client.publish(topic, msg, { qos: 1 }, () => res())),
  }, cfg);

  const subs = [`${cfg.prefix}/door/+/open`, `${cfg.prefix}/ping`];
  client.on('connect', () => {
    client.subscribe(subs, { qos: 1 }, err => {
      if (err) console.error(`[mqtt-unlock] subscribe ${subs.join(', ')} failed: ${err.message}`);
      else console.log(`[mqtt-unlock] listening on ${subs.join(' and ')} for doors ${[...cfg.doors].join(',')} as "${cfg.username}"`);
    });
  });
  client.on('error', err => console.error(`[mqtt-unlock] ${err.message}`));
  client.on('message', (topic, payload, packet) => {
    handle(topic, payload, packet).catch(err => console.error(`[mqtt-unlock] ${topic}: ${err.message}`));
  });
  return client;
}

module.exports = { start, makeHandler, configFromEnv, parseDoorList, doorIdFromTopic };
