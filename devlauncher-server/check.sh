#!/usr/bin/env bash
# Validate the same files as a standalone export, with no daemon or network.
set -euo pipefail
cd "$(dirname "$0")"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cp deploy.sh compose.yaml "$root/"
mkdir -p "$root/.local/tls"
sed -e 's/example.org/devlauncher.test/g' -e 's/192.0.2.1/192.0.2.88/' \
  -e 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=test-only-placeholder-password/' .env.example > "$root/.env"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -keyout "$root/.local/tls/privkey.pem" -out "$root/.local/tls/fullchain.pem" \
  -subj /CN=devlauncher.test -addext 'subjectAltName=DNS:*.devlauncher.test' 2>/dev/null
"$root/deploy.sh" check
REMOTE_HOST=remote.devlauncher.test TURN_HOST=turn.devlauncher.test PUBLIC_IP=192.0.2.88 sh web/configure.sh "$root/config.js"
grep -Fq 'https://remote.devlauncher.test' "$root/config.js"
if REMOTE_HOST='invalid/host' TURN_HOST=turn.devlauncher.test PUBLIC_IP=192.0.2.88 sh web/configure.sh "$root/no.js" 2>/dev/null; then exit 1; fi
echo 'CONNECT_HOST=duplicate.devlauncher.test' >> "$root/.env"
if "$root/deploy.sh" check 2>/dev/null; then exit 1; fi
echo "Rejected duplicate configuration and invalid web host"

# Blank DNS fields opt into IP mode. Mixed configurations and DNS-only PEMs fail.
cp compose.ip.yaml "$root/"
sed -e 's/example.org/devlauncher.test/g' -e 's/192.0.2.1/192.0.2.88/' -e 's/^\([A-Z]*_HOST=\).*/\1/' \
  -e 's/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=test-only-placeholder-password/' .env.example > "$root/.env"
if "$root/deploy.sh" check >/dev/null 2>&1; then exit 1; fi
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
  -keyout "$root/.local/tls/privkey.pem" -out "$root/.local/tls/fullchain.pem" \
  -subj /CN=ipv4 -addext 'subjectAltName=IP:192.0.2.88' 2>/dev/null
"$root/deploy.sh" check
mkdir "$root/.local/letsencrypt"
"$root/deploy.sh" compose config --services | grep -qx certbot
REMOTE_HOST=192.0.2.88 TURN_HOST=192.0.2.88 PUBLIC_IP=192.0.2.88 sh web/configure.sh "$root/config.js"
grep -Fq 'https://192.0.2.88' "$root/config.js"
sed -e 's/^REMOTE_HOST=$/REMOTE_HOST=remote.devlauncher.test/' "$root/.env" > "$root/partial"
mv "$root/partial" "$root/.env"
if "$root/deploy.sh" check >/dev/null 2>&1; then exit 1; fi
echo "IP fallback and certificate selection OK"
