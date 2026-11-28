#!/usr/bin/env bash
# AXSYS - keep the Docker stack patched.
#
#   tools/update-stack.sh refresh    Pin the newest base images (node:22-alpine, mariadb:11.8) by
#                                    digest and apply non-breaking npm security fixes to the lockfiles.
#                                    Changes files only; review, test, then commit.
#   tools/update-stack.sh test       Build candidate images from the working tree and run every test
#                                    suite in them. Touches nothing that is running.
#   tools/update-stack.sh deploy     test, dump the DB, swap the candidates in, health-check;
#                                    roll back automatically if the stack does not come up healthy.
#   tools/update-stack.sh rollback   Put the images from before the last deploy back.
#   tools/update-stack.sh status     Show pinned versions, running images and npm audit counts.
#
# Workflow: refresh + deploy on the test machine; when it has run cleanly, commit and
# push, then on production: git pull && tools/update-stack.sh deploy. Production then builds
# exactly what was tested - base images are pinned by digest and npm installs use `npm ci`.
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_TAG="node:22-alpine"      # Node LTS line the app targets
MARIADB_TAG="mariadb:11.8"     # MariaDB LTS line (do not jump major/minor lines here unattended)
APP_IMAGES=(axsys-api axsys-zkteco-adapter)
DOCKERFILES=(server/Dockerfile adapters/zkteco/Dockerfile)
COMPOSE_FILES=(docker-compose.yml docker-compose.backup.yml)
NPM_DIRS=(server adapters/zkteco client)
LOG_DIR="${AXSYS_BACKUP_DIR:-$(pwd)/backups}"
HEALTH_TIMEOUT=180

log()  { printf '%s  %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG_DIR/update-stack.log"; }
die()  { log "ERROR: $*"; exit 1; }
mkdir -p "$LOG_DIR"

digest_of() {  # newest multi-arch digest for a tag, without pulling it
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["digest"])'
}

cmd_refresh() {
  local node mdb
  node="$NODE_TAG@$(digest_of "$NODE_TAG")"   || die "cannot resolve $NODE_TAG"
  mdb="$MARIADB_TAG@$(digest_of "$MARIADB_TAG")" || die "cannot resolve $MARIADB_TAG"
  for f in "${DOCKERFILES[@]}"; do
    sed -i -E "s|^ARG NODE_IMAGE=.*|ARG NODE_IMAGE=$node|" "$f"
  done
  for f in "${COMPOSE_FILES[@]}"; do
    sed -i -E "s|(image: )mariadb:[^ ]+|\1$mdb|" "$f"
  done
  log "pinned $node"
  log "pinned $mdb"
  for d in "${NPM_DIRS[@]}"; do
    (cd "$d" && npm audit fix --package-lock-only >/dev/null 2>&1 || true
     log "npm $d: $(npm audit --omit=dev 2>/dev/null | tail -1)")
  done
  git --no-pager diff --stat
  log "refresh done - now: tools/update-stack.sh deploy (on the test machine first)"
}

cmd_test() {
  log "building candidate images"
  docker build -q -f server/Dockerfile -t axsys-api:candidate . >/dev/null
  docker build -q -t axsys-zkteco-adapter:candidate adapters/zkteco >/dev/null
  log "server tests"
  docker run --rm --entrypoint sh axsys-api:candidate -c \
    'node --test --test-timeout=30000 --test-force-exit test/*.test.js' > "$LOG_DIR/last-test-server.txt" 2>&1 \
    || { tail -30 "$LOG_DIR/last-test-server.txt"; die "server tests failed (backups/last-test-server.txt)"; }
  log "  $(grep -E '^# (pass|fail)' "$LOG_DIR/last-test-server.txt" | tr '\n' ' ')"
  log "adapter tests"   # tests are kept out of the image, so mount them next to its node_modules
  docker run --rm --entrypoint sh -v "$(pwd)/adapters/zkteco:/src:ro" axsys-zkteco-adapter:candidate -c \
    'T=/tmp/t; mkdir $T && cp -r /src/. $T/ && rm -rf $T/node_modules && ln -s /app/node_modules $T/node_modules && cd $T &&
     node --test --test-timeout=30000 --test-force-exit test/*.test.js' > "$LOG_DIR/last-test-adapter.txt" 2>&1 \
    || { tail -30 "$LOG_DIR/last-test-adapter.txt"; die "adapter tests failed (backups/last-test-adapter.txt)"; }
  log "  $(grep -E '^# (pass|fail)' "$LOG_DIR/last-test-adapter.txt" | tr '\n' ' ')"
}

healthy() {  # api container healthy and answering, adapter running
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) st
  while (( SECONDS < deadline )); do
    st=$(docker inspect -f '{{.State.Health.Status}}' axsys-api 2>/dev/null || echo missing)
    if [[ $st == healthy ]] && docker exec axsys-api wget -qO- http://127.0.0.1:3005/api/health >/dev/null 2>&1 \
       && [[ $(docker inspect -f '{{.State.Running}}' axsys-zkteco 2>/dev/null) == true ]]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

cmd_deploy() {
  cmd_test
  local ts; ts=$(date +%Y%m%d-%H%M%S)
  log "DB dump before deploy"
  # Dumps hold personal data (names, card numbers): owner-only, here and for earlier ones.
  ( umask 077
    docker compose exec -T db sh -c 'exec mariadb-dump --single-transaction --routines -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' \
      | gzip > "$LOG_DIR/pre-deploy-$ts.sql.gz" ) || die "DB dump failed - nothing changed"
  chmod 600 "$LOG_DIR"/pre-deploy-*.sql.gz 2>/dev/null || true
  [[ -s $LOG_DIR/pre-deploy-$ts.sql.gz ]] || die "DB dump is empty - nothing changed"
  for img in "${APP_IMAGES[@]}"; do
    docker image inspect "$img:latest" >/dev/null 2>&1 && docker tag "$img:latest" "$img:rollback"
    docker tag "$img:candidate" "$img:latest"
  done
  docker inspect -f '{{.Config.Image}}' axsys-db > "$LOG_DIR/rollback-db-image.txt" 2>/dev/null || true
  log "starting new stack"
  docker compose pull -q db backup
  docker compose up -d --no-build
  if healthy; then
    log "deploy OK ($(git rev-parse --short HEAD 2>/dev/null || echo no-git)$(git diff --quiet 2>/dev/null || echo '+local changes'))"
    docker image prune -f >/dev/null; docker builder prune -f --filter until=720h >/dev/null
  else
    log "stack not healthy after ${HEALTH_TIMEOUT}s - rolling back"
    docker compose logs --tail=40 api zkteco-adapter >> "$LOG_DIR/update-stack.log" 2>&1 || true
    cmd_rollback
    die "deploy failed and was rolled back (DB dump: backups/pre-deploy-$ts.sql.gz)"
  fi
}

cmd_rollback() {
  for img in "${APP_IMAGES[@]}"; do
    docker image inspect "$img:rollback" >/dev/null 2>&1 || die "no $img:rollback image"
    docker tag "$img:rollback" "$img:latest"
  done
  # The DB image comes from the compose file, so a rollback restores the previous compose pins too
  # if the deploy changed them: git checkout the previous docker-compose*.yml before running this.
  docker compose up -d --no-build
  healthy && log "rollback OK" || die "rollback did not come up healthy - check docker compose logs"
}

cmd_status() {
  echo "Pinned:";  grep -h '^ARG NODE_IMAGE=' "${DOCKERFILES[@]}" | sort -u; grep -h 'image: mariadb' "${COMPOSE_FILES[@]}" | sed 's/#.*//' | sort -u
  echo "Running:"; docker ps --filter name=axsys --format '  {{.Names}}  {{.Image}}  {{.Status}}'
  echo "npm (production deps):"
  for d in "${NPM_DIRS[@]}"; do printf '  %-16s %s\n' "$d" "$(cd "$d" && npm audit --omit=dev 2>/dev/null | tail -1)"; done
  [[ -f $LOG_DIR/update-stack.log ]] && { echo "Last log lines:"; tail -5 "$LOG_DIR/update-stack.log"; }
}

case "${1:-}" in
  refresh|test|deploy|rollback|status) "cmd_$1" ;;
  *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
