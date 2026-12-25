import argparse
import unittest
from unittest.mock import patch
import installer


def args(**values):
    return argparse.Namespace(
        **dict(
            dict(
                mode=None,
                port=None,
                http_port=None,
                public_port=None,
                performance=None,
                tls_dir=None,
            ),
            **values,
        )
    )


@patch("installer.run", return_value="")
class ConfigTest(unittest.TestCase):
    @patch("installer.occupied", return_value=False)
    def test_auto(self, _, docker):
        a = installer.select(args(), {}, {})
        self.assertEqual(
            (a["port"], a["public"], a["mode"]), (17443, 17443, "standalone")
        )
        docker.return_value = "0.0.0.0:80->80/tcp, [::]:17443->443/tcp"
        a = installer.select(args(), {}, {})
        self.assertEqual((a["port"], a["public"], a["mode"]), (17444, 443, "proxy"))
        with self.assertRaises(SystemExit):
            installer.select(args(port=17443), {}, {})
        with self.assertRaises(SystemExit):
            installer.select(args(mode="standalone"), {}, {})
        a = installer.select(args(mode="standalone", port=9443, http_port=8080), {}, {})
        self.assertEqual((a["public"], a["http"]), (9443, 8080))

    @patch("installer.occupied", return_value=True)
    def test_reuse(self, _, docker):
        existing = {
            "server": {
                "NetworkSettings": {
                    "Ports": {
                        "443/tcp": [{"HostPort": "443"}],
                        "80/tcp": [{"HostPort": "80"}],
                    }
                }
            }
        }
        a = installer.select(
            args(), installer.previous_settings({}, existing), existing
        )
        self.assertEqual((a["public"], a["port"], a["mode"]), (443, 443, "standalone"))
        with self.assertRaises(SystemExit):
            installer.select(args(mode="proxy", port=8443), {}, existing)
