#!/usr/bin/env bash
# AXSYS restore: put the database back from a backup file.
#   ./tools/restore.sh backups/daily/axsys-20261121-023000.sql.gz
# Stops api + adapter, loads the dump, starts them again. Boards are NOT touched.
set -euo pipefail
cd "$(dirname "$0")/.."
F="${1:?usage: tools/restore.sh <backup .sql.gz>}"
[ -f "$F" ] || { echo "No such file: $F"; exit 1; }
gunzip -t "$F" || { echo "Backup file is corrupt"; exit 1; }
echo "This REPLACES the current AXSYS database with: $F"
read -r -p "Type RESTORE to continue: " A; [ "$A" = RESTORE ] || { echo "Cancelled"; exit 1; }
echo "==> Safety copy of the current database first"
# The copy holds personal data (names, card numbers): folder and files are owner-only.
mkdir -p backups/pre-restore && chmod 700 backups/pre-restore
SAFE="backups/pre-restore/before-restore-$(date +%Y%m%d-%H%M%S).sql.gz"
( umask 077
  docker compose exec -T db sh -c 'mariadb-dump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases axsys' | gzip > "$SAFE" ) \
  && echo "   saved $SAFE" || { echo "   (could not take safety copy, continuing)"; SAFE=""; }
chmod 600 backups/pre-restore/*.sql.gz 2>/dev/null || true
echo "==> Stopping api and adapter"
docker compose stop api zkteco-adapter
echo "==> Loading $F"
# Load into the app database: nightly dumps select it themselves, pre-deploy dumps
# (tools/update-stack.sh) do not, so name it here.
LOAD_OK=1
gunzip -c "$F" | docker compose exec -T db sh -c 'mariadb -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' || LOAD_OK=0
echo "==> Starting api and adapter"
docker compose up -d api zkteco-adapter
if [ "$LOAD_OK" = 1 ]; then
  echo "Restore complete. Check the app, then System > System > Database Backup."
else
  echo "RESTORE FAILED while loading $F - the database may be incomplete."
  [ -n "$SAFE" ] && echo "To go back to how it was:  tools/restore.sh $SAFE"
  exit 1
fi
