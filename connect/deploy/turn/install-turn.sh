#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
dir=/opt/devlauncher-connect/config/turn
units=/etc/systemd/system
drop=$units/devlauncher-connect.service.d
install -d -m755 "$dir" "$drop"
install -m644 guard.nft guard.py "$dir"
install -m644 devlauncher-turn-guard.service "$units"
systemctl daemon-reload
systemctl enable devlauncher-turn-guard
systemctl restart devlauncher-turn-guard
test -s /run/devlauncher-connect/key
test ! -e /run/devlauncher-connect/turn-paused
rollback() {
 trap - ERR
 mv "$drop/turn.conf" "$dir/turn.conf.disabled"
 systemctl daemon-reload
 systemctl restart devlauncher-connect
 exit 1
}
install -m644 turn.conf "$drop"
trap rollback ERR
systemctl daemon-reload
systemctl restart devlauncher-connect
curl --retry 4 --retry-connrefused --retry-delay 1 -fsS -H 'Host: connect.example.invalid' http://127.0.0.1:17863/healthz
systemctl is-active devlauncher-turn-guard devlauncher-connect coturn
