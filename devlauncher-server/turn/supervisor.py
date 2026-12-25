"""Own only the relay container's network namespace. Run coturn unprivileged."""
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import signal
import socket
import subprocess
import time

base = Path('/run/devlauncher-connect')
pause = base / 'turn-paused'
key = base / 'turn_secret'
ready = Path('/run/turn-ready')
user = pwd.getpwnam('turnserver')


def nft(*args, script=None):
    return subprocess.check_output(['nft', *args], input=script, text=True)


def sample():
    rules = json.loads(nft('-j', 'list', 'chain', 'inet', 'dlturn', 'outbound'))
    seen = [expr['counter']['bytes'] for item in rules['nftables']
            for expr in item.get('rule', {}).get('expr', []) if 'counter' in expr]
    if len(seen) != 2:
        raise RuntimeError('missing relay counters')
    return seen


def configure():
    public = ipaddress.IPv4Address(os.environ['PUBLIC_IP'])
    local = ipaddress.IPv4Address(socket.gethostbyname(socket.gethostname()))
    host = os.environ['TURN_HOST']
    if not re.fullmatch('[a-z0-9.-]+', host):
        raise ValueError('invalid TURN_HOST')
    rate = int(os.environ['TURN_BYTES_PER_SECOND'])
    if not 10000 <= rate <= 1000000000:
        raise ValueError('invalid egress budget')
    if not key.exists():
        tmp = key.with_suffix('.tmp')
        tmp.write_text(secrets.token_hex(32))
        tmp.chmod(0o400)
        os.chown(tmp, 65532, 65532)
        tmp.replace(key)
    secret = key.read_text()
    if not re.fullmatch('[a-f0-9]{64}', secret):
        raise ValueError('invalid local relay secret')
    if 'table inet dlturn' in nft('list', 'tables').splitlines():
        nft('delete', 'table', 'inet', 'dlturn')
    nft('-f', '-', script=f"""table inet dlturn {{
 chain outbound {{
  type filter hook output priority 5; policy accept;
  oifname != "lo" meta skuid {user.pw_uid} counter limit rate over {rate} bytes/second burst 64 kbytes counter drop
 }}
}}
""")
    # Only the child receives copies of the PEMs. It cannot read the shared volume.
    root = Path('/run/coturn-local')
    root.mkdir(exist_ok=True)
    os.chown(root, user.pw_uid, user.pw_gid)
    for name in ('fullchain.pem', 'privkey.pem'):
        dest = root / name
        dest.write_bytes((Path('/tls') / name).read_bytes())
        os.chown(dest, user.pw_uid, user.pw_gid)
    config = root / 'turn.conf'
    config.write_text(f"""listening-ip={local}
relay-ip={local}
external-ip={public}/{local}
listening-port=3478
tls-listening-port=5349
min-port=49160
max-port=49257
realm={host}
use-auth-secret
static-auth-secret={secret}
fingerprint
no-cli
no-multicast-peers
no-tcp-relay
no-dtls
no-tlsv1
no-tlsv1_1
no-software-attribute
user-quota=8
total-quota=24
max-allocate-lifetime=120
cert={root}/fullchain.pem
pkey={root}/privkey.pem
pidfile={root}/turn.pid
userdb={root}/turn.sqlite
log-file=stdout
simple-log
""")
    with config.open('a') as out:
        for cidr in ('0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8',
                     '169.254.0.0/16','172.16.0.0/12','192.168.0.0/16',
                     '198.18.0.0/15','224.0.0.0/3',str(public)):
            net = ipaddress.ip_network(cidr)
            print(f'denied-peer-ip={net.network_address}-{net.broadcast_address}', file=out)
    os.chown(config, user.pw_uid, user.pw_gid)
    return config, str(local)


def monitor(proc, addr):
    old = sample()
    hot = until = 0
    for _ in range(30):
        if proc.poll() is not None:
            raise RuntimeError('coturn exited')
        try:
            for port in (3478, 5349):
                with socket.create_connection((addr, port), 1):
                    pass
            break
        except OSError:
            time.sleep(1)
    else:
        raise RuntimeError('coturn startup timeout')
    pause.unlink(missing_ok=True)
    ready.touch()
    while True:
        try:
            raise SystemExit(proc.wait(timeout=10))
        except subprocess.TimeoutExpired:
            pass
        if (Path('/tls/fullchain.pem').read_bytes() !=
                Path('/run/coturn-local/fullchain.pem').read_bytes()):
            print('New certificate published, restarting relay')
            raise SystemExit(0)
        now = sample()
        traffic, lost = [a-b for a,b in zip(now, old)]
        old = now
        hot = hot + 1 if lost > 100000 and lost > traffic * .12 else 0
        if hot >= 3:
            if not until:
                print('Pausing new relay leases')
                pause.touch()
            until = time.monotonic() + 120
        if until and time.monotonic() >= until and not hot:
            pause.unlink(missing_ok=True)
            print('Resuming relay leases')
            until = 0


if __name__ == '__main__':
    os.umask(0o077)
    pause.touch()
    ready.unlink(missing_ok=True)
    if os.getenv('DL_UNIFIED') == '1':
        while not Path('/tls/turn.json').is_file():
            time.sleep(2)
        config = json.loads(Path('/tls/turn.json').read_text())
        os.environ.update({k:config[k] for k in ('PUBLIC_IP', 'TURN_HOST')})
    cfg, ip = configure()
    child = subprocess.Popen(['turnserver', '-c', str(cfg)], user=user.pw_uid,
                             group=user.pw_gid, extra_groups=[])
    def stop(*_):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, stop)
    try:
        monitor(child, ip)
    finally:
        pause.touch()
        ready.unlink(missing_ok=True)
        child.terminate()
        child.wait(timeout=5)
