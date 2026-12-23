'use strict';
// connect() must settle in every failure mode. On bgweb (768c360) a connect timeout destroyed the
// socket without settling the promise; the adapter's "attempt in flight" flag stayed set and the
// board was never retried (Garage Gates and Doors 1-4 offline for 15+ minutes). Real connect(),
// with the TCP connect itself stubbed so nothing touches the network.
process.env.ZK_CONNECT_DEADLINE_MS = '300';
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { C3Controller } = require('../c3');

const realTcpConnect = net.Socket.prototype.connect;
afterEach(() => { net.Socket.prototype.connect = realTcpConnect; });
const neverConnects = () => { net.Socket.prototype.connect = function () { return this; }; };
const board = () => { const c = new C3Controller({ name: 'T', ip: '192.0.2.1' }); c.on('error', () => {}); return c; };
const within = (p, ms) => Promise.race([p.then(() => 'resolved', e => e.message), new Promise(r => setTimeout(() => r('still pending'), ms))]);

test('idle timeout while connecting rejects the attempt (the bgweb hang)', async () => {
  neverConnects();
  const c = board();
  const p = c.connect();
  c.socket.emit('timeout');
  assert.match(await within(p, 100), /no reply within .* while connecting/);
  assert.equal(c.connected, false);
});

test('socket closed before the handshake rejects the attempt', async () => {
  neverConnects();
  const c = board();
  const p = c.connect();
  c.socket.destroy();
  assert.match(await within(p, 100), /closed while connecting/);
});

test('an attempt that never finishes is failed by the deadline', async () => {
  neverConnects();
  const c = board();
  const p = c.connect();
  assert.match(await within(p, 1000), /unfinished after 300 ms/);
  assert.ok(c.socket.destroyed);
});

test('a replaced socket is retired: its late close / data / error do not touch the new session', async () => {
  neverConnects();
  const c = board();
  c.connect().catch(() => {});
  const old = c.socket;
  c.connect().catch(() => {});                    // reconnect: new socket
  const now = c.socket;
  assert.notEqual(old, now);
  let disconnects = 0, errors = 0;
  c.on('disconnected', () => disconnects++);
  c.on('error', () => errors++);
  c.connected = true;                             // pretend the new session is up
  old.emit('data', Buffer.from('aa01c8', 'hex'));
  old.emit('error', new Error('late error'));
  old.emit('close', false);
  assert.equal(c.buffer.length, 0, 'old data not fed into the new session');
  assert.equal(disconnects, 0);
  assert.equal(errors, 0);
  assert.equal(c.connected, true);
  assert.ok(!now.destroyed);
  now.destroy();
});

test('a short connect timeout is used for the attempt and named in its error', async () => {
  neverConnects();
  const c = board();
  const p = c.connect({ timeoutMs: 2000 });
  assert.equal(c.socket.timeout, 2000, 'attempt uses the short idle timeout');
  c.socket.emit('timeout');
  assert.match(await within(p, 100), /no reply within 2000 ms while connecting/);
});
