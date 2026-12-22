#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sha256sum -c SHA256SUMS
bin=/opt/devlauncher-direct-check
state=/var/lib/devlauncher-direct-check
unit=devlauncher-direct-check.service
install -d -m755 "$bin"
install -m755 broker "$bin/next"
mv "$bin/next" "$bin/broker"
install -m644 check.service /etc/systemd/system/"$unit"
systemctl daemon-reload
# Keep the private state in systemd's StateDirectory. Only a first install
# provisions identities. Routine upgrades preserve the paired handset.
if ! id -u dl-direct-check >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir "$state" --shell /sbin/nologin dl-direct-check
fi
install -d -m700 -o dl-direct-check -g dl-direct-check "$state"
cd "$state"
if ! test -f config.json; then
    install -o dl-direct-check -g dl-direct-check -m600 "$OLDPWD/config.json" config.json
    install -o dl-direct-check -g dl-direct-check -m600 "$OLDPWD/download" download
fi
install -o dl-direct-check -g dl-direct-check -m600 "$OLDPWD/DirectCheck.apk" next.apk
mv next.apk DirectCheck.apk
systemctl enable "$unit"
systemctl restart "$unit"
systemctl is-active "$unit"
curl --retry 4 --retry-connrefused --retry-delay 1 --max-time 4 -fsS http://127.0.0.1:17868/ready
