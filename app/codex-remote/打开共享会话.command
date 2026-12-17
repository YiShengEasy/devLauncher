#!/bin/zsh
set -eu
cd -- "${0:A:h}"
app="../src-tauri/target/release/bundle/macos/DevLauncher.app"
if [[ ! -d "$app" ]]; then
  print -u2 "请在 DevLauncher 的「Codex 远程访问」中打开共享会话，或先构建桌面应用。"
  exit 1
fi
/usr/bin/open -n "$app" --args --codex-shared
