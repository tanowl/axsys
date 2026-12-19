'use strict';
/**
 * HTTP client for the hardware adapters.
 *
 * The AXSYS API reaches the adapters over the compose network; each adapter
 * exposes a small REST surface:
 *
 *   zkteco (C3-400):  POST /unlock, POST /user, POST /user/delete,
 *                     POST /timezone, POST /clear, GET /devices, GET /health
 *   mqtt (Tasmota):   POST /unlock, GET /states, GET /health
 *
 * All calls return { status, body } where body is the parsed JSON (or the raw
 * text if the adapter answered with non-JSON).
 *
 * Do not call this from routes or libs: go through the board driver
 * (lib/drivers: forDevice(dev).unlock(...), .writeCard(...), ...), which is the
 * one place that knows each adapter's paths, parameters and timeouts.
 */

const http = require('http');

const ZK_ADAPTER_HOST   = process.env.ZK_ADAPTER_HOST   || '127.0.0.1';
const ZK_ADAPTER_PORT   = parseInt(process.env.ZK_ADAPTER_PORT   || '3002');
const MQTT_ADAPTER_HOST = process.env.MQTT_ADAPTER_HOST || '127.0.0.1';
const MQTT_ADAPTER_PORT = parseInt(process.env.MQTT_ADAPTER_PORT || '3003');

function callAdapter(host, port, path, body = null, method = 'POST', timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      hostname: host,
      port,
      path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch { resolve({ status: res.statusCode, body: buf }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Adapter timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

// Convenience wrappers bound to the configured adapter hosts.
const zkCall   = (path, body, method = 'POST', timeoutMs) => callAdapter(ZK_ADAPTER_HOST, ZK_ADAPTER_PORT, path, body, method, timeoutMs);
const mqttCall = (path, body, method = 'POST') => callAdapter(MQTT_ADAPTER_HOST, MQTT_ADAPTER_PORT, path, body, method);

module.exports = {
  callAdapter,
  zkCall,
  mqttCall,
  ZK_ADAPTER_HOST,
  ZK_ADAPTER_PORT,
  MQTT_ADAPTER_HOST,
  MQTT_ADAPTER_PORT,
};
