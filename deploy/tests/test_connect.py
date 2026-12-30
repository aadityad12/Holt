"""Run connect.sh in a temporary checkout with no host commands on PATH."""

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
DNS = "box.example.ts.net"
TARGET = "unix:/run/holt/web.sock"
ENABLE = f"sudo tailscale serve --bg --https=443 {TARGET}"
CLAUDE = "sudo -u agent -i /opt/holt/agent-cli/bin/claude auth login"
CODEX = "sudo -u agent -i /opt/holt/agent-cli/bin/codex login --device-auth"
PAIR = "sudo -u holt holt-admin pair"


def route(port, target):
    return {
        "TCP": {str(port): {"HTTPS": True}},
        "Web": {f"{DNS}:{port}": {"Handlers": {"/": {"Proxy": target}}}},
    }


class Connect(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.script = self.root / "connect.sh"
        shutil.copy2(DEPLOY / "connect.sh", self.script)
        self.log = self.root / "calls"
        self.status = self.root / "serve"
        self.status.write_text(json.dumps(route(443, TARGET)))
        for name in ("bash", "dirname", "jq", "cut", "stat", "chmod"):
            (self.root / name).symlink_to(shutil.which(name))
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        self.stub("getent", 'echo "$OWNER:x:1000:1000::${LOGIN_HOME:-$HOME}:/bin/bash"')
        self.stub("id", 'echo "$OWNER"')
        self.stub("verify-boundary.sh", 'echo verify >> calls; exit "$VERIFY"')
        self.stub("tailscale", """
case "$*" in
  'status --json') echo "$STATUS" ;;
  'serve status --json')
    echo "$(<serve)"
    if [[ -n $CHANGE ]]; then echo "$CHANGE" > serve; fi
    exit "$READ_RC" ;;
  *) exit 99 ;;
esac
""")
        self.stub("sudo", """
case "$*" in
  '/usr/bin/python3 -I -c '*) echo "$ORIGIN" ;;
  "tailscale serve "*) echo "sudo $*" >> calls; echo "$AFTER" > serve; exit "$ENABLE_RC" ;;
  '-u agent '*) echo "sudo $*" >> calls
    if [[ $LOGIN == fail_once ]]; then
      if [[ -e tried ]]; then exit 0; fi
      : > tried
      exit 1
    fi
    exit "$LOGIN" ;;
  '-u holt holt-admin pair') echo "sudo $*" >> calls; echo test-code; exit "$PAIR_RC" ;;
  *) exit 99 ;;
esac
""")

    def stub(self, name, body):
        path = self.root / name
        path.write_text("#!/bin/bash\nset -eu\n" + body + "\n")
        path.chmod(0o755)

    def connect(self, answers="", *, success=False, **env):
        self.log.write_text("")
        result = subprocess.run(
            [self.script],
            cwd=self.root,
            env={
                "PATH": str(self.root),
                "OWNER": "owner",
                "HOME": str(self.home),
                "ORIGIN": f"https://{DNS}",
                "STATUS": json.dumps({"BackendState": "Running", "Self": {"DNSName": DNS + "."}}),
                "AFTER": json.dumps(route(443, TARGET)),
                "CHANGE": "",
                "VERIFY": "0",
                "LOGIN": "0",
                "READ_RC": "0",
                "ENABLE_RC": "0",
                "PAIR_RC": "0",
                **env,
            },
            input=answers,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(result.returncode == 0, success, result)
        self.calls = self.log.read_text().splitlines()
        return result.stdout

    def test_enable_alongside_ntfy_and_rerun(self):
        self.status.write_text(json.dumps(route(8443, "http://127.0.0.1:8080")))
        output = self.connect("yes\n1\n", success=True)
        self.assertEqual(self.calls, [ENABLE, "verify", CLAUDE, PAIR])
        self.assertIn(f"https://{DNS}/pair", output)
        self.assertIn("another device", output)
        self.assertEqual(output.count("test-code"), 1)
        self.connect("codex\n", success=True)
        self.assertEqual(self.calls, ["verify", CODEX, PAIR])
        self.connect("skip\n", success=True)
        self.assertEqual(self.calls, ["verify", PAIR])

    def test_consent_required(self):
        self.status.write_text("{}")
        for answer in ("", "\n", "no\n", "maybe\n"):
            self.connect(answer)
            self.assertEqual(self.calls, [])

    def test_refuses_conflicts_and_unreadable_status(self):
        extra = route(443, TARGET)
        extra["Web"][f"{DNS}:443"]["Handlers"]["/pair"] = {"Text": "other"}
        for status in (
            '{"TCP":false}', '{"Web":[]}', "null", "", "{", "{}\n{}", json.dumps(extra),
            json.dumps(route(443, "http://localhost:9000")),
            '{"TCP":{"443":{"TCPForward":"localhost:22"}}}',
            '{"AllowFunnel":{"box.example.ts.net:443":true}}',
            '{"Foreground":{"other":{}}}',
        ):
            with self.subTest(status=status):
                self.status.write_text(status)
                self.connect("yes\n1\n")
                self.assertEqual(self.calls, [])
        self.status.write_text("{}")
        self.connect("yes\n1\n", READ_RC="1")
        self.assertEqual(self.calls, [])
        self.connect("yes\n1\n", CHANGE=json.dumps(route(443, "other")))
        self.assertEqual(self.calls, [])

    def test_owner_and_origin(self):
        for env in ({"OWNER": "root"}, {"OWNER": "holt"}, {"OWNER": "agent"},
                    {"STATUS": "{}"}, {"ORIGIN": "https://old.example.ts.net"}):
            self.connect("1\n", **env)
            self.assertEqual(self.calls, [])

    def test_private_home_requires_consent_before_serve_or_pair(self):
        self.home.chmod(0o750)
        self.status.write_text("{}")
        self.connect("yes\nno\n")
        self.assertEqual(self.home.stat().st_mode & 0o777, 0o750)
        self.assertEqual(self.calls, [])
        self.connect("yes\nyes\n", LOGIN_HOME="/")
        self.assertEqual(self.calls, [])
        self.connect("yes\nyes\nskip\n", success=True)
        self.assertEqual(self.home.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.calls, [ENABLE, "verify", PAIR])

    def test_retry_sign_in_without_restarting_connection(self):
        self.connect("typo\n1\n1\n", LOGIN="fail_once", success=True)
        self.assertEqual(self.calls, ["verify", CLAUDE, CLAUDE, PAIR])
        self.connect("2\ns\n", LOGIN="1", success=True)
        self.assertEqual(self.calls, ["verify", CODEX, PAIR])
        self.connect("1\n", LOGIN="1")
        self.assertEqual(self.calls, ["verify", CLAUDE])

    def test_failures_stop_pairing(self):
        self.connect("1\n", VERIFY="1")
        self.assertEqual(self.calls, ["verify"])
        self.connect("2\n", LOGIN="1")
        self.assertEqual(self.calls, ["verify", CODEX])
        self.connect("skip\n", PAIR_RC="1")
        self.assertEqual(self.calls, ["verify", PAIR])
        self.connect("skip\n", CHANGE="{}")
        self.assertEqual(self.calls, ["verify"])
        self.connect("y\n1\n", AFTER="{}")
        self.assertEqual(self.calls, [ENABLE])
        self.connect("y\n1\n", ENABLE_RC="1")
        self.assertEqual(self.calls, [ENABLE])
