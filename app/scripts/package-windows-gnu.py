"""Package a Tauri x64 GNU release built with --no-bundle on macOS."""
import json
import struct
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

app = Path(__file__).resolve().parents[1]
release = app / "src-tauri/target/x86_64-pc-windows-gnu/release"
version = json.loads((app / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))["version"]
output = release / f"DevLauncher_{version}_windows_x64.zip"

# webview2-com-sys uses a dynamic loader for GNU and a static one for MSVC.
files = {}
for name in ("app.exe", "WebView2Loader.dll", "devlauncherctl.exe", "devlauncher_native_host.exe"):
    path = release / name
    with path.open("rb") as binary:
        binary.seek(60)
        binary.seek(struct.unpack("<I", binary.read(4))[0])
        if binary.read(6) != b"PE\0\0\x64\x86":
            raise ValueError(f"Expected a Windows x64 binary: {path}")
    files["DevLauncher.exe" if name == "app.exe" else name] = path

remote = release / "codex-remote"
for required in ("dist/index.html", "service.mjs", "node_modules/ws/package.json", "server/main.mjs"):
    if not (remote / required).is_file():
        raise FileNotFoundError(remote / required)
# Only include Windows resources. The host build also produces a macOS RTC binary.
for pattern in ("*.mjs", "wrtc.cjs", "server/*.mjs", "dist/**/*", "node_modules/ws/**/*"):
    for path in sorted(remote.glob(pattern)):
        if path.is_file() and not path.name.startswith("."):
            files[path.relative_to(release).as_posix()] = path

temporary = output.with_suffix(".zip.part")
with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
    for name, path in files.items():
        archive.write(path, name)
with ZipFile(temporary) as archive:
    bad = archive.testzip()
    if bad or archive.namelist() != list(files):
        raise ValueError(f"Invalid Windows archive: {bad or 'unexpected contents'}")
temporary.replace(output)
print(output, output.stat().st_size)
