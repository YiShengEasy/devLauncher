#!/bin/sh
set -eu
conf=${1:-/etc/nginx/conf.d/default.conf}
if [ "$REMOTE_HOST" = "$PUBLIC_IP" ]; then
    [ "$CONNECT_HOST" = "$PUBLIC_IP:8443" ] && [ "$TURN_HOST" = "$PUBLIC_IP" ] || exit 1
    # IP TLS clients normally omit SNI. Separate listeners select the service.
    awk -v ip="$PUBLIC_IP" '
        /^# domain-default-begin/ {skip=1}
        /^# domain-default-end/ {skip=0; next}
        skip || /if \(\$ssl_server_name/ {next}
        /listen 443 ssl;/ && !seen++ {sub("443 ssl;", "8443 ssl default_server;")}
        /server_name / && index($2, ":8443") { $0="    server_name " ip ";" }
        /if \(\$host !=/ && index($0, ":8443") {sub(/\$host/, "$http_host")}
        {print}
    ' "$conf" > "$conf.ip"
    mv "$conf.ip" "$conf"
fi
if [ "$#" -gt 0 ]; then exit 0; fi
# The renewer publishes the certificate last, after checking the key pair.
(
    loaded=$(sha256sum /tls/fullchain.pem)
    while sleep 30; do
        current=$(sha256sum /tls/fullchain.pem) || continue
        if [ "$current" != "$loaded" ] && nginx -t && nginx -s reload; then
            loaded=$current
        fi
    done
) &
