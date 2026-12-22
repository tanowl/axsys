#!/bin/sh
# Screenshot every AXSYS screen into docs/screenshots, without clicking through them.
# Usage: tools/screenshots/take.sh [url]        (default: the demo, http://localhost:8095)
# Login: AXSYS_USER / AXSYS_PASS env (default admin / password). Never point this at a
# system with real people's data if the pictures are going to be published.
# Runs Playwright + Chromium in a throwaway container (about 0.5 GB while it runs).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/../../docs/screenshots"
URL="${1:-http://localhost:8095}"
mkdir -p "$OUT"
docker run --rm --network host \
  -e AXSYS_USER="${AXSYS_USER:-admin}" -e AXSYS_PASS="${AXSYS_PASS:-password}" -e HOST_ID="$(id -u):$(id -g)" \
  -v "$HERE:/src:ro" -v "$OUT:/out" node:22-bookworm-slim sh -c '
    cd /tmp && npm init -y >/dev/null && npm i -s playwright@1.49.1 >/dev/null 2>&1 &&
    npx -y playwright@1.49.1 install --with-deps --only-shell chromium >/dev/null 2>&1 &&
    cp /src/screenshots.mjs . && node screenshots.mjs "'"$URL"'" /out; s=$?; chown -R "$HOST_ID" /out; exit $s'
echo "Screenshots in docs/screenshots/"
