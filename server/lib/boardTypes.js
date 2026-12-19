'use strict';
// The one place that knows which controller models AXSYS supports and what each can do.
//
// Everything else asks this module instead of comparing type strings:
//   isZk(dev.type)                    - a ZKTeco C3 board (has a card whitelist on the board)
//   supports(dev.type, 'keepOpen')    - can this model do X?
//   typesWith('cards')                - model names for a SQL `type IN (...)`
//
// The web UI reads the same table from GET /api/devices/types, so its buttons and
// pickers follow it too. Adding a controller model is one entry here (plus a driver
// in lib/drivers if it is a new family). The keys must match the devices.type ENUM
// in schema.sql; test/boardTypes.test.js checks that.

// What a ZKTeco C3 board can do through the zkteco adapter.
const ZK_FEATURES = [
  'unlock',        // remote door open
  'keepOpen',      // Normally Open / intraday (keep-open time zone)
  'doorOptions',   // per-door verify mode, APB, first-card-open ...
  'boardOptions',  // anti-passback, interlock
  'cards',         // stores a card whitelist and door rules on the board
  'schedules',     // stores time zones on the board
  'wipe',          // clear all cards and rules from the board
  'check',         // read the board back and compare it with AXSYS
  'replace',       // re-provision a replacement board from AXSYS
  'history',       // keeps its own event log, imported nightly
  'doorPorts',     // doors and readers are wired to its ports
  'serial',        // has a serial number to record
  'password',      // has a comm password
];

const TYPES = Object.freeze({
  'C3-400': { family: 'zkteco', label: 'ZKTeco C3-400', doors: 4, features: ZK_FEATURES, supported: true },
  'C3-200': { family: 'zkteco', label: 'ZKTeco C3-200', doors: 2, features: ZK_FEATURES, supported: true },
  'C3-100': { family: 'zkteco', label: 'ZKTeco C3-100', doors: 1, features: ZK_FEATURES, supported: true },
  'MQTT':   { family: 'mqtt',   label: 'MQTT relay (Tasmota)', doors: 1, features: ['unlock'], supported: true },
  // In the schema ENUM for the future, but there is no OSDP driver yet: it cannot be
  // added, and an existing row is never treated as a board AXSYS can talk to.
  'OSDP':   { family: null,     label: 'OSDP (not supported yet)', doors: 1, features: [], supported: false },
});

const DEFAULT_TYPE = 'C3-400';
const ALL_TYPES = Object.keys(TYPES);

// Normalise a type string as stored ('c3-400 ' → 'C3-400'); unknown → null.
function normType(type) {
  const t = String(type == null ? '' : type).trim().toUpperCase();
  return TYPES[t] ? t : null;
}

function boardType(type) {
  const t = normType(type);
  return t ? TYPES[t] : null;
}

function familyOf(type) {
  const b = boardType(type);
  return b ? b.family : null;
}

function supports(type, feature) {
  const b = boardType(type);
  return !!(b && b.features.includes(feature));
}

const isZk   = type => familyOf(type) === 'zkteco';
const isMqtt = type => familyOf(type) === 'mqtt';

// Model names with a feature, for SQL: `WHERE type IN (${sqlList(list)})` with `list` as params.
function typesWith(feature) {
  return ALL_TYPES.filter(t => TYPES[t].features.includes(feature));
}
const ZK_TYPES = ALL_TYPES.filter(t => TYPES[t].family === 'zkteco');

// "?, ?, ?" for a list of params.
const placeholders = list => list.map(() => '?').join(', ');

// The table as the web UI gets it.
function publicList() {
  return ALL_TYPES.map(type => ({ type, ...TYPES[type], features: [...TYPES[type].features] }));
}

module.exports = {
  TYPES, ALL_TYPES, ZK_TYPES, DEFAULT_TYPE,
  normType, boardType, familyOf, supports, isZk, isMqtt, typesWith, placeholders, publicList,
};
