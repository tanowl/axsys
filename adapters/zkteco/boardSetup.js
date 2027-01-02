'use strict';
// Board setup helper: finds C3 boards on the local network and gives one a new address, including a
// factory-fresh board at 192.168.1.201 that this server's own network can't normally reach.
//
// It runs as its own container (docker-compose.boardsetup.yml) because it needs the host's network:
//   - NET_RAW to ask "who has this address?" (ARP), the only way to see a board on another range;
//   - NET_ADMIN to give the host a second address while it talks to such a board. That address is
//     used for that one board only, is removed straight after, and expires by itself
//     after TEMP_LIFE_S if this process dies first.
// It listens on a Unix socket shared with the API container only, never on the network, and does
// these fixed things: GET /status, POST /find, /probe, /identify, /address.

const http = require('http');
const fs = require('fs');
const os = require('os');
const dgram = require('dgram');
const { execFile } = require('child_process');
const { C3Controller } = require('./c3');
const { readIdentity, changeAddress, addressProblem, ipToInt, intToIp, maskBits, sameNet, isPrivate } = require('./boardAddress');

const FACTORY_IP = '192.168.1.201';
const ZK_MAC = /^00:17:61:/i;      // ZKTeco's hardware addresses
const TEMP_LIFE_S = 90;
const MIN_BITS = 22;               // never sweep more than about 1000 addresses

const sh = (cmd, args, timeout = 10000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
    if (err && cmd !== 'arping') return reject(new Error(`${cmd} ${args[0]}: ${String(stderr || err.message).trim()}`));
    resolve(String(stdout || ''));   // arping exits 1 when nobody answers
  });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = (status, message) => Object.assign(new Error(message), { status });

// The network boards are on: { iface, ip, mask, bits, gateway }.
async function localNet({ run = sh, interfaces = os.networkInterfaces, wanted = process.env.BOARD_SETUP_IFACE } = {}) {
  const routes = JSON.parse(await run('ip', ['-j', '-4', 'route', 'show', 'default']) || '[]');
  const route = wanted ? routes.find(r => r.dev === wanted) : routes[0];
  const iface = wanted || (route && route.dev);
  const a = (interfaces()[iface] || []).find(x => (x.family === 'IPv4' || x.family === 4) && !x.internal && x.netmask !== '255.255.255.255');
  if (!a) throw fail(503, `No network found on this server${iface ? ` (${iface})` : ''}`);
  return { iface, ip: a.address, mask: a.netmask, bits: maskBits(a.netmask), gateway: route ? route.gateway : null };
}

const parseArping = text => [...new Set([...text.matchAll(/reply from \S+ \[([0-9a-f:]{17})\]/gi)].map(m => m[1].toLowerCase()))];

// Hardware addresses answering for `ip` on the local network, on our range or not.
async function whoHas(net, ip, { run = sh, seconds = 2 } = {}) {
  return parseArping(await run('arping', ['-b', '-I', net.iface, '-s', net.ip, '-c', String(seconds), '-w', String(seconds), ip]));
}

// Run fn while `ip` is reachable. On our own range that is always; otherwise through a temporary
// address of our own on the board's range, routed to that one address.
async function withReach(net, ip, fn, { run = sh } = {}) {
  if (sameNet(ip, net.ip, net.bits)) return fn();
  const base = Math.floor(ipToInt(ip) / 256) * 256;
  let own = null;
  for (const last of [250, 249, 248, 247, 246]) {
    const c = intToIp(base + last);
    if (c !== ip && !(await whoHas(net, c, { run, seconds: 1 })).length) { own = c; break; }
  }
  if (!own) throw fail(409, `No free address to reach ${ip} from`);
  const addr = [`${own}/32`, 'dev', net.iface], route = [`${ip}/32`, 'dev', net.iface];
  await run('ip', ['addr', 'add', ...addr, 'valid_lft', String(TEMP_LIFE_S), 'preferred_lft', '0']);
  try {
    await run('ip', ['route', 'add', ...route, 'src', own]);
    return await fn();
  } finally {
    await run('ip', ['route', 'del', ...route]).catch(() => {});
    await run('ip', ['addr', 'del', ...addr]).catch(e => console.error(`[Setup] ${own} not removed, it expires within ${TEMP_LIFE_S} s: ${e.message}`));
  }
}

// Every address in our range that answers: [{ ip, mac }]. A stray packet to each address makes the
// kernel look it up; reading its neighbour table then costs nothing.
async function neighbours(net, { run = sh } = {}) {
  const bits = Math.max(net.bits, MIN_BITS), size = 2 ** (32 - bits), base = Math.floor(ipToInt(net.ip) / size) * size;
  const s = dgram.createSocket('udp4');
  s.on('error', () => {});
  try {
    for (let round = 0; round < 2; round++) {
      for (let i = 1; i < size - 1; i++) {
        s.send(Buffer.alloc(0), 9, intToIp(base + i), () => {});
        if (i % 64 === 0) await sleep(20);
      }
      await sleep(1200);
    }
  } finally { s.close(); }
  return JSON.parse(await run('ip', ['-j', '-4', 'neigh', 'show', 'dev', net.iface]) || '[]')
    .filter(n => n.lladdr && !(n.state || []).some(x => x === 'FAILED' || x === 'INCOMPLETE'))
    .map(n => ({ ip: n.dst, mac: n.lladdr.toLowerCase() }));
}

async function find(net, opts = {}) {
  const [near, factory] = await Promise.all([(opts.neighbours || neighbours)(net, opts), whoHas(net, FACTORY_IP, { ...opts, seconds: 3 })]);
  const zk = near.filter(n => ZK_MAC.test(n.mac) && n.ip !== FACTORY_IP);
  // The neighbour table can hold a board that has just been unplugged: ask again.
  const live = (await Promise.all(zk.map(async n => ({ ip: n.ip, macs: await whoHas(net, n.ip, opts) })))).filter(n => n.macs.length);
  const boards = live.map(n => ({ ip: n.ip, mac: n.macs[0], shared: n.macs.length > 1, factory: false }));
  if (factory.length) boards.unshift({ ip: FACTORY_IP, mac: factory[0], shared: factory.length > 1, factory: true });
  return { boards, others: near.length - zk.length };
}

// Connect to the board at `ip`, run fn(board), disconnect.
async function withBoard(ip, password, fn, { create = c => new C3Controller(c) } = {}) {
  const tries = password ? [password] : [...new Set([process.env.ZK_PASSWORD || '', ''])];
  let last;
  for (const pw of tries) {
    const board = create({ name: `setup ${ip}`, ip, port: 4370, password: pw });
    board.on('error', () => {});     // reported through connect()
    try { await board.connect(); } catch (e) { last = e; try { board.disconnect(); } catch (_) {} continue; }
    try { return await fn(board); } finally { board.disconnect(); await sleep(400); }
  }
  throw fail(502, `The board at ${ip} did not accept a connection (${last.message}). It may have a password, or another system connected to it.`);
}

function createHelper({ net = localNet, run = sh, create, reach = withReach, scan = find, who = whoHas } = {}) {
  const needIp = ip => { if (!isPrivate(ip)) throw fail(400, 'A private network address is needed'); return ip; };
  const oneBoard = async (n, ip) => {
    const macs = await who(n, ip, { run, seconds: 3 });
    if (!macs.length) throw fail(404, `Nothing answers at ${ip}`);
    if (macs.length > 1) throw fail(409, `${macs.length} devices answer at ${ip}. Connect one new board at a time.`);
    return macs[0];
  };
  // Is { ip, mask, gateway } an address a board on this network can be given now?
  const checkNew = async (n, to) => {
    const problem = addressProblem(to);
    if (problem) throw fail(400, problem);
    if (!sameNet(to.ip, n.ip, n.bits)) throw fail(400, `${to.ip} is not on this server's network (${n.ip}, mask ${n.mask}), so AXSYS could not reach the board there`);
    if (to.ip === n.ip || to.ip === n.gateway) throw fail(409, `${to.ip} is already in use`);
    if ((await who(n, to.ip, { run, seconds: 3 })).length) throw fail(409, `${to.ip} is already in use by another device`);
  };
  const ops = {
    'GET /status': async n => ({ ok: true, network: n, factoryIp: FACTORY_IP }),
    'POST /find': async n => ({ network: n, ...(await scan(n, { run })) }),
    'POST /probe': async (n, p) => ({ macs: await who(n, needIp(p.ip), { run, seconds: 2 }) }),
    'POST /check': async (n, p) => { await checkNew(n, p); return { ok: true }; },
    'POST /identify': async (n, p) => {
      const mac = await oneBoard(n, needIp(p.ip));
      const id = await reach(n, p.ip, () => withBoard(p.ip, p.password, readIdentity, { create }), { run });
      return { ...id, mac, at: p.ip };
    },
    'POST /address': async (n, p) => {
      const to = { ip: p.to, mask: p.mask, gateway: p.gateway };
      const mac = await oneBoard(n, needIp(p.ip));
      await checkNew(n, to);
      const r = await reach(n, p.ip, () => withBoard(p.ip, p.password, b => changeAddress(b, { serial: p.serial, ...to }), { create }), { run });
      console.log(`[Setup] board ${p.serial}: address ${p.ip} -> ${p.to} stored, used after a restart`);
      return { ok: true, mac, ...r };
    },
  };
  let queue = Promise.resolve();       // one job at a time: they share the temporary address
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      const answer = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const op = ops[`${req.method} ${req.url}`];
      if (!op) return answer(404, { error: 'Not found' });
      const job = async () => {
        try { answer(200, await op(await net({ run }), body ? JSON.parse(body) : {})); }
        catch (e) { console.warn(`[Setup] ${req.url}: ${e.message}`); answer(e.status || 502, { error: e.message }); }
      };
      queue = queue.then(job);
    });
  });
}

if (require.main === module) {
  const sock = process.env.BOARD_SETUP_SOCKET || '/run/axsys-setup/helper.sock';
  try { fs.unlinkSync(sock); } catch (_) {}
  const server = createHelper();
  server.listen(sock, () => {
    fs.chmodSync(sock, 0o666);         // the API runs as another user; only its container has this volume
    console.log(`[Setup] ready on ${sock}`);
  });
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
}

module.exports = { createHelper, localNet, withReach, whoHas, find, parseArping, FACTORY_IP };
