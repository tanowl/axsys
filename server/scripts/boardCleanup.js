'use strict';
// Clean leftovers off one board: inert records and orphan door rules (see lib/boardCleanup.js).
//   node scripts/boardCleanup.js report "Board 1"               read-only; writes cleanup-<board>.json
//   node scripts/boardCleanup.js apply  "Board 1"    [--limit N] deletes what the file lists (after a fresh re-check)
// Safety: complete read required; a pin AXSYS wants or a working card uses is never touched; batches of 10, each pin
// is read back after the delete; stops after 3 failures in a row; the adapter must have ADAPTER_READ_ONLY=false.
const fs = require('fs');
const { query } = require('../db');
const { desiredBoardUsers } = require('../lib/boardProvision');
const { classify } = require('../lib/boardCleanup');
const { callAdapter, ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, zkCall } = require('../adapterClient');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const protect = new Set((process.env.SYNC_PROTECT_PINS || '').split(',').map(s => s.trim()).filter(Boolean));

async function fresh(dev) {
  const r = await callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, `/users?controllerSn=${encodeURIComponent(dev.name)}`, null, 'GET', 90000);
  if (r.status !== 200 || r.body.complete === false) throw new Error('the board read failed or was incomplete; nothing changed');
  const desired = await desiredBoardUsers(dev.id);
  if (!desired.length) throw new Error('AXSYS holds no cards for this board; nothing changed');
  const wanted = new Set(desired.map(d => String(d.pin)));
  return { board: r.body, cls: classify(r.body.users || [], r.body.rules || [], wanted, protect), users: (r.body.users || []).length, rules: (r.body.rules || []).length };
}

(async () => {
  const [mode, name, ...rest] = process.argv.slice(2);
  if (!['report', 'apply'].includes(mode) || !name) { console.log('usage: boardCleanup.js report|apply "<board name>" [--limit N]'); process.exit(2); }
  const dev = (await query('SELECT id, name, ip FROM devices WHERE name = ?', [name]))[0];
  if (!dev) throw new Error(`no board called ${name}`);
  const file = `/tmp/cleanup-${dev.id}.json`;
  const f = await fresh(dev);
  const all = [...f.cls.inert, ...f.cls.orphan];
  console.log(`${dev.name}: ${f.users} records, ${f.rules} door rules on the board`);
  console.log(`  inert records: ${f.cls.inert.length}   orphan pins: ${f.cls.orphan.length} (${f.cls.orphan.reduce((n, o) => n + o.rules, 0)} rules)`);
  if (mode === 'report') {
    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), board: dev.name, ...f.cls }, null, 1));
    console.log(`  list saved to ${file} (inside the container). First few:`, all.slice(0, 5).map(x => x.pin).join(', '));
    process.exit(0);
  }
  const li = rest.indexOf('--limit');
  const limit = li >= 0 ? Number(rest[li + 1]) : all.length;
  const todo = all.slice(0, limit);
  let fails = 0, done = 0;
  for (let i = 0; i < todo.length; i += 10) {
    for (const x of todo.slice(i, i + 10)) {
      try {
        let ok = false;
        for (let t = 0; t < 3 && !ok; t++) { const r = await zkCall('/user/delete', { controllerSn: dev.name, controllerIp: dev.ip, pin: Number(x.pin) }); if (r.status === 423) throw new Error('adapter is read-only (ADAPTER_READ_ONLY)'); ok = r.status === 200; if (!ok) await sleep(2000); }
        if (!ok) throw new Error('delete not accepted');
        done++; fails = 0;
      } catch (e) { fails++; console.log(`  FAILED ${x.kind} ${x.pin}: ${e.message}`); if (/read-only/.test(e.message) || fails >= 3) { console.log('stopping'); process.exit(1); } }
    }
    console.log(`  ${done}/${todo.length} removed`);
  }
  const after = await fresh(dev);
  console.log(`after: ${after.users} records, ${after.rules} rules; inert left ${after.cls.inert.length}, orphan pins left ${after.cls.orphan.length}`);
  process.exit(0);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
