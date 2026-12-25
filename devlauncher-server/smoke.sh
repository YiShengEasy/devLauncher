#!/bin/sh
set -eu
cd "$(dirname "$0")"
for mode in standalone proxy; do
  for perf in standard performance; do
    set -- -f compose.yaml
    if [ "$mode" = proxy ]; then set -- -f compose.proxy.yaml; fi
    if [ "$perf" = performance ]; then
      set -- "$@" -f compose.performance.yaml
      if [ "$mode" = proxy ]; then set -- "$@" -f compose.proxy-tls.yaml; fi
    fi
    DL_TLS_DIR="$PWD" DL_PORT=17443 DL_HTTP_PORT=80 DL_PUBLIC_PORT=443 docker compose "$@" config --format json | python3 -c '
import json,sys
services=json.load(sys.stdin)["services"]
assert set(services)==({"server"} if sys.argv[2]=="standard" else {"server","turn"})
ports=services["server"]["ports"]
if sys.argv[1]=="proxy":
    assert len(ports)==1 and ports[0]["host_ip"]=="127.0.0.1" and ports[0]["target"]==8080
else:
    assert sorted((int(p["published"]),p["protocol"]) for p in ports)==[(80,"tcp"),(17443,"tcp")]
print(*sys.argv[1:], "OK")
' "$mode" "$perf"
  done
done
