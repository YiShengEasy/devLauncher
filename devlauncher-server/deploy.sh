#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "${1:-}" in
  standard|performance) mode=$1; shift; exec ./install.sh install "--$mode" "$@" ;;
  *) exec ./install.sh "$@" ;;
esac
