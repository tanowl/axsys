#!/usr/bin/env bash
# AXSYS - full checkpoint backup (source + MariaDB)
# Run from the app directory (or anywhere; it cd's to its own directory).
# Produces a single timestamped tarball in <app>/backups by default; override
# with AXSYS_BACKUP_DIR.
set -euo pipefail
cd "$(dirname "$0")"

TIMESTAMP=$(date +%Y%m%d-%H%M%S)
BACKUP_DIR="${AXSYS_BACKUP_DIR:-$(pwd)/backups}"
WORK_DIR="/tmp/axsys-backup-$TIMESTAMP"
OUT_FILE="$BACKUP_DIR/axsys-checkpoint-$TIMESTAMP.tar.gz"
mkdir -p "$BACKUP_DIR" "$WORK_DIR"

# DB service comes from docker-compose.yml; credentials/name are read from the
# running DB container (avoids parsing .env, whose CONTROLLERS line isn't valid
# shell). Requires the `db` container to be up — the dump does anyway.
DB_SERVICE="db"
DB_NAME="$(docker compose exec -T "$DB_SERVICE" printenv MYSQL_DATABASE 2>/dev/null | tr -d '\r')"
DB_USER="$(docker compose exec -T "$DB_SERVICE" printenv MYSQL_USER 2>/dev/null | tr -d '\r')"
DB_PASS="$(docker compose exec -T "$DB_SERVICE" printenv MYSQL_PASSWORD 2>/dev/null | tr -d '\r')"
DB_NAME="${DB_NAME:-axsys}"
DB_USER="${DB_USER:-axsys}"

echo "==> Backing up git history..."
# Read-only: bundles the commits as they are. It never commits, because a checkpoint commit
# on a server that updates with `git pull` would stop the next pull from fast-forwarding.
# Uncommitted local edits are captured separately as a patch.
if [ -d .git ]; then
  git bundle create "$WORK_DIR/repo.bundle" --all
  git diff HEAD > "$WORK_DIR/uncommitted.patch" 2>/dev/null || true
else
  echo "    No git repo found - skipping (the code is on GitHub; .env and the DB are below)."
fi

echo "==> Dumping MariaDB ($DB_NAME - application data)..."
# MariaDB 11 images ship `mariadb-dump`; `mysqldump` is a symlink on 10.x. Use
# whichever the container provides.
if docker compose exec -T "$DB_SERVICE" sh -c 'command -v mariadb-dump' >/dev/null 2>&1; then
  DUMP="mariadb-dump"
else
  DUMP="mysqldump"
fi
docker compose exec -T "$DB_SERVICE" \
  "$DUMP" -u"$DB_USER" -p"$DB_PASS" \
  --single-transaction --routines --triggers \
  "$DB_NAME" > "$WORK_DIR/axsys.sql"

echo "==> Copying .env and docker-compose.yml..."
cp .env "$WORK_DIR/env.backup"
cp docker-compose.yml "$WORK_DIR/docker-compose.yml"

echo "==> Packaging into single archive..."
tar -czf "$OUT_FILE" -C "$WORK_DIR" .
rm -rf "$WORK_DIR"

echo ""
echo "Checkpoint complete: $OUT_FILE"
echo "  $(du -h "$OUT_FILE" | cut -f1)"
echo "  (restore instructions: see INSTALL.md)"
