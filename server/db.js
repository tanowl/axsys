'use strict';
const mariadb = require('mariadb');
require('dotenv').config();

// Fix BigInt serialisation — MariaDB returns insertId as BigInt
// JSON.stringify can't handle BigInt, so convert to Number globally
if (!BigInt.prototype.toJSON) {
  BigInt.prototype.toJSON = function() { return Number(this); };
}

const pool = mariadb.createPool({
  host:            process.env.DB_HOST || 'db',
  port:            parseInt(process.env.DB_PORT || '3306'),
  database:        process.env.DB_NAME     || 'axsys',
  user:            process.env.DB_USER     || 'axsys',
  password:        process.env.DB_PASSWORD || '',
  connectionLimit: 5,
});

pool.on('error', err => {
  console.error('[DB] Pool error:', err.message);
});

async function testConnection(retries = 5, delayMs = 2000) {
  for (let i = 1; i <= retries; i++) {
    try {
      const conn = await pool.getConnection();
      await conn.query('SELECT 1');
      conn.release();
      console.log('[DB] Connected to MariaDB successfully');
      return true;
    } catch (err) {
      console.error(`[DB] Attempt ${i}/${retries} failed: ${err.message}`);
      if (i < retries) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  console.error('[DB] Could not connect. Check DB_PASSWORD in .env and that MariaDB is running.');
  return false;
}

async function query(sql, params = []) {
  let conn;
  try {
    conn = await pool.getConnection();
    return await conn.query(sql, params);
  } finally {
    if (conn) conn.release();
  }
}

async function execute(sql, params = []) {
  let conn;
  try {
    conn = await pool.getConnection();
    return await conn.query(sql, params);
  } finally {
    if (conn) conn.release();
  }
}

async function transaction(fn) {
  let conn;
  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    if (conn) await conn.rollback();
    throw err;
  } finally {
    if (conn) conn.release();
  }
}

module.exports = { query, execute, transaction, pool, testConnection };
