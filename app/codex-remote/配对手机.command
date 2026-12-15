#!/bin/zsh
set -eu
cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! node console.mjs status >/dev/null 2>&1; then
  node service.mjs enable
fi
node console.mjs pair show
