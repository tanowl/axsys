#!/bin/bash
# AXSYS scheduled database backup. Runs inside the `backup` container.
#   nightly dump at BACKUP_TIME (default 02:30, container TZ), keep BACKUP_KEEP_DAILY (7)
#   monthly copy of the first successful dump of each month, keep BACKUP_KEEP_MONTHLY (12)
#   "Backup now" in the app drops /backups/.run-now, which this loop picks up within 15 s
set -uo pipefail
DIR=/backups
TIME="${BACKUP_TIME:-02:30}"
KD="${BACKUP_KEEP_DAILY:-7}"
KM="${BACKUP_KEEP_MONTHLY:-12}"
DUMP="${DUMP_CMD:-mariadb-dump}"
mkdir -p "$DIR/daily" "$DIR/monthly"

write_status() { # ok(true|false) file bytes message
  printf '{"ok":%s,"time":"%s","file":"%s","bytes":%s,"message":"%s"}\n' \
    "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" "${3:-0}" "$4" > "$DIR/status.json.tmp" && mv "$DIR/status.json.tmp" "$DIR/status.json"
}

prune() { # dir keep
  ls -1t "$1"/axsys-*.sql.gz 2>/dev/null | tail -n +"$(( $2 + 1 ))" | xargs -r rm -f --
}

run_backup() {
  local ts f tmp ym
  ts=$(date +%Y%m%d-%H%M%S); f="$DIR/daily/axsys-$ts.sql.gz"; tmp="$f.part"
  if $DUMP -h "${DB_HOST:-db}" -u root -p"${MYSQL_ROOT_PASSWORD:-}" --single-transaction --routines --triggers \
        --databases "${DB_NAME:-axsys}" 2> "$DIR/last-error.txt" | gzip > "$tmp" \
     && gunzip -t "$tmp" 2>>"$DIR/last-error.txt" \
     && zcat "$tmp" | tail -n 3 | grep -q 'Dump completed'; then
    mv "$tmp" "$f"
    ym=$(date +%Y-%m)
    [ -e "$DIR/monthly/axsys-$ym.sql.gz" ] || cp "$f" "$DIR/monthly/axsys-$ym.sql.gz"
    prune "$DIR/daily" "$KD"; prune "$DIR/monthly" "$KM"
    write_status true "axsys-$ts.sql.gz" "$(stat -c %s "$f")" "ok"
    echo "[backup] ok $f"
  else
    rm -f "$tmp"
    write_status false "" 0 "$(tr -d '"\n\r\\' < "$DIR/last-error.txt" | head -c 200)"
    echo "[backup] FAILED: $(head -c 300 "$DIR/last-error.txt")"
  fi
}

# Schedule saved from the app (Settings > Database Backup) overrides the .env values. Only plain values are accepted.
load_config() {
  local f="$DIR/config.env" v
  [ -r "$f" ] || return 0
  v=$(sed -n 's/^BACKUP_TIME=//p' "$f" | head -1);          [[ "$v" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] && TIME="$v"
  v=$(sed -n 's/^BACKUP_KEEP_DAILY=//p' "$f" | head -1);    [[ "$v" =~ ^[0-9]{1,3}$ ]] && [ "$v" -ge 1 ] && KD="$v"
  v=$(sed -n 's/^BACKUP_KEEP_MONTHLY=//p' "$f" | head -1);  [[ "$v" =~ ^[0-9]{1,3}$ ]] && [ "$v" -ge 1 ] && KM="$v"
  return 0
}

next_epoch() {
  local t; t=$(date -d "today $TIME" +%s)
  [ "$t" -le "$(date +%s)" ] && t=$(date -d "tomorrow $TIME" +%s)
  echo "$t"
}

echo "[backup] schedule: daily $TIME ($(date +%Z)), keep $KD daily + $KM monthly, dir $DIR"
# Catch up if the last good dump is older than 26 h (e.g. server was off at 02:30)
if [ -z "$(find "$DIR/daily" -name 'axsys-*.sql.gz' -mmin -1560 2>/dev/null | head -1)" ]; then
  sleep 20; run_backup
fi
load_config
NEXT=$(next_epoch)
while true; do
  OLD_TIME="$TIME"; load_config
  if [ "$TIME" != "$OLD_TIME" ]; then NEXT=$(next_epoch); echo "[backup] schedule changed: daily $TIME, keep $KD daily + $KM monthly"; fi
  if [ -e "$DIR/.run-now" ]; then rm -f "$DIR/.run-now"; run_backup; fi
  if [ "$(date +%s)" -ge "$NEXT" ]; then run_backup; NEXT=$(next_epoch); fi
  sleep 15
done
