#!/bin/bash
# Build the phone web app before staging. --check never opens a network connection.
set -euo pipefail
cd "$(dirname "$0")"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
dist=../../../app/codex-remote/dist
mkdir -p "$stage/web/assets" "$stage/web/desktop"
for f in index.html icon.svg icon-192.png icon-512.png manifest.webmanifest sw.js \
         desktop/{index.html,controls.js,gestures.js,tools.js,tools.css,pointer.css,lan.js,picker.css,picker.js,viewer.css,viewer.js}; do
    test -s "$dist/$f"
    cp "$dist/$f" "$stage/web/$f"
done
for file in "$dist"/assets/*; do
    name=$(basename "$file")
    [[ "$name" =~ ^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.(m?js|css|png|svg)$ ]] || continue
    cp "$file" "$stage/web/assets/"
done
cp install.sh renew.sh rollback.sh remote.conf "$stage/"
cd "$stage"
for asset in $(grep -hEo '/assets/[a-zA-Z0-9_.-]+' web/index.html web/sw.js | sort -u); do
    test -s "web$asset"
done
for file in web/index.html web/sw.js web/assets/*js web/assets/*.css web/desktop/*; do
    gzip -n -9 -c "$file" > "$file.gz"
    gzip -dc "$file.gz" | cmp "$file" -
done
shasum -a 256 *.sh remote.conf web/*.* web/assets/* web/desktop/* > SHA256SUMS
if [[ ${1:-} == --check ]]; then
    shasum -c SHA256SUMS
    exit 0
fi
if [[ ${1:-} == --stage ]]; then
    # Pending DNS. Keep this release outside the webroot and never reload here.
    COPYFILE_DISABLE=1 tar -czf - SHA256SUMS *.sh remote.conf web |
     ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 ecs-user@192.0.2.10 'set -eu
stage=$(mktemp -d "$HOME/remote-pending.XXXXXXXX")
cd "$stage"
tar -xzf -
sha256sum -c SHA256SUMS >/dev/null
echo "Staged. After DNS is ready, run sudo -n bash $stage/install.sh"'
    exit 0
fi
[[ $# == 0 ]] || exit 1
COPYFILE_DISABLE=1 tar -czf - SHA256SUMS *.sh remote.conf web |
 ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 ecs-user@192.0.2.10 'set -eu
stage=$(mktemp -d)
trap '\''rm -rf "$stage"'\'' EXIT
tar -xzf - -C "$stage"
sudo -n bash "$stage/install.sh"'
