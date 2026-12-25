"""Container entrypoint. Keep ACME account files out of the web process."""
import json
import os
import signal
import sys
import subprocess
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
import renew

DATA = Path('/data')
TLS = Path('/tls')
RELAY = Path('/run/devlauncher-connect')
SETUP = DATA / 'setup.json'
UID = 65532


def bootstrap_cert():
    now = datetime.now(timezone.utc)
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'DevLauncher Setup')])
    cert = (x509.CertificateBuilder().issuer_name(name).subject_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
            .sign(key, hashes.SHA256()))
    for filename, content in [
        ('privkey.pem', key.private_bytes(serialization.Encoding.PEM,
         serialization.PrivateFormat.PKCS8, serialization.NoEncryption())),
        ('fullchain.pem', cert.public_bytes(serialization.Encoding.PEM))]:
        file = TLS / filename
        file.write_bytes(content)
        file.chmod(0o600)
        os.chown(file, UID, UID)
    print('Setup HTTPS SHA256:', cert.fingerprint(hashes.SHA256()).hex())


def start(turn=False):
    args = ['/usr/local/bin/connect', '-desktop-routes']
    if turn:
        args.extend(['-turn-key', str(RELAY/'turn_secret')])
    return subprocess.Popen(args, user=UID, group=UID, extra_groups=[])


def stop(child):
    child.terminate()
    child.wait(timeout=8)


def run():
    os.umask(0o077)
    for folder in (DATA, TLS, Path('/acme')):
        folder.mkdir(exist_ok=True)
        os.chown(folder, UID if folder == DATA else 0, UID)
        folder.chmod(0o700 if folder == DATA else 0o750)
    os.environ.update(DL_UNIFIED='1', TLS_OWNER=f'{UID}:{UID}', REMOTE_HOST='')
    proxy = os.getenv("DL_PROXY") == "1"
    if not SETUP.exists():
        (TLS / "turn.json").unlink(missing_ok=True)
        if not proxy:
            bootstrap_cert()
        child = start()
        try:
            while not SETUP.exists():
                if child.poll() is not None:
                    raise RuntimeError('setup stopped')
                time.sleep(1)
            time.sleep(1)
        finally:
            stop(child)
    config = json.loads(SETUP.read_text())
    host = config['domain'] or config['ip']
    os.environ.update(REMOTE_HOST=host, TURN_HOST=host, CONNECT_HOST=host,
                      PUBLIC_IP=config['ip'], ACME_EMAIL=config['email'])
    _, expected = renew.identifiers(os.environ)
    turn = os.getenv('DL_TURN') == '1'
    def refresh():
        if proxy:
            renew.publish(expected, (UID, UID), Path('/proxy-tls'))
            return time.monotonic() + 60
        renew.issue(first=True)
        return time.monotonic() + 6 * 3600

    check = float('inf')
    if proxy:
        if turn:
            check = refresh()
    else:
        try:
            renew.publish(expected, (UID, UID))
            check = time.monotonic()
        except (ValueError, FileNotFoundError):
            while True:
                try:
                    check = refresh()
                    break
                except Exception as error:
                    print("Certificate enrollment failed, retrying in 30 minutes:", error)
                    time.sleep(1800)
    if turn:
        temp = TLS/'turn.tmp'
        temp.write_text(json.dumps(dict(PUBLIC_IP=config['ip'], TURN_HOST=host)))
        temp.replace(TLS/'turn.json')
        for _ in range(90):
            if (RELAY/'turn_secret').exists():
                break
            time.sleep(1)
    child = start(turn)
    try:
        while child.poll() is None:
            if time.monotonic() >= check:
                try:
                    check = refresh()
                except Exception as error:
                    print('Certificate check failed:', error)
                    check = time.monotonic() + (60 if proxy else 1800)
            time.sleep(2)
        raise RuntimeError('server stopped')
    finally:
        stop(child)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    run()
