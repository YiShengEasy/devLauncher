#!/bin/sh
set -eu
cd "$(dirname "$0")"
for mode in standard performance; do
  set -- -f compose.yaml
  if [ "$mode" = performance ]; then set -- "$@" -f compose.performance.yaml; fi
  docker compose "$@" config --format json | python3 -c '
import json,sys
services=json.load(sys.stdin)["services"]
assert set(services)==({"server"} if sys.argv[1]=="standard" else {"server","turn"})
assert sorted((int(p["published"]),p["protocol"]) for p in services["server"]["ports"])==[(80,"tcp"),(443,"tcp")]
print(sys.argv[1], "OK")
' "$mode"
done
