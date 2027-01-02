-- AXSYS Access Control System - Database Schema
-- MariaDB 10.6+
-- Run: mysql -u root -p < schema.sql
--
-- Canonical schema. It is applied automatically by server/bootstrap.js at API
-- startup when tables are missing, and mounted into the fresh DB volume as
-- 001_schema.sql (see docker-compose.yml). Seed data lives in sql/002_seed.sql.

CREATE DATABASE IF NOT EXISTS axsys CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE axsys;

-- ─────────────────────────────────────────────
-- System users (AXSYS operators/admins)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sys_users (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  username    VARCHAR(64) NOT NULL UNIQUE,
  password    VARCHAR(255) NOT NULL,  -- bcrypt hash
  full_name   VARCHAR(128) NOT NULL,
  email       VARCHAR(128),           -- used for password reset emails
  role        ENUM('Admin','Operator') NOT NULL DEFAULT 'Operator',
  active      TINYINT(1) NOT NULL DEFAULT 1,
  is_system   TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'machine/service account (e.g. adapter) — hidden from user management',
  totp_secret    VARCHAR(255) NULL COMMENT 'two-step login secret, encrypted (lib/passwordVault), set while setting up or on',
  totp_enabled   TINYINT(1) NOT NULL DEFAULT 0,
  totp_last_step BIGINT NULL COMMENT 'time step of the last accepted code, so a code works once',
  totp_backup    TEXT NULL COMMENT 'JSON array of SHA-256 hashes of unused backup codes',
  token_version  INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'bumped to sign the user out everywhere (password change, two-step reset)',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Departments
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS departments (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(100) NOT NULL UNIQUE,
  prefix      VARCHAR(8) NULL,            -- uid prefix for new people (e.g. EX1)
  zk_number   SMALLINT UNSIGNED NULL,     -- ZK Access department number (for ZK export/import)
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Access schedules
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schedules (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(100) NOT NULL,
  description VARCHAR(255),
  color       VARCHAR(32) DEFAULT 'indigo',
  -- Days stored as JSON: {"Mon":{"enabled":true,"start":"08:00","end":"18:00"}, ...}
  days        JSON NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Devices (C3-400 controllers, MQTT bridges)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS devices (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(128) NOT NULL,
  ip          VARCHAR(128) NOT NULL,
  type        ENUM('C3-400','C3-200','C3-100','MQTT','OSDP') NOT NULL DEFAULT 'C3-400',
  door_count  TINYINT UNSIGNED NOT NULL DEFAULT 4,
  status      ENUM('online','offline') NOT NULL DEFAULT 'offline',
  serial_number VARCHAR(50),              -- ZKTeco controller serial (seed data)
  password VARCHAR(64) NULL,              -- ZKTeco board/device comm password; NULL = site-wide default (ZK_PASSWORD)
  anti_passback TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'board-level AntiPassback',
  interlock TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'board-level InterLock (two doors cannot open together)',
  wiegand_format_id INT UNSIGNED NULL,    -- per-device Wiegand format; NULL = system default
  wiegand_params    JSON NULL,            -- per-device parameter overrides, e.g. {"duplicate_card_policy":"allow"}
  last_seen   DATETIME,
  firmware    VARCHAR(64) NULL,           -- board firmware version as the adapter last read it (e.g. "AC Ver 4.7.8.3033")
  firmware_read_at DATETIME NULL,         -- UTC, when that version was first seen
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Doors
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS doors (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(128) NOT NULL,
  device_id   INT UNSIGNED NOT NULL,
  door_number TINYINT UNSIGNED NOT NULL,
  authorize_door_id INT UNSIGNED NULL,
  keep_open  TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = door held open (Keep Open Time Zone active. Hardware mode applied via adapter)',
  keep_open_tz INT UNSIGNED NULL COMMENT 'Board KeepOpenTimeZone id (AXSYS schedule id) for intraday open windows, NULL = continuous 24/7',
  verify_mode ENUM('card','card_pin','pin') NOT NULL DEFAULT 'card' COMMENT 'Board door VerifyType: card only (captured default), card+PIN, or PIN',
  apb_timeout SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Anti-passback timeout in seconds (DoorN InTimeAPB), 0 = off',
  first_card_open TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'First card opens the door for the group (DoorNFirstCardOpenDoor)',
  multi_card_open TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Require several cards to open (DoorNMultiCardOpenDoor)',
  unlock_seconds TINYINT UNSIGNED NULL COMMENT 'How long the door unlocks for, in seconds (DoorN Drivertime, 1-254), NULL = default 5',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
);

-- ─────────────────────────────────────────────
-- Readers
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS readers (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(128) NOT NULL,
  device_id   INT UNSIGNED NOT NULL,
  door_id     INT UNSIGNED NOT NULL,
  reader_num  TINYINT UNSIGNED NOT NULL DEFAULT 1,
  ip          VARCHAR(64),
  direction   ENUM('in','out') NOT NULL DEFAULT 'in',
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
  FOREIGN KEY (door_id)   REFERENCES doors(id)   ON DELETE CASCADE
);

-- ─────────────────────────────────────────────
-- Persons (cardholders)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS persons (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  uid           VARCHAR(16) NOT NULL UNIQUE,   -- e.g. AXS1-4F2C
  pin           INT UNSIGNED,                  -- per-person ZK-style board pin (starts at 400)
  first_name    VARCHAR(64) NOT NULL,
  last_name     VARCHAR(64) NOT NULL,
  address       VARCHAR(255),
  appt          VARCHAR(64),
  phone         VARCHAR(32),
  email         VARCHAR(128),
  dept_id       INT UNSIGNED,
  active        TINYINT(1) NOT NULL DEFAULT 1,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (dept_id) REFERENCES departments(id) ON DELETE SET NULL,
  INDEX idx_uid (uid),
  INDEX idx_name (last_name, first_name),
  UNIQUE KEY uq_persons_pin (pin)
);

-- ── Access Groups ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS access_groups (
  id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name         VARCHAR(100) NOT NULL,
  description  VARCHAR(255),
  schedule_id  INT UNSIGNED,
  color        VARCHAR(20) DEFAULT 'indigo',
  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS access_group_doors (
  group_id  INT UNSIGNED NOT NULL,
  door_id   INT UNSIGNED NOT NULL,
  PRIMARY KEY (group_id, door_id),
  FOREIGN KEY (group_id) REFERENCES access_groups(id) ON DELETE CASCADE,
  FOREIGN KEY (door_id)  REFERENCES doors(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS person_groups (
  person_id INT UNSIGNED NOT NULL,
  group_id  INT UNSIGNED NOT NULL,
  PRIMARY KEY (person_id, group_id),
  FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE,
  FOREIGN KEY (group_id)  REFERENCES access_groups(id) ON DELETE CASCADE
);

-- ─────────────────────────────────────────────
-- Tokens (cards, fobs, PINs, mobile, biometric, vehicle)
-- ─────────────────────────────────────────────
-- `pin` is the ZK-style per-CARD board pin (unique per token, allocated from
-- 400 upward or carried from the ZK export). Each card gets its own board
-- identity so deleting one card never affects the person's other cards — the
-- board's user table is keyed by CardNo, and userauthorize rows key on Pin.
CREATE TABLE IF NOT EXISTS tokens (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  person_id     INT UNSIGNED NOT NULL,
  pin           INT UNSIGNED NULL,             -- per-card board pin (unique)
  group_id      INT UNSIGNED DEFAULT NULL,
  type          ENUM('card','fob','pin','mobile','biometric','vehicle') NOT NULL DEFAULT 'card',
  label         VARCHAR(128),
  number        VARCHAR(128) NOT NULL,
  facility_code VARCHAR(32),
  pin_password  VARCHAR(8) NULL,               -- keypad PIN for card+PIN / PIN credentials (board user Password field)
  status        ENUM('active','inactive','suspended','lost','expired') NOT NULL DEFAULT 'active',
  issued_date   DATE,
  expiry_date   DATE,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE CASCADE,
  FOREIGN KEY (group_id)  REFERENCES access_groups(id) ON DELETE SET NULL,
  INDEX idx_number (number),
  INDEX idx_person (person_id),
  UNIQUE KEY uq_tokens_pin (pin)
);

-- ─────────────────────────────────────────────
-- Phone credentials (BLE door reader, docs/BLE-READER.md)
-- ─────────────────────────────────────────────
-- One-time enrolment codes (only the SHA-256 is kept) and the phone enrolled for
-- each `mobile` token. `wiegand` is the card number the certificate was signed
-- for: after the card gets a new number the old phone's row no longer counts as enrolled.
-- `mobile_numbers` keeps every number a certificate was ever signed for, so none is used
-- again (lib/mobileNumbers). No foreign key: it must outlive the card and the person.
CREATE TABLE IF NOT EXISTS mobile_enrol_codes (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  token_id    INT UNSIGNED NOT NULL,
  wiegand     INT UNSIGNED NULL,          -- the card number it was made for
  code_hash   CHAR(64) NOT NULL UNIQUE,
  expires_at  DATETIME NOT NULL,
  used_at     DATETIME NULL,
  created_by  VARCHAR(64) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mobile_credentials (
  token_id    INT UNSIGNED NOT NULL PRIMARY KEY,
  public_key  VARBINARY(65) NOT NULL,
  wiegand     INT UNSIGNED NOT NULL,
  device_name VARCHAR(64) NULL,
  not_after   DATETIME NOT NULL,
  enrolled_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (token_id) REFERENCES tokens(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mobile_numbers (
  wiegand     INT UNSIGNED NOT NULL PRIMARY KEY,
  token_id    INT UNSIGNED NULL,
  issued_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Card groups (many-to-many: a card can belong to several access groups)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS card_groups (
  token_id  INT UNSIGNED NOT NULL,
  group_id  INT UNSIGNED NOT NULL,
  PRIMARY KEY (token_id, group_id),
  FOREIGN KEY (token_id) REFERENCES tokens(id)       ON DELETE CASCADE,
  FOREIGN KEY (group_id) REFERENCES access_groups(id) ON DELETE CASCADE
);

-- ─────────────────────────────────────────────
-- Access rules (person → door with schedule + level)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS access_rules (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  person_id     INT UNSIGNED,
  dept_id       INT UNSIGNED,
  door_id       INT UNSIGNED NOT NULL,
  schedule_id   INT UNSIGNED NOT NULL,
  access_level  VARCHAR(64) NOT NULL DEFAULT 'Level 1 – General',
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (person_id)   REFERENCES persons(id)     ON DELETE CASCADE,
  FOREIGN KEY (dept_id)     REFERENCES departments(id) ON DELETE CASCADE,
  FOREIGN KEY (door_id)     REFERENCES doors(id)       ON DELETE CASCADE,
  FOREIGN KEY (schedule_id) REFERENCES schedules(id)   ON DELETE RESTRICT
);

-- Access remembered by Person ID while personnel are cleared (re-applied on re-import)
CREATE TABLE IF NOT EXISTS person_access_snapshot (
  uid         VARCHAR(32) NOT NULL PRIMARY KEY,
  groups_json TEXT,
  rules_json  TEXT,
  saved_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- Event log (access events from hardware)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  event_type    VARCHAR(64) NOT NULL,         -- 'Access Granted', 'Unknown Card', etc.
  door_id       INT UNSIGNED,
  door_name     VARCHAR(128),                 -- denormalised for speed
  person_id     INT UNSIGNED,
  person_name   VARCHAR(128),                 -- denormalised
  person_uid    VARCHAR(16),
  card_number   VARCHAR(128),                 -- raw number for unknown cards
  is_alarm      TINYINT(1) NOT NULL DEFAULT 0,
  is_unknown    TINYINT(1) NOT NULL DEFAULT 0,
  device_id     INT UNSIGNED,
  ts            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  source_key    VARCHAR(96) NULL,             -- board:time:card:door:event, makes board-log imports idempotent
  imported      TINYINT(1) NOT NULL DEFAULT 0, -- 1 = came from a stored-history pull, not the live feed
  FOREIGN KEY (door_id)   REFERENCES doors(id)   ON DELETE SET NULL,
  FOREIGN KEY (person_id) REFERENCES persons(id) ON DELETE SET NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL,
  INDEX idx_ts        (ts),
  INDEX idx_type      (event_type),
  INDEX idx_person    (person_id),
  INDEX idx_door      (door_id),
  INDEX idx_unknown   (is_unknown),
  INDEX idx_alarm     (is_alarm),
  INDEX idx_card_ts   (card_number(32), ts),
  UNIQUE KEY uq_events_source_key (source_key)
);

-- ─────────────────────────────────────────────
-- Audit log (who changed what in AXSYS)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  sys_user_id   INT UNSIGNED,
  username      VARCHAR(64),
  role          VARCHAR(32),
  action        VARCHAR(255) NOT NULL,
  detail        TEXT,
  ip_address    VARCHAR(64),
  ts            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (sys_user_id) REFERENCES sys_users(id) ON DELETE SET NULL,
  INDEX idx_ts  (ts),
  INDEX idx_who (username)
);

-- ─────────────────────────────────────────────
-- Password reset codes (admin-issued, one-time use)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS password_resets (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     INT UNSIGNED NOT NULL,
  code_hash   CHAR(64) NOT NULL,          -- SHA-256 of the one-time code
  expires_at  DATETIME NOT NULL,
  used        TINYINT(1) NOT NULL DEFAULT 0,
  created_by  INT UNSIGNED,               -- admin who issued the code
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at     DATETIME,
  FOREIGN KEY (user_id)    REFERENCES sys_users(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES sys_users(id) ON DELETE SET NULL,
  INDEX idx_user (user_id, used),
  INDEX idx_code (code_hash)
);

-- ─────────────────────────────────────────────
-- Enrolment readers (designated for card capture)
-- ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS enrol_readers (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(128) NOT NULL,
  ip          VARCHAR(64) NOT NULL,
  device_id   INT UNSIGNED,
  active      TINYINT(1) NOT NULL DEFAULT 1,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE SET NULL
);

-- Temporary table for card capture during enrolment
CREATE TABLE IF NOT EXISTS enrol_queue (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  reader_id   INT UNSIGNED NOT NULL,
  card_number VARCHAR(128) NOT NULL,
  captured_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  claimed     TINYINT(1) NOT NULL DEFAULT 0,
  INDEX idx_reader  (reader_id),
  INDEX idx_claimed (claimed)
);

-- ─────────────────────────────────────────────
-- Wiegand formats (card-number validation)
-- ─────────────────────────────────────────────
-- bit_count is the total Wiegand transmission size. facility_bits is how many
-- of those bits are a facility code (0 when facility codes are not used, e.g.
-- when the whole transmission is the card number). card_bits is derived as
-- bit_count - facility_bits; the valid card range is 0 .. 2^card_bits - 1.
CREATE TABLE IF NOT EXISTS wiegand_formats (
  id               INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(64) NOT NULL UNIQUE,
  bit_count        SMALLINT UNSIGNED NOT NULL DEFAULT 26,
  facility_bits    TINYINT UNSIGNED NOT NULL DEFAULT 0,
  card_bits        TINYINT UNSIGNED NOT NULL DEFAULT 26,
  default_facility VARCHAR(32),             -- optional prefill, not enforced
  is_default       TINYINT(1) NOT NULL DEFAULT 0,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ─────────────────────────────────────────────
-- App parameters (key/value settings)
-- ─────────────────────────────────────────────
-- Parameters:
--   duplicate_card_policy  'reject' (default) | 'allow'  — what happens when a
--                          card number is already assigned to another token
--   wiegand_format_id      id of the active row in wiegand_formats
CREATE TABLE IF NOT EXISTS app_settings (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  setting_key   VARCHAR(64) NOT NULL UNIQUE,
  setting_value VARCHAR(255),
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
