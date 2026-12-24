"""Exercise generated relay configuration without host firewall or real secrets."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('supervisor', Path(__file__).with_name('supervisor.py'))
relay = importlib.util.module_from_spec(spec)
with patch('pwd.getpwnam', return_value=SimpleNamespace(pw_uid=123, pw_gid=123)):
    spec.loader.exec_module(relay)


class RelayTest(unittest.TestCase):
    def test_config(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tls = root / 'tls'
            tls.mkdir()
            for name in ('fullchain.pem', 'privkey.pem'):
                (tls / name).write_text('fixture')
            rules = []
            def nft(*args, script=None):
                if script:
                    rules.append(script)
                return ''
            def local_path(name):
                return root / name.lstrip('/')
            (root/'run').mkdir()
            env = dict(TURN_HOST='turn.devlauncher.test', PUBLIC_IP='192.0.2.66', TURN_BYTES_PER_SECOND='210000')
            with patch.dict(os.environ, env), patch.object(relay, 'key', root/'key'), \
                    patch.object(relay, 'nft', nft), patch.object(relay, 'Path', local_path), \
                    patch('socket.gethostbyname', return_value='172.30.1.2'), patch('os.chown'):
                path, _ = relay.configure()
                original = relay.key.read_text()
                self.assertEqual(len(original), 64)
                relay.configure()
                self.assertEqual(original, relay.key.read_text())
                config = path.read_text()
                self.assertIn('external-ip=192.0.2.66/172.30.1.2', config)
                self.assertIn('max-port=49257', config)
                self.assertIn('static-auth-secret=' + original, config)
                self.assertIn('210000 bytes/second', rules[0])
                self.assertNotIn(original, rules[0])

    def test_pause_and_resume(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Mock()
            proc.poll.return_value = None
            proc.wait.side_effect = [subprocess.TimeoutExpired('test', 10)] * 4 + [0]
            samples = [(0,0),(200000,150000),(400000,300000),(600000,450000),(601000,450000)]
            pause = Path(directory)/'paused'
            with patch.object(relay, 'pause', pause), patch.object(relay, 'ready', Path(directory)/'ready'), \
                    patch('socket.create_connection'), patch.object(Path, 'read_bytes', return_value=b'cert'), patch.object(relay, 'sample', side_effect=samples), \
                    patch('time.monotonic', side_effect=[10,11,132]), self.assertRaises(SystemExit):
                relay.monitor(proc, '127.0.0.1')
            self.assertFalse(pause.exists())


if __name__ == '__main__':
    unittest.main()
