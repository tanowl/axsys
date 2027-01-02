'use strict';
// New addresses for boards listed in CONTROLLERS, set from the Board setup page.
//
// Only needed with ADAPTER_BOARDS=env-only, where the AXSYS devices table is ignored on purpose (it
// may be a copy of production's). An entry moves a board that is already in CONTROLLERS, matched by
// serial number; it can never add one. It lapses when that board's address in CONTROLLERS is edited.
const fs = require('fs');
const path = require('path');

// { [serial]: { ip, was } }, `was` = the CONTROLLERS address it replaces.
function load(file) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
}

function applyAddresses(configs, book) {
  return configs.map(c => {
    const e = c.serial && Object.hasOwn(book, c.serial) ? book[c.serial] : null;
    return e && e.ip && e.was === c.ip ? { ...c, ip: e.ip } : c;
  });
}

// Record board `serial` at `ip`. Returns false if CONTROLLERS (`configs`) has no such board.
function setAddress(file, configs, serial, ip) {
  const c = configs.find(x => x.serial && x.serial === serial);
  if (!c) return false;
  const book = load(file);
  if (c.ip === ip) delete book[serial]; else book[serial] = { ip, was: c.ip };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(book));
  fs.renameSync(`${file}.tmp`, file);
  return true;
}

module.exports = { load, applyAddresses, setAddress };
