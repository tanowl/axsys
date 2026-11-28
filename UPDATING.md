# AXSYS — Updating and patching

How to apply AXSYS updates and security patches with as little risk as possible.

## How updates work

AXSYS is installed as a **git clone** of the project. An update is two steps:

1. `git pull` downloads the new version of the code. It never touches your `.env`, your
   database or your backups. Those are not part of the code, and git leaves them alone.
2. `tools/update-stack.sh deploy` builds the new version and swaps it in safely:
   - builds new container images **beside** the running ones and runs every automated test in
     them, so nothing changes if a test fails;
   - saves a database dump to `backups/pre-deploy-<time>.sql.gz`;
   - starts the new version and checks that it is healthy;
   - **rolls back automatically** to the previous version if it is not healthy within three
     minutes.

Base images are pinned to exact versions and dependencies are locked, so the same commit always
builds the same thing, on every machine.

## Updating a single installation

```bash
cd ~/axsys            # wherever you cloned AXSYS
git pull
tools/update-stack.sh deploy
```

Then open AXSYS, hard-refresh the browser (Ctrl+Shift+R), check that you can log in, the doors
show online and a card swipe appears in the monitor.

If something is wrong afterwards:

```bash
tools/update-stack.sh rollback      # puts the previous images back
```

The database dump from before the update is in `backups/`; restore it with
`tools/restore.sh` only if the update changed data you need back.

## Recommended: try updates on a test machine first

If AXSYS controls real doors, try each update on a second machine before production. The test
machine runs the same code with a copy of the production database, connected to a spare
controller (a "test board") or to none at all.

```
   test machine                 GitHub                 production
   git pull ──► deploy ──► check     (code)     git pull ──► deploy
```

Production then builds exactly the commit you tested.

### Setting up a test machine

1. Install AXSYS as in [INSTALL.md](INSTALL.md), with its **own** `.env`. Never copy `.env`
   between the machines.
2. In the test machine's `.env`:
   ```dotenv
   CONTROLLERS=Test Board:<test board IP>:4370:<serial>   # only the spare board, or leave empty
   ADAPTER_BOARDS=env-only     # never connect to the production boards in the copied database
   SMTP_HOST=                  # no email: residents are never mailed from the test copy
   ALERT_EMAIL=
   ```
   Use the **same `ZK_PASSWORD` and `DEVICE_PASSWORD_KEY` as production**, so the copied board
   passwords can be read.
3. Copy a recent production backup across (from production's `backups/daily/`) and load it:
   ```bash
   tools/restore.sh axsys-YYYYMMDD-HHMMSS.sql.gz
   ```
4. Check the driver log says `Boards: CONTROLLERS only` and lists only the test board:
   ```bash
   docker compose logs zkteco-adapter | grep -E 'Boards:|Controllers:'
   ```

**Why `ADAPTER_BOARDS=env-only` matters:** the copied database lists the production
controllers, and by default the driver connects to every controller in that list. A second
AXSYS on a production board would push card changes to it and advance its history marker, so
production would silently miss events. With `env-only` the test machine connects only to the
boards in its own `CONTROLLERS`.

Treat the test machine as holding personal data: it has the residents' names and card numbers.

### The patch cycle

On the **test machine**:

```bash
git pull
tools/update-stack.sh deploy
```

Check the app against the copied data (and the test board, if you have one). Refresh the
database copy from production now and then so the tests use realistic data.

On **production**, once the test machine is happy:

```bash
git pull
tools/update-stack.sh deploy
```

## Security patches for the base software

AXSYS depends on Node.js, MariaDB and npm packages that receive security fixes. To pick them
up, on the test machine:

```bash
tools/update-stack.sh refresh   # pin the newest Node 22 / MariaDB 11.8 images, apply npm security fixes
tools/update-stack.sh deploy    # test and switch over
git add -A && git commit -m "Refresh base images and npm security fixes"
git push
```

then update production as above. `refresh` needs `npm` and `python3` on the host; the other
commands need only Docker. `refresh` stays within the same major versions (Node 22,
MariaDB 11.8), so it does not bring in breaking upgrades unattended.

`tools/update-stack.sh status` shows the pinned versions, what is running, the npm audit
counts and the last update log lines.

## Commands at a glance

| Command | What it does |
|---|---|
| `tools/update-stack.sh status` | Show versions, running containers, npm audit and the last log lines |
| `tools/update-stack.sh test` | Build the current code and run all tests, without touching what is running |
| `tools/update-stack.sh deploy` | Test, back up the database, switch over, roll back automatically on failure |
| `tools/update-stack.sh rollback` | Put back the images from before the last deploy |
| `tools/update-stack.sh refresh` | Move base images and npm packages to their latest security fixes (then deploy and commit) |
| `tools/restore.sh <dump>` | Replace the database with a backup (asks for confirmation, takes a safety copy first) |

The update log is `backups/update-stack.log`; test output is in `backups/last-test-*.txt`.

## If `git pull` complains

- **"Your local changes would be overwritten"**: a tracked file was edited on this machine,
  often `docker-compose.yml` for the port (INSTALL §4B). See the edit with `git diff`. Save it,
  run `git stash`, `git pull`, then `git stash pop` to re-apply it, or redo the edit by hand.
- **"Not possible to fast-forward"**: commits were made on this machine. Ask for help before
  forcing anything. Production machines should only ever pull, never commit.

Only `.env`, `backups/`, an optional `site/` folder and the database belong to the machine. Keep everything else exactly as
it comes from git, and updates stay a two-command job.
