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
mkdir -p backups/pre-restore
docker compose exec -T db sh -c 'mariadb-dump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases axsys' | gzip > "backups/pre-restore/before-restore-$(date +%Y%m%d-%H%M%S).sql.gz" || echo "   (could not take safety copy, continuing)"
echo "==> Stopping api and adapter"
docker compose stop api zkteco-adapter
echo "==> Loading $F"
gunzip -c "$F" | docker compose exec -T db sh -c 'mariadb -uroot -p"$MYSQL_ROOT_PASSWORD"'
echo "==> Starting api and adapter"
docker compose up -d api zkteco-adapter
echo "Restore complete. Check the app, then System > System > Database Backup."
