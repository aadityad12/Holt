"""Exercise the launcher without administrative privileges or network access."""

import hashlib
import os
import pty
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
NAME = "holt-0.3.0-linux-x64"


class Setup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.deploy = self.root / "deploy"
        self.deploy.mkdir()
        self.calls = self.root / "calls"
        self.calls.touch()
        (self.root / "RELEASE").write_text("0.3.0\n")
        shutil.copy2(DEPLOY / "install-common.sh", self.deploy)
        script = (DEPLOY / "setup.sh").read_text()
        # Test the whole launcher even in containers and on non-Ubuntu runners.
        script = script.replace(". /etc/os-release", "ID=ubuntu VERSION_ID=24.04")
        script = script.replace("/run/systemd/system", str(self.root)).replace("$EUID", "1000")
        (self.deploy / "setup.sh").write_text(script)
        self.stub("deploy/connect.sh", "echo connect >> calls")
        self.stub("sudo", """
echo "$*" >> calls
case $1 in
  */install.sh) exit "$INSTALL_RC" ;;
  tailscale)
    if [[ $2 == status ]]; then echo "$STATUS"; else exit "$UP_RC"; fi ;;
  test) exit "$CONFIG_RC" ;;
  *) exit 99 ;;
esac""")
        self.stub("id", 'exit 1')
        self.stub("tailscale", 'echo "$SERVE"')
        self.stub("systemctl", 'exit "$ACTIVE_RC"')
        self.stub("ip", 'echo "peer dev $DEVICE src local"')
        self.stub("df", "echo 8000")
        self.stub("uname", "echo x86_64")
        self.stub("curl", """
case $* in
  *.sha256) cat checksum ;;
  *tar.gz*) cp archive "${@: -1}" ;;
  *) exit "$NETWORK_RC" ;;
esac""")

    def stub(self, name, body):
        path = self.root / name
        path.write_text("#!/bin/bash\nset -eu\n" + body + "\n")
        path.chmod(0o755)

    def launch(self, *args, answer="yes", success=False, **env):
        self.calls.write_text("")
        master, slave = pty.openpty()
        try:
            os.write(master, (answer + "\n").encode())
            result = subprocess.run(
                ["bash", "deploy/setup.sh", *args], cwd=self.root, stdin=slave,
                env={
                    "PATH": f"{self.root}:/usr/bin:/bin", "TMPDIR": str(self.root),
                    "INSTALL_RC": "0", "CONFIG_RC": "0", "ACTIVE_RC": "0", "UP_RC": "0",
                    "NETWORK_RC": "0", "SERVE": "{}", "STATUS": '{"BackendState":"Running"}', **env,
                }, text=True, capture_output=True, timeout=8,
            )
        finally:
            os.close(master)
            os.close(slave)
        self.assertEqual(result.returncode == 0, success, result)
        self.log = self.calls.read_text().splitlines()
        return result.stdout + result.stderr

    def test_preflight_and_decline_never_call_sudo(self):
        self.assertIn("LAN SSH", self.launch("--check", success=True))
        self.assertEqual(self.log, [])
        for answer in ["", "no", "maybe"]:
            self.launch(answer=answer)
            self.assertEqual(self.log, [])
        self.launch(NETWORK_RC="1")
        self.assertEqual(self.log, [])
        ssh = "192.168.1.2 4455 192.168.1.1 22"
        self.assertIn("tailscale0", self.launch(SSH_CONNECTION=ssh, DEVICE="eth0"))
        self.assertEqual(self.log, [])
        self.launch("--check", SSH_CONNECTION=ssh, DEVICE="tailscale0", success=True)
        self.assertEqual(self.log, [])

    def test_no_provisioning_over_existing_accounts_or_routes(self):
        self.launch(SERVE='{"TCP":{"8443":{"TCPForward":"localhost:22"}}}')
        self.assertEqual(self.log, [])
        self.stub("id", "exit 0")
        self.launch(CONFIG_RC="1")
        self.assertEqual(self.log, ["test -f /etc/holt/install.conf"])

    def test_check_catches_web_conflict_before_install_and_allows_holt(self):
        serve = ('{"TCP":{"443":{"HTTPS":true}},"Web":{"box.example.ts.net:443":'
                 '{"Handlers":{"/":{"Proxy":"unix:/run/holt/web.sock"}}}}}')
        self.launch("--check", SERVE=serve, success=True)
        self.assertEqual(self.log, [])
        other = serve.replace("unix:/run/holt/web.sock", "http://127.0.0.1:9000")
        self.assertIn("port 443", self.launch(SERVE=other))
        self.assertEqual(self.log, [])

    def test_resume_after_login_only_when_needed(self):
        installer = str(self.deploy / "install.sh")
        self.launch(success=True)
        self.assertEqual(self.log, [installer, "tailscale status --json", "test -s /etc/holt/config.toml", "connect"])
        self.launch(STATUS='{"BackendState":"NeedsLogin"}', success=True)
        self.assertEqual(self.log[:4], [installer, "tailscale status --json", "tailscale up --operator=holt", installer])
        self.assertEqual(self.log[-1], "connect")

    def test_failure_stops_before_connection(self):
        for env in [{"INSTALL_RC": "1"}, {"CONFIG_RC": "1"}, {"ACTIVE_RC": "1"}, {"STATUS": "{}"},
                    {"STATUS": '{"BackendState":"NeedsLogin"}', "UP_RC": "1"}]:
            self.launch(**env)
            self.assertNotIn("connect", self.log)

    def test_checkout_verifies_exact_archive_before_sudo_and_cleans_up(self):
        (self.root / "package.json").write_text('{"version":"0.3.0"}')
        archive = self.root / "archive"
        release = self.root / "RELEASE"
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(release, arcname=f"{NAME}/RELEASE")
        release.unlink()
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        checksum = self.root / "checksum"
        for text in [f"{digest}  other", f"{'0' * 64}  {NAME}.tar.gz", f"{digest}  {NAME}.tar.gz\nextra"]:
            checksum.write_text(text)
            self.launch()
            self.assertEqual(self.log, [])
        checksum.write_text(f"{digest}  {NAME}.tar.gz\n")
        self.launch(success=True)
        self.assertTrue(self.log[0].endswith(f"/{NAME}/deploy/install.sh"))
        self.assertFalse(list(self.root.glob("tmp.*")))


class BoundaryIdentity(unittest.TestCase):
    def test_passwordless_sudo_and_wrong_identity(self):
        checks = (DEPLOY / "verify-boundary.sh").read_text().split("# --- agent cannot reach")[0]
        # A cloud login can run commands as all three users but cannot use sudo -v.
        stub = """
sudo() {
  case "$*" in
    'id -un') echo root ;;
    '-n -u agent -H id -un') echo "$AGENT" ;;
    '-n -u holt id -un') echo holt ;;
    *) return 1 ;;
  esac
}
"""
        for user, expected in [("agent", 0), ("someone", 1)]:
            result = subprocess.run(["bash", "-c", stub + checks], env={"AGENT": user},
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, expected, result)
