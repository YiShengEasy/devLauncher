from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import check_desktop
import launch


class DesktopPreflight(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.catalog = self.root / "profiles.local.json"
        self.service = {"name": "service", "port": 3456,
                        "command": [sys.executable, "-c", "open('should-never-run','w')", "private-argument"]}
        self.data = {"root": str(self.root), "plans": {"local": {"services": [self.service]}}}
        self.target = {"type": "local", "catalog": str(self.catalog), "profile": "demo", "plan": "local"}
        self.binding = {"stepId": "local-1", "planId": "id", "worktree": str(self.root)}
        self.project = {"name": "demo", "launchPlans": [{"name": "local", "id": "id", "target": self.target}],
                        "services": [{"launch": self.binding, "port": 3456}]}

    def audit(self):
        self.catalog.write_text(json.dumps({"projects": {"demo": self.data}}), encoding="utf-8")
        output = StringIO()
        with redirect_stdout(output):
            result = check_desktop.audit({"projects": [self.project]})
        self.assertNotIn("private-argument", output.getvalue())
        self.assertFalse((self.root / "should-never-run").exists())
        return result

    def test_only_reads_bindings_and_detects_drift(self):
        self.target["digest"] = launch.plan_digest(self.data, "local")
        self.assertTrue(self.audit())
        self.binding["stepId"] = "local-2"
        self.assertFalse(self.audit())
        self.binding["stepId"] = "local-1"
        self.target["digest"] = "stale"
        self.assertFalse(self.audit())

    def test_known_ini_adapter_checks_go_but_preserves_custom_commands(self):
        helper = self.root / "helper.py"
        helper.write_bytes(Path(__file__).with_name("iotda_ini.py").read_bytes())
        args = ["python3", "-I", helper.name, "{config}"]
        service = {"cwd": self.root, "command": args, "commands": [args]}
        self.assertEqual(list(check_desktop.desktop_tools(service)), ["go"])
        helper.write_bytes(b"# custom")
        self.assertEqual(list(check_desktop.desktop_tools(service)), ["python3"])

    def test_unavailable_executable_or_config_fails_without_starting(self):
        self.service["command"][0] = "./unknown"
        self.target["digest"] = launch.plan_digest(self.data, "local")
        self.assertFalse(self.audit())
        self.service["command"][0] = sys.executable
        self.data["plans"]["local"]["config"] = {"file": "missing.ini"}
        self.target["digest"] = launch.plan_digest(self.data, "local")
        self.assertFalse(self.audit())
