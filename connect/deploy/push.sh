#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
target=ecs-user@192.0.2.10
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
go test ./...
CGO_ENABLED=0 GOARCH=amd64 GOOS=linux go build -trimpath -ldflags='-s -w' -o "$stage/devlauncher-connect" .
cp deploy/{install.sh,devlauncher-connect.service} "$stage"
cd "$stage"
shasum -a 256 devlauncher-connect devlauncher-connect.service install.sh > SHA256SUMS
tar -czf - devlauncher-connect devlauncher-connect.service install.sh SHA256SUMS |
 ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 "$target" 'set -eu
stage=$(mktemp -d)
trap '\''rm -rf "$stage"'\'' EXIT
tar -xzf - -C "$stage"
sudo -n bash "$stage/install.sh"'
