'use strict';
require('dotenv').config();

const mqtt  = require('mqtt');
const axios = require('axios');
const http  = require('http');
const DOOR_MAP = require('./doormap');

const API_URL  = process.env.AXSYS_API_URL  || 'http://127.0.0.1:3001/api';
const PULSE_MS = parseInt(process.env.PULSE_MS || '1500');

// ── API client ─────────────────────────────────────────────────────────────
let _token = '';

async function apiLogin() {
  try {
    const res = await axios.post(`${API_URL}/auth/login`, {
      username: process.env.AXSYS_USERNAME || 'adapter',
      password: process.env.AXSYS_PASSWORD || '',
    });
    _token = res.data.token;
    console.log('[API] Authenticated with AXSYS API');
  } catch (err) {
    console.error('[API] Login failed:', err.message);
  }
}

function apiHeaders() {
  return { Authorization: `Bearer ${_token}`, 'Content-Type': 'application/json' };
}

async function postEvent(event) {
  try {
    await axios.post(`${API_URL}/events`, event, { headers: apiHeaders() });
  } catch (err) {
    if (err.response?.status === 401) {
      await apiLogin();
      await axios.post(`${API_URL}/events`, event, { headers: apiHeaders() }).catch(()=>{});
    }
  }
}

// ── Door state tracking ────────────────────────────────────────────────────
const doorStates = new Map(); // topic → 'open' | 'closed' | 'unknown'

// ── MQTT client ────────────────────────────────────────────────────────────
const mqttClient = mqtt.connect(process.env.MQTT_BROKER || 'mqtt://localhost:1883', {
  username:  process.env.MQTT_USERNAME,
  password:  process.env.MQTT_PASSWORD,
  clientId:  process.env.MQTT_CLIENT_ID || 'axsys-adapter',
  reconnectPeriod: 5000,
  keepalive: 30,
});

mqttClient.on('connect', () => {
  console.log('[MQTT] Connected to broker');

  // Subscribe to all stat topics so we know door state
  for (const door of DOOR_MAP) {
    if (door.recv?.topic) {
      mqttClient.subscribe(door.recv.topic, err => {
        if (!err) console.log(`[MQTT] Subscribed: ${door.recv.topic}`);
      });
    }
  }
});

mqttClient.on('reconnect', () => console.log('[MQTT] Reconnecting…'));
mqttClient.on('error', err  => console.error('[MQTT] Error:', err.message));

mqttClient.on('message', async (topic, message) => {
  const msg = message.toString();
  console.log(`[MQTT] ← ${topic}: ${msg}`);

  // Find which door this stat topic belongs to
  const door = DOOR_MAP.find(d => d.recv?.topic === topic);
  if (!door) return;

  const isOn     = msg.toLowerCase() === (door.recv.message || 'on').toLowerCase();
  const state    = isOn ? 'open' : 'closed';
  const prevState = doorStates.get(topic);
  doorStates.set(topic, state);

  // Only log state changes
  if (state !== prevState) {
    await postEvent({
      event_type:  isOn ? 'Door Open' : 'Door Closed',
      door_id:     door.axsysDoorId || null,
      door_name:   door.doorName,
      is_alarm:    false,
      is_unknown:  false,
    });
  }
});

// ── Door unlock function ───────────────────────────────────────────────────
async function unlockDoor(doorName) {
  const door = DOOR_MAP.find(d =>
    d.doorName.toLowerCase() === doorName.toLowerCase() ||
    d.axsysDoorId === doorName
  );

  if (!door) {
    throw new Error(`Door not found in door map: ${doorName}`);
  }

  console.log(`[MQTT] → Unlocking: ${door.doorName}`);
  console.log(`[MQTT] → ${door.send.topic}: ${door.send.message}`);

  // Publish ON
  mqttClient.publish(door.send.topic, door.send.message, { qos: 1 });

  // Log the unlock event
  await postEvent({
    event_type: 'Remote Unlock',
    door_id:    door.axsysDoorId || null,
    door_name:  door.doorName,
    is_alarm:   false,
    is_unknown: false,
  });

  // Pulse: send OFF after delay
  if (door.pulse) {
    await new Promise(r => setTimeout(r, PULSE_MS));
    const offMsg = door.off?.message || (door.send.message === 'ON' ? 'OFF' : 'off');
    const offTopic = door.off?.topic || door.send.topic;
    console.log(`[MQTT] → ${offTopic}: ${offMsg}`);
    mqttClient.publish(offTopic, offMsg, { qos: 1 });
  }

  return true;
}

// ── Door state query ───────────────────────────────────────────────────────
function getDoorStates() {
  const states = {};
  for (const door of DOOR_MAP) {
    states[door.doorName] = {
      state:       doorStates.get(door.recv?.topic) || 'unknown',
      axsysDoorId: door.axsysDoorId,
      sendTopic:   door.send.topic,
      recvTopic:   door.recv?.topic,
    };
  }
  return states;
}

// ── Adapter HTTP control server ────────────────────────────────────────────
// AXSYS main API calls this when operator clicks Unlock
const adapterServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost`);

  // GET /states — return all door states
  if (req.method === 'GET' && url.pathname === '/states') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getDoorStates()));
    return;
  }

  // POST /unlock — unlock a door
  if (req.method === 'POST' && url.pathname === '/unlock') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { doorName } = JSON.parse(body);
        await unlockDoor(doorName);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, door: doorName }));
      } catch (err) {
        console.error('[MQTT] Unlock error:', err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // GET /health
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status:    'ok',
      mqtt:      mqttClient.connected ? 'connected' : 'disconnected',
      doors:     DOOR_MAP.length,
      timestamp: new Date().toISOString(),
    }));
    return;
  }

  res.writeHead(404); res.end();
});

const ADAPTER_PORT = parseInt(process.env.ADAPTER_PORT || '3003');
adapterServer.listen(ADAPTER_PORT, '127.0.0.1', () => {
  console.log(`[MQTT] Adapter control server on http://127.0.0.1:${ADAPTER_PORT}`);
});

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n  AXSYS MQTT Adapter');
  console.log(`  Broker: ${process.env.MQTT_BROKER || 'mqtt://localhost:1883'}`);
  console.log(`  Doors:  ${DOOR_MAP.length}`);
  console.log(`  Pulse:  ${PULSE_MS}ms\n`);

  await apiLogin();
  console.log('[MQTT] Adapter running. Press Ctrl+C to stop.\n');
}

process.on('SIGINT', () => {
  console.log('\n[MQTT] Shutting down…');
  mqttClient.end();
  adapterServer.close();
  process.exit(0);
});

main().catch(err => {
  console.error('[MQTT] Fatal error:', err);
  process.exit(1);
});
