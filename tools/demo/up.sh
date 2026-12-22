#!/bin/sh
# Start a throwaway AXSYS with made-up data on http://localhost:8095 (admin / password).
# Separate containers, network and volume from the real stack; nothing touches real boards.
# Stop and delete it with:  tools/demo/down.sh
set -e
cd "$(dirname "$0")"
python3 -I gen.py > 003_demo.sql
docker compose up -d
echo "Waiting for the demo to start..."
for i in $(seq 1 60); do
  curl -sf http://localhost:8095/api/health >/dev/null 2>&1 && { echo "Demo ready: http://localhost:8095  (admin / password)"; exit 0; }
  sleep 2
done
echo "Demo did not start; see: docker logs axsys-demo-api" >&2; exit 1
