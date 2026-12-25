#!/bin/sh
# This whole script also works with curl | sh, without a prior checkout.
set -eu
exec python3 - "$0" "$@" <<'PY'
import hashlib, json, os, re, shutil, sys, tempfile, urllib.request, zipfile
from pathlib import Path

os.umask(0o077)
script = Path(sys.argv[1]).absolute()
args = sys.argv[2:]
local = script.name == 'install.sh' and script.is_file()
root = script.parent if local else Path(os.getenv('DL_INSTALL_DIR', './devlauncher-server')).resolve()
legacy_upgrade = args[:1]==['update'] and (root/'compose.yaml').is_file() and (root/'deploy.sh').is_file()
if not local and not legacy_upgrade and root.exists() and not (root/'install.sh').is_file() and any(root.iterdir()):
    sys.exit('Target directory is not empty. Set DL_INSTALL_DIR to a separate directory.')
source = root
if '--source' in args:
    index = args.index('--source')
    if index+1 == len(args):
        sys.exit('--source requires a local source directory')
    source = Path(args[index+1]).resolve()
    del args[index:index+2]
elif not local or args[:1] == ['update']:
    github = 'https://github.com/YiShengEasy/devLauncher/releases/download/'
    version = '0.5.0'
    if args[:1] == ['update']:
        with urllib.request.urlopen('https://api.github.com/repos/YiShengEasy/devLauncher/releases/latest', timeout=30) as resp:
            tag = json.load(resp)['tag_name']
        if not re.fullmatch(r'desktop-[0-9]+\.[0-9]+\.[0-9]+', tag):
            sys.exit('Unexpected release tag')
        version = tag[8:]
        if tuple(map(int,version.split('.'))) < (0,5,0):
            sys.exit('No compatible update')
    url = github+'desktop-'+version+'/'
    asset = 'DevLauncher-Server_'+version+'.zip'
    print('Downloading',asset,flush=True)
    with urllib.request.urlopen(url+'SHA256SUMS.txt',timeout=30) as resp:
        matches = [line.split()[0] for line in resp.read().decode().splitlines()
                   if len(line.split())==2 and line.split()[1].lstrip('*')==asset]
    with tempfile.TemporaryFile() as f:
        with urllib.request.urlopen(url+asset,timeout=90) as resp:
            shutil.copyfileobj(resp,f)
        f.seek(0)
        if matches != [hashlib.sha256(f.read()).hexdigest()]:
            sys.exit('SHA-256 mismatch')
        with zipfile.ZipFile(f) as z:
            if any(not entry.startswith('devlauncher-server/') or '..' in Path(entry).parts for entry in z.namelist()):
                sys.exit('Invalid archive')
            releases=root/'.local/releases'
            releases.mkdir(parents=True,exist_ok=True)
            dest=Path(tempfile.mkdtemp(prefix=version+'-',dir=releases))
            z.extractall(dest)
            source=dest/'devlauncher-server'
elif (root/'.local/current').exists():
    source=Path((root/'.local/current').read_text('utf8').strip())
if source != root and not source.is_relative_to(root) and not local and not legacy_upgrade:
    sys.exit('Use a trusted local install.sh for --source')
if not (source/'installer.py').is_file():
    sys.exit('Missing installer.py. Specify the extracted 0.5.0+ directory with --source.')
os.execv(sys.executable,[sys.executable,'-u',str(source/'installer.py'),str(root),*args])
PY
