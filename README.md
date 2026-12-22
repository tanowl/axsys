# AXSYS — Access Control for ZKTeco C3 Controllers

AXSYS is a free, self-hosted web application for running door access control on
**ZKTeco C3-400** controllers (C3-100 / C3-200 should also work). It replaces ZKAccess 3.5 / ZKBio Access
for day-to-day use: manage residents and staff, their cards and the doors they can open,
watch swipes live, open doors remotely, and keep the full event history, all from a browser.

It was built for a residential owners corporation (several buildings, gates and shared
facilities) and suits any small or medium site that wants to own its access system instead
of renting one.

> **Getting started:** [INSTALL.md](INSTALL.md) · **Keeping it updated:** [UPDATING.md](UPDATING.md) ·
> **Technical reference:** [docs/REFERENCE.md](docs/REFERENCE.md)

> **Writing your own ZKTeco integration?** [C3400_PROTOCOL.md](C3400_PROTOCOL.md) documents the
> C3 controllers' network protocol, worked out from packet captures of ZKAccess / ZKBio against
> real boards: the handshake for both firmware variants, the session token, card and
> access-rule writes, door control and the event log. ZKTeco doesn't publish most of it.

## Features

- **People and cards:** cardholders, multiple cards per person, departments, issue and
  expiry dates (enforced by the board itself), and registering an unknown card to a person
  straight from the access log.
- **Access rules:** access groups, doors and time schedules, pushed to the controllers
  automatically when you save.
- **Live monitor:** card swipes, door alarms and board online/offline status as they happen.
- **Remote door open** from the browser, or from a phone app or home automation over
  MQTT, e.g. [Unlockr](https://github.com/jeremyvisser/unlockr). The controller's own relay
  opens the door, so no extra relay boards are needed. See [docs/UNLOCKR.md](docs/UNLOCKR.md).
- **Full history:** each board's stored event log is imported nightly, so no event is lost
  while the server is down. Searchable across the whole history, with CSV export.
- **Board check:** compare what is really stored on a controller with what AXSYS expects,
  and re-provision a replaced board from the database in one step.
- **Migrating from ZKAccess / ZKBio:** import people and cards from a personnel CSV export;
  the boards' own event history is read straight from the controllers.
- **Admin:** user accounts with Admin / Operator roles, audit log of every change,
  password reset by email, alert email when a board goes offline, nightly database
  backups you can download from the UI.
- **Runs anywhere Docker does:** about 180 MB of RAM, a 2 GB server is plenty.

## Screenshots

All taken from the built-in demo, with made-up people and cards.

| | |
|---|---|
| ![Access history](docs/screenshots/01-logs.png) **Access history:** every swipe, denial and remote open, filterable, with one-click registration of unknown cards | ![Personnel](docs/screenshots/02-personnel.png) **Personnel:** people, departments, cards and per-person door rules |
| ![Access groups](docs/screenshots/03-access-groups.png) **Access groups:** which doors, and when, for each group | ![Devices and doors](docs/screenshots/05-devices.png) **Devices & doors:** board status, door hours and remote open |

## Try it with demo data

After `docker compose build`, `tools/demo/up.sh` starts a separate throwaway AXSYS on http://localhost:8095 (`admin` /
`password`), filled with invented people, cards, groups and a few days of events. It doesn't
touch your real installation or any board. `tools/demo/down.sh` removes it again.
`tools/screenshots/take.sh` then photographs every screen into `docs/screenshots/` with a
headless browser, without any clicking.

## What you need

| | |
|---|---|
| **Controllers** | ZKTeco C3-400, both the older and newer firmware variants (tested). C3-100 / C3-200 use the same protocol and should work, but are untested. Boards must be reachable over the network on TCP port 4370 |
| **Server** | Any Linux machine with Docker (a small VM, a mini PC, a NAS that runs Docker) on the same network as the controllers |
| **Skills** | Comfortable following command-line instructions. No programming needed |

## Quick start

```bash
git clone https://github.com/tanowl/axsys.git
cd axsys
cp .env.example .env          # then set the passwords and your controllers - see INSTALL.md
docker compose up -d --build
```

Open **http://localhost:8085** and log in as `admin` / `password`, then **change that password
straight away**. The full walkthrough, including putting it on your network, is in
[INSTALL.md](INSTALL.md).

## How it fits together

```
 Browser ──► axsys-api (web UI + REST API + WebSocket) ──► axsys-db (MariaDB)
                 ▲  │
                 │  ▼
             axsys-zkteco (controller driver) ◄──► ZKTeco C3 boards (TCP 4370)
             axsys-backup (nightly database dump)
```

Everything runs in Docker containers. Settings and secrets live in one `.env` file; the
database and backups stay on your server.

## Documentation

| Document | What's in it |
|---|---|
| [INSTALL.md](INSTALL.md) | Installing on a new server, step by step |
| [UPDATING.md](UPDATING.md) | Applying updates and security patches safely, with a test machine |
| [docs/REFERENCE.md](docs/REFERENCE.md) | Every setting, the API, the controller driver, development and tests |
| [C3400_PROTOCOL.md](C3400_PROTOCOL.md) | The reverse-engineered ZKTeco C3 network protocol |
| [docs/UNLOCKR.md](docs/UNLOCKR.md) | Opening doors over MQTT from a phone app (Unlockr) or home automation |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Reporting problems and contributing changes |
| [SECURITY.md](SECURITY.md) | Reporting security issues privately |

## Licence

AXSYS is **source-available**: free to use, but nobody may sell it. It is licensed under the
[PolyForm Noncommercial License 1.0.0](LICENSE) with an
[additional permission](ADDITIONAL-PERMISSION.md).

- **Free to use:** personal use; charities, schools and government bodies; and owners
  corporations, bodies corporate, strata schemes and residents' associations on their own
  premises. You may change it and share it on the same terms.
- **Paid help is fine:** an installer, IT contractor or building manager may charge for
  installing, hosting, maintaining or managing AXSYS for one of those users, as a one-off
  fee or an ongoing service, as long as the software itself is passed on free.
- **Needs permission:** charging for the software itself, rebranding it, selling or bundling
  it as a product, or other commercial use. Ask through the project's GitHub page.

AXSYS is not affiliated with or endorsed by ZKTeco. ZKTeco, ZKAccess and ZKBio are trademarks
of their respective owners.
