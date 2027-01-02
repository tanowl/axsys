'use strict';
process.env.ZK_ADAPTER_TEST = '1';
process.env.ADAPTER_BOARDS = 'env-only';
process.env.CONTROLLERS = 'Test Board:192.168.0.201:4370:SER1';
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-'));
process.env.ZK_ADDRESS_FILE = path.join(dir, 'sub', 'addresses.json');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { addressProblem, changeAddress } = require('../boardAddress');
const book = require('../addressBook');
const { createHelper, withReach, localNet, parseArping, find } = require('../boardSetup');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const NET = { iface: 'eth0', ip: '192.168.0.7', mask: '255.255.255.0', bits: 24, gateway: '192.168.0.1' };
const good = { ip: '192.168.0.201', mask: '255.255.255.0', gateway: '192.168.0.1' };
function fakeBoard(over = {}) {
  const p = { '~SerialNumber': 'SER1', '~DeviceName': 'C3-400', FirmVer: 'v', LockCount: '4', IPAddress: '192.168.1.201', GATEIPAddress: '0.0.0.0', NetMask: '255.255.255.0' };
  const writes = [];
  return { writes, on() {}, async connect() {}, disconnect() {}, async readParams() { return { ...p }; },
    async setDoorOptions(o) { writes.push(o); Object.assign(p, o); return true; }, ...over };
}

test('addressProblem', () => {
  assert.equal(addressProblem(good), null);
  for (const bad of [{ ip: '8.8.8.8' }, { ip: '192.168.0.0' }, { ip: '192.168.0.255' }, { ip: '192.168.0.300' }, { ip: '192.168.0.1' }, { ip: '192.168.0.010' },
    { ip: '192.168.0.9,IPAddress=1' }, { ip: undefined }, { mask: '255.0.255.0' }, { mask: '0.0.0.0' }, { gateway: '192.168.1.1' }, { gateway: '' }]) {
    assert.ok(addressProblem({ ...good, ...bad }), JSON.stringify(bad));
  }
});

test('changeAddress writes only to the board with the given serial, and checks it took', async () => {
  const b = fakeBoard();
  await assert.rejects(changeAddress(b, { ...good, serial: 'OTHER' }), /SER1, not OTHER/);
  await assert.rejects(changeAddress(b, { ...good }), /nothing was changed/);
  assert.equal(b.writes.length, 0);
  const r = await changeAddress(b, { ...good, serial: 'SER1' });
  assert.deepEqual(b.writes, [{ IPAddress: '192.168.0.201', GATEIPAddress: '192.168.0.1', NetMask: '255.255.255.0' }]);
  assert.equal(r.before.ip, '192.168.1.201'); assert.equal(r.after.ip, '192.168.0.201');
  await assert.rejects(changeAddress(fakeBoard({ setDoorOptions: async () => true }), { ...good, serial: 'SER1' }), /did not take/);
  await assert.rejects(changeAddress(fakeBoard({ setDoorOptions: async () => false }), { ...good, serial: 'SER1' }), /refused/);
});

test('localNet and arping output', async () => {
  const run = async () => JSON.stringify([{ dst: 'default', gateway: '192.168.0.1', dev: 'eth0' }]);
  const interfaces = () => ({ eth0: [{ family: 'IPv6', address: 'fe80::1' }, { family: 'IPv4', address: '192.168.1.50', netmask: '255.255.255.255' }, { family: 'IPv4', address: '192.168.0.7', netmask: '255.255.255.0' }] });
  assert.deepEqual(await localNet({ run, interfaces, wanted: '' }), NET);
  await assert.rejects(localNet({ run: async () => '[]', interfaces, wanted: '' }), /No network/);
  assert.deepEqual(parseArping('ARPING x\nUnicast reply from 192.168.1.201 [00:17:61:12:24:1b] 1ms\nUnicast reply from 192.168.1.201 [00:17:61:12:24:1B] 1ms\n'), ['00:17:61:12:24:1b']);
});

test('withReach takes a temporary address only off our range, and always gives it back', async () => {
  const cmds = [];
  const run = async (c, a) => { if (c === 'ip') cmds.push(a.join(' ')); return c === 'arping' && a.at(-1) === '192.168.1.250' ? 'reply from 192.168.1.250 [aa:aa:aa:aa:aa:aa]' : ''; };
  assert.equal(await withReach(NET, '192.168.0.9', async () => 'direct', { run }), 'direct');
  assert.deepEqual(cmds, []);
  await assert.rejects(withReach(NET, '192.168.1.201', async () => { throw new Error('boom'); }, { run }), /boom/);
  assert.deepEqual(cmds, [
    'addr add 192.168.1.249/32 dev eth0 valid_lft 90 preferred_lft 0',
    'route add 192.168.1.201/32 dev eth0 src 192.168.1.249',
    'route del 192.168.1.201/32 dev eth0',
    'addr del 192.168.1.249/32 dev eth0',
  ]);
});

test('find lists ZKTeco boards that answer now, the factory address first', async () => {
  const answers = { '192.168.1.201': 'reply from 192.168.1.201 [00:17:61:00:00:01]\nreply from 192.168.1.201 [00:17:61:00:00:02]', '192.168.0.20': 'reply from 192.168.0.20 [00:17:61:00:00:03]' };
  const r = await find(NET, { run: async (c, a) => answers[a.at(-1)] || '', neighbours: async () => [
    { ip: '192.168.0.1', mac: 'aa:bb:cc:00:00:01' }, { ip: '192.168.0.20', mac: '00:17:61:00:00:03' }, { ip: '192.168.0.21', mac: '00:17:61:00:00:04' }] });
  assert.deepEqual(r, { others: 1, boards: [
    { ip: '192.168.1.201', mac: '00:17:61:00:00:01', shared: true, factory: true },
    { ip: '192.168.0.20', mac: '00:17:61:00:00:03', shared: false, factory: false }] });
});

test('helper: identify and change a board, refusing unsafe requests', async () => {
  const b = fakeBoard();
  const macs = { '192.168.1.201': ['m1'], '192.168.0.50': ['m2'], '192.168.1.99': ['m3', 'm4'] };
  const srv = createHelper({ net: async () => NET, run: async () => '', who: async (_n, ip) => macs[ip] || [], reach: (_n, _ip, fn) => fn(), create: () => b });
  const sock = path.join(dir, 'h.sock');
  await new Promise(r => srv.listen(sock, r));
  const call = (p, body, method = 'POST') => new Promise((ok, no) => { const q = http.request({ socketPath: sock, path: p, method }, s => { let t = ''; s.on('data', c => { t += c; }); s.on('end', () => ok([s.statusCode, JSON.parse(t)])); }); q.on('error', no); q.end(body && JSON.stringify(body)); });
  try {
    assert.equal((await call('/status', null, 'GET'))[1].factoryIp, '192.168.1.201');
    const [, id] = await call('/identify', { ip: '192.168.1.201' });
    assert.deepEqual([id.serial, id.mac, id.at, id.doors], ['SER1', 'm1', '192.168.1.201', 4]);
    const a = { ip: '192.168.1.201', serial: 'SER1', to: '192.168.0.201', mask: '255.255.255.0', gateway: '192.168.0.1' };
    for (const [body, status, why] of [
      [{ ...a, to: '192.168.0.50' }, 409, /already in use/], [{ ...a, to: '192.168.0.7' }, 409, /in use/],
      [{ ...a, to: '192.168.5.5', gateway: '192.168.5.1' }, 400, /not on this server's network/],
      [{ ...a, ip: '192.168.1.99' }, 409, /one new board at a time/], [{ ...a, ip: '192.168.1.98' }, 404, /Nothing answers/],
      [{ ...a, ip: '8.8.8.8' }, 400, /private/], [{ ...a, ip: '-h' }, 400, /private/], [{ ...a, serial: 'X' }, 502, /nothing was changed/]]) {
      const [s, r] = await call('/address', body);
      assert.equal(s, status, JSON.stringify(body)); assert.match(r.error, why);
    }
    assert.equal(b.writes.length, 0);
    const [s, r] = await call('/address', a);
    assert.deepEqual([s, r.ok, r.mac, b.writes.length], [200, true, 'm1', 1]);
    assert.equal((await call('/exec', {}))[0], 404);
  } finally { srv.close(); }
});

test('env-only: a saved address moves a listed board by serial, and never adds one', async () => {
  const file = process.env.ZK_ADDRESS_FILE;
  const env = [{ name: 'Test Board', ip: '192.168.0.201', port: 4370, serial: 'SER1' }];
  assert.deepEqual(book.applyAddresses(env, book.load(file)), env);
  assert.equal(book.setAddress(file, env, 'PROD1', '192.168.1.192'), false);
  assert.equal(book.setAddress(file, env, '', '192.168.1.192'), false);
  assert.equal(fs.existsSync(file), false);
  const mod = require('../index.js');
  const r = await mod.moveBoard('PROD1', '192.168.1.192');
  assert.equal(r.followed, false); assert.match(r.reason, /CONTROLLERS/);
  assert.equal(mod.controllers.size, 0);
  assert.equal(book.setAddress(file, env, 'SER1', '192.168.0.202'), true);
  assert.equal(book.applyAddresses(env, book.load(file))[0].ip, '192.168.0.202');
  // editing CONTROLLERS by hand wins over an older saved address
  assert.equal(book.applyAddresses([{ ...env[0], ip: '192.168.0.9' }], book.load(file))[0].ip, '192.168.0.9');
  // back at the address in CONTROLLERS: nothing left to remember
  book.setAddress(file, env, 'SER1', '192.168.0.201');
  assert.deepEqual(book.load(file), {});
  fs.writeFileSync(file, '{broken'); assert.deepEqual(book.load(file), {});
  try { mod.adapterServer.close(); } catch (_) {}
});
