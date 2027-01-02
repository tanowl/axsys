'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { makeHandler, configFromEnv, parseDoorList, doorIdFromTopic } = require('../lib/mqttUnlock');

const DOORS = {
  9:  { id: 9, name: 'U1-21Door1', door_number: 1, device_type: 'C3-400' },
  10: { id: 10, name: 'U1-21Door2', door_number: 2, device_type: 'C3-400' },
  20: { id: 20, name: 'Orphan', door_number: 1, device_type: null },
};

// A handler wired to fakes; `over` replaces any of them.
function setup(over = {}) {
  const sent = [], audits = [], unlocks = [];
  let clock = 1_000_000;
  const deps = {
    loadDoor: async id => DOORS[id] || null,
    loadUser: async name => ({ id: 5, username: name, role: 'Operator', active: 1 }),
    forDoor: door => door.device_type ? { unlock: async p => { unlocks.push(p); return { status: 200, body: { ok: true } }; } } : null,
    supports: () => true,
    audit: async (req, action, detail) => audits.push({ user: req.user.username, action, detail }),
    publish: async (topic, msg) => sent.push([topic, msg]),
    health: async () => ({ status: 200, body: { status: 'ok', controllers: 3, connected: 2 } }),
    now: () => clock,
    ...over,
  };
  const cfg = { prefix: 'axsys', doors: new Set([9, 10, 20]), username: 'unlockr', seconds: 5, debounceMs: 3000, log: { log() {}, warn() {} } };
  return { handle: makeHandler(deps, cfg), sent, audits, unlocks, tick: ms => { clock += ms; } };
}

test('opens an enabled door, audits as the unlockr user and replies ON', async () => {
  const s = setup();
  const r = await s.handle('axsys/door/9/open', Buffer.from('ON'));
  assert.deepStrictEqual(r, { ok: true });
  assert.deepStrictEqual(s.unlocks, [{ doorNumber: 1, doorName: 'U1-21Door1', seconds: 5, receivedAt: 1_000_000 }],
    'receivedAt = when the message arrived: the adapter holds the open for ZK_OPEN_WAIT_MS from then');
  assert.deepStrictEqual(s.sent, [['axsys/door/9/result', 'ON']]);
  assert.deepStrictEqual(s.audits, [{ user: 'unlockr', action: 'Remote unlock', detail: 'U1-21Door1 (id:9) · via MQTT' }]);
});

test('refuses a door not in the allowlist without touching the board', async () => {
  const s = setup();
  const r = await s.handle('axsys/door/1/open', 'ON');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(s.unlocks.length, 0);
  assert.match(s.sent[0][1], /^FAIL: door not enabled/);
});

test('refuses when the unlockr user is inactive or missing (kill switch)', async () => {
  for (const user of [null, { id: 5, username: 'unlockr', role: 'Operator', active: 0 }]) {
    const s = setup({ loadUser: async () => user });
    const r = await s.handle('axsys/door/9/open', 'ON');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(s.unlocks.length, 0);
    assert.match(s.sent[0][1], /inactive/);
  }
});

test('ignores retained messages and other topics', async () => {
  const s = setup();
  assert.deepStrictEqual(await s.handle('axsys/door/9/open', 'ON', { retain: true }), { ignored: 'retained' });
  assert.deepStrictEqual(await s.handle('other/door/9/open', 'ON'), { ignored: 'topic' });
  assert.deepStrictEqual(await s.handle('axsys/door/9/result', 'ON'), { ignored: 'topic' });
  assert.strictEqual(s.unlocks.length + s.sent.length, 0);
});

test('a repeat within the debounce opens nothing but is answered ON; later ones open again', async () => {
  const s = setup();
  await s.handle('axsys/door/9/open', 'ON');
  s.tick(1000);
  assert.deepStrictEqual(await s.handle('axsys/door/9/open', 'ON'), { ignored: 'repeat', reply: 'ON' });
  assert.strictEqual(s.unlocks.length, 1, 'the repeat sends nothing to the board');
  assert.strictEqual(s.audits.length, 1, 'and is not audited as a second open');
  s.tick(2500);
  assert.deepStrictEqual(await s.handle('axsys/door/9/open', 'ON'), { ok: true });
  assert.strictEqual(s.unlocks.length, 2);
  assert.deepStrictEqual(s.sent.map(x => x[1]), ['ON', 'ON', 'ON'], 'every press gets a reply, so Unlockr never times out');
});

test('a repeat while the first open is still in progress waits for it and gets the same reply', async () => {
  let finish;
  const s = setup({ forDoor: () => ({ unlock: () => new Promise(r => { finish = r; }) }) });
  const first = s.handle('axsys/door/9/open', 'ON');
  await new Promise(r => setImmediate(r));
  s.tick(2000);
  const second = s.handle('axsys/door/9/open', 'ON');
  await new Promise(r => setImmediate(r));
  assert.strictEqual(s.sent.length, 0, 'no reply for either until the board answers');
  finish({ status: 503, body: {} });
  assert.deepStrictEqual(await first, { ok: false, reason: 'board reconnecting' });
  assert.deepStrictEqual(await second, { ignored: 'repeat', reply: 'FAIL: board reconnecting' });
  assert.deepStrictEqual(s.sent, [['axsys/door/9/result', 'FAIL: board reconnecting'], ['axsys/door/9/result', 'FAIL: board reconnecting']]);
});

test('repeats are per door: a quick press on another door opens it', async () => {
  const s = setup();
  await s.handle('axsys/door/9/open', 'ON');
  s.tick(500);
  assert.deepStrictEqual(await s.handle('axsys/door/10/open', 'ON'), { ok: true });
  assert.deepStrictEqual(s.unlocks.map(u => u.doorName), ['U1-21Door1', 'U1-21Door2']);
});

test('board refusal or outage replies FAIL; refusal is audited', async () => {
  const refused = setup({ forDoor: () => ({ unlock: async () => ({ status: 502, body: {} }) }) });
  assert.strictEqual((await refused.handle('axsys/door/9/open', 'ON')).ok, false);
  assert.match(refused.sent[0][1], /^FAIL: controller refused/);
  assert.strictEqual(refused.audits[0].action, 'Remote unlock failed');

  const down = setup({ forDoor: () => ({ unlock: async () => { throw new Error('ECONNREFUSED'); } }) });
  assert.strictEqual((await down.handle('axsys/door/9/open', 'ON')).ok, false);
  assert.match(down.sent[0][1], /unreachable \(ECONNREFUSED\)/);
});

test('board reconnecting: the adapter\'s 503 is answered FAIL: board reconnecting and audited', async () => {
  const s = setup({ forDoor: () => ({ unlock: async () => ({ status: 503, body: { error: 'Controller X not connected: board reconnecting', reason: 'reconnecting' } }) }) });
  assert.deepStrictEqual(await s.handle('axsys/door/9/open', 'ON'), { ok: false, reason: 'board reconnecting' });
  assert.deepStrictEqual(s.sent, [['axsys/door/9/result', 'FAIL: board reconnecting']]);
  assert.strictEqual(s.audits[0].action, 'Remote unlock failed');
});

test('a door with no controller is refused', async () => {
  const s = setup();
  assert.strictEqual((await s.handle('axsys/door/20/open', 'ON')).ok, false);
  assert.match(s.sent[0][1], /no controller/);
});

test('parseDoorList takes ids and ranges and rejects junk', () => {
  assert.deepStrictEqual([...parseDoorList('1-3, 9,12-13')], [1, 2, 3, 9, 12, 13]);
  assert.strictEqual(parseDoorList('').size, 0);
  assert.throws(() => parseDoorList('1,x'), /not a door id/);
  assert.throws(() => parseDoorList('5-2'), /backwards/);
});

test('doorIdFromTopic honours the prefix', () => {
  assert.strictEqual(doorIdFromTopic('axsys/door/12/open'), 12);
  assert.strictEqual(doorIdFromTopic('site/a/door/3/open', 'site/a'), 3);
  assert.strictEqual(doorIdFromTopic('axsys/door/12/open', 'other'), null);
});

test('configFromEnv: off without MQTT_URL, needs doors with it', () => {
  assert.strictEqual(configFromEnv({}), null);
  assert.throws(() => configFromEnv({ MQTT_URL: 'mqtt://x' }), /lists no doors/);
  const c = configFromEnv({ MQTT_URL: 'mqtt://x', MQTT_UNLOCK_DOORS: '9-16' });
  assert.strictEqual(c.username, 'unlockr');
  assert.strictEqual(c.seconds, 5);
  assert.strictEqual(c.doors.size, 8);
});

test('ping: ON when the adapter answers with a board connected; nothing opened or audited', async () => {
  const s = setup();
  assert.deepStrictEqual(await s.handle('axsys/ping', Buffer.alloc(0)), { ok: true });
  assert.deepStrictEqual(s.sent, [['axsys/ping/result', 'ON']]);
  assert.strictEqual(s.unlocks.length + s.audits.length, 0);
});

test('ping: FAIL when the adapter is unreachable, errors, or has no board connected', async () => {
  const cases = [
    [async () => { throw new Error('Adapter timeout'); }, 'FAIL: adapter unreachable'],
    [async () => ({ status: 500, body: 'oops' }), 'FAIL: adapter unreachable'],
    [async () => ({ status: 200, body: { status: 'ok', controllers: 3, connected: 0 } }), 'FAIL: no boards connected'],
  ];
  for (const [health, msg] of cases) {
    const s = setup({ health });
    assert.strictEqual((await s.handle('axsys/ping', '')).ok, false);
    assert.deepStrictEqual(s.sent, [['axsys/ping/result', msg]]);
  }
});

test('ping: a fault in the handler still replies FAIL', async () => {
  let n = 0;
  const s = setup({ health: async () => ({ status: 200, body: { connected: 1 } }),
    publish: async (t, m) => { if (n++ === 0) throw new Error('broker gone'); s2.push([t, m]); } });
  const s2 = [];
  const r = await s.handle('axsys/ping', '');
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(s2, [['axsys/ping/result', 'FAIL: broker gone']]);
});

test('ping: retained ignored, a repeat gets the previous reply without a new check, other prefix ignored', async () => {
  let checks = 0;
  const s = setup({ health: async () => { checks++; return { status: 200, body: { connected: 1 } }; } });
  assert.deepStrictEqual(await s.handle('axsys/ping', '', { retain: true }), { ignored: 'retained' });
  assert.deepStrictEqual(await s.handle('other/ping', ''), { ignored: 'topic' });
  assert.deepStrictEqual(await s.handle('axsys/ping', ''), { ok: true });
  s.tick(1000);
  assert.deepStrictEqual(await s.handle('axsys/ping', ''), { ignored: 'repeat', reply: 'ON' });
  assert.strictEqual(checks, 1);
  s.tick(2500);
  assert.deepStrictEqual(await s.handle('axsys/ping', ''), { ok: true });
  assert.strictEqual(checks, 2);
  assert.deepStrictEqual(s.sent.map(x => x[1]), ['ON', 'ON', 'ON']);
});

test('a door with its own unlock time uses it instead of MQTT_UNLOCK_SECONDS', async () => {
  const s = setup({ loadDoor: async id => ({ ...DOORS[id], unlock_seconds: 20 }) });
  await s.handle('axsys/door/9/open', Buffer.from('ON'));
  assert.equal(s.unlocks[0].seconds, 20);
});
