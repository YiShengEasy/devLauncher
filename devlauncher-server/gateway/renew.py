"""HTTP-01 enrollment and renewal without the host Docker socket."""
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
from pathlib import Path
import ipaddress
import os
import subprocess
import sys
import threading
import time

from cryptography import x509
from cryptography.hazmat.primitives import serialization as pem

TLS = Path('/tls')
LIVE = Path('/etc/letsencrypt/live/devlauncher')


def identifiers(env):
    ip = env['PUBLIC_IP']
    names = [env[key] for key in ('CONNECT_HOST', 'REMOTE_HOST', 'TURN_HOST')]
    if names == [ip + ':8443', ip, ip]:
        return ['--preferred-profile', 'shortlived', '--ip-address', ip], {x509.IPAddress(ipaddress.IPv4Address(ip))}
    if len(set(names)) != 3 or ip in names or any(':' in name for name in names):
        raise ValueError('inconsistent hosts')
    return [arg for name in names for arg in ('-d', name)], {x509.DNSName(name) for name in names}


def publish(expected, owner):
    chain = (LIVE/'fullchain.pem').read_bytes()
    private = (LIVE/'privkey.pem').read_bytes()
    cert = x509.load_pem_x509_certificate(chain)
    key = pem.load_pem_private_key(private, password=None)
    fmt = (pem.Encoding.DER, pem.PublicFormat.SubjectPublicKeyInfo)
    if cert.public_key().public_bytes(*fmt) != key.public_key().public_bytes(*fmt):
        raise ValueError('key mismatch')
    if set(cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value) != expected:
        raise ValueError('unexpected certificate names')
    expiry = cert.not_valid_after_utc if hasattr(cert, 'not_valid_after_utc') else cert.not_valid_after.replace(tzinfo=timezone.utc)
    if expiry <= datetime.now(timezone.utc):
        raise ValueError('expired certificate')
    for name, content in [('privkey.pem', private), ('fullchain.pem', chain)]:
        dest = TLS/name
        if dest.exists() and dest.read_bytes() == content:
            continue
        tmp = TLS/(name + '.new')
        tmp.touch(mode=0o600)
        tmp.write_bytes(content)
        tmp.chmod(0o600)
        os.chown(tmp, *owner)
        tmp.replace(dest)
    print('TLS valid through', expiry.isoformat())


def issue(first=False):
    args, expected = identifiers(os.environ)
    email = os.environ['ACME_EMAIL']
    if not email:
        raise ValueError('ACME_EMAIL required')
    server = None
    if first:
        server = ThreadingHTTPServer(('0.0.0.0', 80), partial(SimpleHTTPRequestHandler, directory='/acme'))
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        subprocess.run(['certbot', 'certonly', '--non-interactive', '--agree-tos',
                        '--keep-until-expiring', '--webroot', '-w', '/acme',
                        '--cert-name', 'devlauncher', '--email', email, *args],
                       check=True, timeout=600)
        publish(expected, tuple(map(int, os.environ['TLS_OWNER'].split(':'))))
    finally:
        if server:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    os.umask(0o022)
    if sys.argv[1] == 'watch':
        while True:
            try:
                issue()
                time.sleep(6 * 3600)
            except Exception as err:
                print('Renewal check failed, retrying in 30 minutes:', err, file=sys.stderr)
                time.sleep(1800)
    else:
        issue(sys.argv[1] == 'first')
