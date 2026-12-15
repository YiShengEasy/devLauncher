import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest


FAKE = """
from pathlib import Path
import socket, sys, time

name, port = sys.argv[1:]
def record(event):
    with open("events", "a") as f:
        print(event, file=f)

record(name)
if name == "fail":
    sys.exit(13)
if name == "api":
    time.sleep(0.35)
with socket.socket() as server:
    server.bind(("127.0.0.1", int(port)))
    server.listen()
    record(name + "-ready")
    server.settimeout(0.1)
    deadline = time.monotonic() + 9
    while Path("fake.py").exists() and time.monotonic() < deadline:
        try:
            server.accept()[0].close()
        except socket.timeout:
            pass
"""


class LaunchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        shutil.copyfile(Path(__file__).with_name("launch.py"), self.root / "launch.py")
        (self.root / "fake.py").write_text(FAKE, encoding="utf-8")
        self.sockets = [socket.socket(), socket.socket()]
        for sock in self.sockets:
            self.addCleanup(sock.close)
            sock.bind(("127.0.0.1", 0))
        self.ports = [sock.getsockname()[1] for sock in self.sockets]

    def launch(self, *args, fail=False, busy=False, override=None):
        services = [
            {"name": name, "cwd": ".", "port": port, "timeout": 3,
             "command": [sys.executable, "fake.py", name, str(port)]}
            for name, port in zip(("api", "fail" if fail else "web"), self.ports)
        ]
        demo = {"root": str(self.root), "plans": {"local": {"services": services}}}
        if override:
            override(demo["plans"]["local"])
        (self.root / "profiles.local.json").write_text(
            json.dumps({"projects": {"demo": demo}}), encoding="utf-8")
        self.sockets[0].close()
        if busy:
            self.sockets[1].listen()
        else:
            self.sockets[1].close()
        proc = subprocess.Popen(
            [sys.executable, "launch.py", "demo", *args], cwd=self.root,
            env={**os.environ, "HOME": str(self.root)}, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.stop, proc)
        return proc

    def stop(self, proc):
        (self.root / "fake.py").unlink(missing_ok=True)
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1)

    def events(self):
        path = self.root / "events"
        return path.read_text(encoding="utf-8").splitlines() if path.exists() else []

    def listening(self, port):
        with socket.socket() as sock:
            sock.settimeout(0.1)
            return sock.connect_ex(("127.0.0.1", port)) == 0

    def test_preview_never_executes(self):
        self.assertEqual(self.launch().wait(timeout=2), 0)
        self.assertEqual(self.events(), [])

    def test_missing_requirement_only_blocks_services_being_started(self):
        def missing(plan):
            plan["services"][1]["requires"] = ["missing-file"]

        self.assertEqual(self.launch("--service", "1", override=missing).wait(timeout=3), 0)
        self.assertNotEqual(self.launch("--service", "2", override=missing).wait(timeout=3), 0)
        self.assertNotEqual(self.launch(override=missing).wait(timeout=3), 0)
        self.assertEqual(self.events(), [])

    def test_wait_for_first_service_and_clean_up_on_sigterm(self):
        proc = self.launch("--plan", "local", "--start")
        deadline = time.monotonic() + 4
        while "web-ready" not in self.events() and time.monotonic() < deadline and proc.poll() is None:
            time.sleep(0.05)
        self.assertEqual(self.events(), ["api", "api-ready", "web", "web-ready"])
        self.assertTrue(all(map(self.listening, self.ports)))
        proc.terminate()
        proc.wait(timeout=4)
        self.assertFalse(any(map(self.listening, self.ports)))

    def test_busy_second_port_prevents_any_start(self):
        self.assertNotEqual(self.launch("--start", busy=True).wait(timeout=2), 0)
        self.assertEqual(self.events(), [])
        self.assertTrue(self.listening(self.ports[1]))

    def test_second_failure_stops_first_service(self):
        self.assertEqual(self.launch("--start", fail=True).wait(timeout=5), 13)
        self.assertEqual(self.events(), ["api", "api-ready", "fail"])
        self.assertFalse(any(map(self.listening, self.ports)))

    def test_managed_service_isolated_start_verification_and_hangup(self):
        import signal
        proc = self.launch("--service", "1", "--start")
        deadline = time.monotonic() + 4
        while not self.listening(self.ports[0]) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(self.listening(self.ports[1]))
        self.assertEqual(self.launch("--service", "1", "--verify").wait(timeout=5), 0)
        self.assertEqual(self.events(), ["api", "api-ready"])
        proc.send_signal(signal.SIGHUP)
        proc.wait(timeout=4)
        self.assertFalse(self.listening(self.ports[0]))

    def test_changed_digest_and_bad_service_do_not_start_anything(self):
        for args in [("--digest", "bad", "--plan", "local"), ("--service", "0"),
                     ("--service", "3"), ("--verify",)]:
            with self.subTest(args=args):
                self.assertNotEqual(self.launch(*args, "--start").wait(timeout=3), 0)
        self.assertEqual(self.events(), [])

    def test_config_argument_and_env_are_passed_without_shell_expansion(self):
        path = self.root / "测试 $(echo hello).yaml"
        path.touch()

        def bind(plan):
            plan["config"] = {"env": "DEMO_CONFIG", "selectable": True, "extensions": [".yaml"]}
            service = plan["services"][0]
            record = "import sys, os, pathlib; pathlib.Path(sys.argv[1]).write_text(sys.argv[2] + os.environ['DEMO_CONFIG'])"
            service.update(passConfig=True,
                           before=[[sys.executable, "-c", record, "check", "{config}"]],
                           command=[sys.executable, "-c", record, "exec", "{config}"])

        # An exit code of 0 without a listener must still fail.
        self.assertNotEqual(self.launch("--config", path.name, "--start", override=bind).wait(timeout=5), 0)
        for step in ("check", "exec"):
            self.assertEqual((self.root / step).read_text(), str(path.resolve()) * 2)
        self.assertEqual(self.events(), [])

    def test_no_fallback_to_another_environment_or_unbound_config(self):
        for args in [("--plan", "other"), ("--config", "fake.py"), ("--reuse",), ("--sta",)]:
            with self.subTest(args=args):
                self.assertNotEqual(self.launch(*args, "--start").wait(timeout=3), 0)
        self.assertEqual(self.events(), [])

    def test_reuse_preserves_existing_http_service_and_checks_identity(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"service":"demo"}')

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def bind(plan):
            plan["services"] = [dict(name="existing", cwd=os.getcwd(), port=server.server_port,
                                     command=[sys.executable, "-c", "raise SystemExit(42)"],
                                     reuse=True, health={"path": "/health", "expect": {"ok": True, "service": expected}})]

        expected = "demo"
        self.assertNotEqual(self.launch("--start", override=bind).wait(timeout=3), 0)
        self.assertEqual(self.launch("--start", "--reuse", override=bind).wait(timeout=4), 0)
        expected = "different"
        self.assertNotEqual(self.launch("--start", "--reuse", override=bind).wait(timeout=3), 0)
        self.assertTrue(self.listening(server.server_port))


class GoIniTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "demo project"
        (self.root / "custom" / "staging").mkdir(parents=True)
        (self.root / "main.go").touch()
        (self.root / "go.mod").touch()
        (self.root / "vendor").mkdir()
        (self.root / "static").mkdir()
        (self.root / "static" / "asset").touch()
        self.original = self.root / "custom/app.ini"
        self.original.write_text("local")
        self.selected = self.root / "custom/staging/app.ini"
        self.selected.write_text("selected")
        self.go = self.root / "go"
        self.go.write_text("""#!/bin/sh
set -eu
test "$1" = build
if test -d vendor; then
    test "$2" = -mod=vendor
else
    test "$2" = -mod=readonly
fi
test "$3" = -o
test "$5" = .
test -f main.go
cp fixture "$4"
chmod +x "$4"
""")
        self.go.chmod(0o700)

    def invoke(self, file, *args):
        script = Path(__file__).resolve().with_name("go_ini.py")
        return subprocess.run([sys.executable, "-I", str(script), str(file), *args], cwd=self.root,
                              env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
                                   "DEMO_HTTP_PORT": "9999", "OTHER_VAR": "retained"}, capture_output=True, timeout=5)

    def test_reads_only_selected_ini_and_removes_private_working_directory(self):
        (self.root / "fixture").write_text("""#!/bin/sh
set -eu
test -z "${DEMO_HTTP_PORT:-}"
test "$OTHER_VAR" = retained
test -e static/asset
test -L custom/app.ini
test "$(cat custom/app.ini)" = selected
test "$(cat ../../custom/app.ini)" = local
exit 23
""")
        result = self.invoke(self.selected, "--clear-env-prefix", "DEMO_")
        self.assertEqual(result.returncode, 23, result.stderr)
        self.assertEqual(self.original.read_text(), "local")
        self.assertEqual(self.selected.read_text(), "selected")
        self.assertFalse(list((self.root / "tmp").iterdir()))

    def test_nonvendored_module_inherits_environment_by_default(self):
        (self.root / "vendor").rmdir()
        (self.root / "fixture").write_text('#!/bin/sh\ntest "$DEMO_HTTP_PORT" = 9999\n')
        result = self.invoke(self.selected)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(list((self.root / "tmp").iterdir()))

    def test_rejects_outside_ini_and_redirected_runtime_before_build(self):
        outside = self.root.parent / "outside.ini"
        outside.touch()
        self.go.write_text("#!/bin/sh\ntouch built\nexit 51\n")
        (self.root / "redirect.ini").symlink_to(outside)
        for path in [outside, self.root / "redirect.ini", self.root / "main.go"]:
            self.assertNotEqual(self.invoke(path).returncode, 0)
        self.assertNotEqual(self.invoke(self.selected, "--clear-env-prefix", "").returncode, 0)
        (self.root / "tmp").symlink_to(self.root.parent, target_is_directory=True)
        self.assertNotEqual(self.invoke(self.selected).returncode, 0)
        self.assertFalse((self.root / "built").exists())


if __name__ == "__main__":
    unittest.main()
