'use strict';
const fs   = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const { pool } = require('./db');

// Every table the app expects after 001_schema.sql has been applied.
// Used to detect schema drift (e.g. a DB volume created from an older
// schema) so the schema can be applied automatically at startup.
const REQUIRED_TABLES = [
  'sys_users', 'departments', 'schedules', 'devices', 'doors', 'readers',
  'persons', 'tokens', 'access_rules', 'events', 'audit_log',
  'enrol_readers', 'enrol_queue', 'access_groups', 'access_group_doors',
  'person_groups', 'card_groups', 'password_resets', 'wiegand_formats', 'app_settings',
];

async function missingTables() {
  const rows = await pool.query(
    'SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE()'
  );
  const existing = new Set(rows.map(r => r.table_name));
  return REQUIRED_TABLES.filter(t => !existing.has(t));
}

// Lightweight migrations for databases that already have the base schema:
// schema.sql only creates missing tables, so column additions to existing
// tables are applied here as idempotent ALTERs. Runs on every startup.
async function applyMigrations() {
  // Board sync status (read-only comparison of each controller with AXSYS) and when a
  // controller last changed between online and offline.
  await pool.query(`CREATE TABLE IF NOT EXISTS device_sync (
    device_id INT UNSIGNED NOT NULL PRIMARY KEY,
    checked_at DATETIME NULL,
    ok TINYINT(1) NOT NULL DEFAULT 0,
    error VARCHAR(255) NULL,
    read_complete TINYINT(1) NOT NULL DEFAULT 1,
    board_cards INT NOT NULL DEFAULT 0,
    axsys_cards INT NOT NULL DEFAULT 0,
    n_missing INT NOT NULL DEFAULT 0,
    n_extra INT NOT NULL DEFAULT 0,
    n_mismatched INT NOT NULL DEFAULT 0,
    n_idle INT NOT NULL DEFAULT 0,
    details MEDIUMTEXT NULL
  )`);
  const stCols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'devices' AND column_name = 'status_since'");
  if (!stCols.length) {
    await pool.query('ALTER TABLE devices ADD COLUMN status_since DATETIME NULL');
    console.log('[DB] Migration: added devices.status_since');
  }
  // A card can override the hours of its hours-limited doors (e.g. a committee member who gets pool and tennis 24/7).
  const ovCols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tokens' AND column_name = 'schedule_override_id'");
  if (!ovCols.length) {
    await pool.query('ALTER TABLE tokens ADD COLUMN schedule_override_id INT UNSIGNED NULL');
    console.log('[DB] Migration: added tokens.schedule_override_id');
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS device_alerts (device_id INT UNSIGNED NOT NULL PRIMARY KEY, alerted_at DATETIME NOT NULL)`);
  // Stage 2 of board sync: per-board switch and a log of every change made to a board.
  const saCols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'devices' AND column_name = 'sync_apply'");
  if (!saCols.length) {
    await pool.query('ALTER TABLE devices ADD COLUMN sync_apply TINYINT(1) NOT NULL DEFAULT 0');
    console.log('[DB] Migration: added devices.sync_apply');
  }
  // Which board time window (the boards' own ids) each AXSYS schedule uses when written to a board.
  await pool.query(`CREATE TABLE IF NOT EXISTS schedule_board_tz (
    schedule_id INT UNSIGNED NOT NULL PRIMARY KEY,
    board_tz_id TINYINT UNSIGNED NOT NULL
  )`);
  // The board's own schedule number for each AXSYS schedule on each door (boards number their schedules themselves).
  await pool.query(`CREATE TABLE IF NOT EXISTS door_schedule_tz (
    door_id INT UNSIGNED NOT NULL,
    schedule_id INT UNSIGNED NOT NULL,
    board_tz_id TINYINT UNSIGNED NOT NULL,
    PRIMARY KEY (door_id, schedule_id)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sync_log (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    device_id INT UNSIGNED NOT NULL,
    run_id VARCHAR(20) NOT NULL,
    at DATETIME NOT NULL DEFAULT UTC_TIMESTAMP,
    mode VARCHAR(10) NOT NULL,
    action VARCHAR(10) NOT NULL,
    pin VARCHAR(20) NOT NULL,
    card VARCHAR(20) NULL,
    ok TINYINT(1) NOT NULL,
    detail VARCHAR(255) NULL,
    INDEX idx_sync_log_dev (device_id, at)
  )`);
  // Access remembered by Person ID while personnel are cleared. Created here
  // (idempotent) rather than via REQUIRED_TABLES so a missing table never
  // triggers a full schema re-apply on an existing database.
  await pool.query(`CREATE TABLE IF NOT EXISTS person_access_snapshot (
    uid VARCHAR(32) NOT NULL PRIMARY KEY,
    groups_json TEXT, rules_json TEXT,
    saved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  // Phone credentials for the BLE door reader (routes/mobile.js).
  await pool.query(`CREATE TABLE IF NOT EXISTS mobile_enrol_codes (
    id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    token_id    INT UNSIGNED NOT NULL,
    code_hash   CHAR(64) NOT NULL UNIQUE,
    expires_at  DATETIME NOT NULL,
    used_at     DATETIME NULL,
    created_by  VARCHAR(64) NULL,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE CASCADE
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS mobile_credentials (
    token_id    INT UNSIGNED NOT NULL PRIMARY KEY,
    public_key  VARBINARY(65) NOT NULL,
    wiegand     INT UNSIGNED NOT NULL,
    device_name VARCHAR(64) NULL,
    not_after   DATETIME NOT NULL,
    enrolled_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE CASCADE
  )`);
  await pool.query('ALTER TABLE mobile_enrol_codes ADD COLUMN IF NOT EXISTS wiegand INT UNSIGNED NULL AFTER token_id');
  await pool.query(`CREATE TABLE IF NOT EXISTS mobile_numbers (
    wiegand     INT UNSIGNED NOT NULL PRIMARY KEY,
    token_id    INT UNSIGNED NULL,
    issued_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await pool.query('INSERT IGNORE INTO mobile_numbers (wiegand, token_id, issued_at) SELECT wiegand, token_id, enrolled_at FROM mobile_credentials');
  const rows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'sys_users'`
  );
  const cols = new Set(rows.map(r => r.column_name));
  if (!cols.has('email')) {
    await pool.query('ALTER TABLE sys_users ADD COLUMN email VARCHAR(128) NULL AFTER full_name');
    console.log('[DB] Migration: added sys_users.email');
  }
  if (!cols.has('is_system')) {
    await pool.query("ALTER TABLE sys_users ADD COLUMN is_system TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'machine/service account — hidden from user management'");
    console.log('[DB] Migration: added sys_users.is_system');
  }
  // Two-step login (routes/auth.js, lib/totp.js).
  for (const [col, ddl] of [
    ['totp_secret',    "VARCHAR(255) NULL COMMENT 'two-step login secret, encrypted (lib/passwordVault)'"],
    ['totp_enabled',   'TINYINT(1) NOT NULL DEFAULT 0'],
    ['totp_last_step', 'BIGINT NULL'],
    ['totp_backup',    'TEXT NULL'],
    ['token_version',  'INT UNSIGNED NOT NULL DEFAULT 0'],
  ]) {
    if (!cols.has(col)) {
      await pool.query(`ALTER TABLE sys_users ADD COLUMN ${col} ${ddl}`);
      console.log(`[DB] Migration: added sys_users.${col}`);
    }
  }

  // events: board-log import support (source_key makes a stored-history pull
  // idempotent; imported keeps old rows out of the live monitor feed).
  const evCols = new Set((await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'events'`
  )).map(r => r.column_name));
  if (evCols.size && !evCols.has('source_key')) {
    await pool.query('ALTER TABLE events ADD COLUMN source_key VARCHAR(96) NULL');
    await pool.query('ALTER TABLE events ADD UNIQUE KEY uq_events_source_key (source_key)');
    console.log('[DB] Migration: added events.source_key');
  }
  if (evCols.size && !evCols.has('imported')) {
    await pool.query('ALTER TABLE events ADD COLUMN imported TINYINT(1) NOT NULL DEFAULT 0');
    console.log('[DB] Migration: added events.imported');
  }
  // Card numbers saved with a stray space before input was trimmed (routes/persons.js).
  // (Compare lengths: the collation ignores trailing spaces, so number <> TRIM(number) is false.)
  const padded = await pool.query("UPDATE tokens SET number = TRIM(number) WHERE CHAR_LENGTH(number) <> CHAR_LENGTH(TRIM(number))");
  if (padded.affectedRows) console.log(`[DB] Migration: trimmed ${padded.affectedRows} card number(s)`);
  if (evCols.size) {
    // card + time lookups for the duplicate-denial check (lib/duplicateDenials) (a few ms instead of seconds)
    const idx = await pool.query("SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'events' AND index_name = 'idx_card_ts' LIMIT 1");
    if (!idx.length) {
      await pool.query('ALTER TABLE events ADD INDEX idx_card_ts (card_number(32), ts)');
      console.log('[DB] Migration: added events.idx_card_ts');
    }
  }

  // devices: per-device Wiegand format + parameter overrides (fresh volumes
  // get these columns from schema.sql). NULL format = system default.
  const devRows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'devices'`
  );
  const devCols = new Set(devRows.map(r => r.column_name));
  if (!devCols.has('firmware')) {
    await pool.query("ALTER TABLE devices ADD COLUMN firmware VARCHAR(64) NULL COMMENT 'board firmware version as the adapter last read it' AFTER last_seen");
    await pool.query("ALTER TABLE devices ADD COLUMN firmware_read_at DATETIME NULL COMMENT 'UTC, when that version was first seen' AFTER firmware");
    console.log('[DB] Migration: added devices.firmware, devices.firmware_read_at');
  }
  if (!devCols.has('password')) {
    await pool.query("ALTER TABLE devices ADD COLUMN password VARCHAR(64) NULL COMMENT 'ZKTeco board/device comm password; NULL = site-wide default (ZK_PASSWORD)' AFTER serial_number");
    console.log('[DB] Migration: added devices.password');
  }
  if (!devCols.has('anti_passback')) {
    await pool.query('ALTER TABLE devices ADD COLUMN anti_passback TINYINT(1) NOT NULL DEFAULT 0 AFTER password');
    console.log('[DB] Migration: added devices.anti_passback');
  }
  if (!devCols.has('interlock')) {
    await pool.query('ALTER TABLE devices ADD COLUMN interlock TINYINT(1) NOT NULL DEFAULT 0 AFTER anti_passback');
    console.log('[DB] Migration: added devices.interlock');
  }
  // Encrypt-at-rest for board passwords: values stored before the encrypt
  // change are plaintext; re-write them as `enc:v1:` blobs once (idempotent —
  // already-encrypted rows are skipped). Rotating DEVICE_PASSWORD_KEY after
  // this point means re-entering passwords (see lib/passwordVault).
  const legacyPw = await pool.query(
    `SELECT id, password FROM devices
     WHERE password IS NOT NULL AND password <> '' AND password NOT LIKE 'enc:v1:%'`
  );
  if (legacyPw.length) {
    const { encryptSecret } = require('./lib/passwordVault');
    for (const row of legacyPw) {
      await pool.query('UPDATE devices SET password=? WHERE id=?', [encryptSecret(row.password), row.id]);
    }
    console.log(`[DB] Migration: encrypted ${legacyPw.length} device password(s)`);
  }
  if (!devCols.has('wiegand_format_id')) {
    await pool.query('ALTER TABLE devices ADD COLUMN wiegand_format_id INT UNSIGNED NULL AFTER door_count');
    console.log('[DB] Migration: added devices.wiegand_format_id');
  }
  if (!devCols.has('wiegand_params')) {
    await pool.query('ALTER TABLE devices ADD COLUMN wiegand_params JSON NULL AFTER wiegand_format_id');
    console.log('[DB] Migration: added devices.wiegand_params');
  }

  // persons: per-person ZK-style board pin, allocated from 400 upward. Used as
  // the device user-identity (Pin) for every card the person holds, mirroring
  // ZK Access (vs AXSYS's old per-token Pin which could clash on migration).
  const pRows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'persons'`
  );
  const pCols = new Set(pRows.map(r => r.column_name));
  if (!pCols.has('pin')) {
    await pool.query('ALTER TABLE persons ADD COLUMN pin INT UNSIGNED NULL AFTER uid');
    await pool.query('CREATE UNIQUE INDEX uq_persons_pin ON persons (pin)');
    console.log('[DB] Migration: added persons.pin');
  } else if (!pCols.has('pin') === false) {
    // ensure the unique index exists if the column pre-existed without it
    try {
      await pool.query('CREATE UNIQUE INDEX uq_persons_pin ON persons (pin)');
      console.log('[DB] Migration: ensured persons.pin unique index');
    } catch (_) { /* already exists */ }
  }
  // Backfill pins (400 upward) for persons that don't have one yet.
  const pinBasepersons = Number((await pool.query('SELECT GREATEST(399, COALESCE(MAX(pin), 0)) AS mx FROM persons'))[0].mx);
  await pool.query(
    `UPDATE persons pp
     JOIN (SELECT id, (@n := @n + 1) AS rn FROM persons, (SELECT @n := 0) v
           WHERE pin IS NULL ORDER BY id) x ON pp.id = x.id
     SET pp.pin = ? + x.rn
     WHERE pp.pin IS NULL`, [pinBasepersons]
  );

  // tokens: per-CARD board pin (ZK-style). Each card gets its own Pin so
  // deleting one card never affects the person's other cards — the board's
  // user table is keyed by CardNo and userauthorize rows key on Pin, exactly
  // like ZK Access. Pins are either carried from the ZK export via the
  // personnel import (the raw personnel id — 101, 908, 9998, 4981962 — which
  // is what ZK actually wrote to the boards) or allocated above the highest in
  // use (floor 400 on fresh systems).
  const tokRows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'tokens'`
  );
  const tCols = new Set(tokRows.map(r => r.column_name));
  if (!tCols.has('pin')) {
    await pool.query('ALTER TABLE tokens ADD COLUMN pin INT UNSIGNED NULL AFTER person_id');
    await pool.query('CREATE UNIQUE INDEX uq_tokens_pin ON tokens (pin)');
    console.log('[DB] Migration: added tokens.pin');
  } else if (!tCols.has('pin') === false) {
    try {
      await pool.query('CREATE UNIQUE INDEX uq_tokens_pin ON tokens (pin)');
      console.log('[DB] Migration: ensured tokens.pin unique index');
    } catch (_) { /* already exists */ }
  }
  if (!tCols.has('pin_password')) {
    await pool.query('ALTER TABLE tokens ADD COLUMN pin_password VARCHAR(8) NULL AFTER facility_code');
    console.log('[DB] Migration: added tokens.pin_password');
  }
  // Backfill per-card pins (400 upward) for tokens that don't have one yet.
  const pinBasetokens = Number((await pool.query('SELECT GREATEST(399, COALESCE(MAX(pin), 0)) AS mx FROM tokens'))[0].mx);
  await pool.query(
    `UPDATE tokens t
     JOIN (SELECT id, (@n := @n + 1) AS rn FROM tokens, (SELECT @n := 0) v
           WHERE pin IS NULL ORDER BY id) x ON t.id = x.id
     SET t.pin = ? + x.rn
     WHERE t.pin IS NULL`, [pinBasetokens]
  );

  // doors: normally-open / keep-open flag (fresh volumes get this from
  // schema.sql). Persisted so the UI can reflect a door's keep-open state;
  // the actual hardware mode is applied to the board via /door-mode.
  const doorRows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'doors'`
  );
  const doorCols = new Set(doorRows.map(r => r.column_name));
  if (!doorCols.has('keep_open')) {
    await pool.query('ALTER TABLE doors ADD COLUMN keep_open TINYINT(1) NOT NULL DEFAULT 0 AFTER authorize_door_id');
    console.log('[DB] Migration: added doors.keep_open');
  }
  if (!doorCols.has('keep_open_tz')) {
    await pool.query('ALTER TABLE doors ADD COLUMN keep_open_tz INT UNSIGNED NULL AFTER keep_open');
    console.log('[DB] Migration: added doors.keep_open_tz');
  }
  for (const [col, ddl] of [
    ['verify_mode', "ENUM('card','card_pin','pin') NOT NULL DEFAULT 'card'"],
    ['apb_timeout', 'SMALLINT UNSIGNED NOT NULL DEFAULT 0'],
    ['first_card_open', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['multi_card_open', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['unlock_seconds', 'TINYINT UNSIGNED NULL'],
  ]) {
    if (!doorCols.has(col)) {
      await pool.query(`ALTER TABLE doors ADD COLUMN ${col} ${ddl}`);
      console.log(`[DB] Migration: added doors.${col}`);
    }
  }

  // departments: uid prefix (drives new-person uid generation) + ZK department
  // number (for the ZK-format export). Fresh volumes get these from schema.sql.
  const deptRows = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'departments'`
  );
  const deptCols = new Set(deptRows.map(r => r.column_name));
  if (!deptCols.has('prefix')) {
    await pool.query('ALTER TABLE departments ADD COLUMN prefix VARCHAR(8) NULL AFTER name');
    console.log('[DB] Migration: added departments.prefix');
  }
  if (!deptCols.has('zk_number')) {
    await pool.query('ALTER TABLE departments ADD COLUMN zk_number SMALLINT UNSIGNED NULL AFTER prefix');
    console.log('[DB] Migration: added departments.zk_number');
  }

  // Seed defaults for the settings tables on existing volumes (fresh volumes
  // get these from sql/002_seed.sql). Idempotent: only runs when empty.
  const fmtCount = await pool.query('SELECT COUNT(*) AS n FROM wiegand_formats');
  if (Number(fmtCount[0].n) === 0) {
    await pool.query(
      `INSERT INTO wiegand_formats (name, bit_count, facility_bits, card_bits, is_default) VALUES
       ('26-bit Wiegand', 26, 0, 26, 1),
       ('34-bit Wiegand', 34, 0, 34, 0)`
    );
    console.log('[DB] Migration: seeded default Wiegand formats');
  }

  const paramCount = await pool.query('SELECT COUNT(*) AS n FROM app_settings');
  if (Number(paramCount[0].n) === 0) {
    await pool.query(
      `INSERT INTO app_settings (setting_key, setting_value) VALUES
       ('duplicate_card_policy', 'reject'),
       ('wiegand_format_id', '1')`
    );
    console.log('[DB] Migration: seeded default app parameters');
  }

  // Person ID prefixes, once: a department without one takes the prefix most of
  // its people already use (e.g. 1 Wride Street -> 1WR), so Add person can number
  // new people from the department. Clearing a prefix later is left alone.
  const done = await pool.query("SELECT 1 FROM app_settings WHERE setting_key = 'dept_prefixes_filled'").catch(() => null);
  if (done && !done.length) {
    const rows = await pool.query(
      `SELECT p.dept_id, SUBSTRING_INDEX(p.uid, '-', 1) AS pfx, COUNT(*) AS n
       FROM persons p JOIN departments d ON d.id = p.dept_id
       WHERE d.prefix IS NULL AND p.uid REGEXP '^[A-Z0-9]+-[0-9]+$'
       GROUP BY p.dept_id, pfx ORDER BY p.dept_id, n DESC`);
    const best = new Map();
    for (const r of rows) if (!best.has(r.dept_id)) best.set(r.dept_id, r.pfx);
    for (const [id, pfx] of best) {
      await pool.query('UPDATE departments SET prefix = ? WHERE id = ? AND prefix IS NULL', [pfx, id]);
      console.log(`[DB] Migration: department ${id} Person ID prefix set to ${pfx}`);
    }
    await pool.query("INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES ('dept_prefixes_filled', '1')");
  }

  // System account for the hardware adapters. Both adapter containers log in
  // as `adapter` (password from ADAPTER_PASSWORD) to post card-swipe events
  // and resolve devices/doors/persons, so the account must exist and its
  // password must track .env. It is flagged is_system=1 and therefore hidden
  // from User Management and protected from edits/deletes. Skipped (with a
  // warning) when ADAPTER_PASSWORD is unset so a fresh local dev DB never
  // gets a weak default-password account.
  const adapterPassword = process.env.ADAPTER_PASSWORD || '';
  if (adapterPassword) {
    const hash = await bcrypt.hash(adapterPassword, 10);
    await pool.query(
      `INSERT INTO sys_users (username, password, full_name, role, active, is_system)
       VALUES ('adapter', ?, 'Hardware Adapter', 'Admin', 1, 1)
       ON DUPLICATE KEY UPDATE
         password=?, full_name='Hardware Adapter', role='Admin',
         active=1, is_system=1, email=NULL`,
      [hash, hash]
    );
    console.log('[DB] Adapter system user ensured');
  } else {
    console.warn('[DB] ADAPTER_PASSWORD not set — the hardware adapters will not be able to log in');
  }
}

// Split raw schema SQL into individual statements: strip comments, then split
// on ';'. Full-line comments are dropped; inline trailing `-- ...` comments are
// clipped to end-of-line so a stray ';' inside a comment cannot split a
// statement. The schema contains no semicolons inside string literals and no
// '--' inside string literals, so clipping inline comments is safe. Exported
// for unit testing.
function parseSchemaStatements(sql) {
  return sql
    .split('\n')
    .map(line => line.replace(/--[^\n]*/g, ''))
    .filter(line => line.trim())
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
}

async function runSchema() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

  // Foreign key checks are disabled for the whole run because some tables
  // reference tables created later in the file.
  const statements = parseSchemaStatements(sql);

  let conn;
  try {
    conn = await pool.getConnection();
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const stmt of statements) await conn.query(stmt);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    console.log(`[DB] Schema bootstrap applied: ${statements.length} statements`);
  } catch (err) {
    try { if (conn) await conn.query('SET FOREIGN_KEY_CHECKS = 1'); } catch (_) {}
    throw err;
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Ensure the schema is fully applied. Runs at API startup; a no-op when
 * every expected table already exists. Never drops or alters existing
 * data — the schema is made of CREATE TABLE IF NOT EXISTS statements.
 */
async function bootstrap() {
  try {
    const missing = await missingTables();
    if (missing.length === 0) {
      console.log('[DB] Schema up to date');
    } else {
      console.log(`[DB] Missing tables (${missing.length}): ${missing.join(', ')}`);
      await runSchema();
    }
    await applyMigrations();
  } catch (err) {
    console.error('[DB] Schema bootstrap failed:', err.message);
  }
}

module.exports = { bootstrap, missingTables, parseSchemaStatements, applyMigrations };
