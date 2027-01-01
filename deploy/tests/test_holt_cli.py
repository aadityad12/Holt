"""Tests for deploy/files/holt, the owner's command.

The script is sourced with its paths moved into a temporary folder. sudo, runuser,
systemctl, journalctl, tailscale and the programs of Holt are stand-ins that write down
how they were called.

Run with: python3 -m unittest discover -s deploy/tests
"""

import json
import os
import pty
import re
import select
import shutil
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
HOLT = DEPLOY / "files" / "holt"
QR_MODULE = DEPLOY.parent / "shared" / "dist" / "qr.js"

TOPIC = "holt-0123456789abcdef"
PASSWORD = "f00dfacecafebeef00112233"
SERVER = "https://holt.example.ts.net:8443"
SECRET = "https://sign-in.example/secret-code-1234"
LOGIN = "runuser --pty -u agent -- env -i HOME=/home/agent PATH=/opt/holt/agent-cli/bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-test "

STUBS = {
    # Goes on as whoever runs the test, so that what is under it is logged as well.
    "sudo": """
if [[ $1 == -u ]]; then
  user=$2; shift 2
  case "$user $*" in
  "agent "*provider-status*)
    kind=${!#}; [[ ! -e $S/$kind ]] || cat "$S/$kind"
    [[ ! -e $S/status-fails ]] ;;
  "holt holt-admin check") [[ ! -e $S/check-fails ]] ;;
  "holt holt-admin credentials check --send-test")
    echo "PASS ntfy: health 200"
    [[ ! -e $S/alert-fails ]] || { echo "FAIL ntfy-publish: publish 403 (expected 200)"; exit 1; }
    echo "PASS ntfy-publish: published" ;;
  esac
else exec "$@"; fi""",
    "runuser": 'echo "$SECRET"; echo "$SECRET" >&2; [[ ! -e $S/login-fails ]] || exit 7',
    "systemctl": '[[ ! -e $S/holt-stopped ]] || exit 3',
    "journalctl": "true",
    "tailscale": '[[ $* != "status --json" ]] || cat "$S/tailscale"',
    "node": 'cat >"$S/qr-payload"; [[ ! -e $S/no-qr ]] || exit 1; echo QR-CODE',
}


class HoltCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.state = self.tmp / "state"
        self.bin = self.tmp / "bin"
        self.app = self.tmp / "app"
        for folder in (self.state, self.bin, self.app / "deploy"):
            folder.mkdir(parents=True)
        for name, body in STUBS.items():
            self.executable(self.bin / name, name, body)
        for name in ("setup.sh", "install.sh", "upgrade.sh"):
            self.executable(self.app / "deploy" / name, name, "true")
        self.executable(self.app / "deploy" / "verify-boundary.sh", "verify-boundary.sh",
                        'echo "PASS  one"; echo "PASS  two"; echo "SKIP  three"; echo; '
                        '[[ ! -e $S/walls-fail ]] || { echo "FAIL  four"; exit 1; }')
        shutil.copy(DEPLOY / "install-common.sh", self.app / "deploy")
        self.executable(self.app / "deploy" / "get-holt.sh", "get-holt.sh",
                        'case $1 in --print-latest) [[ -e $S/latest ]] && cat "$S/latest" ;; '
                        '*) [[ ! -e $S/download-fails ]] || exit 1; : >"$4/holt-$2-linux-x64.tar.gz" ;; esac')
        self.put("calls", "")
        self.put("tailscale", json.dumps({"Self": {"DNSName": "holt.example.ts.net."}}))
        for kind in ("claude", "codex", "gemini"):
            self.provider(kind, "ready")
        self.put("topic", TOPIC + "\n")
        self.put("password", PASSWORD + "\n")

    def executable(self, path: Path, name: str, body: str) -> None:
        path.write_text(f'#!/bin/bash\n{{ printf %s {name}; printf " %s" "$@"; echo; }} >>"$S/calls"\n{body}\n')
        path.chmod(0o755)

    def put(self, name: str, text: str) -> None:
        (self.state / name).write_text(text)

    def provider(self, kind: str, state: str) -> None:
        self.put(kind, json.dumps({"ok": True, "state": state}) + "\n")

    def calls(self, word: str = "") -> list[str]:
        lines = (self.state / "calls").read_text().splitlines()
        return [line.rstrip().replace(str(self.app), "APP") for line in lines if word in line]

    def command(self, args: tuple[str, ...], root: bool = False) -> list[str]:
        script = (
            f". {HOLT}\nAPP_DIR={self.app}; NODE={self.bin}/node\n"
            f"NTFY_TOPIC_FILE={self.state}/topic; NTFY_PASSWORD_FILE={self.state}/password\n"
            f"is_root() {{ {'true' if root else 'false'}; }}\n"
            'main "$@"\n'
        )
        return ["bash", "-c", script, "holt", *args]

    def env(self) -> dict[str, str]:
        return {**os.environ, "PATH": f"{self.bin}:/usr/bin:/bin", "S": str(self.state), "SECRET": SECRET,
                "TERM": "xterm-test"}

    def holt(self, *args: str, root: bool = False) -> subprocess.CompletedProcess[str]:
        self.put("calls", "")
        return subprocess.run(self.command(args, root), capture_output=True, text=True, stdin=subprocess.DEVNULL,
                              env=self.env(), cwd=self.tmp, check=False, timeout=60)

    def in_terminal(self, *args: str, wait_for: str = "", answer: bytes = b"") -> tuple[int, str]:
        """Runs it on a terminal of its own, and types `answer` once `wait_for` is shown."""
        self.put("calls", "")
        pid, master = pty.fork()
        if pid == 0:
            os.chdir(self.tmp)
            command = self.command(args)
            os.execvpe(command[0], command, self.env())
        out, sent, end = b"", False, time.monotonic() + 30
        try:
            while time.monotonic() < end:
                if select.select([master], [], [], 0.2)[0]:
                    try:
                        data = os.read(master, 65536)
                    except OSError:  # the terminal closed with the program
                        break
                    if not data:
                        break
                    out += data
                if wait_for and not sent and wait_for.encode() in out:
                    self.before = out.decode()
                    os.write(master, answer)
                    sent = True
        finally:
            os.close(master)
        return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), out.decode().replace("\r\n", "\n")


class CommandLineTest(HoltCase):
    def test_is_executable_and_runs_as_a_program(self) -> None:
        self.assertEqual(stat.S_IMODE(HOLT.stat().st_mode), 0o755)
        result = subprocess.run([str(HOLT), "help"], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.startswith("usage: holt <command>"))

    def test_help_lists_every_command(self) -> None:
        shown = self.holt("help")
        for args in (("--help",), ("-h",), ()):
            self.assertEqual(self.holt(*args).stdout, shown.stdout)
        for command in ("setup", "doctor", "status", "logs", "pair", "sessions", "revoke", "providers",
                        "providers login", "notifications", "add latex", "upgrade", "help"):
            self.assertRegex(shown.stdout, rf"(?m)^  {command}\b")
        self.assertEqual(self.calls(), [])

    def test_a_wrong_command_line_is_refused_with_64_and_runs_nothing(self) -> None:
        for args in [
            ("frobnicate",), ("",), ("--frob",), ("pair; id",), ("$(id)",), ("doctor", "x"), ("status", "x"),
            ("sessions", "x"), ("revoke",), ("add",), ("add", "word"), ("add", "latex", "x"),
            ("providers", "logout"), ("providers", "login"), ("providers", "login", "claude", "x"),
            ("notifications", "--password"), ("notifications", "--test", "x"), ("doctor", "--verbose", "x"),
        ]:
            with self.subTest(args=args):
                result = self.holt(*args)
                self.assertEqual(result.returncode, 64)
                self.assertEqual(result.stdout, "")
                self.assertIn('Run "holt help"', result.stderr)
                self.assertEqual(self.calls(), [])

    def test_hands_arguments_on_word_for_word(self) -> None:
        odd = ("--resume-command", "a b; $(touch pwned) `id` *")
        self.holt("setup", *odd)
        self.assertEqual(self.calls()[-1], "setup.sh " + " ".join(odd))
        self.holt("revoke", "$(touch pwned)")
        self.assertEqual(self.calls(), ["sudo -u holt holt-admin revoke $(touch pwned)"])
        self.assertFalse((self.tmp / "pwned").exists())
        self.assertNotIn("eval", HOLT.read_text())

    def test_runs_what_needs_root_through_sudo_unless_it_is_root(self) -> None:
        for args, program in [
            (("setup", "--latex"), "setup.sh --latex"),
            (("add", "latex"), "install.sh --latex"),
            (("upgrade", "holt-0.3.0-linux-x64.tar.gz"), "upgrade.sh holt-0.3.0-linux-x64.tar.gz"),
        ]:
            with self.subTest(args=args):
                self.assertEqual(self.holt(*args).returncode, 0)
                self.assertEqual(self.calls(), [f"sudo APP/deploy/{program}", program])
                self.holt(*args, root=True)
                self.assertEqual(self.calls(), [program])

    def test_upgrade_starts_in_the_callers_folder_so_a_relative_file_is_found(self) -> None:
        self.executable(self.app / "deploy" / "upgrade.sh", "upgrade.sh", 'pwd >"$S/folder"')
        self.holt("upgrade", "file")
        self.assertEqual((self.state / "folder").read_text().strip(), os.path.realpath(self.tmp))

    def test_hands_on_the_exit_status(self) -> None:
        self.executable(self.app / "deploy" / "setup.sh", "setup.sh", "exit 7")
        self.assertEqual(self.holt("setup").returncode, 7)

    def test_status_and_logs(self) -> None:
        self.assertEqual(self.holt("status").returncode, 0)
        self.assertEqual(self.calls(), ["systemctl status --no-pager holt", "tailscale serve status"])
        self.put("holt-stopped", "")
        self.assertEqual(self.holt("status").returncode, 3)
        self.assertEqual(len(self.calls("tailscale")), 1, "shown even when Holt is stopped")
        self.holt("logs", "-f")
        self.assertEqual(self.calls(), ["journalctl -u holt -n 50 --no-pager -f"])


class PairTest(HoltCase):
    def test_adds_the_qr_code_on_a_terminal_only(self) -> None:
        self.holt("pair")
        self.assertEqual(self.calls(), ["sudo -u holt holt-admin pair"])
        for args, wanted in [
            ((), "--qr"),
            (("--qr",), "--qr"),
            (("--no-qr",), "--no-qr"),
            (("--scope", "usage:push", "--label", "laptop"), "--scope usage:push --label laptop"),
            (("--scope=usage:push", "--label", "laptop"), "--scope=usage:push --label laptop"),
        ]:
            with self.subTest(args=args):
                code, out = self.in_terminal("pair", *args)
                self.assertEqual(code, 0, out)
                self.assertEqual(self.calls(), [f"sudo -u holt holt-admin pair {wanted}"])

    def test_sessions_and_revoke(self) -> None:
        self.holt("sessions")
        self.assertEqual(self.calls(), ["sudo -u holt holt-admin sessions"])
        self.holt("revoke", "--all")
        self.assertEqual(self.calls(), ["sudo -u holt holt-admin revoke --all"])


class ProvidersTest(HoltCase):
    def test_shows_each_state_in_words(self) -> None:
        for state, label in [("ready", "Ready"), ("signed_out", "Sign in required"), ("not_installed", "Not installed"),
                             ("unsupported_account", "Unsupported account")]:
            self.provider("codex", state)
            result = self.holt("providers")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertRegex(result.stdout, rf"(?m)^  Codex \(ChatGPT\) +{label}$")
        self.assertEqual([line.split()[-1] for line in self.calls("provider-status")], ["claude", "codex", "gemini"])
        for answer in ("", "not json", '{"ok": true, "state": "surprise"}'):
            self.put("codex", answer)
            result = self.holt("providers")
            self.assertRegex(result.stdout, r"(?m)^  Codex \(ChatGPT\) +Unknown$")
            self.assertEqual(result.returncode, 1)

    def test_signs_in_with_the_official_programs_and_a_clean_environment(self) -> None:
        for kind, command in [
            ("claude", "/opt/holt/agent-cli/bin/claude auth login"),
            ("codex", "/opt/holt/agent-cli/bin/codex login --device-auth"),
            ("gemini", "/opt/holt/agent-cli/bin/agy login --no-browser"),
        ]:
            with self.subTest(kind=kind):
                self.assertEqual(self.holt("providers", "login", kind).returncode, 0)
                self.assertEqual(self.calls("--pty"), [f"sudo {LOGIN}{command}", f"{LOGIN}{command}"])
                self.holt("providers", "login", kind, root=True)
                self.assertEqual(self.calls("--pty"), [f"{LOGIN}{command}"])

    def test_refuses_any_other_name(self) -> None:
        for name in ("", "Claude", "agy", "claude codex", "../claude", "claude;id", "-u", "$(id)"):
            with self.subTest(name=name):
                result = self.holt("providers", "login", name)
                self.assertEqual(result.returncode, 64)
                self.assertEqual(self.calls(), [])

    def test_never_captures_pipes_or_keeps_the_sign_in(self) -> None:
        text = HOLT.read_text()
        body = text[text.index("as_root runuser --pty") : text.index("cmd_providers() {")]
        for sign in ("|", ">", "$(", "tee", "script "):
            self.assertNotIn(sign, body)
        self.assertIn('  provider_login "$2" || rc=$?\n', text)
        result = self.holt("providers", "login", "claude")
        self.assertIn(SECRET, result.stdout)
        self.assertIn(SECRET, result.stderr)
        for path in self.tmp.rglob("*"):
            if path.is_file():
                self.assertNotIn(SECRET, path.read_text(), path)

    def test_a_failed_sign_in_shows_the_state_and_keeps_its_exit_status(self) -> None:
        self.put("login-fails", "")
        self.provider("gemini", "signed_out")
        result = self.holt("providers", "login", "gemini")
        self.assertEqual(result.returncode, 7)
        self.assertRegex(result.stdout, r"Gemini \(Antigravity\) +Sign in required")

    def test_a_program_that_is_not_there_is_named_and_not_started(self) -> None:
        for kind, hint in (("gemini", "deploy/README.md"), ("codex", "'holt setup' installs it")):
            with self.subTest(kind=kind):
                self.provider(kind, "not_installed")
                result = self.holt("providers", "login", kind)
                self.assertEqual(result.returncode, 1)
                self.assertIn(hint, result.stderr)
                self.assertEqual(self.calls("runuser"), [])


class UpgradeTest(HoltCase):
    def setUp(self) -> None:
        super().setUp()
        (self.app / "RELEASE").write_text("0.3.0\n")
        self.put("latest", "0.3.1\n")

    def test_fetches_the_latest_release_and_upgrades_to_it(self) -> None:
        self.executable(self.app / "deploy" / "upgrade.sh", "upgrade.sh", '[[ -f $1 ]] || exit 9; stat -c %a "${1%/*}"; exit 5')
        code, out = self.in_terminal("upgrade", wait_for="Go on? [Y/n] ", answer=b"\n")
        self.assertEqual(code, 5, out)
        self.assertIn("This changes Holt 0.3.0 to 0.3.1.", self.before)
        latest, fetch, sudo, upgrade = self.calls()
        self.assertEqual(latest, "get-holt.sh --print-latest")
        found = re.fullmatch(r"get-holt.sh --version 0.3.1 --save (/var/tmp/holt-upgrade\.\w+)", fetch)
        assert found is not None
        self.assertEqual(upgrade, f"upgrade.sh {found[1]}/holt-0.3.1-linux-x64.tar.gz")
        self.assertEqual(sudo, f"sudo APP/deploy/{upgrade}")
        self.assertIn("\n700\n", out)
        self.assertFalse(Path(found[1]).exists())

    def test_a_no_or_a_failed_download_changes_nothing(self) -> None:
        for answer in (b"n\n", b"x\n", b"\x04", b"\x03"):
            with self.subTest(answer=answer):
                self.in_terminal("upgrade", wait_for="Go on? [Y/n] ", answer=answer)
                self.assertEqual(self.calls(), ["get-holt.sh --print-latest"])
        self.put("download-fails", "")
        code, _ = self.in_terminal("upgrade", wait_for="Go on? [Y/n] ", answer=b"y\n")
        self.assertEqual((code, self.calls("sudo")), (1, []))

    def test_says_when_there_is_nothing_newer(self) -> None:
        for latest in ("0.3.0", "0.2.9", "0.3.0-rc1"):
            with self.subTest(latest=latest):
                self.put("latest", latest + "\n")
                result = self.holt("upgrade")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"Holt 0.3.0 is installed, and the latest release is {latest}", result.stdout)
                self.assertEqual(self.calls(), ["get-holt.sh --print-latest"])

    def test_starts_nothing_without_a_terminal_a_release_or_an_answer(self) -> None:
        self.assertIn("in a terminal", self.holt("upgrade").stderr)
        (self.state / "latest").unlink()
        self.assertEqual(self.holt("upgrade").returncode, 1)
        (self.app / "RELEASE").unlink()
        self.assertIn("needs a release file", self.holt("upgrade").stderr)
        self.assertEqual(self.calls(), [])


class DoctorTest(HoltCase):
    def test_runs_every_check_in_order(self) -> None:
        self.provider("codex", "signed_out")
        result = self.holt("doctor")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            ["sudo -u holt holt-admin check", "verify-boundary.sh"]
            + [f"sudo -u agent /usr/local/libexec/holt/agentctl provider-status {k}" for k in ("claude", "codex", "gemini")],
        )
        self.assertIn("Sign in required", result.stdout)
        self.assertIn("All checks passed.", result.stdout)

    def test_shows_what_failed_and_counts_the_rest(self) -> None:
        self.assertIn("2 passed, 0 failed, 1 skipped\n", self.holt("doctor").stdout)
        self.put("walls-fail", "")
        out = self.holt("doctor").stdout
        self.assertIn("FAIL  four\n2 passed, 1 failed, 1 skipped\n", out)
        self.assertNotIn("PASS  one", out)
        for flag in ("--verbose", "-v"):
            self.assertIn("PASS  one\nPASS  two\nSKIP  three\n", self.holt("doctor", flag).stdout)

    def test_any_failed_check_fails_it_and_the_others_still_run(self) -> None:
        for broken in ("check-fails", "walls-fail", "status-fails"):
            with self.subTest(broken=broken):
                self.put(broken, "")
                result = self.holt("doctor")
                self.assertEqual(result.returncode, 1)
                self.assertNotIn("All checks passed", result.stdout)
                self.assertEqual(len(self.calls()), 5)
                (self.state / broken).unlink()

    def test_as_root_it_says_that_the_walls_were_not_checked(self) -> None:
        result = self.holt("doctor", root=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("WARNING: not checked", result.stdout)
        self.assertIn("without sudo", result.stdout)
        self.assertIn("not everything was checked", result.stdout)
        self.assertEqual(self.calls("verify-boundary"), [])


class NotificationsTest(HoltCase):
    PROMPT = "Show the phone password on this screen? [y/N] "

    def payload(self) -> str:
        return (self.state / "qr-payload").read_text()

    def test_shows_what_to_enter_and_hides_the_password(self) -> None:
        result = self.holt("notifications")
        self.assertEqual(result.returncode, 0, result.stderr)
        for text in (f"Server    {SERVER}\n", f"Topic     {TOPIC}\n", "Username  phone\n", "Android\n", "iPhone\n", "QR-CODE"):
            self.assertIn(text, result.stdout)
        self.assertIn("holt notifications --show-password", result.stdout)
        self.assertNotIn(PASSWORD, result.stdout + result.stderr)
        # Not even read.
        self.assertEqual(self.calls("password"), [])

    def test_show_password_prints_it_and_it_is_in_no_code_url_or_argument(self) -> None:
        result = self.holt("notifications", "--show-password")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([line for line in result.stdout.splitlines() if PASSWORD in line], [f"Password: {PASSWORD}"])
        self.assertEqual(self.payload(), f"{SERVER}/{TOPIC}")
        self.assertNotIn(PASSWORD, "\n".join(self.calls()))
        self.assertNotIn(TOPIC, "\n".join(self.calls()))

    def test_on_a_terminal_only_a_yes_reveals_the_password(self) -> None:
        for answer in (b"y\n", b"Y\n", b"yes\n", b"YES\n", b"Yes\n"):
            with self.subTest(answer=answer):
                code, out = self.in_terminal("notifications", wait_for=self.PROMPT, answer=answer + b"\n")
                self.assertEqual(code, 0, out)
                self.assertNotIn(PASSWORD, self.before)
                self.assertIn(f"Password: {PASSWORD}", out)
                self.assertIn("Sent. The phone should show it", out)
        # Enter, a no, anything else, Ctrl-C and Ctrl-D.
        for key in (b"\n", b"n\n", b"no\n", b"yep\n", b"y n\n", b"*\n", b"\x03", b"\x04"):
            with self.subTest(key=key):
                code, out = self.in_terminal("notifications", wait_for=self.PROMPT, answer=key)
                self.assertEqual(code, 0, out)
                self.assertNotIn(PASSWORD, out)
                self.assertIn("The password stays hidden", out)
                self.assertEqual(self.calls("password"), [])

    def test_sends_a_test_alert_only_when_asked(self) -> None:
        self.holt("notifications", "--show-password")
        self.assertEqual(self.calls("send-test"), [])
        code, out = self.in_terminal("notifications", "--show-password", wait_for="(n to skip): ", answer=b"n\n")
        self.assertEqual((code, self.calls("send-test")), (0, []), out)
        result = self.holt("notifications", "--test")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["sudo -u holt holt-admin credentials check --send-test"])
        self.assertIn("Sent.", result.stdout)
        self.put("alert-fails", "")
        result = self.holt("notifications", "--test")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, "FAIL ntfy-publish: publish 403 (expected 200)\nholt: the test alert could not be sent\n")

    def test_goes_on_without_a_qr_code(self) -> None:
        self.assertNotIn("QR", self.holt("notifications", "--no-qr").stdout)
        self.assertEqual(self.calls("node"), [])
        self.put("no-qr", "")
        broken = self.holt("notifications")
        (self.bin / "node").unlink()
        for result in (broken, self.holt("notifications")):
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("No QR code could be drawn", result.stdout)
            self.assertIn(TOPIC, result.stdout)

    def test_says_what_is_missing(self) -> None:
        self.put("tailscale", "{}")
        result = self.holt("notifications")
        self.assertEqual(result.returncode, 1)
        self.assertIn("no Tailscale name", result.stderr)
        for topic in ("", "bad topic\n", "$(id)\n"):
            self.put("topic", topic)
            result = self.holt("notifications")
            self.assertEqual(result.returncode, 1)
            self.assertIn("run 'holt setup'", result.stderr)

    @unittest.skipUnless(QR_MODULE.exists() and shutil.which("node"), "needs node and a built shared/")
    def test_draws_a_real_code_with_the_module_of_the_app(self) -> None:
        script = f'. {HOLT}\nAPP_DIR={DEPLOY.parent}; NODE={shutil.which("node")}\ndraw_qr "$1" "$2"'

        def draw(color: str) -> str:
            result = subprocess.run(["bash", "-c", script, "_", f"{SERVER}/{TOPIC}", color], capture_output=True,
                                    text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

        plain = draw("no")
        self.assertRegex(plain, re.compile(r"\A[█▀▄ \n]+\Z"))
        self.assertLess(max(map(len, plain.splitlines())), 80)
        self.assertTrue(all(line.startswith("\x1b[48;5;16;38;5;231m") for line in draw("yes").splitlines()))


if __name__ == "__main__":
    unittest.main()
