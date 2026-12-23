#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sha256sum -c SHA256SUMS
root=/opt/devlauncher-connect
unit=/etc/systemd/system/devlauncher-connect.service
bin=$root/bin/devlauncher-connect
if ! id dlconnect >/dev/null 2>&1; then
 useradd --system -U -M -d "$root" -s /sbin/nologin dlconnect
fi
install -d -m 755 "$root" "$root/bin" "$root/config"
install -d -m 700 -o dlconnect -g dlconnect "$root/data"
if test -e "$bin"; then
 cp -p "$bin" "$bin.prev"
 cp -p "$unit" "$unit.prev"
fi
rollback(){
 trap - ERR
 if test -e "$bin.prev"; then
  mv -f "$bin.prev" "$bin"
  mv -f "$unit.prev" "$unit"
  systemctl daemon-reload
  systemctl restart devlauncher-connect
 else
  systemctl disable --now devlauncher-connect || true
 fi
 exit 1
}
trap rollback ERR
install -m755 devlauncher-connect "$bin.new"
mv -f "$bin.new" "$bin"
install -m644 devlauncher-connect.service "$unit"
systemctl daemon-reload
systemctl enable devlauncher-connect
systemctl restart devlauncher-connect
curl --retry 4 --retry-connrefused --retry-delay 1 -fsS -H 'Host: connect.example.invalid' http://127.0.0.1:17863/healthz
systemctl is-active devlauncher-connect
