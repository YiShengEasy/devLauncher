#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$APP_ROOT/src-tauri"
BIN="$TAURI_DIR/target/debug/app"
IDENTIFIER="${DEVLAUNCHER_DEV_IDENTIFIER:-com.yisheng.devlauncher.dev}"
VITE_URL="${DEVLAUNCHER_DEV_URL:-http://localhost:1420}"
VITE_LOG="$TAURI_DIR/target/devlauncher-vite.log"
VITE_PID=""

cleanup() {
  if [[ -n "$VITE_PID" ]] && kill -0 "$VITE_PID" 2>/dev/null; then
    kill "$VITE_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

cd "$APP_ROOT"

if [[ "${1:-}" == "--bundle-only" ]]; then
  echo "Preparing development bundle without launching ..."
elif curl -fsS "$VITE_URL" >/dev/null 2>&1; then
  echo "Vite is already running at $VITE_URL"
else
  mkdir -p "$TAURI_DIR/target"
  echo "Starting Vite at $VITE_URL ..."
  npm run dev -- --host localhost >"$VITE_LOG" 2>&1 &
  VITE_PID="$!"

  for _ in {1..80}; do
    if curl -fsS "$VITE_URL" >/dev/null 2>&1; then
      break
    fi
    if ! kill -0 "$VITE_PID" 2>/dev/null; then
      echo "Vite failed to start. Log:"
      sed -n '1,160p' "$VITE_LOG" || true
      exit 1
    fi
    sleep 0.25
  done

  if ! curl -fsS "$VITE_URL" >/dev/null 2>&1; then
    echo "Timed out waiting for Vite at $VITE_URL. Log:"
    sed -n '1,160p' "$VITE_LOG" || true
    exit 1
  fi
fi

echo "Building Tauri debug binary ..."
cargo build --manifest-path "$TAURI_DIR/Cargo.toml"

# Launch through Launch Services so macOS can identify the development app
# independently of Terminal and the installed release.
BUNDLE="$TAURI_DIR/target/debug/bundle/macos/DevLauncher Dev.app"
CONTENTS="$BUNDLE/Contents"
PIN_DIR="$HOME/Library/Application Support/DevLauncher/dev-signing"
PIN_FILE="$PIN_DIR/$IDENTIFIER.identity"
[[ "$IDENTIFIER" =~ ^[A-Za-z0-9.-]+$ ]] || exit 1
SIGN_IDENTITY="$(node scripts/dev-mac-identity.mjs "$PIN_FILE")"
if [[ "$SIGN_IDENTITY" == "-" ]]; then
  echo "No persistent signing identity selected. Rebuilding native code may require macOS permissions again." >&2
fi
STAMP="$TAURI_DIR/target/devlauncher-dev-bundle.sha256"
inputs="$(
  printf '%s\n' "$IDENTIFIER" "$SIGN_IDENTITY"
  shasum -a 256 "$BIN" "$TAURI_DIR/icons/icon.icns" "$TAURI_DIR/tauri.conf.json" "$APP_ROOT/scripts/dev-mac-signed.sh"
)"
bundle_key() {
  printf '%s\n' "$inputs"
  shasum -a 256 "$CONTENTS/MacOS/app" "$CONTENTS/Info.plist"
}
if [[ -f "$STAMP" ]] && codesign --verify --strict "$BUNDLE" 2>/dev/null &&
   [[ "$(cat "$STAMP")" == "$(bundle_key)" ]]; then
  echo "Reusing signed DevLauncher Dev.app"
else
  # Do not overwrite the authorized app if signing fails or is cancelled.
  STAGE="$(mktemp -d "$TAURI_DIR/target/dev-sign.XXXXXXXX")"
  CONTENTS="$STAGE/DevLauncher Dev.app/Contents"
  mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
  cp "$BIN" "$CONTENTS/MacOS/app.new"
  mv -f "$CONTENTS/MacOS/app.new" "$CONTENTS/MacOS/app"
  cp "$TAURI_DIR/icons/icon.icns" "$CONTENTS/Resources/icon.icns"
  node - "$IDENTIFIER" <<'NODE' | plutil -convert xml1 -o "$CONTENTS/Info.plist" -
const { version } = require("./src-tauri/tauri.conf.json");
console.log(JSON.stringify({
  CFBundleIdentifier: process.argv[2],
  CFBundleName: "DevLauncher Dev",
  CFBundleDisplayName: "DevLauncher Dev",
  CFBundleExecutable: "app",
  CFBundlePackageType: "APPL",
  CFBundleVersion: version,
  CFBundleShortVersionString: version,
  CFBundleIconFile: "icon.icns",
  NSHighResolutionCapable: true,
}));
NODE
  codesign --force --sign "$SIGN_IDENTITY" "$STAGE/DevLauncher Dev.app"
  codesign --verify --strict "$STAGE/DevLauncher Dev.app"
  mkdir -p "$(dirname "$BUNDLE")"
  if [[ -d "$BUNDLE" ]]; then
    mv "$BUNDLE" "$STAGE/previous.app"
  fi
  if ! mv "$STAGE/DevLauncher Dev.app" "$BUNDLE"; then
    if [[ -d "$STAGE/previous.app" ]]; then mv "$STAGE/previous.app" "$BUNDLE"; fi
    exit 1
  fi
  CONTENTS="$BUNDLE/Contents"
  node -e 'require("node:fs").rmSync(process.argv[1], {recursive:true})' "$STAGE"
  codesign --verify --strict "$BUNDLE"
  bundle_key > "$STAMP"
fi
if [[ "$SIGN_IDENTITY" != "-" ]]; then
  mkdir -p "$PIN_DIR"
  printf '%s\n' "$SIGN_IDENTITY" > "$PIN_FILE"
fi
echo "Accessibility and Screen Recording permissions: $BUNDLE"
if [[ "${1:-}" != "--bundle-only" ]]; then
  open -W "$BUNDLE"
fi
