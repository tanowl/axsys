'use strict';
// The board driver for a device: the one way the server talks to controller hardware.
//
//   const board = forDevice(dev);          // dev: a devices row with name, ip, type
//   if (!board) ...                        // no driver for this model (lib/boardTypes)
//   const r = await board.unlock({ doorNumber: 1, seconds: 5 });
//
// Which methods a driver has follows the model's features in lib/boardTypes; check
// supports(dev.type, feature) before calling one that not every family has.
// Adding a controller family = a driver file here plus its entry in DRIVERS.

const { familyOf } = require('../boardTypes');
const { zktecoDriver, zktecoBoards } = require('./zkteco');
const { mqttDriver, mqttStates } = require('./mqtt');
const result = require('./result');

const DRIVERS = {
  zkteco: zktecoDriver,
  mqtt:   mqttDriver,
};

function forDevice(device) {
  if (!device) return null;
  const make = DRIVERS[familyOf(device.type)];
  return make ? make(device) : null;
}

// A doors row joined with its device as `device_name`, `device_ip`, `device_type`.
function forDoor(door) {
  if (!door || !door.device_type) return null;
  return forDevice({ id: door.device_id, name: door.device_name, ip: door.device_ip, type: door.device_type });
}

module.exports = { forDevice, forDoor, mqttStates, zktecoBoards, DRIVERS, ...result };
