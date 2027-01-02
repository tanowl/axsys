# AXSYS — Technical reference

Settings, internals, the HTTP APIs and how to develop and test AXSYS. For installing see
[INSTALL.md](../INSTALL.md); for updates see [UPDATING.md](../UPDATING.md).

## Contents

1. [Stack and containers](#1-stack-and-containers)
2. [Settings (`.env`)](#2-settings-env)
3. [Database](#3-database)
4. [Accounts and credentials](#4-accounts-and-credentials)
5. [Controller driver (ZKTeco C3)](#5-controller-driver-zkteco-c3)
6. [Event history from the boards](#6-event-history-from-the-boards)
7. [REST API](#7-rest-api)
8. [MQTT (Tasmota) adapter](#8-mqtt-tasmota-adapter)
9. [Development and tests](#9-development-and-tests)
10. [Repository layout](#10-repository-layout)

---

## 1. Stack and containers

- **Web UI:** React + Vite, compiled into the API image and served by it.
- **API:** Node.js 22 + Express. Serves the UI, `/api` and a WebSocket on one port.
- **Database:** MariaDB 11.8 in one Docker volume (`dbdata`).
- **Controller driver:** a separate container that talks the ZKTeco C3 protocol.

| Container | Role | Port |
|---|---|---|
| `axsys-api` | Web UI, REST API and WebSocket | `127.0.0.1:8085` on the host |
| `axsys-db` | MariaDB | `127.0.0.1:3307` on the host (for DB tools only) |
| `axsys-zkteco` | ZKTeco C3 driver | internal only (`3002` on the compose network) |
| `axsys-board-setup` | Optional helper for System → Board setup ([BOARD-SETUP.md](BOARD-SETUP.md)) | none |
| `axsys-backup` | Nightly database dump (from `docker-compose.backup.yml`) | none |

Base images are pinned by digest and dependencies are installed with `npm ci`, so every
machine builds exactly the same images from the same commit. `tools/update-stack.sh refresh`
moves the pins forward (see [UPDATING.md](../UPDATING.md)).

The UI is built with a `/axsys` base path; Express serves it at both `/` and `/axsys`. To use a
different prefix set `PATH_PREFIX` for the API **and** change `base` in `client/vite.config.js`,
then rebuild.

## 2. Settings (`.env`)

Copy `.env.example` to `.env`. `.env` is gitignored: it stays on each machine and is never
committed or copied between machines.

### Required

| Variable | Notes |
|---|---|
| `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD` | Database passwords. They create the users only when the `dbdata` volume is first created; changing them later does not change an existing database |
| `JWT_SECRET` | Signs login tokens. Compose refuses to start without it |
| `ADAPTER_PASSWORD` | Password of the hidden `adapter` account the controller driver logs in with. Kept in sync at API start-up |
| `CONTROLLERS` | `Name:IP:Port:Serial`, comma-separated. Boards to connect at start-up. Name and IP should match the board in Devices; the serial (on the board sticker) is needed for card-swipe polling |

### Controllers

| Variable | Default | Notes |
|---|---|---|
| `ZK_PASSWORD` | empty | Site-wide controller comm password, sent in the board handshake. Empty for factory-default boards. A per-device Board Password (Devices → edit) overrides it |
| `DEVICE_PASSWORD_KEY` | derived from `JWT_SECRET` | Encrypts stored board passwords (AES-256-GCM). **Changing it makes stored board passwords unreadable**: re-enter them afterwards. Must be the same on machines that share a database copy |
| `ADAPTER_BOARDS` | unset | Unset: the driver runs the boards in `CONTROLLERS` **and every ZKTeco device in Devices**, so boards added in the UI connect within a minute. `env-only`: run only `CONTROLLERS` and ignore Devices. **Set `env-only` on any test machine that holds a copy of the production database**, so it can never contact the production boards. Any other value is treated as `env-only` |
| `ADAPTER_READ_ONLY` | `false` | `true`: AXSYS never writes to the boards (cards, door options, schedules). Door open, monitoring and history still work. Writes are refused with HTTP 423 |
| `PROTECT_BOARD_TIMEZONES` | empty | Comma list of board timezone ids AXSYS must never overwrite (e.g. timezones programmed by other software) |
| `POLL_INTERVAL_MS` | `5000` | Live poll interval for newer (variant B) boards |
| `ZK_OPEN_WAIT_MS` | `20000` | How long a door open waits for its board to (re)connect, counted from when AXSYS received the request. Never sent later: the reply is 503 / `FAIL: board reconnecting`. Keep it below `ZK_UNLOCK_CALL_TIMEOUT_MS` and the phone app's wait ([UNLOCKR.md](UNLOCKR.md)) |
| `ZK_UNLOCK_CALL_TIMEOUT_MS` | `23000` | (server) How long the API waits for the driver to answer a door open |
| `ZK_FAST_RETRY_WINDOW_MS` | `30000` | After a session that was up drops, retry quickly for this long |
| `ZK_FAST_RETRY_MS` | `1000` | Inside that window, connect attempts start at most this far apart |
| `ZK_CLOCK_SET` | `1` | Set board clocks to the site's local time (`SITE_TZ`): daily, and on connect when one is out. `0` = off. Not while `ADAPTER_READ_ONLY` |
| `ZK_CLOCK_SET_AT` | `03:30` | Daily clock set, site time. Boards one at a time; offline or busy boards retried every 5 min for an hour. Manual: `POST /clock` on the adapter (`?controllerIp=…` for one board) |
| `ZK_CLOCK_MAX_DRIFT_S` | `30` | On connect, set a board's clock only if it is further out than this |
| `ZK_FAST_CONNECT_TIMEOUT_MS` | `2000` | Inside that window, a variant B board's connect attempt gives up after this long instead of 10 s (`0` = off). A board mid-reset accepts TCP but stays silent |
| `ZK_POLL_MISS_LIMIT` | `3` | Polls in a row with no reply before a connected board is treated as down and reconnected (`0` = never) |
| `ZK_RECYCLE_BOARDS` | empty | Planned session recycle. Leave it empty: it does not stop the hourly reset of variant B boards (see `adapters/zkteco/sessionRecycle.js`) |

### Event history

| Variable | Default | Notes |
|---|---|---|
| `HISTORY_SYNC` | `true` | Import each board's stored event log |
| `HISTORY_BACKFILL_DAYS` | `30` | Days of stored log imported on first run |
| `HISTORY_PULL_HOUR` | `2` | Hour (site time) of the nightly import |
| `HISTORY_USE_MARKER` | `true` | Read only records past each board's read marker (seconds per board). Set `false` only if other software such as ZKBio still reads history from the same boards, because they share the marker |

### Site, email and logs

| Variable | Default | Notes |
|---|---|---|
| `SITE_TZ` | `Australia/Sydney` | IANA timezone for reports, schedules and the nightly import |
| `ALERT_EMAIL` | empty | Address emailed when a board stays offline for `OFFLINE_ALERT_MINUTES` (needs SMTP) |
| `OFFLINE_ALERT_MINUTES` | `10` | |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | | Mail server for password-reset and alert emails. Empty `SMTP_HOST` disables email; reset links are then written to the API log |
| `APP_URL` | auto | Public URL used in emailed links |
| `REQUIRE_2FA` | `false` | `true` = every user must use two-step login (an authenticator-app code after the password); users without it set it up at their next sign-in. The adapter account is exempt. Recommended when AXSYS is reachable from the internet |
| `TOTP_ISSUER` | `AXSYS` | Name the authenticator app shows for this site |
| `JWT_EXPIRES_IN` | `8h` | How long a sign-in lasts, e.g. `8h`, `7d`, `56d`. A changed password, a two-step reset, deactivating or deleting the user signs them out everywhere within 30 s, however long the session |
| `SYNC_CHECK_MINUTES` | `30` | How often every board with auto sync on is compared with the database and corrected (minimum 5). Saves also trigger a sync a few seconds later |
| `CORS_ORIGINS` | | Only needed if another site calls the API from a browser |
| `ACCESS_LOG_MB`, `SYSTEM_LOG_MB`, `AUDIT_LOG_MB` | `5`, `2`, `5` | Size caps per log stream, trimmed oldest-first (see [INSTALL.md §10](../INSTALL.md#10-log-retention)) |
| `UID_PREFIX_*` | | Person-ID prefixes used by the ZKAccess personnel import |

### Backups

| Variable | Default | Notes |
|---|---|---|
| `COMPOSE_FILE` | | `docker-compose.yml:docker-compose.backup.yml` adds the nightly backup container; `:docker-compose.boardsetup.yml` adds [Board setup](BOARD-SETUP.md) |
| `BACKUP_DIR` | `./backups` | Where dumps are written |
| `BACKUP_TIME`, `BACKUP_TZ` | `02:30`, `Australia/Sydney` | |
| `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_MONTHLY` | `7`, `12` | |

## 3. Database

`server/schema.sql` is the single source of truth for the schema. It is applied by the `db`
container when the volume is first created, and again by `server/bootstrap.js` at API start-up
if any table is missing, so additive schema changes arrive with a normal update.
`sql/002_seed.sql` (an `admin` user and example data) runs only on a fresh volume.

## 4. Accounts and credentials

- A fresh database has one user, `admin` / `password`. Change it at once.
- Roles: **Admin** (everything, including users, devices and backups) and **Operator**
  (day-to-day people, cards and doors).
- The `adapter` account is a hidden system user for the controller driver, managed from
  `ADAPTER_PASSWORD`.
- Users can reset a forgotten password by email from the login screen (one-hour link).
- System-user passwords are bcrypt hashes, reset codes are SHA-256, board comm passwords are
  AES-256-GCM encrypted. SMTP, database and JWT secrets exist only in `.env`.

## 5. Controller driver (ZKTeco C3)

The API calls the driver over the internal compose network. Card swipes flow
**board → driver → API**; door opens and card changes flow the other way.

| Method | Path | Body | Description |
|---|---|---|---|
| POST | `/unlock` | `{ controllerSn, controllerIp, doorNumber, seconds }` | Open a door relay |
| POST | `/door-mode` | `{ controllerSn, controllerIp, doorNumber, open, tz }` | Normally Open (`tz` 1), intraday (`tz` N) or secure (`open: false`) |
| GET | `/door-mode` | `?controllerSn\|controllerIp&doorNumber=N` | Read a door's keep-open time zone back (`keep_open` null if the board did not answer) |
| POST | `/user` | `{ controllerSn, controllerIp, pin, card, name?, startTime?, endTime?, doors?, timezones? }` | Add or edit a card: clears the pin's door rules, writes the user row, then one door rule per door |
| POST | `/user/delete` | `{ controllerSn, controllerIp, pin }` | Remove a card and its door rules, then verify it is gone |
| GET | `/user` | `?controllerIp=…&pin=N` | Read one user row back (read-only) |
| POST | `/timezone` | `{ controllerSn, controllerIp, timezoneId, days }` | Write a timezone (never timezone 1 or a protected id) |
| POST | `/door-options` | `{ controllerSn, controllerIp, doorNumber, options }` | Door options, merged onto a known-good baseline |
| POST | `/board-options` | `{ controllerSn, controllerIp, options }` | Board options (`AntiPassback`, `InterLock`) |
| GET | `/users` | `?controllerIp\|controllerSn` | Every card and door rule on the board (read-only; used by Board check) |
| GET | `/timezones` | `?controllerIp\|controllerSn` | Every time zone stored on the board (read-only) |
| POST | `/clear` | `{ controllerSn, controllerIp }` | Delete every card and door rule (event log kept) |
| GET | `/history` | `?controllerIp\|controllerSn[&since=YYYY-MM-DD][&summary=1]` | Read the stored event log (read-only) |
| POST | `/history/sync` | `{ controllerIp\|controllerSn, mode: 'new'\|'backfill' }` | Import stored events now |
| GET | `/params` | `?controllerIp\|controllerSn[&names=A,B][&doors=1]` | Read the board's device parameters (firmware `FirmVer`, counts, network...; read-only). Default: every name ZKBio reads when adding a board; `doors=1` adds each door's parameters |
| GET | `/devices` | | Running controllers, their connection state and firmware version |
| GET | `/health` | | Liveness and connected count |

With `ADAPTER_READ_ONLY=true` the write endpoints return **423**. A request for a board the
driver is not running returns **404**.

- `pin` is the **token id**: each card is its own board user row, so several cards per person
  work and removal is exact.
- **Schedules → board timezones:** 24/7 schedules use built-in timezone 1; others use their
  `schedules.id`. AXSYS schedule ids and board timezone ids share one number space, so list
  any timezones already on your boards in `PROTECT_BOARD_TIMEZONES`.
- **Card validity:** every card carries its issue/expiry window, so the board itself rejects
  an expired card. Expired cards are never written.
- **Door options:** verification mode (card / card + PIN / PIN), anti-passback timeout,
  first-card open and multi-card open per door; anti-passback and interlock per board.
- **Board check** (`GET /api/devices/:id/check`) compares the board with AXSYS read-only;
  **Replace board** (`POST /api/devices/:id/replace`) re-provisions a new controller from the
  database.
- Older (variant A) boards accept **one** connection at a time: stop ZKBio or any other
  client before AXSYS connects.

The wire protocol is documented in [C3400_PROTOCOL.md](../C3400_PROTOCOL.md).

## 6. Event history from the boards

Each board keeps its own event log (tens of thousands of records). The driver reads it
directly, so no vendor software is needed:

- **First run** imports the last `HISTORY_BACKFILL_DAYS` of stored events, de-duplicated.
- **Every night** at `HISTORY_PULL_HOUR` it reads only the records since each board's read
  marker: a few seconds per board.
- Imported rows are kept out of the live monitor and count towards `ACCESS_LOG_MB`.
- Event 206 ("Device Start") is the board's hourly session record, not an alarm.

## 7. REST API

All endpoints are under `/api` and take a `Bearer` token from `/api/auth/login`.

| Method | Path | Auth | Description |
|---|---|---|---|
| POST | /api/auth/login | — | Get a token |
| POST | /api/auth/forgot-password | — | Email a reset link (username or email) |
| POST | /api/auth/reset-password | — | Set a new password from a reset link |
| POST | /api/auth/logout | Bearer | Log out |
| GET | /api/health | — | Database connectivity check |
| GET/POST | /api/persons | Bearer | List / create people |
| GET/PUT/DELETE | /api/persons/:id | Bearer | Get / edit / delete a person |
| POST | /api/persons/import | Bearer | Bulk import people and cards from CSV (ZKAccess export) |
| POST/PUT/DELETE | /api/persons/:id/tokens | Bearer | Manage cards |
| POST/DELETE | /api/persons/:id/access | Bearer | Manage access rules |
| GET/POST/PUT/DELETE | /api/schedules | Bearer | Schedules |
| POST | /api/schedules/:id/sync | Admin | Push a schedule's timezone to the boards that use it |
| GET/POST/PUT/DELETE | /api/devices | Bearer | Controllers |
| GET | /api/devices/:id/check | Admin | Compare a board with AXSYS (read-only) |
| POST | /api/devices/:id/clear | Admin | Clear a board's cards (not its event log) |
| POST | /api/devices/:id/replace | Admin | Re-provision a replacement board from the database |
| GET/POST/PUT/DELETE | /api/doors | Bearer | Doors. `unlock_seconds` (1-254, null = 5) is how long a door unlocks for; a save answers `board: {ok, error}`, whether the controller took the settings |
| POST | /api/doors/:id/unlock | Bearer | Remote door open |
| POST | /api/board-setup/... | Admin | Find a board, change its address, make it a device ([BOARD-SETUP.md](BOARD-SETUP.md)) |
| GET/POST/PUT/DELETE | /api/readers | Bearer | Readers |
| GET/POST/DELETE | /api/departments | Bearer | Departments |
| GET | /api/events | Bearer | Event history (server-side search and paging) |
| GET | /api/audit | Bearer | Audit log |
| GET/POST | /api/enrol/* | Bearer | Swipe capture for enrolment readers (no UI uses it yet; unused unless `enrol_readers` has rows) |
| GET/POST | /api/backup | Admin | Backup status, run now, download |
| GET/POST/PUT/DELETE | /api/users | Admin | System users |

## 8. MQTT (Tasmota) adapter

`adapters/mqtt` drives Tasmota relays over MQTT for doors without a ZKTeco controller. It is
**not part of the default `docker-compose.yml`**; add a service for it and set
`MQTT_ADAPTER_HOST` for the API if you need it.

| Method | Path | Body | Description |
|---|---|---|---|
| POST | `/unlock` | `{ doorName }` | Pulse the door relay |
| GET | `/states` | | Current door states |
| GET | `/health` | | Broker and door count |

## 9. Development and tests

**Run the test suites** the same way the update script does, inside the built images
(Node 22 rejects the `npm test` form on the host):

```bash
tools/update-stack.sh test        # builds candidate images, runs server + driver tests
```

**Work on the code** with live reload:

```bash
# Terminal 1 - API (nodemon), using the database container
cd server && npm install && npm run dev

# Terminal 2 - web UI (Vite on http://localhost:5173, /api proxied to the API)
cd client && npm install && npm run dev
```

**Smoke test** a running stack end to end:

```bash
API_URL=http://localhost:8085 SMOKE_USERNAME=admin SMOKE_PASSWORD='<password>' npm --prefix server run smoke
```

### How the code talks to controllers

Three layers, so a new controller model touches as little as possible:

| Layer | Where | What it does |
|---|---|---|
| Board types | `server/lib/boardTypes.js` | The one list of models (`C3-400`, `MQTT`, ...): family, door count and features (`cards`, `keepOpen`, `wipe`, `check`, ...). The web UI reads it from `GET /api/devices/types`; routes ask `supports(type, feature)` instead of comparing type names |
| Drivers | `server/lib/drivers/` | `forDevice(dev)` returns the driver for the model's family (`zkteco.js`, `mqtt.js`) with methods such as `unlock`, `writeCard`, `readCards`, `wipe`. The only code that builds adapter requests |
| Adapters | `adapters/<family>/` | Talk to the hardware. In the ZKTeco adapter, `controlServer.js` is the board-independent HTTP layer (board lookup, 404 / 503, read-only 423, `/devices`, `/health`) and `c3Routes.js` maps each endpoint onto the C3 protocol in `c3.js` |

- **Another model of an existing family** (e.g. a new C3 variant): add it to `boardTypes.js`
  and to the `devices.type` ENUM in `server/schema.sql` (a test checks they match).
- **A new family**: also write `server/lib/drivers/<family>.js` with the methods its features
  need, register it in `drivers/index.js`, and add an adapter: a route table for
  `controlServer.js` and the protocol code.

Route handlers can throw: `lib/asyncRouter.js` turns an error into
`{ error: message }` with `err.status` (default 500).

`tools/sdk-*.py` are Windows harnesses that drive ZKTeco's PullSDK so its traffic can be
captured with Wireshark; they were used to work out the protocol and are not needed to run
AXSYS.

## 10. Repository layout

```
axsys/
├── docker-compose.yml          the stack
├── docker-compose.backup.yml   nightly backup container
├── .env.example                settings template (copy to .env)
├── server/                     Express API; schema.sql is canonical; lib/boardTypes.js, lib/drivers/
├── client/                     React web UI (built into the API image)
├── adapters/zkteco/            ZKTeco C3 adapter (c3.js protocol, c3Routes.js, controlServer.js)
├── adapters/mqtt/              optional Tasmota/MQTT driver
├── sql/002_seed.sql            seed data (fresh volumes only)
├── tools/update-stack.sh       test / deploy / rollback updates
├── tools/restore.sh            restore a database backup
├── tools/backup-loop.sh        the backup container's script
├── backup.sh                   optional whole-install checkpoint archive
└── docs/                       this reference
```

## Recovering a locked-out account

- **One user lost their phone or password:** an admin opens System → Users and
  uses *Reset two-step* (they set the authenticator up again at next sign-in)
  and/or sets a new password. Either signs that user out everywhere.
- **No admin can sign in** (lost phone, no backup codes): on the server run
  `docker exec axsys-api node scripts/recover-login.js <username>`; add
  `--password` to also set a new random password, which it prints once.
  The action is written to the audit log.
