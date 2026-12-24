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
            hosts = [ip + ':8443', ip, ip] if ip_only else [s + '.devlauncher.test' for s in ('connect','remote','turn')]
            env = dict(zip(('CONNECT_HOST','REMOTE_HOST','TURN_HOST'),hosts))
            env.update(ACME_EMAIL='ops@devlauncher.test', PUBLIC_IP=ip, TLS_OWNER=f'{os.getuid()}:{os.getgid()}')
            san = 'IP:' + ip if ip_only else ','.join('DNS:' + name for name in hosts)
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
                            self.assertEqual(args.count('-d'),0 if ip_only else 3)
                        for name in ('privkey.pem','fullchain.pem'):
                            self.assertEqual((base/name).read_bytes(),(out/name).read_bytes())
                            self.assertEqual((out/name).stat().st_mode & 0o777,0o600)
                    old = (out/'privkey.pem').read_bytes()
                    (base/'privkey.pem').write_bytes(b'invalid')
                    with self.assertRaises(ValueError), patch('subprocess.run'):
                        renew.issue()
                    self.assertEqual((out/'privkey.pem').read_bytes(),old)

    def test_route_selection(self):
        source = Path(__file__).with_name('default.conf.template').read_text()
        ip='192.0.2.88'
        for ip_mode in (False,True):
            env = {'PUBLIC_IP':ip, 'REMOTE_HOST':ip if ip_mode else 'remote.devlauncher.test',
                   'CONNECT_HOST':ip+':8443' if ip_mode else 'connect.devlauncher.test',
                   'TURN_HOST':ip if ip_mode else 'turn.devlauncher.test'}
            config = source
            for k,v in env.items():
                config=config.replace('${'+k+'}',v)
            with tempfile.TemporaryDirectory() as tmp:
                target=Path(tmp)/'gateway.conf'
                target.write_text(config)
                subprocess.run(['sh',str(Path(__file__).with_name('40-routing.sh')),str(target)],
                               env={**os.environ,**env},check=True)
                rendered=target.read_text()
                self.assertEqual('listen 8443 ssl' in rendered,ip_mode)
                self.assertEqual('ssl_reject_handshake' in rendered,not ip_mode)
                self.assertEqual('$ssl_server_name' in rendered,not ip_mode)
                self.assertIn("proxy_set_header Host "+env['CONNECT_HOST']+";",rendered)
                self.assertIn('"connect":"https://'+env['CONNECT_HOST']+'"',rendered)


if __name__ == '__main__':
    unittest.main()
