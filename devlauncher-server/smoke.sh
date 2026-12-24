#!/usr/bin/env bash
# End-to-end rehearsal. No real DNS, ACME request, existing volumes or public ports.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
t=$(mktemp -d)
project=dlcheck-$(openssl rand -hex 6)
started=0
dc() { docker compose -p "$project" --env-file "$t/env" -f "$t/stack.json" "$@"; }
cleanup() {
  if [[ $started == 1 ]]; then dc down -v --timeout 5; fi
  rm -rf "$t"
}
trap cleanup EXIT
mkdir "$t/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=devlauncher.test \
  -addext 'subjectAltName=DNS:*.devlauncher.test' -keyout "$t/tls/privkey.pem" -out "$t/tls/fullchain.pem" 2>/dev/null
unset COMPOSE_PROFILES REMOTE_HOST TURN_HOST CONNECT_HOST PUBLIC_IP POSTGRES_PASSWORD BRIDGE_PREFIX TURN_BYTES_PER_SECOND
sed -e 's/example.org/devlauncher.test/g' -e 's/192.0.2.1/192.0.2.88/' \
  -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" \
  -e "s/172.29.187/172.30.$((RANDOM % 200 + 20))/" .env.example > "$t/env"
docker compose -p "$project" --env-file "$t/env" -f compose.yaml config --format json > "$t/render.json"
python3 - "$t" <<'PY'
from pathlib import Path
import sys,json
directory=Path(sys.argv[1])
cfg=json.loads((directory/'render.json').read_text())
for name,service in cfg['services'].items():
    service.pop('ports',None)
    service['restart']='no'
    for volume in service.get('volumes',[]):
        if volume['target']=='/tls':
            volume['source']=str(directory/'tls')
cfg['services']['gateway']['ports']=['127.0.0.1::443']
(directory/'stack.json').write_text(json.dumps(cfg))
PY
dc config -q
if [[ ${1:-} == --config-only ]]; then exit 0; fi
started=1
dc up -d --build --wait --wait-timeout 150
port=$(dc port gateway 443)
request() {
  curl --fail --silent --show-error --noproxy '*' --max-time 8 --cacert "$t/tls/fullchain.pem" \
    --connect-to "$1.devlauncher.test:443:$port" "https://$1.devlauncher.test$2"
}
request connect /healthz | grep -q '"ok"'
request remote /runtime-config.js | grep -q 'turn.devlauncher.test'
request remote /desktop/ > "$t/desktop.html"
grep -q runtime-config "$t/desktop.html"
test "$(curl -sS --noproxy '*' --max-time 8 --cacert "$t/tls/fullchain.pem" \
  --connect-to "remote.devlauncher.test:443:$port" -o /dev/null -w '%{http_code}' \
  -X POST https://remote.devlauncher.test/api/sync/keys)" = 404
dc exec -T connect /usr/local/bin/connect bootstrap | grep -q .
dc run --rm direct-check init > /dev/null
dc restart direct-check
dc exec -T sync-api node --input-type=module -e '
 const base="http://127.0.0.1:8787/api/sync/";
 const {syncKey}=await (await fetch(base+"keys",{method:"POST",body:"{}"})).json();
 if(!syncKey || !(await fetch(base+"status",{headers:{Authorization:"Bearer "+syncKey}})).ok) process.exit(1)'
dc exec -T turn python3 - <<'PY'
import socket,struct,secrets,ssl
local=socket.gethostbyname(socket.gethostname())
sock=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
sock.settimeout(3)
request=struct.pack('!HHI12s',1,0,0x2112a442,secrets.token_bytes(12))
sock.sendto(request,(local,3478))
reply=sock.recv(2048)
assert reply[:2]==b'\x01\x01' and reply[4:20]==request[4:]
ctx=ssl.create_default_context(cafile='/tls/fullchain.pem')
with ctx.wrap_socket(socket.create_connection((local,5349),3),server_hostname='turn.devlauncher.test') as tls:
    assert tls.version()
PY
echo 'Gateway, web, pairing, sync, diagnostics initialization, STUN and TURN TLS passed.'
