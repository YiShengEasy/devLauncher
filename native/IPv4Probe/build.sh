#!/bin/bash
set -euo pipefail
umask 077

cd "$(dirname "$0")"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
tools="$sdk/build-tools/35.0.0"
platform="$sdk/platforms/android-35/android.jar"
if [[ -z "${JAVA_HOME:-}" ]]; then
    JAVA_HOME=$(/usr/libexec/java_home -v 17)
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

out="$PWD/../../release-assets/IPv4Probe"
mkdir -p "$out"
work=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes"
"$tools/aapt2" compile --dir res -o "$work/resources.zip"
"$tools/aapt2" link -I "$platform" --manifest AndroidManifest.xml -o "$work/app.apk" "$work/resources.zip"
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$platform:$tools/core-lambda-stubs.jar" \
    -d "$work/classes" MainActivity.java
"$tools/d8" --min-api 26 --lib "$platform" --output "$work" \
    "$work/classes/com/easyxuan/ipv4probe/"*.class
zip -q -j "$work/app.apk" "$work/classes.dex"
(
    cd "$out/.libs"
    libs=(lib/arm64-v8a/libdirectcheck.so)
    if [[ -f lib/armeabi-v7a/libdirectcheck.so ]]; then
        libs+=(lib/armeabi-v7a/libdirectcheck.so)
    fi
    # The installer extracts compressed JNI libraries. Check ELF page alignment too.
    python3 - "${libs[@]}" <<'PY'
import struct,sys
for path in sys.argv[1:]:
    with open(path, 'rb') as so:
        h=so.read(64)
        bits,machine=(2,183) if 'arm64-v8a' in path else (1,40)
        if h[:6]!=b'\x7fELF'+bytes([bits,1]) or struct.unpack_from('<HH',h,16)!=(3,machine):
            sys.exit(path+': unexpected ELF or ABI')
        fmt,header,offset,align=('<Q',32,54,48) if bits==2 else ('<I',28,42,28)
        base=struct.unpack_from(fmt,h,header)[0]
        size,count=struct.unpack_from('<HH',h,offset)
        segments=[]
        for i in range(count):
            so.seek(base+i*size)
            program=so.read(size)
            if struct.unpack_from('<I',program)[0]==1:
                segments.append(struct.unpack_from(fmt,program,align)[0])
        if not segments or min(segments)<16384:
            sys.exit(path+': rebuild with -Wl,-z,max-page-size=16384')
PY
    zip -q -9 "$work/app.apk" "${libs[@]}"
)
"$tools/zipalign" -f -P 16 4 "$work/app.apk" "$work/aligned.apk"

# Local test signing only. Keep this directory private and distribute just the APK.
keys="$out/.signing"
mkdir -p "$keys"
chmod 700 "$keys"
if [[ ! -e "$keys/test.p12" ]]; then
    openssl rand -hex 32 > "$keys/password"
    keytool -genkeypair -storetype PKCS12 -keystore "$keys/test.p12" \
        -storepass:file "$keys/password" -alias probe -keyalg RSA -keysize 3072 \
        -validity 3650 -dname "CN=Local IPv4 Probe Test"
fi
"$tools/apksigner" sign --ks "$keys/test.p12" --ks-key-alias probe \
    --ks-pass "file:$keys/password" --v4-signing-enabled false \
    --out "$work/DirectCheck.apk" "$work/aligned.apk"
"$tools/apksigner" verify --verbose "$work/DirectCheck.apk"
"$tools/zipalign" -c -P 16 4 "$work/DirectCheck.apk"
if [[ -s "$out/DirectCheck.apk" ]]; then
    signer() { "$tools/apksigner" verify --print-certs "$1" | grep 'certificate SHA-256 digest:'; }
    old=$(signer "$out/DirectCheck.apk")
    new=$(signer "$work/DirectCheck.apk")
    [[ -n "$old" && "$old" == "$new" ]] || { echo 'APK upgrade signer mismatch' >&2; exit 1; }
fi
chmod 644 "$work/DirectCheck.apk"
mv "$work/DirectCheck.apk" "$out/DirectCheck.apk"
shasum -a 256 "$out/DirectCheck.apk"
