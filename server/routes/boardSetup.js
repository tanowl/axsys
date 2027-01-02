'use strict';
// System → Board setup: find a C3 board on the network, give it an address, and make it one of the
// AXSYS devices. Admin only. The network work is done by the board setup helper, or by the zkteco
// adapter for a board it is already connected to (an A board takes one connection at a time).
//
// The steps are separate calls, and each one checks the board's serial number again, because the
// board is restarted by hand in between:
//   find → identify → address → (restart) → back → assign → Replace board
const router = require('../lib/asyncRouter').asyncRouter();
const { query, execute } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');
const { zktecoDriver, zktecoBoards } = require('../lib/drivers/zkteco');
const { errorOf } = require('../lib/drivers');
const { boardType, isZk } = require('../lib/boardTypes');
const client = require('../lib/boardSetupClient');

router.use(requireAuth, requireAdmin);

const fail = (status, message) => Object.assign(new Error(message), { status });
const handle = fn => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) {
    if (!e.status) console.error('[BoardSetup]', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Board setup failed' });
  }
};

// The adapter's board at this address: { connected } or null.
async function adapterBoard(ip) {
  const r = await zktecoBoards().catch(() => null);
  return (r && r.status === 200 && Array.isArray(r.body) && r.body.find(b => b.ip === ip)) || null;
}
const atAddress = ip => zktecoDriver({ name: ip, ip });

// Who the board at `ip` is, asked through whichever of the two can reach it.
async function identify(ip, password) {
  if ((await adapterBoard(ip))?.connected) {
    const r = await atAddress(ip).readIdentity();
    if (r.status !== 200) throw fail(502, errorOf(r, `The board at ${ip} did not answer`));
    const { macs } = await client.helper('POST', '/probe', { ip });
    return { ...r.body, mac: macs[0] || null, at: ip, connected: true };
  }
  return { ...(await client.helper('POST', '/identify', { ip, password })), connected: false };
}

router.get('/status', handle(async () => {
  try { return { available: true, ...(await client.helper('GET', '/status', null, 10000)) }; }
  catch (e) { if (e.unavailable) return { available: false }; throw e; }
}));

router.post('/find', handle(async () => {
  const r = await client.helper('POST', '/find');
  const [devices, adapter] = await Promise.all([query('SELECT id, name, ip, type FROM devices'), zktecoBoards().catch(() => null)]);
  const live = new Set(((adapter && adapter.status === 200 && adapter.body) || []).filter(b => b.connected).map(b => b.ip));
  return { ...r, boards: r.boards.map(b => {
    const d = devices.find(x => x.ip === b.ip && isZk(x.type));
    return { ...b, device: d ? { id: d.id, name: d.name } : null, connected: live.has(b.ip) };
  }) };
}));

router.post('/identify', handle(async req => {
  const id = await identify(String(req.body.ip || ''), req.body.password || undefined);
  const d = (await query('SELECT id, name, ip FROM devices WHERE serial_number = ?', [id.serial]))[0];
  return { ...id, device: d || null };
}));

// Store a new address on the board. It keeps using the old one until it is restarted.
router.post('/address', handle(async req => {
  const { ip, serial, to, mask, gateway, password } = req.body;
  if (!ip || !serial || !to) throw fail(400, 'ip, serial and the new address are needed');
  let mac;
  if ((await adapterBoard(ip))?.connected) {
    await client.helper('POST', '/check', { ip: to, mask, gateway });
    mac = (await client.helper('POST', '/probe', { ip })).macs[0] || null;
    const r = await atAddress(ip).changeAddress({ serial, ip: to, mask, gateway });
    if (r.status !== 200) throw fail(502, errorOf(r, 'The board did not take the new address'));
  } else {
    mac = (await client.helper('POST', '/address', { ip, serial, to, mask, gateway, password })).mac;
  }
  await audit(req, 'Changed board address', `${serial}: ${ip} → ${to}`);
  return { ok: true, mac };
}));

// Has the restarted board come up at its new address?
router.post('/back', handle(async req => {
  const { macs } = await client.helper('POST', '/probe', { ip: String(req.body.ip || '') });
  return { back: !!req.body.mac && macs.includes(String(req.body.mac).toLowerCase()) };
}));

// Make the board at `ip` an AXSYS device: an existing one (deviceId) or a new one (name).
router.post('/assign', handle(async req => {
  const { ip, serial, deviceId, password } = req.body;
  const name = String(req.body.name || '').trim();
  if (!ip || !serial || (!deviceId && !name)) throw fail(400, 'Choose the AXSYS device, or give the new one a name');
  // A board that has only just answered on the network may not take connections yet.
  let id;
  for (let attempt = 1; ; attempt++) {
    try { id = await identify(ip, password || undefined); break; }
    catch (e) { if (attempt >= 3 || e.unavailable || e.status === 400 || e.status === 409) throw e; await new Promise(r => setTimeout(r, 3000)); }
  }
  if (id.serial !== serial) throw fail(409, `The board at ${ip} is ${id.serial}, not ${serial}. Nothing was changed.`);

  const devices = await query('SELECT id, name, ip, type, door_count, serial_number FROM devices');
  const dev = deviceId ? devices.find(d => d.id === Number(deviceId)) : null;
  if (deviceId && !dev) throw fail(404, 'Device not found');
  if (dev && !isZk(dev.type)) throw fail(400, `${dev.name} is not a ZKTeco controller`);
  const clash = devices.find(d => d !== dev && (d.ip === ip || d.serial_number === serial));
  if (clash) throw fail(409, `${clash.name} already has this ${clash.ip === ip ? 'address' : 'serial number'} in AXSYS. Choose ${clash.name}, or change it there first.`);
  if (dev && dev.ip !== ip && (await adapterBoard(dev.ip))?.connected) {
    throw fail(409, `${dev.name} is still connected to its board at ${dev.ip}. Unplug that board first if this one replaces it.`);
  }

  let newId = dev && dev.id;
  if (dev) {
    await execute("UPDATE devices SET ip=?, serial_number=?, status=IF(ip=?, status, 'offline'), updated_at=CURRENT_TIMESTAMP WHERE id=?", [ip, serial, ip, dev.id]);
  } else {
    const type = boardType(id.model) && isZk(id.model) ? String(id.model).toUpperCase() : 'C3-400';
    const r = await execute('INSERT INTO devices (name, ip, type, door_count, serial_number) VALUES (?, ?, ?, ?, ?)', [name, ip, type, id.doors || boardType(type).doors, serial]);
    newId = Number(r.insertId);
  }
  await audit(req, dev ? 'Set up board' : 'Added device', `${dev ? dev.name : name}: ${serial} at ${ip}`);
  let moved = { followed: false, reason: 'the board driver did not answer' };
  try { const r = await atAddress(ip).moved({ serial }); if (r.status === 200) moved = r.body; } catch (_) { /* reported below */ }
  return { ok: true, deviceId: newId, name: dev ? dev.name : name, ...moved,
    warning: dev && id.doors && id.doors < dev.door_count ? `This board has ${id.doors} door(s) but ${dev.name} has ${dev.door_count}.` : null };
}));

// Is AXSYS connected to it? Then show it online straight away: the driver only reports that after a
// steady minute, and reports it offline if it doesn't last.
router.post('/connected', handle(async req => {
  const ip = String(req.body.ip || '');
  const connected = !!(await adapterBoard(ip))?.connected;
  if (connected) await execute("UPDATE devices SET status='online', status_since=UTC_TIMESTAMP(), updated_at=CURRENT_TIMESTAMP WHERE ip=? AND status<>'online'", [ip]);
  return { connected };
}));

module.exports = router;
