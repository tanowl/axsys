/**
 * AXSYS MQTT Door Map
 *
 * Maps AXSYS door names to Tasmota MQTT topics.
 * Door names must match exactly what's in the AXSYS database.
 *
 * To get your door IDs after deployment:
 *   curl -s http://localhost:8085/api/doors \
 *     -H "Authorization: Bearer YOUR_TOKEN"
 *
 * Fill in axsysDoorId from the above output, and set the Tasmota device name
 * (here `tasmota_example`) to your own device's MQTT topic prefix.
 */

module.exports = [
  {
    doorName:    'Example Door 1',
    axsysDoorId: 1,   // Door ID from AXSYS database
    send: { topic: 'cmnd/tasmota_example/POWER1', message: 'ON' },
    recv: { topic: 'stat/tasmota_example/POWER1', message: 'ON' },
    off:  { topic: 'cmnd/tasmota_example/POWER1', message: 'OFF' },
    pulse: true,
  },
  {
    doorName:    'Example Door 2',
    axsysDoorId: 2,
    send: { topic: 'cmnd/tasmota_example/POWER2', message: 'ON' },
    recv: { topic: 'stat/tasmota_example/POWER2', message: 'ON' },
    off:  { topic: 'cmnd/tasmota_example/POWER2', message: 'OFF' },
    pulse: true,
  },
  {
    doorName:    'Example Door 3',
    axsysDoorId: 3,
    send: { topic: 'cmnd/tasmota_example/POWER3', message: 'ON' },
    recv: { topic: 'stat/tasmota_example/POWER3', message: 'ON' },
    off:  { topic: 'cmnd/tasmota_example/POWER3', message: 'OFF' },
    pulse: true,
  },
  {
    doorName:    'Example Door 4',
    axsysDoorId: 4,
    send: { topic: 'cmnd/tasmota_example/POWER4', message: 'ON' },
    recv: { topic: 'stat/tasmota_example/POWER4', message: 'ON' },
    off:  { topic: 'cmnd/tasmota_example/POWER4', message: 'OFF' },
    pulse: true,
  },
];
