"""HTTP-01 enrollment and renewal without the host Docker socket."""
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
from pathlib import Path
import ipaddress
import os
import subprocess
import threading

from cryptography import x509
from cryptography.hazmat.primitives import serialization as pem

TLS = Path('/tls')
LIVE = Path('/etc/letsencrypt/live/devlauncher')


def identifiers(env):
    ip = env['PUBLIC_IP']
    host = env['REMOTE_HOST']
    if host == ip:
        return ['--preferred-profile', 'shortlived', '--ip-address', ip], {x509.IPAddress(ipaddress.IPv4Address(ip))}
    if not host or ':' in host or host.startswith('-'):
        raise ValueError('invalid host')
    return ['-d', host], {x509.DNSName(host)}


def publish(expected, owner, source=None):
    live = source or LIVE
    chain = (live/'fullchain.pem').read_bytes()
    private = (live/'privkey.pem').read_bytes()
    cert = x509.load_pem_x509_certificate(chain)
    key = pem.load_pem_private_key(private, password=None)
    fmt = (pem.Encoding.DER, pem.PublicFormat.SubjectPublicKeyInfo)
    if cert.public_key().public_bytes(*fmt) != key.public_key().public_bytes(*fmt):
        raise ValueError('key mismatch')
    names = set(cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value)
    if source and len(expected)==1:
        target = next(iter(expected))
        if isinstance(target, x509.DNSName) and x509.DNSName("*."+target.value.split(".",1)[1]) in names:
            names.add(target)
    if not expected.issubset(names) or (not source and names != expected):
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
