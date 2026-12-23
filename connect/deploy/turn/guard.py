#!/usr/bin/python3
"""Per-UID output guard. Never touch other tables or log the shared secret."""
import grp
import os
from pathlib import Path
import re
import subprocess
import sys
import time

base = Path('/run/devlauncher-connect')
pause = base / 'turn-paused'
rules = Path('/opt/devlauncher-connect/config/turn/guard.nft')

def nft(*args):
    return subprocess.check_output(['/usr/sbin/nft', *args], universal_newlines=True)

def sample():
    chain = nft('list','chain','inet','devlauncher_turn','outbound')
    counts = re.findall(r'counter packets [0-9]+ bytes ([0-9]+)', chain)
    if len(counts) != 2 or 'limit rate over' not in chain or 'drop' not in chain:
        raise RuntimeError('missing TURN guard')
    return tuple(map(int,counts))

def start():
    os.umask(0o077)
    base.mkdir(mode=0o755, exist_ok=True)
    os.chmod(str(base),0o755)
    pause.touch()
    if 'table inet devlauncher_turn' not in nft('list','tables').splitlines():
        nft('-c','-f',str(rules))
        nft('-f',str(rules))
    sample()
    keys = [line.partition(b'=')[2].strip() for line in Path('/etc/coturn/turnserver.conf').read_bytes().splitlines()
            if line.startswith(b'static-auth-secret=')]
    if len(keys)!=1 or len(keys[0])<32:
        raise RuntimeError('Expected one configured TURN secret')
    tmp = base / 'key.new'
    tmp.write_bytes(keys[0])
    os.chown(str(tmp),0,grp.getgrnam('dlconnect').gr_gid)
    tmp.chmod(0o640)
    tmp.replace(base / 'key')
    (base/'turn.env').write_text('TURN_OPTIONS=-turn-key /run/devlauncher-connect/key\n')
    pause.unlink()

def watch():
    old = sample()
    hot = 0
    until = 0
    ticks = 0
    while True:
        time.sleep(10)
        total, lost = sample()
        traffic, excess = total-old[0], lost-old[1]
        old = (total,lost)
        ticks += 1
        if ticks%6==0:
            print('TURN aggregate bytes sent={} dropped={}'.format(total-lost,lost),flush=True)
        hot = hot+1 if excess>100000 and excess>traffic*0.12 else 0
        if hot>=3:
            if not until:
                print('TURN overloaded, pausing new leases for at least 120 seconds',flush=True)
                pause.touch()
            until = time.monotonic()+120
        if until and time.monotonic()>=until and hot==0:
            if pause.exists():
                pause.unlink()
            print('TURN budget recovered',flush=True)
            until = 0

if __name__ == '__main__':
    if sys.argv[1]=='start':
        start()
    else:
        try:
            watch()
        finally:
            pause.touch()
