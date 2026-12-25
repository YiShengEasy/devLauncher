"""Local certificate fixtures and simulated ACME. No public issuance."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import renew


class Enrollment(unittest.TestCase):
    def test_renewal(self):
        for ip_only in (False, True):
            ip = '192.0.2.88'
            hosts = [ip if ip_only else 'desk.devlauncher.test']*3
            env = dict(zip(('CONNECT_HOST','REMOTE_HOST','TURN_HOST'),hosts))
            env.update(ACME_EMAIL='ops@devlauncher.test', PUBLIC_IP=ip, TLS_OWNER=f'{os.getuid()}:{os.getgid()}')
            san = 'IP:' + ip if ip_only else 'DNS:' + hosts[0]
            with self.subTest(ip=ip_only), tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, env):
                base = Path(tmp)
                out = base/'published'
                out.mkdir()
                with patch.object(renew,'LIVE',base), patch.object(renew,'TLS',out):
                    for _ in range(2):
                        subprocess.run(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
                                        '-nodes','-days','1','-subj','/CN=devlauncher.test','-addext','subjectAltName='+san,
                                        '-keyout',str(base/'privkey.pem'),'-out',str(base/'fullchain.pem')],
                                       check=True,stderr=subprocess.DEVNULL)
                        with patch('subprocess.run') as run:
                            renew.issue()
                            args = run.call_args.args[0]
                            self.assertEqual('--ip-address' in args,ip_only)
                            self.assertEqual('shortlived' in args,ip_only)
                            self.assertEqual(args.count('-d'),0 if ip_only else 1)
                        for name in ('privkey.pem','fullchain.pem'):
                            self.assertEqual((base/name).read_bytes(),(out/name).read_bytes())
                            self.assertEqual((out/name).stat().st_mode & 0o777,0o600)
                    old = (out/'privkey.pem').read_bytes()
                    (base/'privkey.pem').write_bytes(b'invalid')
                    with self.assertRaises(ValueError), patch('subprocess.run'):
                        renew.issue()
                    self.assertEqual((out/'privkey.pem').read_bytes(),old)

    def test_setup_cert(self):
        import server
        with tempfile.TemporaryDirectory() as tmp, patch.object(server,'TLS',Path(tmp)),patch('os.chown'),patch('builtins.print'):
            server.bootstrap_cert()
            self.assertEqual((Path(tmp)/'privkey.pem').stat().st_mode & 0o777,0o600)
            self.assertTrue((Path(tmp)/'fullchain.pem').read_bytes().startswith(b'-----BEGIN CERTIFICATE'))

if __name__ == '__main__':
    unittest.main()
