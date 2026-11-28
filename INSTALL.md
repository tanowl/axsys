# AXSYS — Installation guide

How to install AXSYS on a new server, from nothing to opening doors. AXSYS is a
self-contained set of Docker containers, so the server needs only Docker and network access
to your controllers.

> New to AXSYS? [README.md](README.md) explains what it does. Every setting is described in
> [docs/REFERENCE.md](docs/REFERENCE.md).

## Contents

1. [Requirements](#1-requirements)
2. [Get the code](#2-get-the-code)
3. [Create `.env`](#3-create-env)
4. [Choose how people reach it](#4-choose-how-people-reach-it)
5. [First run](#5-first-run)
6. [Secure the admin account](#6-secure-the-admin-account)
7. [Connect your controllers](#7-connect-your-controllers)
8. [Backups and restore](#8-backups-and-restore)
9. [Updating](#9-updating)
10. [Log retention](#10-log-retention)
11. [Troubleshooting](#11-troubleshooting)
12. [Security notes](#12-security-notes)

---

## 1. Requirements

| | |
|---|---|
| **Server** | Linux with Docker Engine 24+ and Docker Compose v2 (`docker compose version`). A VM, mini PC or NAS is fine |
| **CPU / RAM** | 1 CPU and 2 GB RAM is comfortable. The stack idles at about 180 MB |
| **Disk** | About 2 GB for images plus the database (tens of MB, a few hundred MB with years of history). 10 GB free is ample |
| **Network** | Internet access while building (Docker Hub and npm). The server must reach each controller on **TCP port 4370** |
| **Controllers** | ZKTeco C3-400 (tested); C3-100 / C3-200 should work |

Building the images needs about 1 GB of RAM for a minute. On a very small server, add swap.

Install Docker on Debian / Ubuntu with Docker's own instructions
(<https://docs.docker.com/engine/install/>), then let your user run it without `sudo`:

```bash
sudo usermod -aG docker $USER     # log out and back in afterwards
```

---

## 2. Get the code

```bash
git clone https://github.com/tanowl/axsys.git
cd axsys
```

Keep this folder: updates are applied in it with `git pull` (see [UPDATING.md](UPDATING.md)).
The code contains no secrets or site data. Your settings go in `.env`, and the database and
backups stay on the server.

---

## 3. Create `.env`

```bash
cp .env.example .env
```

Generate strong random values for the secrets:

```bash
openssl rand -hex 24   # run once each for MYSQL_ROOT_PASSWORD, MYSQL_PASSWORD, ADAPTER_PASSWORD
openssl rand -hex 48   # JWT_SECRET
openssl rand -hex 32   # DEVICE_PASSWORD_KEY
```

Then edit `.env` (e.g. `nano .env`). The settings you must set:

| Variable | What to put |
|---|---|
| `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD` | Two different random values |
| `JWT_SECRET` | A long random value |
| `ADAPTER_PASSWORD` | A random value |
| `DEVICE_PASSWORD_KEY` | A random value. **Keep a copy somewhere safe**: without it, stored board passwords cannot be read after a rebuild |
| `CONTROLLERS` | Your boards as `Name:IP:Port:Serial`, comma-separated, e.g. `Front Gate:192.168.0.101:4370:DGD0000000000000001,Pool:192.168.0.102:4370:DGD0000000000000002`. The serial is on the board's sticker |
| `ZK_PASSWORD` | The boards' comm password, or empty if they are on the factory default |
| `SITE_TZ` | Your timezone, e.g. `Australia/Sydney`, `Europe/London` |

Everything else can stay as it is for now. Optional: email settings (`SMTP_*`) for password
resets and offline alerts, and `ALERT_EMAIL`.

`.env` holds your passwords: **never commit it or share it**. It is excluded from git.

---

## 4. Choose how people reach it

AXSYS serves the web UI, the API and live updates on one port. By default it listens only on
the server itself (`127.0.0.1:8085`), which is the safest starting point.

### A. Only from the server (default)

Nothing to change. From another computer, use an SSH tunnel:

```bash
ssh -L 8085:127.0.0.1:8085 user@your-server
# then open http://localhost:8085
```

### B. From your local network

In `docker-compose.yml`, under the `api` service, change

```yaml
      - "127.0.0.1:8085:3005"
```

to

```yaml
      - "8085:3005"
```

and open `http://<server-ip>:8085`. Only do this on a network you trust: traffic is not
encrypted. Note that `git pull` will report a conflict if `docker-compose.yml` changes
upstream; keep a note of this edit, or use option C.

### C. With a domain name and HTTPS (recommended for remote access)

Keep AXSYS on `127.0.0.1:8085` and put a web server in front of it that handles HTTPS.
Forward everything to `http://127.0.0.1:8085`, pass the `Host` header and allow WebSocket
upgrades.

**Caddy** (gets a certificate automatically):

```
axsys.example.com {
    reverse_proxy 127.0.0.1:8085
}
```

**nginx:**

```nginx
location / {
    proxy_pass http://127.0.0.1:8085;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

**Apache** (`a2enmod proxy proxy_http proxy_wstunnel`):

```apache
ProxyPreserveHost On
ProxyPass        /axsys/ws  ws://127.0.0.1:8085/axsys/ws
ProxyPassReverse /axsys/ws  ws://127.0.0.1:8085/axsys/ws
ProxyPass        /          http://127.0.0.1:8085/
ProxyPassReverse /          http://127.0.0.1:8085/
```

AXSYS works at the root of a domain (`https://axsys.example.com/`) or under `/axsys`
(`https://example.com/axsys`, forwarding `/axsys` unchanged).

Do not expose AXSYS to the internet without HTTPS. A VPN to the site is safer still.

---

## 5. First run

```bash
docker compose up -d --build
```

The first build takes a few minutes. Then check it:

```bash
docker compose ps                        # api and db "healthy", zkteco and backup "Up"
curl -s localhost:8085/api/health        # {"status":"ok","db":"connected",...}
```

The database is created and filled with starter data automatically the first time.

---

## 6. Secure the admin account

Open AXSYS and log in as **`admin`** with password **`password`**. **Change it straight away**
(System → User Management), then create a named account for each person who will use the
system: **Admin** for people who manage users, controllers and backups, **Operator** for
day-to-day card and door work.

The starter data also includes example doors and an "Example Board" in Devices & Doors. Delete or
rename them once your own controllers are set up.

---

## 7. Connect your controllers

1. Under **System → Devices & Doors**, add each controller with the **same name, IP and serial** as in
   `CONTROLLERS`.
2. If a board has its own comm password, enter it in the device's Board Password field
   (stored encrypted). Otherwise `ZK_PASSWORD` from `.env` is used.
3. Watch the driver connect:
   ```bash
   docker compose logs -f zkteco-adapter
   ```
   Doors show online in the UI once their board is connected.
4. Boards you add, re-address or remove under Devices & Doors are picked up within about a minute.
   After editing `CONTROLLERS` in `.env`, run `docker compose up -d zkteco-adapter`.

**Boards already programmed by ZKAccess / ZKBio:**

- Close ZKAccess / ZKBio first. Older boards accept only one connection, and the two programs
  share the board's history read marker.
- For a cautious first look, set `ADAPTER_READ_ONLY=true` in `.env`: AXSYS then reads and
  monitors but never writes to the boards. Remove it once you have tested adding and removing
  one card.
- List timezones already on the boards in `PROTECT_BOARD_TIMEZONES` so they are never
  overwritten.
- Import your people and cards from a ZKAccess personnel export (on the Personnel page).

---

## 8. Backups and restore

### Nightly database backups

The backup container is on by default (`COMPOSE_FILE` in `.env`). Each night at 02:30 it dumps
the database into `backups/daily` (last 7 kept) and keeps the first dump of each month in
`backups/monthly` (12 kept). Each dump is checked before it replaces anything, and a missed
night is caught up when the container starts. **System → System → Database Backup** shows the last result,
lists the files, lets an admin download them and has a **Backup now** button.

Times and counts are set with `BACKUP_TIME`, `BACKUP_TZ`, `BACKUP_KEEP_DAILY` and
`BACKUP_KEEP_MONTHLY`. If you point `BACKUP_DIR` somewhere else, create that folder yourself
first so your user owns it.

**Copy backups off the server regularly**, together with your `.env`. The dumps contain
people's names and card numbers: store them privately.

### Restore

```bash
tools/restore.sh backups/daily/axsys-YYYYMMDD-HHMMSS.sql.gz
```

It asks you to type `RESTORE`, saves a safety copy of the current database in
`backups/pre-restore`, stops the API and driver, loads the dump and starts them again. The
controllers are not changed.

### Rebuilding a server from scratch

1. Install Docker and clone AXSYS (§1, §2).
2. Put back your saved `.env` (the same `DEVICE_PASSWORD_KEY` keeps stored board passwords
   readable).
3. `docker compose up -d --build`, then `tools/restore.sh <your latest dump>`.

---

## 9. Updating

Use the update script, which tests first, backs up the database and rolls back automatically
if the new version does not start:

```bash
git pull
tools/update-stack.sh deploy
```

[UPDATING.md](UPDATING.md) explains the full process, including how to try updates on a test
machine first. After an update, hard-refresh the browser (Ctrl+Shift+R).

---

## 10. Log retention

Three log streams are capped by size and trimmed oldest-first at start-up and every 6 hours:

| Stream | What it holds | Setting | Default |
|---|---|---|---|
| Access | card swipes, grants / denials, alarms | `ACCESS_LOG_MB` | 5 |
| System | controller online / offline | `SYSTEM_LOG_MB` | 2 |
| Audit | administrative changes | `AUDIT_LOG_MB` | 5 |

5 MB of access log holds roughly 10,000 events. To keep two years of history set
`HISTORY_BACKFILL_DAYS=730` and raise `ACCESS_LOG_MB` (about 150 MB for 300,000 events).
Each stream is capped separately, so busy access traffic never pushes out audit records.

---

## 11. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Set JWT_SECRET in .env` | `.env` is missing or has no `JWT_SECRET` |
| API stays "unhealthy" | `docker compose logs api`. "Access denied" for the database usually means the `dbdata` volume was created earlier with other passwords: the passwords in `.env` only apply to a new volume |
| Doors show offline | The server cannot reach the board on TCP 4370: check the IP, cabling, firewall and `docker compose logs zkteco-adapter` |
| An older board keeps refusing the connection | It allows one connection at a time. Close ZKAccess / ZKBio and any other tool connected to it |
| "Controller not connected" when opening a door | Network problem between the server and that board |
| Port 8085 already in use | Change the host port in the `api` service's `ports:` |
| `tools/restore.sh` or `update-stack.sh` says permission denied in `backups/` | The folder was created by Docker as root. Run `sudo chown $USER backups` |
| UI looks out of date after an update | Hard-refresh the browser (Ctrl+Shift+R) |

---

## 12. Security notes

- Secrets live only in `.env`. Nothing sensitive is built into the images or the code.
- The app and database listen on the server only (loopback) unless you change it (§4).
- Passwords are stored as bcrypt hashes; board passwords are AES-256-GCM encrypted.
- Logins are rate-limited, live updates require a login, and the API runs as a non-root user.
- Keep the server and AXSYS updated ([UPDATING.md](UPDATING.md)) and use HTTPS for any access
  from outside the site.
