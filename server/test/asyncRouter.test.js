'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const express = require('express');
const { asyncRouter } = require('../lib/asyncRouter');

let server, base;
before(async () => {
  const router = asyncRouter();
  router.get('/ok', async (req, res) => res.json({ ok: true }));
  router.get('/throws', async () => { throw new Error('boom'); });
  router.get('/sync-throws', () => { throw new Error('sync boom'); });
  router.post('/bad', async () => { const e = new Error('name required'); e.status = 400; throw e; });
  router.get('/mw', (req, _res, next) => { req.seen = 1; next(); }, async (req, res) => res.json({ seen: req.seen }));
  router.get('/late', async (req, res) => { res.json({ first: true }); throw new Error('after'); });
  const app = express();
  app.use('/', router);
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(r => server.close(r)));

const get = async (p, method = 'GET') => { const r = await fetch(base + p, { method }); return { status: r.status, body: await r.json() }; };

test('a normal handler answers as usual', async () => {
  assert.deepEqual(await get('/ok'), { status: 200, body: { ok: true } });
});

test('a thrown error becomes 500 { error: message }', async () => {
  assert.deepEqual(await get('/throws'), { status: 500, body: { error: 'boom' } });
  assert.deepEqual(await get('/sync-throws'), { status: 500, body: { error: 'sync boom' } });
});

test('err.status is used when set', async () => {
  assert.deepEqual(await get('/bad', 'POST'), { status: 400, body: { error: 'name required' } });
});

test('middleware chains still work', async () => {
  assert.deepEqual(await get('/mw'), { status: 200, body: { seen: 1 } });
});

test('an error after the response is sent does not break it', async () => {
  assert.deepEqual(await get('/late'), { status: 200, body: { first: true } });
});
