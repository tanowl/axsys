#!/bin/sh
# Stop the demo and delete its database.
cd "$(dirname "$0")" && docker compose down -v
