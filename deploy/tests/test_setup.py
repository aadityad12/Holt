"""Tests for setup.sh, get-holt.sh and remote-setup.sh.

setup.sh is sourced and its functions run against temporary folders. What would
change the machine (ufw, systemctl, tailscale, runuser, provision.sh, install.sh) is
a stand-in on PATH that writes down how it was called and keeps its state in a file.
get-holt.sh and remote-setup.sh run whole, with a stand-in for curl, sudo and ssh.

Run with: python3 -m unittest discover -s deploy/tests
"""

import getpass
import hashlib
import json
import os
import pty
import re
import shlex
import shutil
import signal
import stat
import subprocess
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
ROOT = DEPLOY.parent
SETUP = DEPLOY / "setup.sh"
GET_HOLT = DEPLOY / "get-holt.sh"
REMOTE = DEPLOY / "remote-setup.sh"
INSTALL = DEPLOY / "install.sh"
PROVISION = DEPLOY / "provision.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"

LAN = 'ESTAB 0 0 192.168.1.10:22 192.168.1.20:51234 users:(("sshd",pid=1,fd=4))'
TAILNET = 'ESTAB 0 0 100.64.0.1:22 100.64.0.2:51234 users:(("sshd-session",pid=2,fd=4))'
LOOPBACK = 'ESTAB 0 0 127.0.0.1:22 127.0.0.1:51234 users:(("sshd",pid=3,fd=4))'
# A home network or a provider that uses Tailscale's range too: the peer looks like the
# tailnet, but this end is not an address of tailscale0.
CGNAT = 'ESTAB 0 0 100.70.0.10:22 100.70.0.20:51234 users:(("sshd",pid=4,fd=4))'
# Tailscale SSH: no sshd, but tailscaled itself.
TAILSCALE_SSH = 'ESTAB 0 0 100.64.0.1:22 100.64.0.2:51234 users:(("tailscaled",pid=5,fd=4))'
SECRET = "https://sign-in.example/secret-code-1234"
OWNER = getpass.getuser()


def function(path: Path, name: str) -> str:
    """The text of one shell function, from `name() {` to the `}` that closes it."""
    text = path.read_text()
    match = re.search(rf"^{name}\(\) \{{ .*\}}\n", text, re.MULTILINE) or re.search(
        rf"^{name}\(\) \{{\n.*?^\}}\n", text, re.MULTILINE | re.DOTALL
    )
    assert match is not None, f"{path.name} has no function {name}"
    return match.group(0)


def tailscale_status(**changes: object) -> dict[str, object]:
    status: dict[str, object] = {
        "BackendState": "Running",
        "Self": {"UserID": 1, "Tags": None, "DNSName": "holt.example.ts.net."},
        "User": {"1": {"LoginName": "sam@example.com"}},
        "CertDomains": ["holt.example.ts.net"],
    }
    status.update(changes)
    return status


SERVED = {
    "TCP": {"443": {"HTTPS": True}},
    "Web": {"holt.example.ts.net:443": {"Handlers": {"/": {"Proxy": "unix:/run/holt/web.sock"}}}},
}

# Each stand-in logs its name and arguments to $S/calls. $S holds the machine's state.
STUBS = {
    "ss": '[[ ! -e $S/ss-fails ]] || exit 1; cat "$S/ss"',
    "ip": 'cat "$S/ip"',
    "ufw": """
case $1 in
status)
  if [[ -e $S/ufw-on ]]; then
    printf 'Status: active\\nDefault: deny (incoming), allow (outgoing)\\nAnywhere on tailscale0     ALLOW IN    Anywhere\\n'
  else echo 'Status: inactive'; fi ;;
--force) [[ ! -e $S/disable-fails ]] || exit 1; [[ $2 != disable ]] || rm -f "$S/ufw-on" ;;
reload) [[ ! -e $S/reload-fails ]] ;;
esac""",
    "systemctl": """
case "$*" in
*is-active*holt-fw-rollback.timer) [[ -e $S/timer ]] ;;
*is-active*holt-fw-rollback.service)
  # Running for as many questions as $S/service has lines.
  [[ -s $S/service ]] || { echo inactive; exit 3; }
  sed -i 1d "$S/service"; echo active ;;
"stop holt-fw-rollback.timer") rm -f "$S/timer" ;;
*is-active*holt) [[ -e $S/holt-active ]] ;;
esac""",
    "systemd-run": '[[ ! -e $S/no-timer ]] || exit 1; : >"$S/timer"',
    "tailscale": """
case "$*" in
"status --json") cat "$S/tailscale" ;;
"serve status --json") cat "$S/serve" ;;
up*) cp "$S/tailscale-after-up" "$S/tailscale" ;;
esac""",
    "runuser": """
user=; while [[ $1 != -- ]]; do [[ $1 != -u ]] || user=$2; shift; done; shift
case "$user $*" in
"agent "*provider-status*)
  kind=${!#}; state=signed_out; [[ ! -e $S/$kind ]] || state=$(cat "$S/$kind")
  printf '{"ok": true, "state": "%s"}\\n' "$state" ;;
"agent env -i "*login*)
  echo "$SECRET"; echo "$SECRET" >&2
  [[ ! -e $S/login-fails ]] || exit 1
  case "$*" in *claude*) echo ready >"$S/claude" ;; *) echo ready >"$S/codex" ;; esac ;;
"agent bash -c builtin test"*) (( 8#$(stat -c %a "${!#}") & 8#005 )) ;;
*) exec "$@" ;;
esac""",
    "sudo": "true",
}


class SetupCase(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.tmp = Path(self.folder)
        self.state = self.tmp / "state"
        self.state.mkdir()
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        for name, body in STUBS.items():
            self.executable(self.bin / name, f'echo "{name} $*" >>"$S/calls"\n{body}')
        # Not the real /proc, as the tests may themselves run over Tailscale SSH.
        self.proc = self.tmp / "proc"
        self.proc.mkdir()
        self.home = self.tmp / "home"
        self.home.mkdir(mode=0o700)
        self.put("calls", "")
        self.put("ss", "")
        self.put("ip", "4: tailscale0    inet 100.64.0.1/32 scope global tailscale0\\  valid_lft forever\n"
                       "4: tailscale0    inet6 fd7a:115c:a1e0::1/128 scope global \\  valid_lft forever\n")
        self.put("serve", json.dumps({}))
        self.put("tailscale", json.dumps(tailscale_status()))
        self.put("tailscale-after-up", json.dumps(tailscale_status()))
        # An unpacked release whose scripts are stand-ins.
        self.release = self.tmp / "release"
        (self.release / "deploy").mkdir(parents=True)
        (self.release / "RELEASE").write_text("0.3.0\n")
        self.executable(
            self.release / "deploy" / "provision.sh",
            'echo "provision $* confirmed=${HOLT_FIREWALL_CONFIRMED:-} owner=${HOLT_OWNER:-}" >>"$S/calls"\n'
            '[[ $* != *firewall* || -e $S/firewall-fails ]] || : >"$S/ufw-on"',
        )
        self.app = self.tmp / "app"
        self.executable(
            self.release / "deploy" / "install.sh",
            'echo "install $* confirmed=${HOLT_FIREWALL_CONFIRMED:-} skip_fw=${HOLT_SKIP_FIREWALL:-}" >>"$S/calls"\n'
            '[[ ! -e $S/install-fails ]] || exit 1\n'
            '[[ ! -e $S/lan-drops || ${HOLT_SKIP_FIREWALL:-no} == yes ]] || : >"$S/ufw-on"\n'
            f': >"$S/holt-active"; cp "$S/served" "$S/serve"\n'
            f"echo 'public_origin = \"https://holt.example.ts.net\"' >{self.tmp}/config.toml\n"
            f"mkdir -p {self.app}/deploy {self.app}/server; cp {self.release}/RELEASE {self.app}/\n"
            f"printf '#!/bin/bash\\necho \"verify HOME=$HOME\" >>\"$S/calls\"\\necho \"PASS  one\"\\n"
            f"[[ ! -e $S/wall-broken ]] || {{ echo \"FAIL  two\"; exit 1; }}\\n' >{self.app}/deploy/verify-boundary.sh\n"
            f"chmod +x {self.app}/deploy/verify-boundary.sh",
        )
        self.put("served", json.dumps(SERVED))

    def executable(self, path: Path, body: str) -> None:
        path.write_text(f"#!/bin/bash\n{body}\n")
        path.chmod(0o755)

    def put(self, name: str, text: str) -> None:
        (self.state / name).write_text(text)

    def process(self, pid: str, name: str, parent: int, terminal: int = 0, owner: int = 0,
                program: str = "/usr/sbin/tailscaled") -> str:
        """Shell lines that put a process into the stand-in for /proc. pid may be $$."""
        folder = f'"$PROC_DIR"/{pid}'
        return (f"mkdir -p {folder}; echo '{name}' >{folder}/comm\n"
                f"echo {owner} >{folder}/owner; ln -sfn '{program}' {folder}/exe\n"
                f"echo {pid} '({name}) S {parent} 7 7 {terminal} -1 0' >{folder}/stat\n")

    def under(self, *names: str) -> str:
        """This shell as the last of a chain of processes: names[0] is started by PID 1."""
        lines, parent = "", 1
        for number, name in enumerate(names):
            lines += self.process(str(100 + number), name, parent)
            parent = 100 + number
        return lines + self.process("$$", "bash", parent, terminal=34816)

    def has(self, name: str) -> bool:
        return (self.state / name).exists()

    def calls(self, word: str = "") -> list[str]:
        return [line for line in (self.state / "calls").read_text().splitlines() if word in line]

    def script(self, body: str) -> str:
        """setup.sh with every path of the machine moved into the temporary folder."""
        ufw_file = self.tmp / "user.rules"
        ufw_file.write_text("before\n")
        return (
            f". {SETUP}\n"
            f"SCRIPT_DIR={self.release}/deploy; ROOT_DIR={self.release}; APP_DIR={self.app}\n"
            f"CONFIG={self.tmp}/config.toml; MARKER={self.tmp}/install.conf; DATA_DIR={self.tmp}/data\n"
            f"UNIT_DIR={self.tmp}/units; UPGRADE_STATE={self.tmp}/upgrade-state; LOCK_FILE={self.tmp}/lock\n"
            f"SETUP_LOCK={self.tmp}/setup-lock; ROLLBACK_DIR={self.tmp}/rollback; UFW_FILES=({ufw_file})\n"
            f"PROC_DIR={self.proc}; NTFY_TOPIC_FILE={self.tmp}/ntfy-topic; HOLT_COMMAND={self.bin}/holt\n"
            "TAILNET_POLL_SECONDS=0.1\n"
            # Only root could make a folder of root's own in the stand-in for /proc.
            'process_owner() { cat "$PROC_DIR/$1/owner" 2>/dev/null; }\n'
            "require_root_on_ubuntu() { :; }\nneed_space() { :; }\ncheck_network() { :; }\n"
            f"owner_home() {{ echo {self.home}; }}\n"
            f"RESUME='sudo again'; OWNER={OWNER}\n{body}\n"
        )

    def env(self, **extra: str) -> dict[str, str]:
        kept = {k: v for k, v in os.environ.items() if k not in ("SSH_CONNECTION", "HOLT_FIREWALL_CONFIRMED", "HOLT_SKIP_FIREWALL")}
        return {**kept, "PATH": f"{self.bin}:/usr/bin:/bin", "S": str(self.state), "SECRET": SECRET,
                "SUDO_USER": OWNER, "TERM": "xterm-test", **extra}

    def run_setup(self, body: str, stdin: str = "", **env: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["bash", "-c", self.script(body)], capture_output=True, text=True, input=stdin,
                              env=self.env(**env), check=False, timeout=60)


class CommandLineTest(unittest.TestCase):
    def run_script(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([str(SETUP), *args], capture_output=True, text=True, check=False)

    def test_scripts_are_executable(self) -> None:
        for path in (SETUP, GET_HOLT, REMOTE):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755, path.name)

    def test_help_needs_no_root(self) -> None:
        result = self.run_script("--help")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("usage: sudo deploy/setup.sh", result.stdout)

    def test_refuses_bad_options_before_anything_else(self) -> None:
        for args, message in [
            (["--frobnicate"], "unknown option: --frobnicate"),
            (["--owner"], "--owner takes a value"),
            (["--tailscale-login"], "--tailscale-login takes a value"),
            (["--scout", "a/b"], "--scout takes three values"),
            (["--tailscale-login", "$(id)"], "does not look like a Tailscale login"),
        ]:
            with self.subTest(args=args):
                result = self.run_script(*args)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)

    def test_shares_its_rules_with_the_scripts_it_runs(self) -> None:
        for name in ("tailnet_or_local", "ssh_connections", "tailscale0_addresses", "through_tailscale",
                     "process_owner", "is_tailscaled", "has_tailscale_ssh_session", "ssh_non_tailnet_peers",
                     "ntfy_serve_state"):
            self.assertEqual(function(SETUP, name), function(PROVISION, name))
        for name in ("valid_login", "valid_user"):
            self.assertEqual(function(SETUP, name), function(INSTALL, name))


class PreflightTest(SetupCase):
    NTFY = {"TCP": {"8443": {"HTTPS": True}},
            "Web": {"holt.example.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:2586"}}}}}

    def test_refuses_another_system_an_old_ubuntu_and_another_processor(self) -> None:
        # The check is install-common.sh's. os-release is read by the shell, so the values
        # are changed after the read. EUID is read-only and has to be left out.
        checks = re.sub(r"^  \[\[ \$EUID.*\n", "", function(DEPLOY / "install-common.sh", "require_root_on_ubuntu"),
                        flags=re.MULTILINE)
        for name, version, arch, message in [
            ("debian", "13", "x86_64", "this machine runs debian"),
            ("ubuntu", "22.04", "x86_64", "needs Ubuntu 24.04 or newer"),
            ("ubuntu", "24.04", "aarch64", "this one is aarch64"),
            ("ubuntu", "24.04", "x86_64", None),
        ]:
            with self.subTest(name=name, version=version, arch=arch):
                (self.tmp / "os-release").write_text(f'ID={name}\nVERSION_ID="{version}"\n')
                body = checks.replace("/etc/os-release", str(self.tmp / "os-release"))
                result = self.run_setup(f"{body}uname() {{ echo {arch}; }}\nrequire_root_on_ubuntu; echo fine")
                if message is None:
                    self.assertEqual(result.stdout, "fine\n", result.stderr)
                else:
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(message, result.stderr)

    def test_needs_more_space_with_latex(self) -> None:
        for latex, mb in [("", 3400), ("no", 3400), ("yes", 4000)]:
            result = self.run_setup(f"need_space() {{ echo \"$2\"; }}\nLATEX={latex}; check_space")
            self.assertEqual(result.stdout, f"{mb}\n")

    def test_says_how_it_is_connected_and_changes_nothing(self) -> None:
        for sockets, message in [
            (LAN, "from 192.168.1.20, not known to be through Tailscale"),
            (CGNAT, "from 100.70.0.20, not known to be through Tailscale"),
            (TAILNET, "through Tailscale"),
            (LOOPBACK, "no SSH connection"),
            ("", "no SSH connection"),
        ]:
            with self.subTest(sockets=sockets):
                self.put("ss", sockets)
                result = self.run_setup("stage_preflight")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(message, result.stdout)
        changed = [c for c in self.calls() if not re.match(r"ss |ip -o addr show |tailscale (serve )?status --json$", c)]
        self.assertEqual(changed, [])

    def test_warns_about_little_memory(self) -> None:
        self.assertIn("4 GB or more is better", self.run_setup("memory_mb() { echo 2000; }; stage_preflight").stdout)
        self.assertNotIn("is better", self.run_setup("memory_mb() { echo 3900; }; stage_preflight").stdout)

    def test_leaves_a_holt_set_up_by_hand_alone_unless_adopted(self) -> None:
        (self.tmp / "config.toml").write_text("")
        result = self.run_setup("stage_preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("--adopt", result.stderr)
        self.assertIn("Nothing was changed", result.stderr)
        self.assertEqual(self.run_setup("ADOPT=1; stage_preflight").returncode, 0)

    def test_sends_another_version_to_upgrade(self) -> None:
        (self.app / "server").mkdir(parents=True)
        (self.app / "RELEASE").write_text("0.2.0\n")
        (self.tmp / "install.conf").write_text("latex = no\n")
        result = self.run_setup("stage_preflight")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Holt 0.2.0 is in", result.stderr)
        self.assertIn("upgrade.sh", result.stderr)

    def test_port_443_in_use_stops_a_first_install(self) -> None:
        other = json.loads(json.dumps(SERVED).replace("unix:/run/holt/web.sock", "http://127.0.0.1:3000"))
        funnel = {**SERVED, "AllowFunnel": {"holt.example.ts.net:443": True}}
        shared = json.loads(json.dumps(SERVED))
        shared["Web"]["holt.example.ts.net:443"]["Handlers"]["/other/"] = {"Proxy": "http://127.0.0.1:3000"}
        for serve, message in [
            (other, "already in use by Tailscale"),
            (shared, "holt.example.ts.net/other/ -> http://127.0.0.1:3000"),
            (funnel, "Tailscale Funnel"),
        ]:
            with self.subTest(message=message):
                self.put("serve", json.dumps(serve))
                result = self.run_setup("stage_preflight")
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
        self.put("serve", json.dumps(SERVED))
        self.assertEqual(self.run_setup("stage_preflight").returncode, 0)

    def test_port_8443_in_use_stops_a_first_install_too(self) -> None:
        def serve(proxy: str = "http://127.0.0.1:2586", path: str = "/", **more: object) -> dict[str, object]:
            return {"TCP": {"8443": {"HTTPS": True}},
                    "Web": {"holt.example.ts.net:8443": {"Handlers": {path: {"Proxy": proxy}}}}, **more}

        for config, message in [
            (serve("http://127.0.0.1:3000"), "https://holt.example.ts.net:8443/ -> http://127.0.0.1:3000"),
            (serve(path="/other"), "https://holt.example.ts.net:8443/other -> http://127.0.0.1:2586"),
            ({"TCP": {"8443": {"TCPForward": "127.0.0.1:22"}}}, "TCP port 8443 -> 127.0.0.1:22"),
            ({"Foreground": {"x": serve("http://127.0.0.1:3000")}}, "-> http://127.0.0.1:3000"),
            (serve(AllowFunnel={"holt.example.ts.net:8443": True}), "Tailscale Funnel"),
        ]:
            with self.subTest(message=message):
                self.put("serve", json.dumps(config))
                result = self.run_setup("stage_preflight")
                self.assertEqual(result.returncode, 1)
                self.assertIn("Holt needs port 8443", result.stderr)
                self.assertIn("Nothing was changed", result.stderr)
                self.assertIn(message, result.stderr)
        # Free, or ntfy's already, and whatever other ports do.
        both = {"TCP": {**serve()["TCP"], **SERVED["TCP"]}, "Web": {**serve()["Web"], **SERVED["Web"]}}
        for config in ({}, serve(), both, {"TCP": {"10000": {"TCPForward": "127.0.0.1:22"}}}):
            self.put("serve", json.dumps(config))
            result = self.run_setup("stage_preflight")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertRegex(result.stdout, r"port 443 +ok\nport 8443 +ok\n")

    def test_a_port_conflict_is_only_reported_once_holt_is_there(self) -> None:
        (self.tmp / "config.toml").write_text("")
        (self.tmp / "install.conf").write_text("latex = no\n")
        self.put("serve", json.dumps({"TCP": {"8443": {"TCPForward": "127.0.0.1:22"}}}))
        result = self.run_setup("stage_preflight")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertRegex(result.stdout, r"port 8443 +needs you: it is already in use")
        self.assertIn("WARNING: Holt needs port 8443", result.stderr)
        self.assertIn("Setup leaves it as it is", result.stderr)
        # Funnel is no more accepted for ntfy itself, and what cannot be read is not called ok.
        self.put("serve", json.dumps({**self.NTFY, "AllowFunnel": {"holt.example.ts.net:8443": True}}))
        result = self.run_setup("stage_preflight")
        self.assertRegex(result.stdout, r"port 8443 +needs you: it is open to the whole internet")
        self.assertIn("WARNING: Holt needs port 8443", result.stderr)
        self.put("serve", "garbage")
        self.assertRegex(self.run_setup("stage_preflight").stdout, r"port 8443 +unknown: .*leave this port as it is")

    def test_the_ports_wait_for_a_signed_in_tailscale(self) -> None:
        self.put("tailscale", json.dumps(tailscale_status(BackendState="NeedsLogin")))
        result = self.run_setup("stage_preflight")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ports 443 and 8443", result.stdout)
        self.assertEqual(self.calls("serve status"), [])

    def test_says_when_it_is_connected_over_tailscale_ssh(self) -> None:
        chain = self.under("tailscaled", "tailscaled", "bash", "sudo") + "stage_preflight"
        self.assertRegex(self.run_setup(chain).stdout, r"ssh +connected over Tailscale SSH\n")
        # An sshd connection from elsewhere still counts first.
        self.put("ss", LAN)
        self.assertIn("from 192.168.1.20, not known", self.run_setup(chain).stdout)

    def test_needs_a_login_user_that_is_not_root(self) -> None:
        for body, env in [("OWNER=", {"SUDO_USER": "root"}), ("OWNER=", {"SUDO_USER": ""}), ("OWNER=agent", {})]:
            with self.subTest(body=body, env=env):
                result = self.run_setup(f"{body}; choose_owner", **env)
                self.assertEqual(result.returncode, 1)
                self.assertIn("your own login user", result.stderr)

    def test_a_source_checkout_builds_on_24_04_only(self) -> None:
        (self.release / "RELEASE").unlink()
        (self.release / "scripts").mkdir()
        (self.release / "scripts" / "build-release.sh").write_text("")
        (self.release / "server").mkdir()
        (self.release / "server" / "package.json").write_text('{\n  "version": "0.3.0"\n}\n')
        self.assertEqual(self.run_setup('choose_mode; echo "$MODE"').stdout, "source\n")
        for newer, code in [(False, 0), (True, 1)]:
            compare = "dpkg() { return %d; }" % newer
            result = self.run_setup(f"{compare}\ncheck_source_build")
            self.assertEqual(result.returncode, code, result.stderr)
        self.assertIn("get-holt.sh", result.stderr)
        # Once that version is installed, there is nothing to build.
        (self.app / "server").mkdir(parents=True)
        (self.app / "RELEASE").write_text("0.3.0\n")
        self.assertEqual(self.run_setup('choose_mode; echo "$MODE"').stdout, "installed\n")

    def test_the_fingerprint_follows_the_source_and_not_the_build(self) -> None:
        for name in ("agent-runner", "arena", "deploy", "docs", "prices", "scripts", "server", "shared", "web"):
            (self.release / name / "dist").mkdir(parents=True, exist_ok=True)
        for name in (".nvmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
                     "LICENSE", "README.md", "server/a.ts"):
            (self.release / name).write_text("one")

        def fingerprint() -> str:
            result = self.run_setup("source_fingerprint")
            self.assertRegex(result.stdout, r"^[0-9a-f]{64}\n$", result.stderr)
            return result.stdout

        first = fingerprint()
        (self.release / "server" / "dist" / "a.js").write_text("built")
        self.assertEqual(fingerprint(), first)
        (self.release / "server" / "a.ts").write_text("two")
        self.assertNotEqual(fingerprint(), first)


class TailscaleTest(SetupCase):
    def test_signs_in_with_a_qr_code_only_when_needed(self) -> None:
        self.assertEqual(self.run_setup("connect_tailscale").returncode, 0)
        self.assertEqual(self.calls("tailscale up"), [])
        self.put("tailscale", json.dumps(tailscale_status(BackendState="NeedsLogin")))
        self.assertEqual(self.run_setup("connect_tailscale").returncode, 0)
        self.assertEqual(self.calls("tailscale up"), ["tailscale up --operator=holt --qr"])

    def test_asks_whose_login_it_is(self) -> None:
        result = self.run_setup('confirm_login; echo "LOGIN=$LOGIN"', stdin="\n")
        self.assertIn("Only sam@example.com will be able to open Holt.", result.stdout)
        self.assertIn("LOGIN=sam@example.com", result.stdout)
        other = self.run_setup('confirm_login; echo "LOGIN=$LOGIN"', stdin="n\nnonsense\nkim@github\n")
        self.assertIn("'nonsense' does not look like", other.stdout)
        self.assertIn("LOGIN=kim@github", other.stdout)

    def test_refuses_a_tagged_machine_unless_the_login_is_named(self) -> None:
        tagged = {"UserID": 1, "Tags": ["tag:server"], "DNSName": "holt.example.ts.net."}
        self.put("tailscale", json.dumps(tailscale_status(Self=tagged)))
        result = self.run_setup("confirm_login")
        self.assertEqual(result.returncode, 1)
        self.assertIn("has a tag in Tailscale", result.stderr)
        self.assertEqual(self.run_setup("LOGIN=sam@example.com; confirm_login").returncode, 0)

    def test_certificates_can_be_rechecked_or_skipped(self) -> None:
        self.put("tailscale", json.dumps(tailscale_status(CertDomains=None)))
        skipped = self.run_setup("check_certificates", stdin="\ns\n")
        self.assertIn("https://login.tailscale.com/admin/dns", skipped.stdout)
        self.assertIn("public log", skipped.stdout)
        self.assertIn("Still off", skipped.stdout)
        self.assertRegex(skipped.stdout, r"https +skipped")
        self.put("on", json.dumps(tailscale_status()))
        turned_on = self.run_setup('ask() { cp "$S/on" "$S/tailscale"; REPLY_TEXT=""; }\ncheck_certificates')
        self.assertRegex(turned_on.stdout, r"https +ok")


class TailscaleSshTest(SetupCase):
    def found(self, setup: str = "", name: str = "has_tailscale_ssh_session", **env: str) -> str:
        result = self.run_setup(f"{setup}if {name}; then echo yes; else echo no; fi", **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        return result.stdout.strip()

    def test_sees_tailscaled_among_the_ancestors_of_this_shell(self) -> None:
        self.assertEqual(self.found(self.under("tailscaled", "tailscaled", "login", "bash", "sudo")), "yes")
        self.assertEqual(self.found(self.under("tailscaled", "a name) S 1 (", "sudo")), "yes")
        self.assertEqual(self.found(self.under("sshd", "sshd-session", "bash", "sudo")), "no")
        self.assertEqual(self.found(self.under("not-tailscaled", "tailscaled-x", "bash")), "no")
        self.assertEqual(self.found(), "no", "no /proc to read")
        # A chain that never ends is given up.
        self.assertEqual(self.found(self.process("$$", "bash", 200) + self.process("200", "a", 201)
                                    + self.process("201", "b", 200)), "no")

    def test_sees_a_connection_that_tailscaled_holds_on_port_22_of_tailscale0(self) -> None:
        daemon = self.process("5", "tailscaled", 1)
        v6 = 'ESTAB 0 0 [fd7a:115c:a1e0::1]:22 [fd7a:115c:a1e0::9]:5 users:(("tailscaled",pid=5,fd=4))'
        for sockets, answer in [
            (TAILSCALE_SSH, "yes"),
            (f"{LAN}\n{v6}", "yes"),
            (TAILNET, "no"),  # sshd's own, which ssh_tailnet_peers reports
            (TAILSCALE_SSH.replace("100.64.0.1:22", "100.64.0.1:443"), "no"),
            (TAILSCALE_SSH.replace("100.64.0.1:22", "100.70.0.10:22"), "no"),
            (TAILSCALE_SSH.replace("100.64.0.1:22", "127.0.0.1:22"), "no"),
            (TAILSCALE_SSH.replace("100.64.0.2", "192.168.1.20"), "no"),
            (TAILSCALE_SSH.replace("ESTAB", "TIME-WAIT"), "no"),
        ]:
            with self.subTest(sockets=sockets):
                self.put("ss", sockets)
                self.assertEqual(self.found(daemon), answer)
        # Without the addresses of tailscale0 there is no proof.
        self.put("ss", TAILSCALE_SSH)
        self.put("ip", "")
        self.assertEqual(self.found(daemon), "no")

    def test_sees_a_terminal_that_another_tailscale_ssh_connection_opened(self) -> None:
        daemon = self.process("50", "tailscaled", 1)
        for name, terminal, parent, answer in [
            ("login", 34817, 50, "yes"),
            ("tailscaled", 34817, 50, "yes"),
            ("iptables", 0, 50, "no"),  # a helper of tailscaled itself
            ("bash", 34817, 1, "no"),
        ]:
            with self.subTest(name=name, terminal=terminal):
                lines = daemon + self.process("60", name, parent, terminal)
                self.assertEqual(self.found(lines, "tailscale_ssh_terminal"), answer)

    def test_without_ss_this_shells_own_way_in_is_known(self) -> None:
        self.put("ss-fails", "")
        chain = self.under("tailscaled", "bash", "sudo")
        self.assertEqual(self.found(chain), "yes")
        # But not who else is connected, so that is never taken for nobody.
        for setup in ("", chain):
            self.assertEqual(self.run_setup(setup + "ssh_non_tailnet_peers").stdout, "unknown\n")
        unattended = self.run_setup(chain + "YES=1; " + FirewallTest.BODY)
        self.assertIn("FIREWALL=skipped", unattended.stdout, unattended.stderr)
        self.assertEqual(self.calls("provision"), [])

    def test_only_roots_own_tailscaled_counts(self) -> None:
        """Any user can start a process with that name."""
        for owner, program, answer in [
            (0, "/usr/sbin/tailscaled", "yes"),
            (0, "/usr/bin/tailscaled", "yes"),
            (1000, "/usr/sbin/tailscaled", "no"),
            (1000, "/home/sam/tailscaled", "no"),
            (0, "/home/sam/tailscaled", "no"),
            (0, "/usr/sbin/tailscaled-x", "no"),
            (0, "", "no"),
        ]:
            with self.subTest(owner=owner, program=program):
                daemon = self.process("5", "tailscaled", 1, owner=owner, program=program or "gone")
                if not program:
                    daemon += 'rm "$PROC_DIR/5/exe"\n'
                self.put("ss", "")
                self.assertEqual(self.found(daemon + self.process("$$", "bash", 5)), answer)
                self.assertEqual(self.found(daemon + self.process("60", "login", 5, 34817), "tailscale_ssh_terminal"), answer)
                # On the socket as well, there next to another holder of it.
                self.put("ss", TAILSCALE_SSH.replace('(("tail', '(("x",pid=9,fd=3),("tail'))
                self.assertEqual(self.found(daemon + self.process("$$", "bash", 1)), answer)

    def test_reads_the_real_owner_of_a_process(self) -> None:
        script = function(SETUP, "process_owner") + "PROC_DIR=/proc; process_owner $$; process_owner 1; process_owner none || echo no"
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(result.stdout.split(), [str(os.geteuid()), str(os.stat("/proc/1").st_uid), "no"])


class FirewallTest(SetupCase):
    BODY = 'stage_firewall; echo "FIREWALL=$FIREWALL confirmed=$FIREWALL_CONFIRMED"'

    def order(self, *words: str) -> None:
        calls = self.calls()
        at = [next((i for i, call in enumerate(calls) if call.startswith(word)), -1) for word in words]
        self.assertNotIn(-1, at, calls)
        self.assertEqual(at, sorted(at), calls)

    def test_from_the_lan_it_waits_and_leaves_the_firewall_alone(self) -> None:
        self.put("ss", LAN + "\n" + LOOPBACK)
        process = subprocess.Popen(["bash", "-c", self.script(self.BODY)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env())
        try:
            time.sleep(1)
            self.assertIsNone(process.poll())
            self.assertFalse(self.has("ufw-on"))
            self.assertEqual(self.calls("provision"), [])
            # A connection over Tailscale is the proof it waits for.
            self.put("ss", LAN + "\n" + TAILNET)
            for _ in range(100):
                if self.has("ufw-on"):
                    break
                time.sleep(0.1)
            self.assertTrue(self.has("timer"))
            out, err = process.communicate("\n", timeout=30)
        finally:
            process.kill()
        self.assertIn("FIREWALL=on confirmed=1", out, err)
        self.assertIn(f"ssh {OWNER}@holt.example.ts.net", out)

    def test_over_tailscale_ssh_it_does_not_wait_but_still_arms_the_rollback(self) -> None:
        chain = self.under("tailscaled", "tailscaled", "bash", "sudo")
        for sockets, confirmed in [("", 0), (LAN, 1)]:
            with self.subTest(sockets=sockets):
                self.put("ss", sockets)
                self.put("calls", "")
                result = self.run_setup(chain + self.BODY, stdin="\n")
                self.assertIn(f"FIREWALL=on confirmed={confirmed}", result.stdout, result.stderr)
                self.order("systemd-run", "provision --only firewall", "systemctl stop holt-fw-rollback.timer")
                (self.state / "ufw-on").unlink()
                # Without a yes it goes back.
                result = self.run_setup(chain + self.BODY, stdin="n\n")
                self.assertIn("FIREWALL=skipped confirmed=0", result.stdout, result.stderr)
                self.assertFalse(self.has("ufw-on"))

    def test_from_the_lan_a_second_terminal_over_tailscale_ssh_ends_the_wait(self) -> None:
        self.put("ss", LAN)
        lines = (self.process("50", "tailscaled", 1) + self.process("60", "login", 50, terminal=34817))
        result = self.run_setup(lines + self.BODY, stdin="\n")
        self.assertRegex(result.stdout, r"ssh over tailscale +works", result.stderr)
        self.assertIn("FIREWALL=on confirmed=1", result.stdout)
        self.order("systemd-run", "provision --only firewall")

    def test_arms_the_rollback_before_and_cancels_it_after_the_answer(self) -> None:
        self.put("ss", LAN)
        result = self.run_setup(self.BODY, stdin="k\n\n")
        self.assertIn("FIREWALL=on confirmed=1", result.stdout, result.stderr)
        self.order("systemd-run", "provision --only firewall", "systemctl stop holt-fw-rollback.timer")
        armed = self.calls("systemd-run")[0]
        self.assertIn("--unit=holt-fw-rollback --on-active=120", armed)
        self.assertIn("AccuracySec=1s", armed)
        self.assertIn("confirmed=yes", self.calls("provision --only firewall")[0])
        self.assertTrue(self.has("ufw-on"))
        self.assertFalse(self.has("timer"))

    def test_an_answer_that_is_no_or_missing_puts_it_back(self) -> None:
        self.put("ss", LAN + "\n" + TAILNET)
        for stdin, body in [("n\n", self.BODY), ("", self.BODY), (None, "CONFIRM_SECONDS=1\n" + self.BODY)]:
            with self.subTest(stdin=stdin):
                self.put("calls", "")
                if stdin is None:
                    # Nobody answers: the input stays open and silent.
                    read, write = os.pipe()
                    try:
                        result = subprocess.run(["bash", "-c", self.script(body)], stdin=read, capture_output=True,
                                                text=True, env=self.env(), check=False, timeout=30)
                    finally:
                        os.close(read)
                        os.close(write)
                else:
                    result = self.run_setup(body, stdin=stdin)
                self.assertIn("FIREWALL=skipped confirmed=0", result.stdout, result.stderr)
                self.order("provision --only firewall", "ufw --force disable", "systemctl stop holt-fw-rollback.timer")
                self.assertFalse(self.has("ufw-on"))
                self.assertFalse(self.has("timer"))

    def test_the_rollback_restores_the_rules_and_an_active_firewall(self) -> None:
        self.put("ss", LAN)
        body = 'write_rollback; echo after >"${UFW_FILES[0]}"; bash "$ROLLBACK_DIR/rollback.sh"; cat "${UFW_FILES[0]}"'
        self.assertEqual(self.run_setup("HAD_UFW=0; " + body).stdout, "before\n")
        self.assertEqual(self.calls("ufw"), ["ufw --force disable", "ufw status"])
        self.assertFalse((self.tmp / "rollback").exists())
        self.put("calls", "")
        self.put("ufw-on", "")
        self.assertEqual(self.run_setup("HAD_UFW=1; " + body).stdout, "before\n")
        self.assertEqual(self.calls("ufw"), ["ufw reload", "ufw status"])
        self.assertFalse((self.tmp / "rollback").exists())

    def test_a_rollback_that_fails_says_so_and_keeps_the_copies(self) -> None:
        copies = self.tmp / "rollback"
        for had, broken, body in [
            (0, "disable-fails", ""),
            (1, "reload-fails", ""),
            # The commands work, but the firewall did not end up as it was.
            (1, None, 'rm -f "$S/ufw-on"'),
            # A copy that cannot be put back does not keep the rest from being tried.
            (0, None, 'rm "$ROLLBACK_DIR/user.rules"'),
        ]:
            with self.subTest(had=had, broken=broken, body=body):
                self.put("ufw-on", "")
                self.put("timer", "")
                self.put("calls", "")
                if broken:
                    self.put(broken, "")
                result = self.run_setup(
                    f"HAD_UFW={had}; write_rollback; echo after >\"${{UFW_FILES[0]}}\"\n{body}\n"
                    'if roll_back_now; then echo restored; else echo failed; fi; cat "${UFW_FILES[0]}"'
                )
                missing = "user.rules" in body
                self.assertEqual(result.stdout, "failed\n" + ("after\n" if missing else "before\n"), result.stderr)
                self.assertIn("not fully put back", result.stderr)
                self.assertTrue((copies / "rollback.sh").exists())
                self.assertIs((copies / "user.rules").exists(), not missing)
                self.assertTrue(self.has("timer"), "the timer tries it once more")
                self.assertIn("ufw status", self.calls("ufw"))
                if broken:
                    (self.state / broken).unlink()

    def test_a_failed_rollback_is_tried_again_by_the_next_run(self) -> None:
        self.put("ufw-on", "")
        self.put("disable-fails", "")
        self.run_setup("HAD_UFW=0; write_rollback; roll_back_now || true")
        stopped = self.run_setup(self.BODY)
        self.assertEqual(stopped.returncode, 1)
        self.assertIn("could not be put back", stopped.stderr)
        self.assertTrue((self.tmp / "rollback" / "user.rules").exists())
        (self.state / "disable-fails").unlink()
        again = self.run_setup(self.BODY, HOLT_SKIP_FIREWALL="yes")
        self.assertIn("FIREWALL=skipped", again.stdout, again.stderr)
        self.assertFalse(self.has("ufw-on"))
        self.assertFalse((self.tmp / "rollback").exists())

    def test_waits_for_a_rollback_that_the_timer_has_started(self) -> None:
        for body in ("cancel_rollback", "roll_back_now"):
            with self.subTest(body=body):
                self.put("calls", "")
                self.put("timer", "")
                self.put("service", "x\nx\n")
                result = self.run_setup(f"HAD_UFW=0; write_rollback; {body} && echo done")
                self.assertEqual(result.stdout, "done\n", result.stderr)
                self.order("systemctl stop holt-fw-rollback.timer", "systemctl is-active holt-fw-rollback.service")
                self.assertEqual(len(self.calls("is-active holt-fw-rollback.service")), 3)

    def test_the_firewall_is_not_kept_once_the_rollback_has_begun(self) -> None:
        for begun in (': >"$ROLLBACK_DIR/started"', 'bash "$ROLLBACK_DIR/rollback.sh"'):
            with self.subTest(begun=begun):
                self.put("timer", "")
                result = self.run_setup(f"HAD_UFW=0; write_rollback; {begun}; cancel_rollback || echo refused")
                self.assertEqual(result.stdout, "refused\n", result.stderr)

    def test_two_rollbacks_at_once_run_one_after_the_other(self) -> None:
        result = self.run_setup(
            'HAD_UFW=0; write_rollback; exec 7<"$ROLLBACK_DIR"; flock 7\n'
            'bash "$ROLLBACK_DIR/rollback.sh" & sleep 0.5; cat "$S/calls"; echo waited\n'
            'rm "$ROLLBACK_DIR/rollback.sh"; flock -u 7; wait $! && echo ended'
        )
        self.assertEqual(result.stdout, "waited\nended\n", result.stderr)
        self.assertEqual(self.calls("ufw"), [])

    def test_skip_firewall_leaves_the_step_out(self) -> None:
        for sockets in ("", LAN):
            for yes in ("YES=1; ", ""):
                with self.subTest(sockets=sockets, yes=yes):
                    self.put("ss", sockets)
                    self.put("calls", "")
                    result = self.run_setup(yes + self.BODY, HOLT_SKIP_FIREWALL="yes", HOLT_FIREWALL_CONFIRMED="yes")
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("skipped (HOLT_SKIP_FIREWALL=yes was set)", result.stdout)
                    self.assertIn("FIREWALL=skipped confirmed=0", result.stdout)
                    self.assertEqual(self.calls("provision") + self.calls("ufw"), [])

    def test_without_ss_it_does_not_take_silence_for_nobody(self) -> None:
        self.put("ss-fails", "")
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers").stdout, "unknown\n")
        self.assertEqual(self.run_setup("ssh_tailnet_peers").stdout, "")
        lan = "192.168.1.20 51234 192.168.1.10 22"
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers", SSH_CONNECTION=lan).stdout, "192.168.1.20\n")
        cgnat = "100.70.0.20 51234 100.70.0.10 22"
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers", SSH_CONNECTION=cgnat).stdout, "100.70.0.20\n")
        tailnet = "100.64.0.2 51234 100.64.0.1 22"
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers", SSH_CONNECTION=tailnet).stdout, "")

        unattended = self.run_setup("YES=1; " + self.BODY)
        self.assertIn("FIREWALL=skipped", unattended.stdout, unattended.stderr)
        self.assertIn("could not be read", unattended.stdout)
        self.assertEqual(self.calls("provision"), [])
        # With a person there it asks, and then arms the rollback as for a LAN connection.
        self.assertEqual(self.run_setup(self.BODY).returncode, 1)
        self.assertEqual(self.calls("provision"), [])
        confirmed = self.run_setup(self.BODY, stdin="k\n\n")
        self.assertIn("cannot tell whether you are connected over SSH", confirmed.stdout)
        self.assertIn("FIREWALL=on confirmed=1", confirmed.stdout, confirmed.stderr)
        self.order("systemd-run", "provision --only firewall")

    def test_with_yes_and_without_ss_the_callers_word_is_enough(self) -> None:
        self.put("ss-fails", "")
        result = self.run_setup("YES=1; " + self.BODY, HOLT_FIREWALL_CONFIRMED="yes")
        self.assertIn("FIREWALL=on confirmed=1", result.stdout, result.stderr)

    def test_an_address_of_the_tailnets_range_on_another_interface_is_not_tailscale(self) -> None:
        self.put("ss", CGNAT)
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers").stdout, "100.70.0.20\n")
        self.assertEqual(self.run_setup("ssh_tailnet_peers").stdout, "")
        self.assertIn("FIREWALL=skipped", self.run_setup("YES=1; " + self.BODY).stdout)
        self.assertFalse(self.has("ufw-on"))
        # Only connections to an address of tailscale0, in either family.
        v6 = 'ESTAB 0 0 [fd7a:115c:a1e0::1]:22 [fd7a:115c:a1e0::9]:5 users:(("sshd-session",pid=5,fd=4))'
        mapped = 'ESTAB 0 0 [::ffff:100.64.0.1]:22 [::ffff:100.64.0.7]:5 users:(("sshd",pid=6,fd=4))'
        self.put("ss", "\n".join([CGNAT, TAILNET, v6, mapped, LOOPBACK]))
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers").stdout, "100.70.0.20\n")
        self.assertEqual(sorted(self.run_setup("ssh_tailnet_peers").stdout.split()),
                         sorted(["100.64.0.2", "fd7a:115c:a1e0::9", "::ffff:100.64.0.7"]))
        # When tailscale0 cannot be read, the peer's address is all there is.
        self.put("ip", "")
        self.assertEqual(self.run_setup("ssh_non_tailnet_peers").stdout, "")

    def test_without_a_rollback_timer_the_firewall_stays_off(self) -> None:
        self.put("ss", LAN)
        self.put("no-timer", "")
        result = self.run_setup(self.BODY, stdin="k\n")
        self.assertIn("FIREWALL=skipped", result.stdout, result.stderr)
        self.assertEqual(self.calls("provision"), [])

    def test_skipping_changes_nothing(self) -> None:
        self.put("ss", LAN)
        result = self.run_setup(self.BODY, stdin="s\n")
        self.assertIn("FIREWALL=skipped confirmed=0", result.stdout, result.stderr)
        self.assertEqual(self.calls("provision") + self.calls("systemd-run"), [])

    def test_the_end_of_the_input_is_no_answer(self) -> None:
        self.put("ss", LAN)
        result = self.run_setup(self.BODY)
        self.assertEqual(result.returncode, 1)
        self.assertIn("the input ended", result.stderr)
        self.assertFalse(self.has("ufw-on"))

    def test_at_the_machine_itself_nothing_is_asked(self) -> None:
        result = self.run_setup(self.BODY)
        self.assertIn("FIREWALL=on confirmed=0", result.stdout, result.stderr)
        self.assertEqual(self.calls("systemd-run"), [])

    def test_with_yes_a_lan_connection_needs_the_callers_word(self) -> None:
        self.put("ss", LAN)
        result = self.run_setup("YES=1; " + self.BODY)
        self.assertIn("FIREWALL=skipped", result.stdout, result.stderr)
        self.assertFalse(self.has("ufw-on"))
        result = self.run_setup("YES=1; " + self.BODY, HOLT_FIREWALL_CONFIRMED="yes")
        self.assertIn("FIREWALL=on confirmed=1", result.stdout, result.stderr)

    def test_ctrl_c_leaves_the_timer_and_the_next_run_starts_afresh(self) -> None:
        self.put("ss", LAN)
        process = subprocess.Popen(
            ["bash", "-c", self.script("trap on_exit EXIT; trap on_stop INT TERM HUP\n" + self.BODY)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=self.env(),
        )
        try:
            assert process.stdin is not None
            process.stdin.write("k\n")
            process.stdin.flush()
            for _ in range(100):
                if self.has("ufw-on"):
                    break
                time.sleep(0.1)
            time.sleep(0.5)
            process.send_signal(signal.SIGINT)
            out, err = process.communicate(timeout=30)
        finally:
            process.kill()
        self.assertEqual(process.returncode, 130, err)
        self.assertIn("goes back to how it was", out)
        self.assertIn("sudo again", out)
        self.assertTrue(self.has("timer"), "the timer is what lets the owner back in")
        self.assertEqual(self.calls("systemctl stop"), [])
        # The next run undoes the unconfirmed firewall before it asks again.
        again = self.run_setup(self.BODY, stdin="s\n")
        self.assertIn("putting it back", again.stdout, again.stderr)
        self.assertIn("FIREWALL=skipped", again.stdout)
        self.assertFalse(self.has("ufw-on"))
        self.assertFalse(self.has("timer"))


class InstallStageTest(SetupCase):
    def test_passes_on_what_was_settled(self) -> None:
        body = ("MODE=release; LOGIN=sam@example.com; LATEX=yes; OWNER_SHELL=1; SCOUT=(a/b main c/d); "
                "FIREWALL=on; FIREWALL_CONFIRMED=1; stage_install")
        result = self.run_setup(body)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls("install --"), [
            f"install --owner {OWNER} --tailscale-login sam@example.com --latex --owner-shell --scout a/b main c/d confirmed=yes skip_fw=no"
        ])

    def test_the_callers_environment_does_not_confirm_a_skipped_firewall(self) -> None:
        self.run_setup("MODE=release; FIREWALL=skipped; stage_install", HOLT_FIREWALL_CONFIRMED="yes")
        self.assertIn("--no-latex confirmed=no skip_fw=yes", self.calls("install --")[0])

    def test_a_skipped_firewall_stays_off_when_the_lan_connection_ends(self) -> None:
        self.put("lan-drops", "")
        result = self.run_setup("MODE=release; FIREWALL=skipped; stage_install")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("skip_fw=yes", self.calls("install --")[0])
        self.assertFalse(self.has("ufw-on"))

    def test_a_failed_install_says_how_to_go_on(self) -> None:
        self.put("install-fails", "")
        result = self.run_setup("MODE=release; stage_install; echo went-on")
        self.assertEqual(result.returncode, 1)
        self.assertIn("sudo again", result.stderr)
        self.assertNotIn("went-on", result.stdout)


class ProviderTest(SetupCase):
    def test_runs_the_official_programs_as_agent_with_a_clean_environment(self) -> None:
        for choice, command in [
            ("1", "/opt/holt/agent-cli/bin/claude auth login"),
            ("2", "/opt/holt/agent-cli/bin/codex login --device-auth"),
        ]:
            with self.subTest(choice=choice):
                self.put("calls", "")
                result = self.run_setup("stage_provider", stdin=f"{choice}\n\n", OPENAI_API_KEY="leak")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.calls("--pty"), [
                    "runuser --pty -u agent -- env -i HOME=/home/agent "
                    f"PATH=/opt/holt/agent-cli/bin:/usr/local/bin:/usr/bin:/bin TERM=xterm-test {command}"
                ])
                self.assertIn("is ready", result.stdout)

    def test_never_captures_logs_or_pipes_the_sign_in(self) -> None:
        text = function(SETUP, "provider_login")
        last = text.split("runuser --pty")[1]
        for sign in ("|", ">", "$(", "tee", "script "):
            self.assertNotIn(sign, last)
        self.assertIn('    provider_login "$kind" || echo "The sign-in ended early."\n', SETUP.read_text())
        # What the program prints reaches the terminal on the stream it chose, and no file.
        result = self.run_setup("stage_provider", stdin="1\n\n")
        self.assertIn(SECRET, result.stdout)
        self.assertIn(SECRET, result.stderr)
        for path in self.tmp.rglob("*"):
            if path.is_file():
                self.assertNotIn(SECRET, path.read_text(), path)

    def test_says_honestly_when_it_is_still_signed_out(self) -> None:
        self.put("login-fails", "")
        result = self.run_setup('stage_provider; printf "%s\\n" "${TODO[@]}"', stdin="1\n3\n")
        self.assertIn("Claude Code is still signed out", result.stdout, result.stderr)
        self.assertNotIn("is ready", result.stdout)
        self.assertIn("Sign in to a provider", result.stdout)

    def test_a_ready_provider_can_be_kept_as_it_is(self) -> None:
        self.put("codex", "ready")
        result = self.run_setup('stage_provider; echo "todo=${#TODO[@]}"', stdin="\n")
        self.assertIn("✓ Codex (ChatGPT) is already signed in", result.stdout, result.stderr)
        self.assertIn("todo=0", result.stdout)
        self.assertEqual(self.calls("--pty"), [])

    def test_an_api_key_is_not_a_login_that_holt_can_use(self) -> None:
        self.put("codex", "unsupported_account")
        result = self.run_setup('stage_provider; echo "todo=${#TODO[@]}"', stdin="3\n")
        self.assertIn("Codex (ChatGPT) is signed in with an API key, and Holt needs a ChatGPT login", result.stdout)
        self.assertIn("todo=1", result.stdout)

    def test_an_unreadable_state_is_unknown(self) -> None:
        for answer in ("", "not json", '{"ok": true, "state": "something else"}'):
            result = self.run_setup(f"runuser() {{ echo '{answer}'; }}\nprovider_state claude")
            self.assertEqual(result.stdout, "unknown\n")


class FinishTest(SetupCase):
    def mode(self) -> int:
        return stat.S_IMODE(self.home.stat().st_mode)

    def test_a_closed_home_is_not_asked_about(self) -> None:
        result = self.run_setup("close_home")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("chmod", result.stdout)

    def test_offers_to_close_an_open_home_and_takes_no_for_an_answer(self) -> None:
        body = 'close_home; echo "todo=${TODO[*]:-}"'
        self.home.chmod(0o755)
        declined = self.run_setup(body, stdin="n\n")
        self.assertEqual(self.mode(), 0o755)
        self.assertIn(f"todo=Close your home folder to the agents: chmod 700 {self.home}", declined.stdout)
        accepted = self.run_setup(body, stdin="\n")
        self.assertEqual(self.mode(), 0o700, accepted.stderr)
        self.assertTrue(accepted.stdout.endswith("todo=\n"))
        self.assertIn(f"runuser -u {OWNER} -- env HOME={self.home}", self.calls("chmod 700")[-1])

    def test_checks_the_walls_as_the_owner_with_the_owners_home(self) -> None:
        self.run_setup("MODE=release; stage_install")
        good = self.run_setup('check_boundary; echo "todo=${#TODO[@]}"')
        self.assertIn(f"verify HOME={self.home}", self.calls("verify"))
        self.assertIn("1 passed, 0 failed, 0 skipped", good.stdout, good.stderr)
        self.assertIn("todo=0", good.stdout)
        self.put("wall-broken", "")
        bad = self.run_setup('check_boundary; echo "todo=${#TODO[@]}"')
        self.assertIn("FAIL  two", bad.stdout, bad.stderr)
        self.assertIn("todo=1", bad.stdout)

    def test_makes_a_code_only_when_holt_can_be_opened(self) -> None:
        result = self.run_setup('pair_browser; printf "%s\\n" "${TODO[@]}"')
        self.assertIn("Holt has no address yet", result.stdout, result.stderr)
        self.assertEqual(self.calls("holt-admin"), [])
        self.run_setup("MODE=release; stage_install")
        result = self.run_setup("pair_browser", stdin="\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls("holt-admin"), ["sudo -u holt holt-admin pair --qr"])


    def test_offers_phone_notifications_only_when_somebody_can_answer(self) -> None:
        self.executable(self.bin / "holt", 'echo "holt $*" >>"$S/calls"; [[ ! -e $S/holt-fails ]]')
        body = "offer_notifications; echo went-on"
        result = self.run_setup(body, stdin="y\n")
        self.assertEqual(result.stdout, "went-on\n", "ntfy is not set up")
        (self.tmp / "ntfy-topic").write_text("holt-0123456789abcdef\n")
        self.assertEqual(self.run_setup("YES=1; " + body).stdout, "went-on\n")
        self.assertIn("went-on", self.run_setup(body, stdin="\n").stdout)
        self.assertEqual(self.calls("holt notifications"), [])
        self.assertIn("went-on", self.run_setup(body, stdin="y\n").stdout)
        self.assertEqual(self.calls("holt notifications"), ["holt notifications"])
        self.put("holt-fails", "")
        failed = self.run_setup(body, stdin="y\n")
        self.assertIn("To try again: holt notifications", failed.stdout)
        self.assertIn("went-on", failed.stdout)

    def test_a_port_of_something_else_is_left_to_do_and_no_password_is_sent_there(self) -> None:
        self.executable(self.bin / "holt", 'echo "holt $*" >>"$S/calls"')
        (self.tmp / "ntfy-topic").write_text("holt-0123456789abcdef\n")
        ntfy = PreflightTest.NTFY
        other = json.loads(json.dumps(ntfy).replace(":2586", ":3000"))
        for serve, message in [(other, "http://127.0.0.1:3000"),
                               ({**ntfy, "AllowFunnel": {"holt.example.ts.net:8443": True}}, "Tailscale Funnel")]:
            for yes in ("", "YES=1; "):
                with self.subTest(message=message, yes=yes):
                    self.put("serve", json.dumps(serve))
                    result = self.run_setup(yes + "offer_notifications; summary", stdin="y\n")
                    self.assertIn("== Almost done ==", result.stdout, result.stderr)
                    self.assertIn(message, result.stdout)
        self.assertEqual(self.calls("holt notifications"), [])
        self.put("serve", json.dumps(ntfy))
        self.run_setup("offer_notifications", stdin="y\n")
        self.assertEqual(self.calls("holt notifications"), ["holt notifications"])

    def test_the_notifications_come_from_the_release_when_the_command_is_not_installed(self) -> None:
        (self.tmp / "ntfy-topic").write_text("holt-0123456789abcdef\n")
        (self.release / "deploy" / "files").mkdir()
        self.executable(self.release / "deploy" / "files" / "holt", 'echo "release holt $*" >>"$S/calls"')
        self.run_setup("offer_notifications", stdin="y\n")
        self.assertEqual(self.calls("release holt"), ["release holt notifications"])

    def test_ctrl_c_in_the_notifications_goes_on_to_the_summary(self) -> None:
        (self.tmp / "ntfy-topic").write_text("holt-0123456789abcdef\n")
        # Ctrl-C reaches both this command and setup.sh, as they share the terminal.
        self.executable(self.bin / "holt", "kill -INT $PPID; kill -INT $$; sleep 5")
        result = self.run_setup("trap on_stop INT; offer_notifications; summary; trap -p INT", stdin="y\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("== Holt is ready ==", result.stdout)
        self.assertIn("trap -- 'on_stop' SIGINT", result.stdout)

    def test_the_summary_names_the_short_commands(self) -> None:
        text = self.run_setup("LATEX=no; summary").stdout
        for command in ("holt doctor", "holt pair", "holt notifications", "holt add latex", "holt help"):
            self.assertIn(f"    {command} ", text)
        self.assertNotIn("holt add latex", self.run_setup("LATEX=yes; summary").stdout)


class WholeSetupTest(SetupCase):
    def in_terminal(self, answers: str, *args: str) -> tuple[int, str, str]:
        """setup.sh's main, with a real terminal as its input."""
        master, slave = pty.openpty()
        try:
            os.write(master, answers.encode())
            result = subprocess.run(["bash", "-c", self.script('main "$@"'), "setup", *args], stdin=slave,
                                    capture_output=True, text=True, env=self.env(), check=False, timeout=60)
        finally:
            os.close(master)
            os.close(slave)
        return result.returncode, result.stdout, result.stderr

    def test_from_a_fresh_machine_to_a_pairing_code(self) -> None:
        self.put("ss", LAN)
        self.put("tailscale", json.dumps(tailscale_status(BackendState="NeedsLogin")))
        # LaTeX no, start, the login is mine, k, firewall works, Claude, go on, pair.
        code, out, err = self.in_terminal("\n\n\nk\n\n1\n\n\n")
        self.assertEqual(code, 0, err)
        self.assertIn("This run has changed nothing yet. Press Enter to start, or Ctrl-C to leave.", err)
        self.assertIn("Press Enter to generate your 5-minute pairing code and QR code...", err)
        for word in ("disableBypassPermissionsMode", "disableAutoMode", "holt", "agent", "ntfy", "firewall"):
            self.assertIn(word, out)
        self.assertIn("== Holt is ready ==", out)
        self.assertIn("Holt: https://holt.example.ts.net", out)
        wanted = ["provision --only packages,users,tailscale", "tailscale up --operator=holt --qr", "systemd-run",
                  "provision --only firewall", "install --owner", "runuser --pty", "verify HOME", "sudo -u holt holt-admin pair --qr"]
        calls = self.calls()
        at = [next(i for i, call in enumerate(calls) if call.startswith(word)) for word in wanted]
        self.assertEqual(at, sorted(at), calls)

        # A second run asks for nothing that is done.
        self.put("calls", "")
        (self.tmp / "install.conf").write_text("latex = no\n")
        code, out, err = self.in_terminal("\n\n\n")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.calls("tailscale up") + self.calls("systemd-run") + self.calls("--pty"), [])
        self.assertRegex(out, r"firewall +on already")
        self.assertIn("== Holt 0.3.0 is installed ==\n\nSetup looks at each part again, and changes only what is missing.\n", out)
        self.assertNotIn("What setup will change", out)

    def test_yes_asks_nothing_and_lists_what_needs_a_person(self) -> None:
        self.put("ss", LAN)
        result = self.run_setup("main --yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        for text in ("Almost done", "The firewall is OFF", "Sign in to a provider", "Pair your browser",
                     "sudo again"):
            self.assertIn(text, result.stdout)
        self.assertEqual(self.calls("holt-admin") + self.calls("--pty"), [])

    def test_says_how_to_run_it_again(self) -> None:
        body = "RESUME=''; parse_arguments --latex; echo \"$RESUME\""
        self.assertEqual(self.run_setup(body).stdout, f"sudo {self.release}/deploy/setup.sh --latex\n")
        installed = f'SCRIPT_DIR="$APP_DIR/deploy"; HOLT_COMMAND=/bin/sh; {body}'
        self.assertEqual(self.run_setup(installed).stdout, "holt setup --latex\n")

    def test_needs_a_terminal_without_yes(self) -> None:
        result = self.run_setup("main")
        self.assertEqual(result.returncode, 1)
        self.assertIn("run it in a terminal", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_leaving_at_the_plan_changes_nothing(self) -> None:
        master, slave = pty.openpty()
        process = subprocess.Popen(["bash", "-c", self.script("main --no-latex")], stdin=slave, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, env=self.env())
        try:
            time.sleep(2)
            process.send_signal(signal.SIGINT)
            out, err = process.communicate(timeout=30)
        finally:
            process.kill()
            os.close(master)
            os.close(slave)
        self.assertEqual(process.returncode, 130, err)
        self.assertIn("This run has changed nothing yet", err)
        self.assertIn("run this again", out)
        self.assertEqual(self.calls("provision") + self.calls("install"), [])


class GetHoltTest(unittest.TestCase):
    NAME = "holt-0.3.0-linux-x64"

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.tmp = Path(self.folder)
        self.bin = self.tmp / "bin"
        self.site = self.tmp / "site"
        self.work = self.tmp / "work"
        for folder in (self.bin, self.site, self.work):
            folder.mkdir()
        self.log = self.tmp / "log"
        self.log.write_text("")
        # curl serves the folder "site" by the last part of the address.
        stubs = {
            "curl": f'url=${{!#}}; while (($#)); do [[ $1 != -o ]] || out=$2; shift; done\n'
                    f'echo "curl $url" >>{self.log}\ncp "{self.site}/${{url##*/}}" "$out"',
            "sudo": f'echo "sudo" >>{self.log}\nexec "$@"',
        }
        for name, body in stubs.items():
            (self.bin / name).write_text(f"#!/bin/bash\n{body}\n")
            (self.bin / name).chmod(0o755)
        self.pack()

    def pack(self, with_setup: bool = True) -> None:
        deploy = self.tmp / self.NAME / "deploy"
        deploy.mkdir(parents=True, exist_ok=True)
        script = deploy / "setup.sh"
        if with_setup:
            script.write_text(f'#!/bin/bash\nprintf "setup"  >>{self.log}\nprintf " [%s]" "$@" >>{self.log}\n'
                              f'stat -c " %a" "$(dirname "$0")/../.." >>{self.log}\nexit "${{SETUP_EXIT:-0}}"\n')
            script.chmod(0o755)
        else:
            script.unlink()
        archive = self.site / f"{self.NAME}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(self.tmp / self.NAME, self.NAME)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (self.site / f"{self.NAME}.tar.gz.sha256").write_text(f"{digest}  {self.NAME}.tar.gz\n")
        (self.site / "latest").write_text(json.dumps({"tag_name": "v0.3.0", "name": "Holt"}, indent=2))

    def get(self, *args: str, script: Path = GET_HOLT, **env: str) -> subprocess.CompletedProcess[str]:
        kept = {k: v for k, v in os.environ.items() if k != "HOLT_REPO"}
        return subprocess.run(["bash", str(script), "--dir", str(self.work), *args], capture_output=True, text=True,
                              check=False, env={**kept, "PATH": f"{self.bin}:/usr/bin:/bin", **env})

    def test_checks_unpacks_and_starts_setup_with_the_flags(self) -> None:
        result = self.get("--version", "v0.3.0", "--repo", "you/Holt", "--latex", "--tailscale-login", "a b@c")
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.log.read_text()
        self.assertIn(f"curl https://github.com/you/Holt/releases/download/v0.3.0/{self.NAME}.tar.gz\n", log)
        self.assertRegex(log, r"setup \[--resume-command\] \[bash [^\]]*\] \[--latex\] \[--tailscale-login\] \[a b@c\] 700\n")
        self.assertEqual(list(self.work.iterdir()), [])

    def test_finds_the_latest_release(self) -> None:
        result = self.get("--repo", "you/Holt")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("https://api.github.com/repos/you/Holt/releases/latest", self.log.read_text())
        self.assertIn("setup ", self.log.read_text())

    def test_refuses_a_changed_archive_before_unpacking(self) -> None:
        with (self.site / f"{self.NAME}.tar.gz").open("ab") as file:
            file.write(b"x")
        marker = self.tmp / "unpacked"
        (self.bin / "tar").write_text(f"#!/bin/bash\n: >{marker}\n")
        (self.bin / "tar").chmod(0o755)
        result = self.get("--repo", "you/Holt")
        self.assertEqual(result.returncode, 1)
        self.assertIn("does not match its checksum", result.stderr)
        self.assertFalse(marker.exists())
        self.assertNotIn("setup", self.log.read_text())
        self.assertEqual(list(self.work.iterdir()), [])

    def test_refuses_a_checksum_of_something_else(self) -> None:
        empty = hashlib.sha256(b"").hexdigest()
        good = (self.site / f"{self.NAME}.tar.gz.sha256").read_text()
        for text in (f"{empty}  /dev/null\n", good + f"{empty}  /dev/null\n", "", "<html>\n"):
            with self.subTest(text=text):
                (self.site / f"{self.NAME}.tar.gz.sha256").write_text(text)
                result = self.get("--repo", "you/Holt")
                self.assertEqual(result.returncode, 1)
                self.assertIn("is not a checksum of", result.stderr)
                self.assertNotIn("setup", self.log.read_text())

    def test_verify_only_and_dry_run_start_nothing(self) -> None:
        result = self.get("--repo", "you/Holt", "--verify-only")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("the checksum matches", result.stdout)
        self.log.write_text("")
        result = self.get("--repo", "you/Holt", "--version", "0.3.0", "--dry-run", "--latex")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("deploy/setup.sh --latex", result.stdout)
        self.assertEqual(self.log.read_text(), "")
        self.assertEqual(list(self.work.iterdir()), [])

    def test_for_an_upgrade_it_names_the_latest_and_saves_the_two_files(self) -> None:
        result = self.get("--repo", "you/Holt", "--print-latest")
        self.assertEqual((result.returncode, result.stdout), (0, "0.3.0\n"), result.stderr)
        self.assertNotIn(self.NAME, self.log.read_text())
        kept = self.tmp / "kept"
        kept.mkdir()
        result = self.get("--repo", "you/Holt", "--version", "0.3.0", "--save", str(kept))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(file.name for file in kept.iterdir()), [f"{self.NAME}.tar.gz", f"{self.NAME}.tar.gz.sha256"])
        self.assertNotIn("setup", self.log.read_text())
        self.assertEqual(list(self.work.iterdir()), [])
        self.assertIn("is not a folder", self.get("--repo", "you/Holt", "--save", str(kept / "none")).stderr)

    def test_hands_on_the_exit_status_and_cleans_up(self) -> None:
        result = self.get("--repo", "you/Holt", SETUP_EXIT="7")
        self.assertEqual(result.returncode, 7)
        self.assertEqual(list(self.work.iterdir()), [])

    def test_a_release_from_before_the_guided_setup(self) -> None:
        self.pack(with_setup=False)
        result = self.get("--repo", "you/Holt")
        self.assertEqual(result.returncode, 1)
        self.assertIn("from before the guided setup", result.stderr)

    def test_where_the_repository_comes_from(self) -> None:
        alone = self.tmp / "get-holt.sh"
        alone.write_text(GET_HOLT.read_text())
        result = self.get("--dry-run", "--version", "0.3.0", script=alone)
        self.assertEqual(result.returncode, 1)
        self.assertIn("--repo <owner/name>", result.stderr)
        self.assertIn("you/fork", self.get("--dry-run", "--version", "0.3.0", script=alone, HOLT_REPO="you/fork").stdout)
        # In a checkout or a release, the unit file next to it names the project.
        self.assertIn("github.com/", self.get("--dry-run", "--version", "0.3.0").stdout)
        for bad in ("v", "latest", "0.3", "vv0.3.0"):
            result = self.get("--repo", "you/Holt", "--version", bad, "--dry-run")
            self.assertEqual(result.returncode, 1)
            self.assertIn(f"--version: '{bad}' is not a version", result.stderr)
        for bad in ("you", "you/..", "you/a b", "../x"):
            self.assertEqual(self.get("--repo", bad, "--dry-run").returncode, 1)

    def test_the_release_workflow_writes_the_repository_into_its_copy(self) -> None:
        self.assertEqual(GET_HOLT.read_text().count("\nDEFAULT_REPO=''\n"), 1)
        line = re.search(r"^ +(sed .*DEFAULT_REPO=.*)$", WORKFLOW.read_text(), re.MULTILINE)
        assert line is not None
        (self.tmp / "release").mkdir()
        (self.tmp / "deploy").mkdir()
        shutil.copy(GET_HOLT, self.tmp / "deploy")
        subprocess.run(["bash", "-c", line.group(1)], cwd=self.tmp, check=True,
                       env={**os.environ, "GITHUB_REPOSITORY": "you/fork"})
        result = self.get("--dry-run", "--version", "0.3.0", script=self.tmp / "release" / "get-holt.sh")
        self.assertIn("https://github.com/you/fork/releases/download/v0.3.0/", result.stdout, result.stderr)


class RemoteSetupTest(unittest.TestCase):
    """remote-setup.sh against an ssh that runs the commands in a folder of this machine."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.tmp = Path(self.folder)
        self.bin = self.tmp / "bin"
        self.far = self.tmp / "far"
        self.bin.mkdir()
        self.far.mkdir()
        self.log = self.tmp / "log"
        self.log.write_text("")
        (self.tmp / "probe").write_text(self.probe())
        # The first command is the probe, answered from a file. Later ones run in "far".
        (self.bin / "ssh").write_text(f"""#!/bin/bash
tty=no; args=()
while (($#)); do
  case $1 in
  -o | -O) [[ $1 != -O ]] || exit 0; shift 2 ;;
  -t) tty=yes; shift ;;
  *) args+=("$1"); shift ;;
  esac
done
echo "ssh tty=$tty target=${{args[0]}} words=${{#args[@]}}" >>{self.log}
if [[ ${{args[1]}} == *"holt-probe id="* ]]; then cat {self.tmp}/probe; exit "${{PROBE_EXIT:-0}}"; fi
[[ $tty == no || -z ${{SSH_DROPS:-}} ]] || exit 255
cd {self.far} && PATH={self.tmp}/far-bin:/usr/bin:/bin exec sh -c "${{args[1]}}"
""")
        (self.bin / "ssh").chmod(0o755)
        far_bin = self.tmp / "far-bin"
        far_bin.mkdir()
        (far_bin / "sudo").write_text(f'#!/bin/bash\necho "sudo ${{1##*/}}" >>{self.log}\nexec "$@"\n')
        (far_bin / "tailscale").write_text(f"""#!/bin/bash
if [[ $* == "serve status" ]]; then [[ -e {self.tmp}/not-served ]] || echo "|-- proxy unix:/run/holt/web.sock"
else echo '{{"Self": {{"DNSName": "holt.example.ts.net."}}}}'; fi
""")
        for path in far_bin.iterdir():
            path.chmod(0o755)

    def probe(self, name: str = "ubuntu", version: str = "24.04", arch: str = "x86_64", sudo: str = "yes") -> str:
        return (f"Welcome!\nholt-probe id={name}\nholt-probe version={version}\n"
                f"holt-probe arch={arch}\nholt-probe sudo={sudo}\n")

    def remote(self, *args: str, script: Path = REMOTE, path: str | None = None, **env: str) -> subprocess.CompletedProcess[str]:
        kept = {k: v for k, v in os.environ.items() if k != "HOLT_REPO"}
        return subprocess.run(["/bin/bash", str(script), *args], capture_output=True, text=True, check=False, timeout=60,
                              stdin=subprocess.DEVNULL, env={**kept, "PATH": path or f"{self.bin}:/usr/bin:/bin", **env})

    def archive(self) -> Path:
        deploy = self.tmp / "holt-0.3.0-linux-x64" / "deploy"
        deploy.mkdir(parents=True, exist_ok=True)
        (deploy / "setup.sh").write_text(f'#!/bin/bash\nprintf "setup" >>{self.log}\nprintf " [%s]" "$@" >>{self.log}\n'
                                         f'echo >>{self.log}\nexit "${{SETUP_EXIT:-0}}"\n')
        (deploy / "setup.sh").chmod(0o755)
        path = self.tmp / "holt-0.3.0-linux-x64.tar.gz"
        with tarfile.open(path, "w:gz") as tar:
            tar.add(deploy.parent, "holt-0.3.0-linux-x64")
        return path

    def test_help_and_bad_arguments(self) -> None:
        self.assertEqual(self.remote("--help").returncode, 0)
        for args, message in [
            ([], "which machine?"),
            (["-oProxyCommand=id"], "unknown option"),
            (["me@-oProxyCommand=id"], "is not a machine"),
            (["me@box; id"], "is not a machine"),
            (["me@a", "me@b"], "one machine at a time"),
            (["me@box", "--release", "latest"], "is not a version"),
            (["me@box", "--release", "0.3.0", "--from-source"], "choose one of"),
            (["me@box", "--archive", "/no/such/file"], "there is no file"),
        ]:
            with self.subTest(args=args):
                result = self.remote(*args)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
        self.assertEqual(self.log.read_text(), "")

    def test_needs_ssh_here(self) -> None:
        only = self.tmp / "no-ssh"
        only.mkdir()
        for name in ("dirname", "basename", "sed", "cat", "head"):
            (only / name).symlink_to(shutil.which(name) or name)
        result = self.remote("me@box", path=str(only))
        self.assertEqual(result.returncode, 1)
        self.assertIn("needs ssh on this computer", result.stderr)

    def test_refuses_an_unfit_machine_before_sending_anything(self) -> None:
        for changes, message in [
            ({"name": "debian"}, "runs 'debian'"),
            ({"version": "22.04"}, "needs 24.04 or newer"),
            ({"version": "23.10"}, "needs 24.04 or newer"),
            ({"arch": "aarch64"}, "needs x86-64"),
            ({"sudo": "missing"}, "has no sudo"),
        ]:
            with self.subTest(changes=changes):
                self.log.write_text("")
                (self.tmp / "probe").write_text(self.probe(**changes))
                result = self.remote("me@box", "--archive", str(self.archive()))
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertIn("Nothing was sent", result.stderr)
                self.assertEqual(len(self.log.read_text().splitlines()), 1)
                self.assertEqual(list(self.far.iterdir()), [])

    def test_the_probe_reads_this_machine_and_is_plain_sh(self) -> None:
        probe = re.search(r"^PROBE='\n(.*?)^'$", REMOTE.read_text(), re.MULTILINE | re.DOTALL)
        assert probe is not None
        result = subprocess.run(["sh", "-c", probe.group(1)], capture_output=True, text=True, check=False)
        self.assertRegex(result.stdout, r"^holt-probe id=\S+\nholt-probe version=.*\nholt-probe arch=\S+\nholt-probe sudo=\w+\n$")

    def test_an_unreachable_machine(self) -> None:
        result = self.remote("me@box", PROBE_EXIT="255")
        self.assertEqual(result.returncode, 1)
        self.assertIn("cannot reach me@box over SSH", result.stderr)

    def test_an_archive_is_sent_and_set_up_in_a_terminal_with_the_flags(self) -> None:
        archive = self.archive()
        result = self.remote("me@box", "--archive", str(archive), "--", "--latex", "--tailscale-login", "it's $(id)")
        self.assertEqual(result.returncode, 0, result.stderr)
        log = self.log.read_text()
        self.assertIn("ssh tty=yes target=me@box words=2\nsudo setup.sh\nsetup [--resume-command] [", log)
        self.assertIn("] [--latex] [--tailscale-login] [it's $(id)]\n", log)
        self.assertEqual(log.count("tty=yes"), 1)
        self.assertIn("https://holt.example.ts.net", result.stdout)
        self.assertFalse((self.far / ".cache" / "holt-setup").exists())

    def test_gives_no_address_while_holt_is_not_served_there(self) -> None:
        (self.tmp / "not-served").touch()
        result = self.remote("me@box", "--archive", str(self.archive()))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("holt.example.ts.net", result.stdout)
        self.assertIn("The lines above say what is left to do on me@box", result.stdout)

    def test_a_damaged_archive_is_not_sent(self) -> None:
        archive = self.archive()
        Path(f"{archive}.sha256").write_text(f"{'0' * 64}  {archive.name}\n")
        result = self.remote("me@box", "--archive", str(archive))
        self.assertEqual(result.returncode, 1)
        self.assertIn("does not match", result.stderr)
        self.assertEqual(self.log.read_text(), "")

    def test_a_release_is_fetched_there_by_get_holt(self) -> None:
        # Its own folder, with a get-holt.sh that only says how it was called.
        here = self.tmp / "checkout" / "deploy"
        (here / "systemd").mkdir(parents=True)
        shutil.copy(REMOTE, here)
        (here / "systemd" / "holt.service").write_text("Documentation=https://github.com/you/Holt\n")
        (here / "get-holt.sh").write_text(f'printf "get-holt" >>{self.log}; printf " [%s]" "$@" >>{self.log}\n')
        result = self.remote("me@box", "--release", "v0.3.0", "--", "--no-latex", script=here / "remote-setup.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertRegex(self.log.read_text(), r"tty=yes [^\n]*\nget-holt \[--repo\] \[you/Holt\] \[--version\] \[0\.3\.0\] "
                                               r"\[--resume-command\] \[[^\]]*\] \[--\] \[--no-latex\]")

    def test_the_source_is_sent_without_what_git_ignores(self) -> None:
        here = self.tmp / "checkout"
        for name in ("deploy", "scripts"):
            (here / name).mkdir(parents=True)
        shutil.copy(REMOTE, here / "deploy")
        (here / "scripts" / "build-release.sh").write_text("")
        (here / "deploy" / "setup.sh").write_text(f'#!/bin/bash\n(cd "$(dirname "$0")/.." && find . -type f | LC_ALL=C sort) >{self.tmp}/sent\n')
        (here / "deploy" / "setup.sh").chmod(0o755)
        (here / ".gitignore").write_text(".env\n")
        (here / ".env").write_text("TOKEN=made-up")
        (here / "gone.txt").write_text("")
        subprocess.run(["git", "init", "-q"], cwd=here, check=True)
        subprocess.run(["git", "add", "-A"], cwd=here, check=True)
        (here / "gone.txt").unlink()
        # An earlier try left a build, which is kept, and a file that is gone since.
        old = self.far / ".cache" / "holt-setup" / "source"
        (old / "release").mkdir(parents=True)
        (old / "release" / "built").write_text("")
        (old / "stale.txt").write_text("")
        result = self.remote("me@box", "--from-source", script=here / "deploy" / "remote-setup.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.tmp / "sent").read_text().split(), [
            "./.gitignore", "./deploy/remote-setup.sh", "./deploy/setup.sh", "./release/built", "./scripts/build-release.sh",
        ])

    def test_a_dropped_connection_and_a_failed_setup_say_how_to_go_on(self) -> None:
        archive = self.archive()
        for env, message in [({"SSH_DROPS": "1"}, "the connection to me@box ended"),
                             ({"SETUP_EXIT": "1"}, "setup did not finish on me@box")]:
            with self.subTest(env=env):
                result = self.remote("me@box", "--archive", str(archive), "--", "--latex", **env)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                again = f"{shlex.quote(str(REMOTE))} me@box --archive {archive} -- --latex"
                self.assertIn(again, result.stderr)
                self.assertNotIn("Open Holt", result.stdout)
        # The file is there already, so the next run does not send it again.
        self.assertIn("is on me@box already", self.remote("me@box", "--archive", str(archive)).stdout)


if __name__ == "__main__":
    unittest.main()
