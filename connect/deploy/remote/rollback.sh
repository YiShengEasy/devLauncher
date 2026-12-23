#!/bin/bash
# Restore only the previous portal block. Other sites may have changed since release.
set -euo pipefail
umask 077
base=/opt/devlauncher-connect/config/remote
gw=inspiration-diary-web-gateway
conf=/home/ecs-user/inspiration-diary-gateway/default.conf
exec 9>"$base/deploy.lock"
flock -n 9
test -f "$base/previous.conf"
tmp=$(mktemp -d "$base/rollback.XXXXXX")
cp "$conf" "$tmp/current"
sed '/^# BEGIN devlauncher-remote$/,/^# END devlauncher-remote$/d' "$conf" > "$tmp/next"
cat "$base/previous.conf" >> "$tmp/next"
restore(){
    trap - ERR
    cat "$tmp/current" > "$conf"
    podman exec "$gw" nginx -t && podman exec "$gw" nginx -s reload
    exit 1
}
trap restore ERR
cat "$tmp/next" > "$conf"
podman exec "$gw" nginx -t
podman exec "$gw" nginx -s reload
trap - ERR
