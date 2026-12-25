#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "${1:-standard}" in
  standard)
    docker compose -f compose.yaml up --build -d
    docker compose -f compose.yaml -f compose.performance.yaml rm -sf turn
    ;;
  performance) docker compose -f compose.yaml -f compose.performance.yaml up --build -d ;;
  logs) exec docker compose logs --tail 50 server ;;
  status) exec docker compose -f compose.yaml -f compose.performance.yaml ps ;;
  stop) exec docker compose -f compose.yaml -f compose.performance.yaml down ;;
  *) echo "Usage: ./deploy.sh [standard|performance|logs|status|stop]" >&2; exit 2 ;;
esac
echo 'https://<server-ip>/setup/'
docker compose logs --tail 20 server
