#!/bin/bash
set -euo pipefail
lineage=/etc/letsencrypt/live/connect.example.invalid
[[ ${RENEWED_LINEAGE:-} == "$lineage" ]] || exit 0
gw=inspiration-diary-web-gateway
dest=/home/ecs-user/inspiration-diary-gateway/certs/connect
umask 077
install -d -m700 "$dest"
cd "$dest"
for f in fullchain.pem privkey.pem; do
 install -m600 "$lineage/$f" "$f.new"
 if test -f "$f"; then cp -p "$f" "$f.prev"; fi
done
mv -f fullchain.pem.new fullchain.pem
mv -f privkey.pem.new privkey.pem
if ! podman exec "$gw" nginx -t || ! podman exec "$gw" nginx -s reload; then
 for f in fullchain.pem privkey.pem; do
  if test -f "$f.prev"; then mv -f "$f.prev" "$f"; fi
 done
 exit 1
fi
