"""Package a Tauri x64 GNU release built with --no-bundle on macOS."""
import argparse
import json
import re
import struct
import subprocess
from pathlib import Path, PureWindowsPath
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--7z", dest="seven_zip", action="store_true",
                    help="also create and verify a solid 7z archive using bsdtar")
args = parser.parse_args()

app = Path(__file__).resolve().parents[1]
release = (app / "src-tauri/target/x86_64-pc-windows-gnu/release").resolve(strict=True)
version = json.loads((app / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))["version"]
if not re.fullmatch(r"[0-9][0-9A-Za-z.+-]*", version):
    raise ValueError("Invalid release version")
output = release / f"DevLauncher_{version}_windows_x64.zip"


def verify_seven_zip(source, target, directory):
    # Repack only the verified ZIP entries, preserving the renamed main executable.
    subprocess.run(["bsdtar", "--format=7zip", "-cf", target, f"@{source}"], check=True)
    listing = subprocess.check_output(["bsdtar", "-tf", target], text=True).splitlines()
    with ZipFile(source) as archive:
        if sorted(listing) != sorted(archive.namelist()):
            raise ValueError("Unexpected 7z contents")
        directory.mkdir()
        subprocess.run(["bsdtar", "-xf", target, "-C", directory], check=True)
        for name in archive.namelist():
            if (directory / name).read_bytes() != archive.read(name):
                raise ValueError(f"7z content mismatch: {name}")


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

with TemporaryDirectory(dir=release) as temp:
    temporary = Path(temp) / output.name
    with ZipFile(temporary, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for name, path in files.items():
            # Reject symlink escapes and names that change meaning on Windows.
            path.resolve(strict=True).relative_to(release)
            if (PureWindowsPath(name).as_posix() != name or ":" in name
                    or any(part in ("", ".", "..") or part.endswith((" ", "."))
                           for part in name.split("/")) or not name.isprintable()):
                raise ValueError(f"Unsafe archive path: {name!r}")
            archive.write(path, name)
    with ZipFile(temporary) as archive:
        bad = archive.testzip()
        if bad or archive.namelist() != list(files):
            raise ValueError(f"Invalid Windows archive: {bad or 'unexpected contents'}")
    if args.seven_zip:
        seven_zip = temporary.with_suffix(".7z")
        verify_seven_zip(temporary, seven_zip, Path(temp) / "verify")
    for package in ([temporary, seven_zip] if args.seven_zip else [temporary]):
        destination = release / package.name
        package.replace(destination)
        print(destination, destination.stat().st_size)
