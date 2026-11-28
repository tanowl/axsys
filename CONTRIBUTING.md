# Contributing to AXSYS

Thanks for your interest. This is a small project, so issues and pull requests
are welcome — please keep changes focused and in the spirit of the existing
code.

## Ways to help

- **Bug reports** — open an issue with steps to reproduce, expected vs actual
  behaviour, and your environment (version/commit, Docker version, controller
  model and firmware). Remove names, card numbers and IP addresses from logs
  before posting them.
- **Feature requests** — describe the use case before the implementation.
- **Pull requests** — see the workflow below.
- **Security issues** — do **not** open a public issue; see
  [SECURITY.md](SECURITY.md).

## Development setup

Prerequisites: Node 22 and Docker (with Compose v2).

```bash
git clone https://github.com/tanowl/axsys.git && cd axsys
cp .env.example .env          # fill in the secrets (see INSTALL.md)
docker compose up -d --build  # full stack on http://localhost:8085
```

For active development, run the API and the frontend with hot reload instead:

```bash
# Terminal 1 — API (nodemon)
cd server && npm install && npm run dev

# Terminal 2 — frontend (Vite HMR on :5173, /api proxied to the API)
cd client && npm install && npm run dev
```

## Tests

Run these before opening a pull request:

```bash
tools/update-stack.sh test        # builds the images (incl. the web UI) and runs the API and driver tests in them
```

This is the same check the update script runs before every deploy.

With a stack running you can also exercise it end to end:

```bash
API_URL=http://localhost:8085 SMOKE_USERNAME=admin SMOKE_PASSWORD='<password>' \
  npm --prefix server run smoke
```

## Code style

- Match the surrounding code — it is plain JavaScript, no TypeScript, 2-space
  indent, single quotes, semicolons.
- Keep the **server** the source of truth: schema changes go in
  `server/schema.sql` (applied automatically at startup), and DB access uses the
  helpers in `server/db.js`.
- Add or update tests when you change behaviour. The pure-logic modules
  (`lib/*.js`) are unit-tested without a database — prefer putting testable
  logic there.
- Do not commit secrets; `.env` is gitignored. Never put credentials in code or
  in `docker-compose.yml`.
- Keep comments about *why*, not *what*.

## Commit messages

Follow standard Git style:

- Subject in the imperative mood, capitalised, no trailing punctuation, ~50
  characters where possible.
- Use the body only when it adds useful context (wrapped at 72 characters).

Example:

```
Push card validity windows to the board

Expired tokens are never rewritten, so a re-provision is needed after
this change to apply windows to existing cards.
```

## Pull request workflow

1. Fork and branch from the default branch (`git checkout -b fix/short-name`).
2. Make focused commits; avoid unrelated formatting churn.
3. Ensure the tests above pass.
4. Open the PR with a clear description of the problem and the change, and note
   any hardware/behaviour impact (especially anything touching the C3-400
   adapter, which is validated against real boards).

## Project layout

```
server/     Express API — also serves the built SPA and WebSocket; schema.sql is canonical
client/     React + Vite single-page app (compiled into the API image)
adapters/   Hardware drivers (ZKTeco C3-400; MQTT/Tasmota)
sql/        Seed data (fresh volumes only)
docker-compose.yml   the whole stack
INSTALL.md  fresh-server install guide
C3400_PROTOCOL.md    reverse-engineered ZKTeco C3-400 protocol reference
```

## Licensing of contributions

AXSYS is licensed under the PolyForm Noncommercial License 1.0.0 with an additional
permission (see [LICENSE](LICENSE) and [ADDITIONAL-PERMISSION.md](ADDITIONAL-PERMISSION.md)).
By submitting a contribution you confirm you have the right to do so, and you agree that the
copyright holder may distribute it under those terms and may also grant licences for
commercial use that include it.
