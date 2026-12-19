'use strict';
// Driver for MQTT relays (Tasmota), reached through the mqtt adapter's REST API.
// The adapter maps doors by name (adapters/mqtt/doormap.js), not by board and port.

const defaultCall = (path, body, method) => require('../../adapterClient').mqttCall(path, body, method);

function mqttDriver(device, call = defaultCall) {
  return {
    family: 'mqtt',
    device,
    unlock: ({ doorName, seconds = 5 }) => call('/unlock', { doorName, seconds }, 'POST'),
  };
}

// Every MQTT door's state, from the adapter (not tied to one device).
const mqttStates = (call = defaultCall) => call('/states', null, 'GET');

module.exports = { mqttDriver, mqttStates };
