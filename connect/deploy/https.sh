#!/bin/bash
# Run as root on easyxuan after DNS resolves. Keep the bind-mounted file's inode.
set -euo pipefail
cd "$(dirname "$0")"
domain=connect.example.invalid
gateway=/home/ecs-user/inspiration-diary-gateway
gw=inspiration-diary-web-gateway
conf=$gateway/default.conf
hook=/etc/letsencrypt/renewal-hooks/deploy/devlauncher-connect
getent ahostsv4 "$domain" | awk '{print $1}' | sort -u | grep -Fx 192.0.2.10
curl -fsS -H "Host: $domain" http://127.0.0.1:17863/healthz
certbot certonly -n --webroot -w "$gateway/certs/acme-webroot" --keep-until-expiring -d "$domain"
install -m700 renew.sh "$hook"
RENEWED_LINEAGE="/etc/letsencrypt/live/$domain" "$hook"
backup=$(mktemp /opt/devlauncher-connect/config/nginx.XXXXXXXX)
cp "$conf" "$backup"
rollback(){
 trap - ERR
 cat "$backup" > "$conf"
 podman exec "$gw" nginx -t && podman exec "$gw" nginx -s reload
 exit 1
}
trap rollback ERR
if ! grep -Fq 'server_name connect.example.invalid;' "$conf"; then
 printf '\n' >> "$conf"
 cat connect.conf >> "$conf"
fi
podman exec "$gw" nginx -t
podman exec "$gw" nginx -s reload
sleep 1
curl --retry 3 --resolve "$domain:443:127.0.0.1" -fsS "https://$domain/healthz" | grep -F '"status":"ok"'
curl --resolve www.example.invalid:443:127.0.0.1 -fsS https://www.example.invalid/ -o /dev/null
