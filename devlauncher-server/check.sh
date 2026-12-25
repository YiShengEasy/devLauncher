#!/bin/sh
set -eu
cd "$(dirname "$0")"
./smoke.sh
python3 -m unittest test_installer
(cd connect && go test ./...)
(cd gateway && python3 -m unittest test_renew)
(cd turn && python3 -m unittest test_supervisor)
(cd web && npm test && npm run build)
