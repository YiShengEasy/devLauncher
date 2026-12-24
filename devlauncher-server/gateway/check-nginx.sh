#!/usr/bin/env bash
# Verify real TLS, routing and certificate reload with local, disposable fixtures.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
cid=
cleanup() {
  if [[ -n $cid ]]; then docker rm -f "$cid" >/dev/null; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
make_cert() {
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
    -keyout "$tmp/key.new" -out "$tmp/chain.new" \
    -subj /CN=devlauncher.test -addext "subjectAltName=$san" 2>/dev/null
  mv "$tmp/key.new" "$tmp/privkey.pem"
  mv "$tmp/chain.new" "$tmp/fullchain.pem"
}
for variant in domain ip; do
  export PUBLIC_IP=192.0.2.88
  export CONNECT_HOST=connect.devlauncher.test REMOTE_HOST=remote.devlauncher.test TURN_HOST=turn.devlauncher.test
  san=DNS:*.devlauncher.test
  port=443
  if [[ $variant == ip ]]; then
    export CONNECT_HOST=$PUBLIC_IP:8443 REMOTE_HOST=$PUBLIC_IP TURN_HOST=$PUBLIC_IP
    san=IP:$PUBLIC_IP
    port=8443
  fi
  make_cert
  cid=$(docker run -d --rm --add-host connect:127.0.0.1 --add-host web:127.0.0.1 \
    --add-host direct-check:127.0.0.1 --add-host sync-api:127.0.0.1 \
    -p 127.0.0.1::443 -p 127.0.0.1::8443 -e CONNECT_HOST -e REMOTE_HOST -e TURN_HOST -e PUBLIC_IP \
    -e 'NGINX_ENVSUBST_FILTER=^(CONNECT_HOST|REMOTE_HOST|TURN_HOST|PUBLIC_IP)$' \
    -v "$tmp:/tls:ro" -v "$PWD/40-routing.sh:/docker-entrypoint.d/40-routing.sh:ro" \
    -v "$PWD/default.conf.template:/etc/nginx/templates/default.conf.template:ro" nginx:1.28-alpine)
  https=$(docker port "$cid" 443)
  directory=$(docker port "$cid" "$port")
  request() {
    curl --silent --show-error --cacert "$tmp/fullchain.pem" --noproxy '*' --max-time 3 \
      --connect-to "$REMOTE_HOST:443:$https" "https://$REMOTE_HOST/.well-known/devlauncher.json"
  }
  for _ in {1..15}; do if request > "$tmp/out" 2>/dev/null; then break; fi; sleep 1; done
  cat "$tmp/out"
  grep -Fq "https://$CONNECT_HOST" "$tmp/out" || { docker logs "$cid"; exit 1; }
  # No upstream is running. A 502 proves the Host and SNI guards accepted the request.
  code=$(curl -sS --cacert "$tmp/fullchain.pem" --noproxy '*' --max-time 4 \
    --connect-to "${CONNECT_HOST%:*}:$port:$directory" -o /dev/null -w '%{http_code}' "https://$CONNECT_HOST/healthz")
  [[ $code == 502 ]] || { echo "Unexpected status $code"; exit 1; }
  if [[ $variant == ip ]]; then
    make_cert
    for _ in {1..40}; do if request >/dev/null 2>&1; then break; fi; sleep 1; done
    request >/dev/null || { docker logs "$cid" 2>&1 | tail -30; docker exec "$cid" ps; exit 1; }
    echo ' Reloaded IP certificate'
  fi
  docker rm -f "$cid" >/dev/null
  cid=
done
