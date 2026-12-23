#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
sha256sum -c SHA256SUMS
domain=remote.example.invalid
base=/opt/devlauncher-connect/config/remote
gateway=/home/ecs-user/inspiration-diary-gateway
gw=inspiration-diary-web-gateway
conf=$gateway/default.conf
hook=/etc/letsencrypt/renewal-hooks/deploy/devlauncher-remote
install -d -m700 "$base"
exec 9>"$base/deploy.lock"
flock -n 9
getent ahostsv4 "$domain" | awk '{print $1}' | grep -Fx 192.0.2.10 >/dev/null
curl --max-time 6 -fsS -H "Host: $domain" http://127.0.0.1:17863/healthz | grep -F '"status":"ok"'
backup=$(mktemp -d "$base/release.XXXXXXXX")
release=${backup##*/}
cp "$conf" "$backup/current"
sed -n '/^# BEGIN devlauncher-remote$/,/^# END devlauncher-remote$/p' "$conf" > "$backup/previous"
sed '/^# BEGIN devlauncher-remote$/,/^# END devlauncher-remote$/d' "$conf" > "$backup/next"
if grep -Fq "server_name $domain" "$backup/next" ||
   { test -s "$backup/previous" && ! grep -qx '# END devlauncher-remote' "$backup/previous"; }; then
    echo "Refusing to overwrite unmanaged portal config" >&2
    exit 1
fi
printf '\n' >> "$backup/next"
sed "s/@RELEASE@/$release/g" remote.conf >> "$backup/next"
web=$gateway/certs/remote-web
dest=$web/$release
install -d -m755 "$web"
install -d -m755 "$dest" "$dest/assets" "$dest/desktop"
for f in web/*.* web/assets/* web/desktop/*; do
    install -m444 "$f" "$dest/${f#web/}"
done
chmod 555 "$dest" "$dest/assets" "$dest/desktop"
certbot certonly -n --webroot -w "$gateway/certs/acme-webroot" --keep-until-expiring -d "$domain"
install -m700 renew.sh "$hook"
RENEWED_LINEAGE="/etc/letsencrypt/live/$domain" "$hook"
restore(){
    trap - ERR
    cat "$backup/current" > "$conf"
    podman exec "$gw" nginx -t && podman exec "$gw" nginx -s reload
    exit 1
}
trap restore ERR
# Preserve the inode mounted into the gateway.
cat "$backup/next" > "$conf"
podman exec "$gw" nginx -t
podman exec "$gw" nginx -s reload
sleep 1
check(){
    curl --max-time 8 --retry 2 --resolve "$domain:443:127.0.0.1" -fsS "https://$domain/$1"
}
check healthz | grep -F '"status":"ok"'
check '' | cmp web/index.html -
check desktop/ | cmp web/desktop/index.html -
check desktop/viewer.js | cmp web/desktop/viewer.js -
for f in web/assets/index-*.js; do check "${f#web/}" | cmp "$f" -; done
curl --max-time 8 --resolve www.example.invalid:443:127.0.0.1 -fsS https://www.example.invalid/ -o /dev/null
curl --max-time 8 --resolve connect.example.invalid:443:127.0.0.1 -fsS https://connect.example.invalid/healthz -o /dev/null
install -m700 rollback.sh "$base/rollback.sh"
cp "$backup/previous" "$base/previous.conf"
trap - ERR
echo "Portal ready ($release)"
