#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$PWD/release-assets/IPv4Probe/.libs/lib"
cd app/scripts/physical-rtc
mod=$(mktemp -d)
trap 'rm -f "$mod/phone.mod" "$mod/phone.sum";rmdir "$mod"' EXIT
cp go.mod "$mod/phone.mod";cp go.sum "$mod/phone.sum"
go mod edit -modfile="$mod/phone.mod" -replace=github.com/wlynxg/anet=./diag/jni/noenum
ndk="$HOME/Library/Android/sdk/ndk/27.1.12297006/toolchains/llvm/prebuilt/darwin-x86_64/bin"
export GOOS=android CGO_ENABLED=1
for abi in arm64-v8a armeabi-v7a;do
  if test "$abi" = arm64-v8a;then export GOARCH=arm64 CC="$ndk/aarch64-linux-android26-clang";else export GOARCH=arm GOARM=7 CC="$ndk/armv7a-linux-androideabi26-clang";fi
  mkdir -p "$out/$abi"
  go build -modfile="$mod/phone.mod" -buildmode=c-shared -trimpath -ldflags="-s -w -extldflags=-Wl,-z,max-page-size=16384" -o "$out/$abi/libdirectcheck.so" ./diag/jni
  "$ndk/llvm-nm" -D "$out/$abi/libdirectcheck.so" |grep ' T Java_com_'
done
