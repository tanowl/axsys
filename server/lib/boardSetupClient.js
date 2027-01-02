'use strict';
// Talks to the board setup helper (adapters/zkteco/boardSetup.js) over the Unix socket the two
// containers share. The helper is optional (docker-compose.boardsetup.yml): without it every call
// rejects with err.unavailable set.
const http = require('http');

const SOCKET = process.env.BOARD_SETUP_SOCKET || '/run/axsys-setup/helper.sock';

function helper(method, path, body = null, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, method, path, headers: { 'Content-Type': 'application/json' } }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(buf); } catch (_) { data = { error: 'The board setup helper gave no usable answer' }; }
        if (res.statusCode === 200) return resolve(data);
        reject(Object.assign(new Error(data.error || 'Board setup failed'), { status: res.statusCode }));
      });
    });
    req.on('error', e => {
      const off = ['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(e.code);
      reject(Object.assign(new Error(off ? 'The board setup helper is not running on this server' : e.message), { status: 503, unavailable: off }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('The board setup helper took too long to answer')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

module.exports = { helper };
