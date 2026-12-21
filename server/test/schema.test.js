'use strict';
const { test, after } = require('node:test');
const assert   = require('node:assert');
const { parseSchemaStatements } = require('../bootstrap');

// bootstrap.js requires ./db, which creates a MariaDB pool whose handles keep
// the event loop alive — close it when the tests finish so `npm test` exits.
after(async () => { try { await require('../db').pool.end(); } catch (_) {} });

test('strips full-line comments', () => {
  const sql = `-- a comment\nCREATE TABLE t (id INT);\n-- another\nSELECT 1;`;
  const stmts = parseSchemaStatements(sql);
  assert.ok(!stmts.some(s => s.includes('comment')), 'no comment text in statements');
  assert.equal(stmts.length, 2);
});

test('splits on semicolons into trimmed, non-empty statements', () => {
  const sql = `CREATE TABLE a (id INT);  \n\n; CREATE TABLE b (id INT);`;
  const stmts = parseSchemaStatements(sql);
  assert.deepEqual(stmts, ['CREATE TABLE a (id INT)', 'CREATE TABLE b (id INT)']);
});

test('strips inline comments and ignores a semicolon inside them', () => {
  const sql = `CREATE TABLE t (col INT, -- fmt; has a semicolon\nother INT);`;
  const stmts = parseSchemaStatements(sql);
  assert.equal(stmts.length, 1, 'inline semicolon must not split the statement');
  assert.ok(!stmts[0].includes('fmt'), 'inline comment text removed');
  assert.ok(stmts[0].includes('other INT'), 'body after the comment preserved');
});

test('parses the real schema file without error', () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  const stmts = parseSchemaStatements(sql);
  assert.ok(stmts.length >= 20, `expected >= 20 statements, got ${stmts.length}`);
  // First statement creates the database, group tables exist and come before tokens
  assert.match(stmts[0], /CREATE DATABASE/i);
  const tokensIdx = stmts.findIndex(s => s.includes('CREATE TABLE IF NOT EXISTS tokens'));
  const groupsIdx = stmts.findIndex(s => s.includes('CREATE TABLE IF NOT EXISTS access_groups'));
  assert.ok(tokensIdx >= 0, 'tokens table present');
  assert.ok(groupsIdx >= 0, 'access_groups table present');
  assert.ok(groupsIdx < tokensIdx, 'access_groups is created before tokens (FK order)');
  const tokensStmt = stmts[tokensIdx];
  assert.match(tokensStmt, /pin\s+INT UNSIGNED/, 'tokens carries a per-card pin');
  assert.match(tokensStmt, /uq_tokens_pin/, 'tokens pin has a unique index');
});

test('schema.sql has no string literal containing a semicolon (the loader splits on ;)', () => {
  const fs = require('fs');
  const sql = fs.readFileSync(require('path').join(__dirname, '..', 'schema.sql'), 'utf8');
  for (const stmt of parseSchemaStatements(sql)) {
    assert.ok(/^(CREATE|INSERT|ALTER|SET|DROP|USE)\b/i.test(stmt), `statement starts oddly (split inside a string?): ${stmt.slice(0, 60)}`);
    assert.equal((stmt.match(/'/g) || []).length % 2, 0, `unbalanced quote in: ${stmt.slice(0, 60)}`);
  }
});
