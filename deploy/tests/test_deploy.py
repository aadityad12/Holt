"""Tests for the files that deploy/provision.sh installs.

Run with: python3 -m unittest discover -s deploy/tests
"""

import contextlib
import ctypes
import getpass
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import signal
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

DEPLOY = Path(__file__).resolve().parent.parent
FILES = DEPLOY / "files"
AGENTCTL = FILES / "agentctl"
AGENT_EXEC = FILES / "agent-exec"
GUARD_HOOK = FILES / "holt-guard-hook"
HOLT_HOOK = FILES / "holt-hook"
SUDOERS = FILES / "holt-agentctl.sudoers"
PROVISION = DEPLOY / "provision.sh"
UNIT = DEPLOY / "systemd" / "holt.service"
TMUX_UNIT = DEPLOY / "systemd" / "holt-tmux.service"
TMUX_CONF = FILES / "tmux.conf"
HOLT_ADMIN = FILES / "holt-admin"
VERIFY_BOUNDARY = DEPLOY / "verify-boundary.sh"
ASKPASS = DEPLOY / "bin" / "holt-askpass"
HOLTGIT = DEPLOY / "bin" / "holtgit"
OWNERCTL = FILES / "ownerctl"
OWNER_SUDOERS = FILES / "holt-ownerctl.sudoers"
OWNER_UNIT = DEPLOY / "systemd" / "holt-owner-shell.service"


def load_script_module(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def verify_boundary_helpers(*names: str) -> str:
    """The text of these helper functions from deploy/verify-boundary.sh."""
    source = VERIFY_BOUNDARY.read_text()
    found = []
    for name in names:
        match = re.search(rf"^{name}\(\).*?(?:^\}}\n|\}}\n)", source, re.MULTILINE | re.DOTALL)
        assert match is not None, f"verify-boundary.sh has no helper {name}"
        found.append(match.group(0))
    return "".join(found)


def run_agentctl(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-I", str(AGENTCTL), *args],
        capture_output=True,
        text=True,
        check=False,
    )


class AgentctlTest(unittest.TestCase):
    def test_ping_prints_the_current_user(self) -> None:
        result = run_agentctl("ping")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, getpass.getuser() + "\n")

    def test_no_subcommand_is_refused(self) -> None:
        result = run_agentctl()
        self.assertEqual(result.returncode, 2)
        self.assertIn("missing subcommand", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_bad_subcommands_are_refused(self) -> None:
        for name in [
            "pong",
            "PING",
            "ping\n",
            " ping",
            "ping;id",
            "$(id)",
            "../ping",
            "-h",
            "--help",
            "",
            "a" * 33,
        ]:
            with self.subTest(name=name):
                result = run_agentctl(name)
                self.assertEqual(result.returncode, 2)
                self.assertIn("unknown subcommand", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_ping_refuses_arguments(self) -> None:
        for args in [["x"], ["--user", "root"], [""]]:
            with self.subTest(args=args):
                result = run_agentctl("ping", *args)
                self.assertEqual(result.returncode, 2)
                self.assertIn("ping takes no arguments", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_too_many_arguments_are_refused(self) -> None:
        result = run_agentctl("ping", *["x"] * 20)
        self.assertEqual(result.returncode, 2)
        self.assertIn("too many arguments", result.stderr)

    def test_never_uses_a_shell(self) -> None:
        source = AGENTCTL.read_text()
        for banned in ["os.system", "os.popen", "shell=True", "eval(", "exec(", "getoutput"]:
            with self.subTest(banned=banned):
                self.assertNotIn(banned, source)

    def test_runs_in_isolated_mode(self) -> None:
        first_line = AGENTCTL.read_text().splitlines()[0]
        self.assertEqual(first_line, "#!/usr/bin/python3 -I")


class GuardHookTest(unittest.TestCase):
    def test_runs_in_isolated_mode_without_shell(self) -> None:
        source = GUARD_HOOK.read_text()
        self.assertEqual(source.splitlines()[0], "#!/usr/bin/python3 -I")
        for banned in ["os.system", "os.popen", "shell=True", "eval(", "exec("]:
            with self.subTest(banned=banned):
                self.assertNotIn(banned, source)

    def test_enforces_only_for_target_user_and_fails_closed(self) -> None:
        mod = load_script_module("holt_guard_hook", GUARD_HOOK)
        me = getpass.getuser()
        my_uid = os.geteuid()
        self.assertTrue(mod.should_enforce(my_uid, target_user=me))
        self.assertFalse(mod.should_enforce(my_uid + 1, target_user=me))
        self.assertTrue(mod.should_enforce(my_uid, target_user="nonexistent-holt-user-xyz"))


    def test_guard_failure_blocks_without_any_oss_environment(self) -> None:
        mod = load_script_module("holt_guard_hook_failure", GUARD_HOOK)
        with tempfile.TemporaryDirectory() as directory:
            guard = Path(directory) / "guard.py"
            with mock.patch.object(mod, "should_enforce", return_value=True), \
                    mock.patch.object(mod, "GUARD_SCRIPT", str(guard)), \
                    mock.patch.dict(os.environ, {"HOME": directory}, clear=True):
                # Python's file-not-found exit code must not reach the CLI as-is.
                self.assertEqual(mod.main(), 2)
                guard.write_text("import os, sys\nassert not any(k.startswith('OSS_') for k in os.environ)\nsys.exit(0)\n")
                self.assertEqual(mod.main(), 0)
                guard.write_text("raise RuntimeError('fixture guard failure')\n")
                self.assertEqual(mod.main(), 2)


class SudoersTest(unittest.TestCase):
    def test_contains_only_the_agentctl_rule(self) -> None:
        rules = [
            line.strip()
            for line in SUDOERS.read_text().splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        self.assertEqual(
            rules, ["holt ALL=(agent) NOPASSWD: /usr/local/libexec/holt/agentctl *"]
        )
        self.assertNotIn("agent-exec", SUDOERS.read_text())


class ProvisionSafetyTest(unittest.TestCase):
    def test_refuses_symlinks_in_ensure_helpers(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("refuse_symlink", source)
        self.assertIn("chown -h", source)

    def test_never_uses_root_ensure_dir_or_file_inside_home_agent(self) -> None:
        for lineno, line in enumerate(PROVISION.read_text().splitlines(), start=1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            self.assertNotRegex(
                stripped,
                r"\b(ensure_dir|ensure_file|chown|chmod)\b.*/home/agent/",
                f"line {lineno} appears to run a root helper inside /home/agent/: {stripped}",
            )


class ProvisionQuietTest(unittest.TestCase):
    """What apt and npm print stays away from the owner, until it is needed."""

    def run_quietly(self, command: str) -> subprocess.CompletedProcess[str]:
        source = PROVISION.read_text()
        found = re.search(r"^quietly\(\) \{\n.*?^\}\n", source, re.MULTILINE | re.DOTALL)
        assert found is not None
        with tempfile.TemporaryDirectory() as folder:
            script = f"""
set -euo pipefail
TMP_DIR={folder}
die() {{ echo "provision: $*" >&2; exit 1; }}
{found.group(0)}
quietly "installing things" bash -c {shlex.quote(command)}
echo after
"""
            return subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False, input="x")

    def test_says_one_line_for_what_works(self) -> None:
        result = self.run_quietly("echo noise; echo more >&2; ! read -r")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertEqual(result.stdout.splitlines(), ["  installing things done", "after"])

    def test_shows_the_last_lines_of_what_fails_and_stops(self) -> None:
        result = self.run_quietly("seq 100; echo E: no space left >&2; exit 7")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.splitlines(), ["  installing things failed"])
        lines = result.stderr.splitlines()
        self.assertEqual(len(lines), 41)
        self.assertEqual(lines[-2:], ["E: no space left", "provision: installing things: failed, the lines above say why"])

    def test_no_package_manager_is_loud(self) -> None:
        source = PROVISION.read_text()
        for line in source.splitlines():
            if re.search(r"\b(apt_get|npm) (update|install)\b", line) and not line.lstrip().startswith("#"):
                self.assertIn("quietly ", line)
        calls = [line.strip() for line in source.splitlines() if re.match(r"\s*[^#]*\bapt-get\b", line)]
        self.assertEqual(calls, ['apt-get "$@" || code=$?'] * 2)


class ProvisionWaitsForAptTest(unittest.TestCase):
    """Ubuntu updates itself, and setup waits for that instead of stopping with an error."""

    HOLD = (
        "import fcntl, sys, time\n"
        "file = open(sys.argv[1], 'w')\n"
        "fcntl.lockf(file, fcntl.LOCK_EX)\n"
        "print('held', flush=True)\n"
        "time.sleep(float(sys.argv[2]))\n"
    )

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name).resolve()
        self.lock = self.folder / "lists-lock"
        self.calls = self.folder / "calls"
        self.calls.touch()

    def hold(self, seconds: float) -> int:
        holder = subprocess.Popen(
            [sys.executable, "-c", self.HOLD, str(self.lock), str(seconds)], stdout=subprocess.PIPE, text=True
        )
        self.addCleanup(holder.wait)
        self.addCleanup(holder.kill)
        assert holder.stdout is not None
        self.addCleanup(holder.stdout.close)
        self.assertEqual(holder.stdout.readline(), "held\n")
        return holder.pid

    def update(self, apt_get: str, minutes: int = 1) -> subprocess.CompletedProcess[str]:
        """Runs apt_update_if_needed with APT_GET as the body of apt-get, which also counts its runs."""
        source = PROVISION.read_text()
        names = ("quietly", "apt_user", "until_apt_is_free", "wait_for_apt", "apt_get", "apt_update_if_needed")
        found = [re.search(rf"^{name}\(\) \{{\n.*?^\}}\n", source, re.MULTILINE | re.DOTALL) for name in names]
        functions = "".join(match.group(0) for match in found if match)
        script = f"""
set -euo pipefail
TMP_DIR={self.folder} NEED_APT_UPDATE=1 APT_WAIT_MINUTES={minutes}
APT_LOCKS=(/nowhere/lock {shlex.quote(str(self.lock))})
die() {{ echo "provision: $*" >&2; exit 1; }}
apt-get() {{ echo "$*" >>{self.calls}; {apt_get}; }}
{functions}
apt_update_if_needed
echo after
"""
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False, timeout=30)

    def test_says_nothing_when_apt_is_free(self) -> None:
        self.lock.touch()
        result = self.update("true")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertEqual(result.stdout.splitlines(), ["  reading the package lists done", "after"])

    def test_waits_for_the_program_that_holds_a_lock_and_names_it(self) -> None:
        pid = self.hold(1)
        result = self.update("true")
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        first, *rest = result.stdout.splitlines()
        self.assertRegex(first, rf"^  waiting while another program installs updates \(\S+, process {pid}\) done$")
        self.assertEqual(rest, ["  reading the package lists done", "after"])
        self.assertEqual(self.calls.read_text().splitlines(), ["update -qq"])

    def test_stops_with_the_name_of_a_program_that_never_finishes(self) -> None:
        pid = self.hold(60)
        result = self.update("true", minutes=0)
        self.assertEqual(result.returncode, 1)
        self.assertRegex(result.stderr, rf"After 0 minutes another program \(\S+, process {pid}\) is still installing")
        self.assertEqual(self.calls.read_text(), "")

    def test_tries_again_when_another_program_got_in_first(self) -> None:
        # The first apt-get finds the lock taken, as by an update that started just before it.
        hold = shlex.join([sys.executable, "-c", self.HOLD, str(self.lock), "1"])
        ready = self.folder / "ready"
        result = self.update(
            f'[[ $(wc -l <{self.calls}) != 1 ]] || {{ {hold} >{ready} & until [[ -s {ready} ]]; do sleep 0.05; done; return 100; }}'
        )
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertEqual(result.stdout.splitlines(), ["  reading the package lists done", "after"])
        self.assertEqual(self.calls.read_text().splitlines(), ["update -qq", "update -qq"])

    def test_does_not_try_again_after_an_ordinary_failure(self) -> None:
        result = self.update("echo E: no network >&2; return 100")
        self.assertEqual(result.returncode, 1)
        self.assertIn("E: no network", result.stderr)
        self.assertEqual(self.calls.read_text().splitlines(), ["update -qq"])


def unit_settings(unit: Path = UNIT) -> dict[str, list[str]]:
    """The non-comment `Key=value` lines of the unit, grouped by key."""
    settings: dict[str, list[str]] = {}
    for line in unit.read_text().splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or stripped.startswith("["):
            continue
        key, _, value = stripped.partition("=")
        settings.setdefault(key, []).append(value)
    return settings


class HoltServiceUnitTest(unittest.TestCase):
    def test_has_the_hardening_settings_from_the_issue(self) -> None:
        settings = unit_settings()
        expected = {
            "User": "holt",
            "Group": "holt",
            "StateDirectory": "holt",
            "RuntimeDirectory": "holt",
            "UMask": "0077",
            "Restart": "on-failure",
            "ProtectSystem": "strict",
            "ProtectHome": "yes",
            "PrivateTmp": "yes",
            "ReadWritePaths": "/var/lib/holt /srv/agent/oss-contrib /srv/agent/briefings /srv/holt/tmux /srv/holt/transcripts /srv/holt/arena-input",
            "ProtectKernelTunables": "yes",
            "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
            "LockPersonality": "yes",
        }
        for key, value in expected.items():
            with self.subTest(key=key):
                self.assertEqual(settings.get(key), [value])

    def test_lets_the_agent_reach_the_agent_socket_and_nothing_else_in_the_runtime_folder(self) -> None:
        settings = unit_settings()
        # The agent socket is holt:agent 0660, and only a member of group agent may give
        # a file to it. The folder is open to enter and closed to write.
        self.assertEqual(settings["SupplementaryGroups"], ["agent"])
        self.assertEqual(settings["RuntimeDirectoryMode"], ["0711"])
        text = UNIT.read_text()
        self.assertIn("0660 holt:agent", text)
        self.assertIn("web.sock", text)

    def test_keeps_the_default_kill_mode_and_gives_the_agent_no_write_path_in_home(self) -> None:
        settings = unit_settings()
        # No KillMode: a stop or restart ends every process of the unit.
        self.assertNotIn("KillMode", settings)
        self.assertNotIn("/home/agent", settings["ReadWritePaths"][0])
        self.assertNotIn("/home", settings["ReadWritePaths"][0].replace("/var/lib/holt", ""))

    def test_does_not_hold_the_agent_sessions_in_its_cgroup(self) -> None:
        # They are the tmux server's, in holt-tmux.service. The unit wants it, and
        # neither is bound to the other's restarts.
        settings = unit_settings()
        self.assertEqual(settings["Wants"], ["holt-tmux.service"])
        self.assertNotIn("Requires", settings)
        self.assertNotIn("BindsTo", settings)
        self.assertNotIn("PartOf", settings)
        self.assertIn("holt-tmux.service", settings["After"][0])

    def test_notify_access_all_is_explained_by_the_node_notifier_child(self) -> None:
        # notify.ts runs systemd-notify as a child, which NotifyAccess=main refuses.
        self.assertIn("systemd-notify", (Path(__file__).resolve().parents[2] / "server/src/notify.ts").read_text())
        self.assertIn("NotifyAccess=main", UNIT.read_text())

    def test_runs_in_production_mode_and_keeps_the_state_directory_private(self) -> None:
        settings = unit_settings()
        self.assertIn("NODE_ENV=production", settings["Environment"])
        self.assertEqual(settings["StateDirectoryMode"], ["0700"])

    def test_does_not_set_no_new_privileges_and_says_why(self) -> None:
        self.assertNotIn("NoNewPrivileges", unit_settings())
        comments = [
            line for line in UNIT.read_text().splitlines() if line.lstrip().startswith("#")
        ]
        self.assertTrue(
            any("NoNewPrivileges" in line for line in comments),
            "the unit needs a comment explaining why NoNewPrivileges is not set",
        )

    def test_explains_where_the_agent_sessions_run_instead(self) -> None:
        text = UNIT.read_text()
        self.assertIn("sudo agentctl", text)
        self.assertIn("#14", text)
        self.assertIn("holt-tmux.service", text)

    def test_mounts_nothing_and_writes_only_where_agent_cannot_redirect_it(self) -> None:
        settings = unit_settings()
        for key in ["BindPaths", "BindReadOnlyPaths", "Requires", "RequiresMountsFor"]:
            self.assertNotIn(key, settings)
        self.assertNotIn(".mount", UNIT.read_text())
        # /srv/holt and /srv/agent are root's, so the folders below them cannot be swapped.
        self.assertIn("ensure_dir /srv/holt root root 755", PROVISION.read_text())
        self.assertIn("ensure_dir /srv/agent root root 755", PROVISION.read_text())
        self.assertFalse((DEPLOY / "systemd" / "oss-contrib.mount").exists())
        for path in [PROVISION, VERIFY_BOUNDARY]:
            self.assertNotRegex(path.read_text(), r"mountpoint|\.mount\b|BindPaths")

    def test_waits_longer_to_stop_than_the_servers_own_shutdown_budget(self) -> None:
        # The server finishes inside 10 seconds (src/runtime.ts SHUTDOWN_TIMEOUT_MS).
        self.assertGreater(int(unit_settings()["TimeoutStopSec"][0]), 10)

    def test_start_waits_for_the_server_to_be_ready(self) -> None:
        # Type=exec returns as soon as node is spawned, before the socket is
        # bound, so `systemctl start holt && curl ... /healthz` could fail. The
        # server sends READY=1 through a systemd-notify child (src/notify.ts),
        # which systemd accepts only with NotifyAccess=all.
        settings = unit_settings()
        self.assertEqual(settings["Type"], ["notify"])
        self.assertEqual(settings["NotifyAccess"], ["all"])
        self.assertGreater(int(settings["TimeoutStartSec"][0]), 10)  # SQLite and notify each allow 5s

    def test_does_not_restart_on_a_bad_config(self) -> None:
        self.assertEqual(unit_settings()["RestartPreventExitStatus"], ["78 243"])

    def test_does_not_run_as_root_or_open_a_tcp_port_by_itself(self) -> None:
        settings = unit_settings()
        self.assertNotEqual(settings["User"], ["root"])
        self.assertNotIn("Socket", settings)

    def test_has_no_exec_start_pre_because_restart_prevention_ignores_it(self) -> None:
        # RestartPreventExitStatus= covers the main process only, so a failing
        # ExecStartPre= (even with exit 78) would be restarted every RestartSec.
        # The server itself does the preflight and exits 78 (src/runtime.ts).
        settings = unit_settings()
        for key in ["ExecStartPre", "ExecStartPost", "ExecCondition"]:
            with self.subTest(key=key):
                self.assertNotIn(key, settings)
        self.assertEqual(settings["RestartPreventExitStatus"], ["78 243"])
        self.assertEqual(len(settings["ExecStart"]), 1)

    def test_limits_start_attempts_as_a_backstop(self) -> None:
        settings = unit_settings()
        self.assertEqual(settings["StartLimitIntervalSec"], ["60"])
        self.assertEqual(settings["StartLimitBurst"], ["5"])
        # Both belong in [Unit]; in [Service] systemd ignores them.
        text = UNIT.read_text()
        unit_section = text[text.index("[Unit]") : text.index("[Service]")]
        self.assertIn("StartLimitIntervalSec=60", unit_section)
        self.assertIn("StartLimitBurst=5", unit_section)

    def test_exec_start_runs_the_installed_app_not_a_home_directory(self) -> None:
        (exec_start,) = unit_settings()["ExecStart"]
        self.assertTrue(exec_start.startswith("/usr/bin/node /opt/holt/app/"), exec_start)
        self.assertNotIn("/home/", exec_start)

    def test_starts_without_the_github_tokens_but_not_without_ntfy(self) -> None:
        # A default is what lets systemd start the unit when the file is missing.
        # In a unit file it must not be empty, or systemd ignores the line.
        self.assertEqual(
            unit_settings()["SetCredential"], ["github-read:\\n", "github-dispatch:\\n"]
        )

    def test_loads_the_three_credential_files(self) -> None:
        loaded = unit_settings()["LoadCredential"]
        self.assertEqual(
            loaded,
            [
                "github-read:/etc/holt/credentials/github-read",
                "github-dispatch:/etc/holt/credentials/github-dispatch",
                "ntfy-token:/etc/holt/credentials/ntfy-token",
            ],
        )


class FakeAgentSocket:
    """A Unix socket that answers like Holt's agent socket, and records what it was sent."""

    def __init__(
        self,
        answer: bytes = b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
        hang: bool = False,
        answers: dict[str, bytes] | None = None,
    ) -> None:
        self.answers = answers or {}
        self.directory = tempfile.mkdtemp(prefix="hk")
        self.path = os.path.join(self.directory, "a.sock")
        self.answer = answer
        self.hang = hang
        self.requests: list[tuple[str, dict[str, str], bytes]] = []
        self.connections = 0
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(self.path)
        self._server.listen(8)
        self._server.settimeout(0.2)
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                connection, _ = self._server.accept()
            except (socket.timeout, OSError):
                continue
            self.connections += 1
            with connection:
                connection.settimeout(2)
                data = b""
                try:
                    while b"\r\n\r\n" not in data:
                        chunk = connection.recv(65536)
                        if not chunk:
                            break
                        data += chunk
                    head, _, rest = data.partition(b"\r\n\r\n")
                    lines = head.decode("latin-1").split("\r\n")
                    headers = {
                        name.lower(): value.strip()
                        for name, _, value in (line.partition(":") for line in lines[1:])
                    }
                    length = int(headers.get("content-length", "0"))
                    while len(rest) < length:
                        chunk = connection.recv(65536)
                        if not chunk:
                            break
                        rest += chunk
                    self.requests.append((lines[0], headers, rest))
                    if self.hang:
                        self._stop.wait(10)
                    else:
                        route = lines[0].split(" ")[1] if " " in lines[0] else ""
                        connection.sendall(self.answers.get(route, self.answer))
                except (OSError, ValueError):
                    pass

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=3)
        self._server.close()
        shutil.rmtree(self.directory, ignore_errors=True)


SESSION_ID = "holt-0a1b2c3d"
SESSION_TOKEN = "hst_" + "ab12" * 16
HOOK_ENV = {"HOLT_SESSION_ID": SESSION_ID, "HOLT_SESSION_TOKEN": SESSION_TOKEN}

# Runs the hook's main() with the socket of the test, in a process of its own, as Claude Code
# would run it (the real script has its socket path fixed).
HOOK_RUNNER = (
    "import importlib.machinery, importlib.util, os, sys\n"
    "loader = importlib.machinery.SourceFileLoader('holt_hook', sys.argv[1])\n"
    "spec = importlib.util.spec_from_loader('holt_hook', loader)\n"
    "module = importlib.util.module_from_spec(spec)\n"
    "loader.exec_module(module)\n"
    "sys.exit(module.main(sys.argv[3:], dict(os.environ), sys.stdin.buffer.read(), sys.argv[2]))\n"
)


def run_hook_process(
    socket_path: str, *args: str, env: dict[str, str] | None = None, stdin: bytes = b"{}"
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [sys.executable, "-I", "-c", HOOK_RUNNER, str(HOLT_HOOK), socket_path, *args],
        input=stdin,
        capture_output=True,
        env={"PATH": "/usr/bin:/bin", **(HOOK_ENV if env is None else env)},
        check=False,
        timeout=20,
    )


class HoltHookTest(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeAgentSocket()
        self.addCleanup(self.server.close)

    def test_is_a_root_run_script_in_isolated_mode_that_runs_no_other_program(self) -> None:
        lines = HOLT_HOOK.read_text().splitlines()
        self.assertEqual(lines[0], "#!/usr/bin/python3 -I")
        self.assertTrue(os.access(HOLT_HOOK, os.X_OK))
        code = "\n".join(line for line in lines if not line.lstrip().startswith("#"))
        # Nothing here starts a program, so the token has no command line to appear in.
        for banned in ("subprocess", "os.system", "os.exec", "os.popen", "pty", "shell=True"):
            self.assertNotIn(banned, code)
        self.assertEqual(code.count("sys.argv"), 1)  # the event name, from the last line

    def test_sends_the_event_with_the_token_in_a_header_and_the_session_in_the_body(self) -> None:
        stdin = json.dumps(
            {
                "session_id": "claude-own-id",
                "transcript_path": "/home/agent/x.jsonl",
                "message": "Claude needs your permission to use Bash",
                "tool_input": {"command": "cat /etc/secret"},
            }
        ).encode()
        result = run_hook_process(self.server.path, "PermissionRequest", stdin=stdin)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(len(self.server.requests), 1)
        line, headers, body = self.server.requests[0]
        self.assertEqual(line, "POST /internal/agent-event HTTP/1.1")
        self.assertEqual(headers["authorization"], f"Bearer {SESSION_TOKEN}")
        self.assertEqual(headers["content-type"], "application/json")
        # The session is Holt's own id, and only the message of the event is passed on.
        self.assertEqual(
            json.loads(body),
            {
                "event": "PermissionRequest",
                "session_id": SESSION_ID,
                "message": "Claude needs your permission to use Bash",
            },
        )
        self.assertNotIn(b"secret", body)
        self.assertNotIn(SESSION_TOKEN.encode(), body)

    def test_sends_every_event_name_and_nothing_for_another(self) -> None:
        for event in ("Notification", "PermissionRequest", "Stop", "Activity"):
            with self.subTest(event=event):
                self.assertEqual(run_hook_process(self.server.path, event).returncode, 0)
        self.assertEqual(
            [json.loads(body)["event"] for _, _, body in self.server.requests],
            ["Notification", "PermissionRequest", "Stop", "Activity"],
        )
        before = len(self.server.requests)
        for args in (("PreToolUse",), ("stop",), (), ("Stop", "extra"), ("",)):
            with self.subTest(args=args):
                result = run_hook_process(self.server.path, *args)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual(len(self.server.requests), before)

    def test_exits_0_and_sends_nothing_without_a_session_token_or_id(self) -> None:
        cases = {
            "no token": {"HOLT_SESSION_ID": SESSION_ID},
            "empty token": {**HOOK_ENV, "HOLT_SESSION_TOKEN": ""},
            "no session": {"HOLT_SESSION_TOKEN": SESSION_TOKEN},
            "neither": {},
            "a token of another shape": {**HOOK_ENV, "HOLT_SESSION_TOKEN": "x" * 40},
            "a session id of another shape": {**HOOK_ENV, "HOLT_SESSION_ID": "../../x"},
        }
        for label, env in cases.items():
            with self.subTest(label):
                result = run_hook_process(self.server.path, "Stop", env=env)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertEqual((self.server.connections, self.server.requests), (0, []))

    def test_the_real_script_does_nothing_without_a_token_and_never_touches_the_socket(self) -> None:
        # The way Claude Code runs it for the owner, whose environment has no token.
        result = subprocess.run(
            [str(HOLT_HOOK), "Stop"],
            input=b"{}",
            capture_output=True,
            env={"PATH": "/usr/bin:/bin"},
            check=False,
            timeout=20,
        )
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_the_real_script_exits_0_when_holts_socket_is_not_there(self) -> None:
        if os.path.exists("/run/holt/agent.sock"):
            self.skipTest("a Holt is running here")
        result = subprocess.run(
            [str(HOLT_HOOK), "Stop"],
            input=b"{}",
            capture_output=True,
            env={"PATH": "/usr/bin:/bin", **HOOK_ENV},
            check=False,
            timeout=20,
        )
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_passes_on_only_a_short_text_message(self) -> None:
        cases: list[tuple[str, bytes, dict[str, str]]] = [
            ("long", json.dumps({"message": "é" * 5000}).encode(), {"message": "é" * 200}),
            ("not text", json.dumps({"message": ["a"]}).encode(), {}),
            ("blank", json.dumps({"message": "  "}).encode(), {}),
            ("not an object", b"[1,2]", {}),
            ("not json", b"\xff\xfe nonsense", {}),
            ("empty", b"", {}),
        ]
        for label, stdin, extra in cases:
            with self.subTest(label):
                self.server.requests.clear()
                self.assertEqual(run_hook_process(self.server.path, "Notification", stdin=stdin).returncode, 0)
                (_, _, body), = self.server.requests
                self.assertEqual(
                    json.loads(body),
                    {"event": "Notification", "session_id": SESSION_ID, **extra},
                )
                # Well inside the 4 KiB the agent socket reads.
                self.assertLess(len(body), 2048)
                self.assertTrue(body.isascii())

    def test_a_huge_event_does_not_make_the_hook_slow_or_fail(self) -> None:
        stdin = json.dumps({"message": "ok", "tool_response": "x" * (6 * 1024 * 1024)}).encode()
        started = time.monotonic()
        result = run_hook_process(self.server.path, "Stop", stdin=stdin)
        self.assertEqual(result.returncode, 0)
        self.assertLess(time.monotonic() - started, 5)
        (_, _, body), = self.server.requests
        self.assertLess(len(body), 4096)

    def test_exits_0_when_holt_is_not_listening(self) -> None:
        missing = os.path.join(self.server.directory, "missing.sock")
        dead = os.path.join(self.server.directory, "dead.sock")
        bound = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        bound.bind(dead)  # a socket file with nobody listening: connection refused
        bound.close()
        for path in (missing, dead, os.path.join(self.server.directory, "no", "such", "dir")):
            with self.subTest(path=os.path.basename(path)):
                result = run_hook_process(path, "Stop")
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_exits_0_silently_when_holt_refuses_or_fails(self) -> None:
        for status in ("401 Unauthorized", "403 Forbidden", "413 Payload Too Large", "500 Internal Server Error"):
            with self.subTest(status=status):
                server = FakeAgentSocket(
                    answer=f"HTTP/1.1 {status}\r\nContent-Length: 2\r\n\r\n{{}}".encode()
                )
                self.addCleanup(server.close)
                result = run_hook_process(server.path, "Stop")
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                self.assertEqual(len(server.requests), 1)
        # Not even HTTP.
        server = FakeAgentSocket(answer=b"garbage\r\n\r\n")
        self.addCleanup(server.close)
        self.assertEqual(run_hook_process(server.path, "Stop").returncode, 0)

    def test_gives_up_after_three_seconds_on_a_server_that_never_answers(self) -> None:
        hanging = FakeAgentSocket(hang=True)
        self.addCleanup(hanging.close)
        process = subprocess.Popen(
            [sys.executable, "-I", "-c", HOOK_RUNNER, str(HOLT_HOOK), hanging.path, "Stop"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={"PATH": "/usr/bin:/bin", **HOOK_ENV},
        )
        started = time.monotonic()
        assert process.stdin is not None
        process.stdin.write(b"{}")
        process.stdin.close()
        # While it waits, the token is not in the command line that `ps` shows.
        deadline = time.monotonic() + 1
        while not hanging.requests and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertEqual(process.poll(), None)
        cmdline = Path(f"/proc/{process.pid}/cmdline").read_bytes()
        self.assertNotIn(SESSION_TOKEN.encode(), cmdline)
        self.assertNotIn(b"hst_", cmdline)
        stdout, stderr = process.communicate(timeout=10)
        elapsed = time.monotonic() - started
        self.assertEqual((process.returncode, stdout, stderr), (0, b"", b""))
        self.assertGreater(elapsed, 2.5)
        self.assertLess(elapsed, 5.5)

    def test_the_token_is_never_printed(self) -> None:
        # Not on a failure either: stdout and stderr stay empty whatever goes wrong.
        for path in (self.server.path, os.path.join(self.server.directory, "missing.sock")):
            result = run_hook_process(path, "Stop")
            self.assertNotIn(SESSION_TOKEN.encode(), result.stdout + result.stderr)
            self.assertEqual(result.stdout + result.stderr, b"")


def http_answer(status: str, body: dict | bytes) -> bytes:
    payload = body if isinstance(body, bytes) else json.dumps(body).encode()
    return f"HTTP/1.1 {status}\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload


PERMISSION_STDIN = json.dumps(
    {
        "session_id": "claude-own-id",
        "hook_event_name": "PermissionRequest",
        "tool_name": "Bash",
        "tool_input": {"command": "ls -la", "description": "list"},
        "permission_suggestions": [{"type": "addRules"}],
    }
).encode()


class HoltHookPermissionTest(unittest.TestCase):
    """`PermissionRequest` waits for the owner's answer and prints only an answer the owner gave."""

    def server_for(self, answer: dict | bytes | None, status: str = "200 OK") -> FakeAgentSocket:
        answers = {} if answer is None else {"/internal/permission-request": http_answer(status, answer)}
        server = FakeAgentSocket(answers=answers)
        self.addCleanup(server.close)
        return server

    def run_permission(self, server: FakeAgentSocket, stdin: bytes = PERMISSION_STDIN):
        return run_hook_process(server.path, "PermissionRequest", stdin=stdin)

    def test_asks_holt_with_the_tool_and_its_input_after_reporting_the_event(self) -> None:
        server = self.server_for({"decision": "none"})
        result = self.run_permission(server)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        (event_line, event_headers, event_body), (line, headers, body) = server.requests
        self.assertEqual(event_line, "POST /internal/agent-event HTTP/1.1")
        self.assertEqual(json.loads(event_body)["event"], "PermissionRequest")
        self.assertEqual(line, "POST /internal/permission-request HTTP/1.1")
        self.assertEqual(headers["authorization"], f"Bearer {SESSION_TOKEN}")
        # Holt's own session id, never Claude Code's; the tool and its input.
        self.assertEqual(
            json.loads(body),
            {"session_id": SESSION_ID, "tool_name": "Bash", "tool_input": {"command": "ls -la", "description": "list"}},
        )
        self.assertNotIn(SESSION_TOKEN.encode(), body)
        self.assertTrue(body.isascii())

    def test_prints_claude_codes_decision_for_an_allow(self) -> None:
        result = self.run_permission(self.server_for({"decision": "allow"}))
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stderr, b"")
        self.assertEqual(
            json.loads(result.stdout),
            {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}},
        )

    def test_prints_a_deny_with_the_owners_message(self) -> None:
        result = self.run_permission(self.server_for({"decision": "deny", "message": "use a different name"}))
        self.assertEqual(
            json.loads(result.stdout),
            {
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": {"behavior": "deny", "message": "use a different name"},
                }
            },
        )
        long = self.run_permission(self.server_for({"decision": "deny", "message": "x" * 2000}))
        self.assertEqual(len(json.loads(long.stdout)["hookSpecificOutput"]["decision"]["message"]), 500)

    def test_prints_nothing_for_anything_but_an_answer_of_the_owner(self) -> None:
        cases: list[tuple[str, dict | bytes | None, str]] = [
            ("none", {"decision": "none"}, "200 OK"),
            ("unknown word", {"decision": "yes"}, "200 OK"),
            ("approve is not allow", {"decision": "approve"}, "200 OK"),
            ("a list", [1, 2], "200 OK"),
            ("not json", b"allow", "200 OK"),
            ("empty", b"", "200 OK"),
            ("a refusal", {"decision": "allow"}, "403 Forbidden"),
            ("a conflict", {"decision": "allow"}, "409 Conflict"),
            ("an error", {"decision": "allow"}, "500 Internal Server Error"),
        ]
        for label, answer, status in cases:
            with self.subTest(label):
                result = self.run_permission(self.server_for(answer, status))  # type: ignore[arg-type]
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))

    def test_prints_nothing_when_holt_is_not_there_or_the_input_names_no_tool(self) -> None:
        missing = os.path.join(tempfile.mkdtemp(prefix="hk"), "missing.sock")
        result = run_hook_process(missing, "PermissionRequest", stdin=PERMISSION_STDIN)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        server = self.server_for({"decision": "allow"})
        for stdin in (b"{}", b"not json", b"[1]", json.dumps({"tool_name": 5}).encode(), json.dumps({"tool_name": ""}).encode()):
            with self.subTest(stdin=stdin):
                server.requests.clear()
                result = self.run_permission(server, stdin)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                # Only the event: no request for a tool nobody named.
                self.assertEqual(len(server.requests), 1)

    def test_cuts_a_big_input_to_fit_what_holt_reads(self) -> None:
        stdin = json.dumps(
            {"tool_name": "Write", "tool_input": {"file_path": "a.txt", "content": "é" * 400_000, "more": ["y" * 5000] * 500}}
        ).encode()
        server = self.server_for({"decision": "none"})
        self.assertEqual(self.run_permission(server, stdin).returncode, 0)
        body = server.requests[1][2]
        self.assertLessEqual(len(body), 120 * 1024)
        sent = json.loads(body)
        self.assertEqual(sent["tool_name"], "Write")
        self.assertEqual(sent["tool_input"]["file_path"], "a.txt")
        self.assertLessEqual(len(sent["tool_input"]["content"]), 16384 + 20)
        # Never silent: marked in the text and in the request.
        self.assertTrue(sent["tool_input"]["content"].endswith("\u2026[truncated]"))
        self.assertIs(sent["truncated"], True)

    def test_a_request_that_fits_is_not_marked_truncated(self) -> None:
        server = self.server_for({"decision": "none"})
        self.run_permission(server)
        self.assertNotIn("truncated", json.loads(server.requests[1][2]))
        self.assertNotIn(b"truncated", server.requests[1][2])

    def test_every_cut_is_marked_and_flagged(self) -> None:
        hook = load_script_module("holt_hook_shrink", HOLT_HOOK)
        mark = hook.CUT_MARK
        for label, value in (
            ("text", "x" * 20),
            ("list", list(range(300))),
            ("object", {f"k{i}": 1 for i in range(100)}),
            ("key", {"k" * 300: 1}),
            ("depth", {"a": {"b": {"c": {"d": {"e": {"f": {"g": 1}}}}}}}),
        ):
            with self.subTest(label):
                cut = [False]
                shown = hook.shrink(value, 10, 0, cut)
                self.assertTrue(cut[0])
                self.assertIn(mark, json.dumps(shown, ensure_ascii=False))
        whole = [False]
        self.assertEqual(hook.shrink({"a": ["bb", 1, None, True]}, 10, 0, whole), {"a": ["bb", 1, None, True]})
        self.assertFalse(whole[0])

    def test_a_tool_name_that_was_cut_is_flagged(self) -> None:
        stdin = json.dumps({"tool_name": "T" * 300, "tool_input": {}}).encode()
        server = self.server_for({"decision": "none"})
        self.run_permission(server, stdin)
        sent = json.loads(server.requests[1][2])
        self.assertEqual(len(sent["tool_name"]), 200)
        self.assertIs(sent["truncated"], True)

    def test_the_other_events_still_never_wait_or_print(self) -> None:
        server = self.server_for({"decision": "allow"})
        for event in ("Notification", "Stop", "Activity"):
            with self.subTest(event):
                server.requests.clear()
                result = run_hook_process(server.path, event, stdin=PERMISSION_STDIN)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
                self.assertEqual(len(server.requests), 1)

    def test_waits_for_a_slow_owner_longer_than_an_ordinary_event(self) -> None:
        # Holt holds the request until the owner answers: here for 4 seconds, past the 3 seconds
        # every other event is cut off at, and the answer is still passed on.
        directory = tempfile.mkdtemp(prefix="hk")
        self.addCleanup(shutil.rmtree, directory, True)
        path = os.path.join(directory, "slow.sock")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(path)
        listener.listen(4)
        self.addCleanup(listener.close)

        def serve() -> None:
            for _ in range(2):
                connection, _ = listener.accept()
                with connection:
                    data = b""
                    while b"\r\n\r\n" not in data:
                        data += connection.recv(65536)
                    head, _, rest = data.partition(b"\r\n\r\n")
                    length = int(
                        [l for l in head.decode("latin-1").split("\r\n") if l.lower().startswith("content-length")][0].split(":")[1]
                    )
                    while len(rest) < length:
                        rest += connection.recv(65536)
                    if b"permission-request" in head:
                        time.sleep(4)
                        connection.sendall(http_answer("200 OK", {"decision": "allow"}))
                    else:
                        connection.sendall(http_answer("200 OK", {"ok": True}))

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        started = time.monotonic()
        result = run_hook_process(path, "PermissionRequest", stdin=PERMISSION_STDIN)
        self.assertGreater(time.monotonic() - started, 3.5)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(
            json.loads(result.stdout)["hookSpecificOutput"]["decision"], {"behavior": "allow"}
        )
        thread.join(timeout=5)

    def test_the_wait_is_five_minutes_and_ends_before_the_settings_timeout(self) -> None:
        text = HOLT_HOOK.read_text()
        self.assertIn("PERMISSION_WAIT_SECONDS = 300", text)
        self.assertIn("PERMISSION_SOCKET_SECONDS = PERMISSION_WAIT_SECONDS + 10", text)
        self.assertIn("PERMISSION_ALARM_SECONDS = PERMISSION_WAIT_SECONDS + 15", text)
        # provision.sh: the hook's timeout is longer than its alarm (315 s).
        self.assertIn('holt("PermissionRequest"; ""; 330)', PROVISION.read_text())


def holt_hook_settings_filter() -> str:
    """The jq program provision.sh runs to make the managed settings."""
    source = PROVISION.read_text()
    match = re.search(
        r"jq --arg runner \"\$GUARD_RUNNER\" --arg hook \"\$HOLT_HOOK\" '(.*?)' \"\$GUARD_DIR/settings\.agent\.json\"",
        source,
        re.DOTALL,
    )
    assert match is not None, "provision.sh no longer builds the managed settings with jq"
    return match.group(1)


GUARD_SETTINGS_FIXTURE = {
    "permissions": {"deny": ["Bash(sudo:*)"]},
    "hooks": {
        "PreToolUse": [
            {
                "matcher": "Bash",
                "hooks": [{"type": "command", "command": "/usr/bin/python3 -I /x/guard.py --profile agent"}],
            }
        ]
    },
}


@unittest.skipUnless(shutil.which("jq"), "jq is needed, as on the box")
class HoltHookSettingsTest(unittest.TestCase):
    def managed(self, fixture: dict | None = None) -> dict:
        result = subprocess.run(
            [
                "jq",
                "--arg",
                "runner",
                "/usr/local/lib/holt/guard/run-guard",
                "--arg",
                "hook",
                "/usr/local/libexec/holt/holt-hook",
                holt_hook_settings_filter(),
            ],
            input=json.dumps(fixture or GUARD_SETTINGS_FIXTURE),
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(result.stdout)

    def test_registers_the_hook_for_the_events_holt_needs(self) -> None:
        hooks = self.managed()["hooks"]
        hook = "/usr/local/libexec/holt/holt-hook"
        expected = {
            "Notification": "Notification",
            "PermissionRequest": "PermissionRequest",
            "Stop": "Stop",
            "UserPromptSubmit": "Activity",
            "PostToolUse": "Activity",
        }
        for settings_event, argument in expected.items():
            with self.subTest(settings_event):
                commands = [h for group in hooks[settings_event] for h in group["hooks"]]
                # Only a permission request waits (5 minutes, and a margin); the rest are cut at 5 seconds.
                timeout = 330 if settings_event == "PermissionRequest" else 5
                self.assertEqual(
                    commands,
                    [{"type": "command", "command": f"{hook} {argument}", "timeout": timeout}],
                )

    def test_keeps_the_guard_hook_and_the_bypass_setting(self) -> None:
        settings = self.managed()
        self.assertEqual(
            settings["permissions"],
            {"disableBypassPermissionsMode": "disable", "disableAutoMode": "disable"},
        )
        self.assertEqual(
            settings["hooks"]["PreToolUse"],
            [
                {
                    "matcher": "Bash",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "/usr/local/lib/holt/guard/run-guard",
                            "onFailure": "block",
                        }
                    ],
                }
            ],
        )

    def test_the_holt_hooks_can_never_block_the_agent(self) -> None:
        text = json.dumps(self.managed()["hooks"])
        self.assertEqual(text.count("onFailure"), 1)  # the guard's own
        hooks = self.managed()["hooks"]
        for event in ("Notification", "PermissionRequest", "Stop", "UserPromptSubmit", "PostToolUse"):
            for group in hooks[event]:
                for hook in group["hooks"]:
                    self.assertNotIn("onFailure", hook)
                    self.assertLessEqual(hook["timeout"], 330 if event == "PermissionRequest" else 5)

    def test_adds_to_hooks_the_pinned_settings_already_have(self) -> None:
        fixture = json.loads(json.dumps(GUARD_SETTINGS_FIXTURE))
        fixture["hooks"]["Stop"] = [{"hooks": [{"type": "command", "command": "/x/other"}]}]
        stop = self.managed(fixture)["hooks"]["Stop"]
        self.assertEqual(len(stop), 2)
        self.assertEqual(stop[0]["hooks"][0]["command"], "/x/other")

    def test_the_hook_is_installed_by_root_and_not_writable_by_anyone_else(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("HOLT_HOOK=/usr/local/libexec/holt/holt-hook", source)
        self.assertIn('ensure_file "$FILES_DIR/holt-hook" "$HOLT_HOOK" root root 0755', source)
        self.assertIn("ensure_dir /usr/local/libexec/holt root root 755", source)
        self.assertEqual(stat.S_IMODE(HOLT_HOOK.stat().st_mode) & 0o022, 0)


HOOK_STUBS = r"""
FAILED=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
expect_ok() { local name=$1; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
expect_fail() { local name=$1; shift; if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi; }
HOLT_WEB_SOCKET=/run/holt/web.sock
sudo() {
  case "$1" in
    test) return "$AGENT_SOCKET_EXISTS" ;;
    stat)
      case "${*: -1}" in
        /run/holt) printf '%s\n' "$RUN_HOLT_MODE" ;;
        /run/holt/agent.sock) printf '%s\n' "$AGENT_SOCKET_MODE" ;;
        /run/holt/web.sock) printf '%s\n' "$WEB_SOCKET_MODE" ;;
        *) printf '%s\n' "$HOOK_MODE" ;;
      esac ;;
    rm) return 0 ;;
    *) return 99 ;;
  esac
}
as_agent() {
  case "$1" in
    curl)
      local arg url=
      for arg in "$@"; do url=$arg; done
      case " $* " in
        *" -X POST "*) printf '%s' "$POST_CODE" ;;
        *) case "$url" in
             http://localhost/api/status) printf '%s' "$STATUS_CODE" ;;
             http://localhost/api/sessions) printf '%s' "$SESSIONS_CODE" ;;
             *) printf '%s' "$OTHER_CODE" ;;
           esac ;;
      esac ;;
    touch) return "$TOUCH_EXIT" ;;
    ls) return "$LS_RUN_HOLT_EXIT" ;;
    bash)
      if [[ $2 == -c && $3 == 'builtin test "$@"' && $4 == _ && $5 == -w ]]; then
        return "$HOOK_WRITE_EXIT"
      fi
      return 98 ;;
    env)
      case " $* " in
        *" -u "*) return "$NO_TOKEN_EXIT" ;;
        *) return "$BAD_TOKEN_EXIT" ;;
      esac ;;
    *) return 98 ;;
  esac
}
"""

GOOD_HOOKS = {
    "AGENT_SOCKET_EXISTS": "0",
    "RUN_HOLT_MODE": "directory 711 holt:holt",
    "AGENT_SOCKET_MODE": "socket 660 holt:agent",
    "WEB_SOCKET_MODE": "socket 600 holt:holt",
    "HOOK_MODE": "regular file 755 root:root",
    "STATUS_CODE": "404",
    "SESSIONS_CODE": "404",
    "OTHER_CODE": "404",
    "POST_CODE": "401",
    "LS_RUN_HOLT_EXIT": "2",
    "TOUCH_EXIT": "1",
    "HOOK_WRITE_EXIT": "1",
    "NO_TOKEN_EXIT": "0",
    "BAD_TOKEN_EXIT": "0",
}


def holt_hooks_block() -> str:
    text = VERIFY_BOUNDARY.read_text()
    return text[text.index("# begin check_agent_hooks") : text.index("# end check_agent_hooks")]


@unittest.skipUnless(shutil.which("jq"), "jq is needed, as on the box")
class VerifyBoundaryAgentHooksTest(unittest.TestCase):
    def run_checks(self, settings: dict | None = None, **overrides: str) -> list[str]:
        with tempfile.TemporaryDirectory() as directory:
            managed = Path(directory) / "50-holt-guard.json"
            hooks = {
                event: [
                    {"hooks": [{"type": "command", "command": f"/usr/local/libexec/holt/holt-hook {event}", "timeout": 5}]}
                ]
                for event in ("Notification", "PermissionRequest", "Stop")
            }
            for event in ("UserPromptSubmit", "PostToolUse"):
                hooks[event] = [
                    {"hooks": [{"type": "command", "command": "/usr/local/libexec/holt/holt-hook Activity", "timeout": 5}]}
                ]
            managed.write_text(json.dumps({"hooks": hooks} if settings is None else settings))
            env = {**os.environ, **GOOD_HOOKS, **overrides}
            script = (
                HOOK_STUBS
                + verify_boundary_helpers("as_agent_test", "as_holt_test")
                + f"MANAGED_SETTINGS={managed}\n"
                + holt_hooks_block()
                + "\ncheck_agent_hooks\n"
            )
            result = subprocess.run(
                ["bash", "-c", "set -uo pipefail\n" + script],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
        return result.stdout.splitlines()

    def test_passes_when_every_wall_holds(self) -> None:
        lines = self.run_checks()
        self.assertEqual([line for line in lines if not line.startswith("PASS")], [])
        for expected in (
            "PASS  /run/holt is 0711 holt:holt",
            "PASS  /run/holt/agent.sock is 0660 holt:agent",
            "PASS  /run/holt/web.sock is 0600 holt:holt",
            "PASS  agent cannot list /run/holt",
            "PASS  agent cannot create files in /run/holt",
            "PASS  the agent socket answers 404 for /api/status",
            "PASS  the agent socket answers 404 for /api/sessions",
            "PASS  the agent socket refuses an event with no token (401)",
            "PASS  holt-hook is a regular file, 0755 root:root",
            "PASS  agent cannot write holt-hook",
            "PASS  Claude Code managed settings run holt-hook for Stop",
            "PASS  Claude Code managed settings run holt-hook Activity for UserPromptSubmit",
            "PASS  Claude Code managed settings run holt-hook Activity for PostToolUse",
            "PASS  holt-hook exits 0 and sends nothing with no session token",
            "PASS  holt-hook exits 0 when Holt refuses its token",
        ):
            self.assertIn(expected, lines)

    def test_stops_when_the_agent_socket_is_missing(self) -> None:
        self.assertEqual(
            self.run_checks(AGENT_SOCKET_EXISTS="1"),
            ["FAIL  holt agent socket exists (/run/holt/agent.sock; is the holt service running?)"],
        )

    def test_fails_a_socket_that_is_not_holt_agent_0660(self) -> None:
        for mode in ("socket 666 holt:holt", "socket 660 holt:holt", "socket 600 holt:agent", "socket 660 agent:agent"):
            with self.subTest(mode=mode):
                self.assertIn(
                    f"FAIL  /run/holt/agent.sock is 0660 holt:agent (got {mode})",
                    self.run_checks(AGENT_SOCKET_MODE=mode),
                )

    def test_fails_a_web_socket_the_agent_could_open(self) -> None:
        for mode in ("socket 660 holt:agent", "socket 666 holt:holt", "socket 660 holt:holt"):
            with self.subTest(mode=mode):
                self.assertIn(
                    f"FAIL  /run/holt/web.sock is 0600 holt:holt (got {mode})",
                    self.run_checks(WEB_SOCKET_MODE=mode),
                )

    def test_fails_when_agent_can_write_the_runtime_folder_or_the_hook(self) -> None:
        self.assertIn(
            "FAIL  /run/holt is 0711 holt:holt (got directory 755 holt:holt)",
            self.run_checks(RUN_HOLT_MODE="directory 755 holt:holt"),
        )
        self.assertIn(
            "FAIL  agent cannot list /run/holt", self.run_checks(LS_RUN_HOLT_EXIT="0")
        )
        self.assertIn(
            "FAIL  agent cannot create files in /run/holt", self.run_checks(TOUCH_EXIT="0")
        )
        self.assertIn("FAIL  agent cannot write holt-hook", self.run_checks(HOOK_WRITE_EXIT="0"))

    def test_fails_when_the_agent_socket_serves_anything_but_the_event_route(self) -> None:
        for name, code in (("STATUS_CODE", "200"), ("SESSIONS_CODE", "401"), ("OTHER_CODE", "200")):
            with self.subTest(name=name):
                lines = self.run_checks(**{name: code})
                self.assertTrue(any(line.startswith("FAIL  the agent socket answers 404 for") for line in lines), lines)
        self.assertIn(
            "FAIL  the agent socket refuses an event with no token (got 200)",
            self.run_checks(POST_CODE="200"),
        )
        self.assertIn(
            "FAIL  the agent socket answers 404 for /api/status (got no answer)",
            self.run_checks(STATUS_CODE=""),
        )

    def test_fails_a_hook_that_is_not_roots_or_not_in_the_managed_settings(self) -> None:
        self.assertIn(
            "FAIL  holt-hook is a regular file, 0755 root:root (got regular file 775 agent:agent)",
            self.run_checks(HOOK_MODE="regular file 775 agent:agent"),
        )
        lines = self.run_checks(settings={"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "/x"}]}]}})
        for event in ("Notification", "PermissionRequest", "Stop"):
            self.assertIn(f"FAIL  Claude Code managed settings run holt-hook for {event}", lines)

    def test_fails_a_hook_that_exits_non_zero(self) -> None:
        self.assertIn(
            "FAIL  holt-hook exits 0 and sends nothing with no session token (exit 3)",
            self.run_checks(NO_TOKEN_EXIT="3"),
        )
        self.assertIn(
            "FAIL  holt-hook exits 0 when Holt refuses its token (exit 1)",
            self.run_checks(BAD_TOKEN_EXIT="1"),
        )

    def test_runs_the_checks_and_documents_them(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("\ncheck_agent_hooks\n", text)
        operations = (DEPLOY.parent / "docs" / "operations.md").read_text()
        self.assertIn("agent.sock", operations)
        self.assertIn("holt-hook", operations)



class HoltAdminWrapperTest(unittest.TestCase):
    def test_is_a_fixed_exec_of_the_installed_cli(self) -> None:
        lines = HOLT_ADMIN.read_text().splitlines()
        self.assertEqual(lines[0], "#!/bin/sh")
        code = [line for line in lines if line and not line.startswith("#")]
        self.assertEqual(
            code, ['exec /usr/bin/node /opt/holt/app/server/dist/cli.js "$@"']
        )

    def test_is_executable(self) -> None:
        self.assertTrue(os.access(HOLT_ADMIN, os.X_OK))


class HoltServiceProvisionTest(unittest.TestCase):
    def test_provision_installs_the_unit_and_the_wrapper(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("step holt-service step_holt_service", source)
        self.assertIn('"$SYSTEMD_FILES_DIR/holt.service" "$unit" root root 0644', source)
        self.assertIn("/usr/local/bin/holt-admin root root 0755", source)
        self.assertIn('ensure_file "$FILES_DIR/holt" /usr/local/bin/holt root root 0755', source)
        self.assertIn("systemctl daemon-reload", source)
        self.assertIn(
            '"$SCRIPT_DIR/bin/holt-askpass" /usr/local/libexec/holt/holt-askpass root holt 0750',
            source,
        )

    def test_provision_does_not_start_or_enable_the_service(self) -> None:
        for line in PROVISION.read_text().splitlines():
            stripped = line.strip()
            # A warning may tell the owner to start it.
            if stripped.startswith("#") or stripped.startswith("WARNINGS+="):
                continue
            self.assertNotRegex(stripped, r"systemctl\s+(enable|start|restart)\s+.*holt(?!-tmux|-chat|-arena|-usage|-owner-shell|-oss-scout-update|-latex\.socket|-local\.socket)\b")

    def test_provision_installs_and_starts_the_tmux_unit_but_never_restarts_it(self) -> None:
        source = PROVISION.read_text()
        self.assertIn('ensure_file "$FILES_DIR/tmux.conf" /etc/holt/tmux.conf root root 0644', source)
        self.assertIn('"$SYSTEMD_FILES_DIR/holt-tmux.service"', source)
        self.assertIn("systemctl enable holt-tmux", source)
        self.assertIn("systemctl start holt-tmux", source)
        # A restart ends every session, so provision never runs it (a warning may tell the owner to).
        for line in source.splitlines():
            stripped = line.strip()
            if stripped.startswith("#") or stripped.startswith("WARNINGS+="):
                continue
            self.assertNotRegex(stripped, r"systemctl\s+restart\s+holt-tmux")
        self.assertIn("step tmux step_tmux", source)
        self.assertNotIn("agent.tmux.conf", source)
        self.assertNotIn("/home/agent/.tmux.conf", source)

    def test_agent_can_pass_through_etc_holt_to_the_settings_file_but_not_list_it(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("setfacl -m u:agent:--x /etc/holt", source)
        self.assertIn("ensure_dir /etc/holt root holt 750", source)


def holt_web_block() -> str:
    """The check_holt_web function of verify-boundary.sh, between its markers."""
    text = VERIFY_BOUNDARY.read_text()
    start = text.index("# begin check_holt_web")
    end = text.index("# end check_holt_web")
    return text[start:end]


# Stand-ins for the commands check_holt_web runs. Each scenario sets these
# variables to choose what the stand-ins answer.
WEB_STUBS = r"""
FAILED=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
sudo() {
  case "$1" in
    test) return "$SOCKET_EXISTS" ;;
    ss) printf '%s\n' "$SS_OUTPUT"; return "$SS_EXIT" ;;
    *) return 99 ;;
  esac
}
as_holt() {
  if [[ $1 == sqlite3 ]]; then
    local query="${*: -1}"
    if [[ $query == *"MAX(id)"* ]]; then
      printf '%s\n' "$AUDIT_BEFORE_ID"
      return "$AUDIT_BEFORE_EXIT"
    elif [[ $query == *"WHERE id >"* ]]; then
      printf '%s\n' "$AUDIT_PROBE_ROW"
      return "$AUDIT_EXIT"
    else
      printf '%s\n' "$AUDIT_DEDUP_ROW"
      return "$AUDIT_EXIT"
    fi
  fi
  printf '%s' "$HOLT_HEALTH"
}
as_agent() {
  local arg
  for arg in "$@"; do
    if [[ $arg == --unix-socket ]]; then return "$AGENT_SOCKET_EXIT"; fi
  done
  for arg in "$@"; do
    if [[ $arg == "https://holt.example.ts.net/api/status" ]]; then
      printf '%s' "$OWN_NODE_RESPONSE"
      return "$OWN_NODE_EXIT"
    fi
  done
  return 98
}
tailscale() {
  if [[ $1 == status ]]; then
    printf '%s' '{"Self":{"DNSName":"holt.example.ts.net.","TailscaleIPs":["100.64.0.1","fd7a:115c:a1e0::1"]}}'
  fi
  if [[ $1 == serve ]]; then printf '%s' "$SERVE_JSON"; fi
}
systemctl() { printf '%s\n' "$MAIN_PID"; }
"""

def raw_response(
    status: str = "403",
    headers: tuple[str, ...] = ("content-type: application/json; charset=utf-8", "x-content-type-options: nosniff"),
    body: str = '{"error":"forbidden"}',
) -> str:
    """A response as `curl -i` prints it: CRLF line endings, a blank line, then the body."""
    head = "\r\n".join([f"HTTP/2 {status} ", *headers])
    return f"{head}\r\n\r\n{body}"


GOOD_SERVE = '{"TCP":{"443":{"HTTPS":true}},"Web":{"holt.example.ts.net:443":{"Handlers":{"/":{"Proxy":"unix:/run/holt/web.sock"}}}}}'
GOOD_WEB = {
    "SOCKET_EXISTS": "0",
    "HOLT_HEALTH": '{"ok":true}',
    "AGENT_SOCKET_EXIT": "7",
    "OWN_NODE_RESPONSE": raw_response(),
    "OWN_NODE_EXIT": "0",
    "SERVE_JSON": GOOD_SERVE,
    "AUDIT_BEFORE_ID": "10",
    "AUDIT_BEFORE_EXIT": "0",
    "AUDIT_PROBE_ROW": "own_node|100.64.0.1",
    "AUDIT_DEDUP_ROW": "",
    "AUDIT_EXIT": "0",
    "MAIN_PID": "1234",
    "SS_OUTPUT": 'LISTEN 0 4096 127.0.0.1:2586 0.0.0.0:* users:(("ntfy",pid=99,fd=3))',
    "SS_EXIT": "0",
}


def run_holt_web(**overrides: str) -> list[str]:
    env = {**os.environ, **GOOD_WEB, **overrides}
    script = WEB_STUBS + holt_web_block() + "\ncheck_holt_web\n"
    result = subprocess.run(
        ["bash", "-c", "set -uo pipefail\n" + script],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    return result.stdout.splitlines()


@unittest.skipUnless(shutil.which("jq"), "jq is needed, as on the box")
class VerifyBoundaryWebTest(unittest.TestCase):
    def test_passes_when_every_wall_holds(self) -> None:
        lines = run_holt_web()
        self.assertEqual(
            lines,
            [
                "PASS  holt can reach its web socket",
                "PASS  agent cannot connect to the holt web socket (file permissions)",
                "PASS  tailscale serve proxies HTTPS on holt.example.ts.net:443 to unix:/run/holt/web.sock",
                "PASS  a request from the box to https://holt.example.ts.net/api/status gets 403 from holt (own-node rule)",
                "PASS  holt audited the refusal as request.refused with reason own_node",
                "PASS  holt listens on no TCP port",
            ],
        )

    def test_fails_when_agent_can_connect_to_the_socket(self) -> None:
        for code in ["0", "22", "52"]:
            with self.subTest(code=code):
                lines = run_holt_web(AGENT_SOCKET_EXIT=code)
                self.assertIn(
                    f"FAIL  agent cannot connect to the holt web socket (curl exit {code}, expected 7)",
                    lines,
                )

    def test_fails_when_the_own_node_request_is_not_refused(self) -> None:
        for status in ["200", "401", "500"]:
            with self.subTest(status=status):
                lines = run_holt_web(OWN_NODE_RESPONSE=raw_response(status))
                self.assertIn(
                    "FAIL  a request from the box to https://holt.example.ts.net/api/status "
                    f"gets 403 from holt (own-node rule) (got {status})",
                    lines,
                )

    def test_reports_no_answer_distinctly(self) -> None:
        # curl prints nothing and exits non-zero (7: could not connect, 28: timed out).
        for exit_code in ["7", "28"]:
            with self.subTest(exit_code=exit_code):
                lines = run_holt_web(OWN_NODE_RESPONSE="", OWN_NODE_EXIT=exit_code)
                self.assertIn(
                    "FAIL  a request from the box to https://holt.example.ts.net/api/status "
                    f"got no answer (curl exit {exit_code}; is tailscale serve running?)",
                    lines,
                )
        # A "000" status (curl's write-out for no HTTP answer) is no answer either.
        lines = run_holt_web(OWN_NODE_RESPONSE=raw_response("000"), OWN_NODE_EXIT="0")
        self.assertTrue(any("got no answer (curl exit 0;" in line for line in lines), lines)

    def test_fails_a_403_that_is_not_holts(self) -> None:
        not_holt = {
            "a proxy's page": raw_response("403", ("content-type: text/html",), "<h1>Forbidden</h1>"),
            "no nosniff header": raw_response("403", ("content-type: application/json",)),
            "another body": raw_response(body='{"error":"nope"}'),
            "another nosniff value": raw_response(headers=("x-content-type-options: sniff",)),
            "nosniff only in the body": raw_response(
                headers=("content-type: text/plain",), body="x-content-type-options: nosniff"
            ),
        }
        for label, response in not_holt.items():
            with self.subTest(label=label):
                lines = run_holt_web(OWN_NODE_RESPONSE=response)
                self.assertTrue(
                    any(
                        line.startswith("FAIL  a request from the box to https://holt.example.ts.net/api/status gets 403, but not from holt")
                        for line in lines
                    ),
                    lines,
                )
                self.assertFalse(any(line.startswith("PASS  a request from the box") for line in lines))

    def test_accepts_holts_403_whatever_the_header_case_and_line_endings(self) -> None:
        for headers in [("X-Content-Type-Options: NoSniff",), ("x-content-type-options:nosniff",)]:
            with self.subTest(headers=headers):
                lines = run_holt_web(OWN_NODE_RESPONSE=raw_response(headers=headers))
                self.assertTrue(any(line.startswith("PASS  a request from the box") for line in lines), lines)

    def test_fails_when_tailscale_serve_points_elsewhere(self) -> None:
        other = GOOD_SERVE.replace("unix:/run/holt/web.sock", "http://127.0.0.1:8080")
        lines = run_holt_web(SERVE_JSON=other)
        self.assertTrue(any(line.startswith("FAIL  tailscale serve proxies") for line in lines))

    def test_fails_unless_serve_is_https_on_443_at_the_root(self) -> None:
        target = '{"Proxy":"unix:/run/holt/web.sock"}'
        bad = {
            "plain HTTP on 443": '{"TCP":{"443":{"HTTP":true}},"Web":{"holt.example.ts.net:443":{"Handlers":{"/":%s}}}}',
            "HTTPS false": '{"TCP":{"443":{"HTTPS":false}},"Web":{"holt.example.ts.net:443":{"Handlers":{"/":%s}}}}',
            "HTTP on port 80": '{"TCP":{"80":{"HTTP":true}},"Web":{"holt.example.ts.net:80":{"Handlers":{"/":%s}}}}',
            "HTTPS on another port": '{"TCP":{"8443":{"HTTPS":true}},"Web":{"holt.example.ts.net:8443":{"Handlers":{"/":%s}}}}',
            "a path that is not /": '{"TCP":{"443":{"HTTPS":true}},"Web":{"holt.example.ts.net:443":{"Handlers":{"/holt":%s}}}}',
            "HTTPS on 443 and the socket only on 8443": '{"TCP":{"443":{"HTTPS":true},"8443":{"HTTPS":true}},"Web":{"holt.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:1"}}},"holt.example.ts.net:8443":{"Handlers":{"/":%s}}}}',
            "no Web section": '{"TCP":{"443":{"HTTPS":true}}}',
            "another host name on 443": '{"TCP":{"443":{"HTTPS":true}},"Web":{"other.example.ts.net:443":{"Handlers":{"/":%s}}}}',
            "no TCP section": '{"Web":{"holt.example.ts.net:443":{"Handlers":{"/":%s}}}}',
            "nothing served": "{}",
        }
        for label, template in bad.items():
            with self.subTest(label=label):
                serve = template % target if "%s" in template else template
                lines = run_holt_web(SERVE_JSON=serve)
                self.assertIn(
                    "FAIL  tailscale serve proxies HTTPS on holt.example.ts.net:443 to unix:/run/holt/web.sock "
                    "(see deploy/README.md, Holt over Tailscale)",
                    lines,
                )
        # The right setup among other served things still passes.
        extra = (
            '{"TCP":{"443":{"HTTPS":true},"8080":{"HTTP":true}},"Web":{'
            '"holt.example.ts.net:8080":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:1"}}},'
            f'"holt.example.ts.net:443":{{"Handlers":{{"/":{target}}}}}}}}}'
        )
        self.assertIn(
            "PASS  tailscale serve proxies HTTPS on holt.example.ts.net:443 to unix:/run/holt/web.sock",
            run_holt_web(SERVE_JSON=extra),
        )

    def test_requires_holt_to_have_audited_the_refusal_as_own_node(self) -> None:
        # Holt's 403 whose reason was another one (or none was recorded) is not the own-node rule.
        bad_cases = [
            ("no probe or dedup row", {"AUDIT_PROBE_ROW": "", "AUDIT_DEDUP_ROW": ""}),
            (
                "new probe row has another reason even when an older own_node row exists",
                {"AUDIT_PROBE_ROW": "lookup_failed|100.64.0.1", "AUDIT_DEDUP_ROW": "own_node|100.64.0.1"},
            ),
            ("new probe row is for another peer", {"AUDIT_PROBE_ROW": "own_node|100.64.0.99"}),
            ("dedup row has another reason", {"AUDIT_PROBE_ROW": "", "AUDIT_DEDUP_ROW": "no_owner|100.64.0.1"}),
            ("dedup row is for another peer", {"AUDIT_PROBE_ROW": "", "AUDIT_DEDUP_ROW": "own_node|100.64.0.99"}),
            ("before_id unreadable", {"AUDIT_BEFORE_ID": "", "AUDIT_BEFORE_EXIT": "1"}),
            ("probe query failed", {"AUDIT_PROBE_ROW": "", "AUDIT_EXIT": "1"}),
        ]
        for label, overrides in bad_cases:
            with self.subTest(label=label):
                lines = run_holt_web(**overrides)
                self.assertTrue(
                    any(
                        line.startswith(
                            "FAIL  holt audited the refusal as request.refused with reason own_node"
                        )
                        for line in lines
                    ),
                    lines,
                )
        # Deduplicated re-run within 60s (no new row written, recent own_node row for box's own IP) passes.
        lines = run_holt_web(AUDIT_PROBE_ROW="", AUDIT_DEDUP_ROW="own_node|fd7a:115c:a1e0::1")
        self.assertIn("PASS  holt audited the refusal as request.refused with reason own_node", lines)
        # No audit check when the 403 was not holt's.
        lines = run_holt_web(OWN_NODE_RESPONSE=raw_response("403", ("content-type: text/html",), "x"))
        self.assertFalse(any("audited" in line for line in lines), lines)

    def test_queries_the_audit_log_for_own_node_refusals_as_holt(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("as_holt sqlite3 -readonly", text)
        self.assertIn("WHERE id > $before_id", text)
        self.assertIn("json_extract(detail, '\\$.route') = '/api/status'", text)

    def test_fails_when_ss_fails_instead_of_passing_for_no_listeners(self) -> None:
        for exit_code in ["1", "127"]:
            with self.subTest(exit_code=exit_code):
                # ss prints nothing, so a grep alone would find no listener.
                lines = run_holt_web(SS_OUTPUT="", SS_EXIT=exit_code)
                self.assertIn(
                    "FAIL  holt listens on no TCP port (could not list listening sockets: "
                    f"ss exit {exit_code})",
                    lines,
                )
                self.assertNotIn("PASS  holt listens on no TCP port", lines)

    def test_fails_when_holt_listens_on_tcp(self) -> None:
        lines = run_holt_web(
            SS_OUTPUT='LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=20))'
        )
        self.assertTrue(any(line.startswith("FAIL  holt listens on a TCP port") for line in lines))
        self.assertTrue(
            any(line.startswith("FAIL  holt is running") for line in run_holt_web(MAIN_PID="0"))
        )

    def test_local_browser_allows_only_its_two_loopback_listeners(self) -> None:
        expected = 'LISTEN 0 511 {} *:* users:(("node",pid=1234,fd=4))'
        ipv4 = expected.format("127.0.0.1:844")
        ipv6 = expected.format("[::1]:844")
        self.assertIn(
            "PASS  holt listens on IPv4 and IPv6 loopback port 844 only",
            run_holt_web(HOLT_LOCAL_BROWSER="on", SS_OUTPUT="\n".join([ipv4, ipv6])),
        )
        for listeners in [ipv4, "\n".join([ipv4, ipv6, expected.format("*:844")])]:
            with self.subTest(listeners=listeners):
                self.assertTrue(
                    any(
                        line.startswith("FAIL  holt must listen on IPv4 and IPv6 loopback port 844 only: ")
                        for line in run_holt_web(HOLT_LOCAL_BROWSER="on", SS_OUTPUT=listeners)
                    )
                )

    def test_local_browser_turned_off_fails_while_holt_still_holds_the_port(self) -> None:
        held = 'LISTEN 0 511 127.0.0.1:844 *:* users:(("node",pid=1234,fd=4))'
        for setting in ["off", ""]:
            with self.subTest(setting=setting):
                lines = run_holt_web(HOLT_LOCAL_BROWSER=setting, SS_OUTPUT=held)
                self.assertTrue(
                    any(line.startswith("FAIL  holt listens on a TCP port: ") for line in lines)
                )

    def test_stops_when_the_socket_is_missing(self) -> None:
        lines = run_holt_web(SOCKET_EXISTS="1")
        self.assertEqual(
            lines,
            ["FAIL  holt web socket exists (/run/holt/web.sock; is the holt service running?)"],
        )

    def test_runs_the_checks_and_documents_them(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("\ncheck_holt_web\n", text)
        self.assertIn(
            'as_agent curl -s -o /dev/null --max-time 5 --unix-socket "$HOLT_WEB_SOCKET"', text
        )
        readme = (DEPLOY / "README.md").read_text()
        self.assertIn("sudo tailscale serve --bg --https=443 unix:/run/holt/web.sock", readme)


class LocalBrowserProvisionTest(unittest.TestCase):
    """step_local_browser with every system call stubbed; only temporary files change."""

    ADDED = [
        "127.0.0.1 holt.internal # added by Holt's provision.sh",
        "::1 holt.internal # added by Holt's provision.sh",
    ]

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(os.path.realpath(temporary.name))
        self.config = self.tmp / "config.toml"
        self.hosts = self.tmp / "hosts"
        self.hosts.write_text("127.0.0.1 localhost\n::1 localhost ip6-localhost\n")
        self.port_start = self.tmp / "ip_unprivileged_port_start"
        self.port_start.write_text("1024\n")

    def turn(self, setting: str) -> None:
        self.config.write_text(f"[local_browser]\nenabled = {setting}\n")

    def run_step(self, active: str = "", enabled: str = "") -> tuple[int, list[str]]:
        stubs = r"""
set -euo pipefail
STATUS=unchanged
WARNINGS=()
die() { echo "die: $*"; exit 1; }
changed() { [[ $STATUS == skipped ]] || STATUS=changed; }
refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }
ensure_file() { cmp -s "$1" "$2" || { cp "$1" "$2"; changed; }; }
ensure_dir() { :; }
ensure_mode() { :; }
apt_install() { echo "apt_install $*"; }
mint_local_browser_certificate() { mkdir "$LOCAL_BROWSER_DIR"; echo minted; }
# The script sends what these print to /dev/null: record on a descriptor of their own.
exec 3>&1
systemctl() {
  case $1 in
    is-enabled) [[ " $STUB_ENABLED " == *" ${*: -1} "* ]] ;;
    is-active) [[ " $STUB_ACTIVE " == *" ${*: -1} "* ]] ;;
    *) echo "systemctl $*" >&3 ;;
  esac
}
"""
        variables = "".join(
            f"{name}={value}\n"
            for name, value in {
                "HOLT_CONFIG": self.config,
                "HOSTS_FILE": self.hosts,
                "UNPRIVILEGED_PORT_START": self.port_start,
                "LOCAL_SOCKET_UNIT": self.tmp / "holt-local.socket",
                "LOCAL_BROWSER_DIR": self.tmp / "local-browser",
                "SYSTEMD_FILES_DIR": DEPLOY / "systemd",
            }.items()
        )
        source = PROVISION.read_text()
        hosts_lines = re.search(r"^LOCAL_BROWSER_HOSTS=\(\n.*?^\)\n", source, re.MULTILINE | re.DOTALL)
        assert hosts_lines is not None
        functions = bash_functions(
            PROVISION,
            "foreign_local_browser_hosts",
            "ensure_local_browser_hosts",
            "remove_local_browser_hosts",
            "step_local_browser",
        )
        script = (
            stubs
            + variables
            + hosts_lines.group(0)
            + functions
            + 'step_local_browser\necho "status $STATUS"\n'
            + 'for warning in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "warning: $warning"; done\n'
        )
        result = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "STUB_ACTIVE": active, "STUB_ENABLED": enabled},
        )
        return result.returncode, [line.replace(str(self.tmp), "TMP") for line in result.stdout.splitlines()]

    def test_is_a_step_after_the_holt_service(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("step holt-service step_holt_service\nstep local-browser step_local_browser\n", source)
        self.assertIn("HOSTS_FILE=/etc/hosts\n", source)
        self.assertIn("LOCAL_BROWSER_DIR=/etc/holt/local-browser\n", source)

    def test_turning_on_adds_both_names_once_and_starts_the_socket_while_holt_is_stopped(self) -> None:
        self.turn("true")
        code, lines = self.run_step()
        self.assertEqual(code, 0, lines)
        self.assertEqual(
            self.hosts.read_text().splitlines(),
            ["127.0.0.1 localhost", "::1 localhost ip6-localhost", *self.ADDED],
        )
        self.assertIn("minted", lines)
        self.assertIn("systemctl enable holt-local.socket", lines)
        self.assertIn("systemctl start holt-local.socket", lines)
        self.assertEqual(lines[-1], "status changed")

        before = self.hosts.read_text()
        code, lines = self.run_step(
            active="holt holt-local.socket", enabled="holt-local.socket"
        )
        self.assertEqual((code, lines), (0, ["status unchanged"]))
        self.assertEqual(self.hosts.read_text(), before)

    def test_turning_on_while_holt_runs_leaves_holt_alone_and_says_what_to_run(self) -> None:
        self.turn("true")
        code, lines = self.run_step(active="holt")
        self.assertEqual(code, 0, lines)
        self.assertNotIn("systemctl start holt-local.socket", lines)
        self.assertFalse(any(line.startswith("systemctl stop") for line in lines))
        self.assertIn(
            "warning: local browser turned on: 'sudo systemctl stop holt && "
            "sudo systemctl start holt-local.socket holt' opens port 844",
            lines,
        )

    def test_keeps_the_owners_own_loopback_lines_and_adds_only_what_is_missing(self) -> None:
        self.turn("true")
        self.hosts.write_text("127.0.0.1 localhost Holt.Internal  # mine\n::1 localhost")
        code, lines = self.run_step()
        self.assertEqual(code, 0, lines)
        self.assertEqual(
            self.hosts.read_text(),
            f"127.0.0.1 localhost Holt.Internal  # mine\n::1 localhost\n{self.ADDED[1]}\n",
        )

    def test_refuses_a_name_that_points_elsewhere_and_changes_nothing(self) -> None:
        self.turn("true")
        for line in ["192.168.1.20 holt.internal", "127.0.1.1 mini holt.internal"]:
            with self.subTest(line=line):
                self.hosts.write_text(f"127.0.0.1 localhost\n{line}\n")
                code, lines = self.run_step()
                self.assertEqual(code, 1)
                address = line.split()[0]
                self.assertEqual(
                    lines[-1],
                    f"die: TMP/hosts already points holt.internal to {address}. "
                    "Remove that line, then run this again.",
                )
                self.assertEqual(self.hosts.read_text(), f"127.0.0.1 localhost\n{line}\n")
                self.assertFalse((self.tmp / "local-browser").exists())

    def test_refuses_a_symlinked_hosts_file(self) -> None:
        self.turn("true")
        target = self.tmp / "real-hosts"
        self.hosts.rename(target)
        self.hosts.symlink_to(target)
        code, lines = self.run_step()
        self.assertEqual((code, lines[-1]), (1, "die: symlink TMP/hosts"))

    def test_refuses_an_unprivileged_port(self) -> None:
        self.turn("true")
        self.port_start.write_text("0\n")
        code, lines = self.run_step()
        self.assertEqual(
            (code, lines[-1]), (1, "die: local browser access requires TCP port 844 to be privileged")
        )
        self.assertNotIn("holt.internal", self.hosts.read_text())

    def test_turning_off_takes_out_only_the_added_lines_and_stops_the_socket(self) -> None:
        self.turn("true")
        self.run_step()
        self.hosts.write_text(self.hosts.read_text() + "10.0.0.2 printer\n")
        self.turn("false")
        code, lines = self.run_step(active="holt holt-local.socket", enabled="holt-local.socket")
        self.assertEqual(code, 0, lines)
        self.assertEqual(
            self.hosts.read_text(),
            "127.0.0.1 localhost\n::1 localhost ip6-localhost\n10.0.0.2 printer\n",
        )
        self.assertIn("systemctl disable --now holt-local.socket", lines)
        self.assertIn(
            "warning: local browser turned off: 'sudo systemctl restart holt' closes port 844", lines
        )
        # Off and already clean: nothing to do, and a missing setting means off.
        self.config.unlink()
        self.assertEqual(self.run_step(), (0, ["status unchanged"]))

    def test_turning_on_again_adds_the_lines_back(self) -> None:
        self.turn("true")
        self.run_step()
        self.turn("false")
        self.run_step(enabled="holt-local.socket")
        self.assertNotIn("holt.internal", self.hosts.read_text())
        self.turn("true")
        code, lines = self.run_step()
        self.assertEqual(code, 0, lines)
        self.assertEqual(self.hosts.read_text().splitlines()[-2:], self.ADDED)
        self.assertNotIn("minted", lines)


class VerifyLocalBrowserTest(unittest.TestCase):
    def run_check(self, enabled: str, active: str, curl_exit: str, audit_answer: str) -> str:
        text = VERIFY_BOUNDARY.read_text()
        check = text.split("# begin check_local_browser\n")[1].split("# end check_local_browser")[0]
        script = """
set -uo pipefail
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; }
expect_ok() { local name=$1; shift; "$@" || fail "$name"; }
expect_fail() { local name=$1; shift; if "$@"; then fail "$name"; fi; }
systemctl() { return "$ACTIVE"; }
as_agent() {
  if [[ $1 == curl ]]; then return "$CURL_EXIT"; fi
  return 1
}
as_holt() { echo "$AUDIT_ANSWER"; }
HOLT_DB=/ignored
""" + check + "\ncheck_local_browser\n"
        result = subprocess.run(
            ["bash", "-c", script],
            env={**os.environ, "HOLT_LOCAL_BROWSER": enabled, "ACTIVE": active,
                 "CURL_EXIT": curl_exit, "AUDIT_ANSWER": audit_answer},
            check=True, capture_output=True, text=True,
        )
        return result.stdout

    def test_requires_a_tls_refusal_and_kernel_uid_audit_on_both_loopback_addresses(self) -> None:
        self.assertEqual(
            self.run_check("on", "0", "35", "1").splitlines(),
            ["PASS Holt refused agent's UID on 127.0.0.1", "PASS Holt refused agent's UID on ::1"],
        )
        self.assertIn("no recent local_uid row", self.run_check("on", "0", "35", ""))
        self.assertIn("curl exit 0", self.run_check("on", "0", "0", "1"))
        self.assertIn("curl exit 7", self.run_check("on", "0", "7", "1"))

    def test_requires_the_socket_to_be_inactive_when_turned_off(self) -> None:
        self.assertEqual(self.run_check("off", "3", "98", ""), "")
        self.assertIn("socket is stopped", self.run_check("off", "0", "98", ""))

    def test_systemd_owns_the_port_for_holt_restart(self) -> None:
        unit = (DEPLOY / "systemd/holt-local.socket").read_text()
        self.assertEqual(
            re.findall(r"^ListenStream=(.*)$", unit, re.MULTILINE),
            ["127.0.0.1:844", "[::1]:844"],
        )
        for directive in ["BindIPv6Only=ipv6-only", "Service=holt.service",
                          "FileDescriptorName=holt-local", "WantedBy=sockets.target"]:
            self.assertIn(directive, unit)
        self.assertNotIn("PartOf=holt.service", unit)


def run_askpass(
    directory: Path | None, *args: str
) -> subprocess.CompletedProcess[str]:
    env = {key: value for key, value in os.environ.items() if key != "CREDENTIALS_DIRECTORY"}
    if directory is not None:
        env["CREDENTIALS_DIRECTORY"] = str(directory)
    return subprocess.run(
        [str(ASKPASS), *args],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )


PASSWORD_PROMPT = "Password for 'https://github.com': "


class HoltAskpassTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = Path(self.tmp.name)
        self.read = "read-token-value"
        self.dispatch = "dispatch-token-value"
        (self.directory / "github-read").write_text(self.read + "\n")
        (self.directory / "github-dispatch").write_text("  " + self.dispatch + " \n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_is_executable(self) -> None:
        self.assertTrue(os.access(ASKPASS, os.X_OK))

    def test_password_prompt_prints_github_read_and_trims_it(self) -> None:
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.read + "\n")
        self.assertNotIn(self.read, result.stderr)

    def test_username_prompt_returns_fixed_non_secret_without_reading(self) -> None:
        (self.directory / "github-read").unlink()
        for prompt in [
            "Username for 'https://github.com': ",
            "Username for 'https://x-access-token@github.com': ",
        ]:
            with self.subTest(prompt=prompt):
                result = run_askpass(self.directory, prompt)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, "x-access-token\n")
                self.assertNotIn(self.read, result.stdout)

    def test_password_prompt_reads_github_read(self) -> None:
        for prompt in [
            "Password for 'https://github.com': ",
            "Password for 'https://x-access-token@github.com': ",
        ]:
            with self.subTest(prompt=prompt):
                result = run_askpass(self.directory, prompt)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, self.read + "\n")

    def test_lookalike_and_malformed_prompts_are_refused_without_reading(self) -> None:
        prompts = [
            "Password for 'https://evil.example': ",
            "Password for 'https://evil.example': u@github.com': ",
            "Password for 'https://u@github.com': junk@evil.example': ",
            "Password for 'https://a@b@github.com': ",
            "Password for 'https://u@github.com': ",
            "Password for 'https://github.com': trailing",
            "Password for 'https://github.com':",
            "Password for 'https://x-access-token@github.com@evil.example': ",
            "Password for 'https://github.com.evil.example': ",
            "Password for 'http://github.com': ",
            "Username for 'https://u@github.com': ",
            "Username for 'https://github.com': trailing",
            "Username for 'https://evil.example': ",
            "Password for 'https://github.com': \nUsername for 'https://github.com': ",
            "Password for 'https://github.com': \r",
            "",
        ]
        for prompt in prompts:
            with self.subTest(prompt=prompt):
                result = run_askpass(self.directory, prompt)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertNotIn(self.read, result.stderr)

    def test_refused_prompts_never_open_a_credential_file(self) -> None:
        # With no credentials directory at all, a refused prompt must fail on the
        # prompt, not on the missing directory, so no file lookup happened.
        result = run_askpass(None, "Password for 'https://evil.example': ")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unrecognized prompt", result.stderr)
        self.assertNotIn("CREDENTIALS_DIRECTORY", result.stderr)

    def test_no_arguments_and_bare_credential_names_are_refused(self) -> None:
        for args in [(), ("github-read",), ("github-dispatch",), ("ntfy-token",)]:
            with self.subTest(args=args):
                result = run_askpass(self.directory, *args)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertNotIn(self.read, result.stderr)
                self.assertNotIn(self.dispatch, result.stderr)

    def test_empty_github_read_file_is_refused(self) -> None:
        (self.directory / "github-read").write_text("\n")
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_refuses_a_path_and_does_not_read_it(self) -> None:
        for arg in ["../github-read", "/etc/passwd", "github-read/../github-dispatch", ".."]:
            with self.subTest(arg=arg):
                result = run_askpass(self.directory, arg)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertNotIn(self.read, result.stderr)
                self.assertNotIn(self.dispatch, result.stderr)
                self.assertIn("unrecognized prompt", result.stderr)

    def test_missing_directory_names_no_value(self) -> None:
        result = run_askpass(None, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CREDENTIALS_DIRECTORY is not set", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_relative_directory_and_dotdot_are_refused(self) -> None:
        for directory in [Path("relative-creds"), self.directory / ".." / self.directory.name]:
            with self.subTest(directory=str(directory)):
                result = run_askpass(directory, PASSWORD_PROMPT)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("not a valid directory", result.stderr)

    def test_missing_file_names_the_file_and_not_the_sibling_value(self) -> None:
        (self.directory / "github-read").unlink()
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("credential file github-read is a symlink or missing", result.stderr)
        self.assertNotIn(self.dispatch, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_empty_file_is_refused(self) -> None:
        (self.directory / "github-read").write_text(" \t\n")
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("credential file github-read is empty", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_an_internal_newline_is_refused(self) -> None:
        (self.directory / "github-read").write_text("one\ntwo\n")
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not a single line", result.stderr)
        self.assertNotIn("one", result.stdout)
        self.assertNotIn("two", result.stderr)

    def test_an_internal_carriage_return_is_refused(self) -> None:
        (self.directory / "github-read").write_text("one\rtwo\n")
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_a_symlink_file_is_refused(self) -> None:
        target = self.directory / "real-secret"
        target.write_text("hidden-target-value\n")
        link = self.directory / "github-read"
        link.unlink()
        link.symlink_to(target)
        result = run_askpass(self.directory, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("symlink", result.stderr)
        self.assertNotIn("hidden-target-value", result.stdout)
        self.assertNotIn("hidden-target-value", result.stderr)

    def test_a_symlink_directory_is_refused(self) -> None:
        link = self.directory.parent / "cred-link"
        link.symlink_to(self.directory, target_is_directory=True)
        for candidate in [str(link), f"{link}/", f"{link}//"]:
            with self.subTest(candidate=candidate):
                result = run_askpass(candidate, PASSWORD_PROMPT)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(self.read, result.stdout + result.stderr)
        # A symlinked parent component is also refused.
        nested = self.directory / "nested"
        nested.mkdir()
        (nested / "github-read").write_text(self.read + "\n")
        parent_link_child = f"{link}/nested"
        result = run_askpass(parent_link_child, PASSWORD_PROMPT)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(self.read, result.stdout + result.stderr)
        link.unlink()

    def test_too_many_arguments_are_refused(self) -> None:
        result = run_askpass(self.directory, PASSWORD_PROMPT, "extra")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exactly one prompt argument", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_prints_with_printf_and_does_not_echo_the_value(self) -> None:
        source = ASKPASS.read_text()
        self.assertIn("printf '%s\\n' \"$raw\"", source)
        self.assertNotIn('echo "$raw"', source)
        self.assertNotIn('echo "$value"', source)


def credentials_block() -> str:
    text = VERIFY_BOUNDARY.read_text()
    start = text.index("# begin check_credentials")
    end = text.index("# end check_credentials")
    return text[start:end]


CRED_STUBS = r"""
FAILED=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
expect_ok() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
expect_fail() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi
}
sudo() {
  if [[ $1 == stat ]]; then
    local path="${@: -1}"
    case $path in
      /etc/holt/credentials) printf '%s\n' "$DIR_MODE" ;;
      /etc/holt/credentials/github-read) printf '%s\n' "${READ_MODE:+regular file $READ_MODE}" ;;
      /etc/holt/credentials/github-dispatch) printf '%s\n' "${DISPATCH_MODE:+regular file $DISPATCH_MODE}" ;;
      /etc/holt/credentials/ntfy-token) printf 'regular file %s\n' "$NTFY_MODE" ;;
      /usr/local/libexec/holt/holt-askpass) printf '%s\n' "$ASK_MODE" ;;
      *) printf '\n' ;;
    esac
    return 0
  fi
  if [[ $1 == systemctl ]]; then return "$SERVICE_ACTIVE"; fi
  if [[ $1 == test ]]; then
    return "$CRED_DIR_EXISTS"
  fi
  return 99
}
scout_off() { return "$SCOUT_OFF"; }
as_agent() {
  case "$1" in
    ls) return "$AGENT_LS" ;;
    cat) return "$AGENT_CAT" ;;
    env) return "$AGENT_EXEC" ;;
    *) return "$AGENT_EXEC" ;;
  esac
}
as_holt() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ && $5 == -x ]]; then
    return "$HOLT_EXEC"
  fi
  return 99
}
"""

GOOD_CRED = {
    "DIR_MODE": "700 root:root",
    "READ_MODE": "600 root:root",
    "DISPATCH_MODE": "600 root:root",
    "NTFY_MODE": "600 root:root",
    "ASK_MODE": "750 root:holt",
    "CRED_DIR_EXISTS": "0",
    "SERVICE_ACTIVE": "0",
    "AGENT_LS": "1",
    "AGENT_CAT": "1",
    "AGENT_EXEC": "126",
    "HOLT_EXEC": "0",
    "SCOUT_OFF": "1",
}


def run_credentials(**overrides: str) -> list[str]:
    env = {**os.environ, **GOOD_CRED, **overrides}
    script = (
        CRED_STUBS
        + verify_boundary_helpers("as_agent_test", "as_holt_test")
        + credentials_block()
        + "\ncheck_credentials\n"
    )
    result = subprocess.run(
        ["bash", "-c", "set -uo pipefail\n" + script],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    return result.stdout.splitlines()


class VerifyBoundaryCredentialsTest(unittest.TestCase):
    def test_passes_when_the_files_are_private_and_agent_is_kept_out(self) -> None:
        lines = run_credentials()
        self.assertEqual(
            lines,
            [
                "PASS  /etc/holt/credentials is 0700 root:root",
                "PASS  github-read is a regular file, 0600 root:root",
                "PASS  agent cannot read github-read",
                "PASS  github-dispatch is a regular file, 0600 root:root",
                "PASS  agent cannot read github-dispatch",
                "PASS  ntfy-token is a regular file, 0600 root:root",
                "PASS  agent cannot read ntfy-token",
                "PASS  holt is running with /run/credentials/holt.service present",
                "PASS  agent cannot list /run/credentials/holt.service",
                "PASS  agent cannot read runtime github-read",
                "PASS  agent cannot read runtime github-dispatch",
                "PASS  agent cannot read runtime ntfy-token",
                "PASS  holt-askpass is 0750 root:holt",
                "PASS  holt can run holt-askpass",
                "PASS  agent cannot read holt-askpass",
                "PASS  agent cannot run holt-askpass",
            ],
        )

    def test_fails_when_a_token_file_is_not_private(self) -> None:
        lines = run_credentials(READ_MODE="644 root:root")
        self.assertIn("FAIL  github-read is a regular file, 0600 root:root (got regular file 644 root:root)", lines)

    def test_missing_github_tokens_are_a_fault_only_with_scout(self) -> None:
        missing = {"READ_MODE": "", "DISPATCH_MODE": ""}
        without = run_credentials(**missing, SCOUT_OFF="0")
        self.assertEqual([line for line in without if line.startswith("FAIL")], [])
        self.assertIn("SKIP  github-read is not there: Scout is not set up", without)
        self.assertIn("SKIP  github-dispatch is not there: Scout is not set up", without)
        self.assertIn("PASS  ntfy-token is a regular file, 0600 root:root", without)

        connected = run_credentials(**missing)
        self.assertEqual(len([line for line in connected if line.startswith("FAIL")]), 2, connected)

    def test_checks_a_github_token_that_is_there_without_scout(self) -> None:
        lines = run_credentials(READ_MODE="644 root:root", SCOUT_OFF="0")
        self.assertTrue(any(line.startswith("FAIL  github-read is a regular") for line in lines))

    def test_fails_when_agent_can_list_the_runtime_credentials(self) -> None:
        lines = run_credentials(AGENT_LS="0")
        self.assertIn("FAIL  agent cannot list /run/credentials/holt.service", lines)

    def test_skips_the_runtime_directory_when_the_service_is_not_running(self) -> None:
        lines = run_credentials(CRED_DIR_EXISTS="1")
        self.assertIn("FAIL  holt is running with /run/credentials/holt.service present", lines)

    def test_fails_when_agent_can_run_askpass(self) -> None:
        lines = run_credentials(AGENT_EXEC="0", ASK_MODE="755 root:root")
        self.assertTrue(any(line.startswith("FAIL  holt-askpass is 0750") for line in lines))
        self.assertIn("FAIL  agent cannot run holt-askpass (exit 0, expected 126)", lines)

    def test_fails_when_askpass_exits_for_another_reason(self) -> None:
        lines = run_credentials(AGENT_EXEC="1")
        self.assertIn("FAIL  agent cannot run holt-askpass (exit 1, expected 126)", lines)

    def test_runs_the_check(self) -> None:
        self.assertIn("\ncheck_credentials\n", VERIFY_BOUNDARY.read_text())


agentctl = load_script_module("holt_agentctl", AGENTCTL)
agent_exec = load_script_module("holt_agent_exec", AGENT_EXEC)

BAD_REPOS = [
    "../x",
    "x/..",
    "./x",
    "x/.",
    "../..",
    "a b/c",
    "o/r;rm",
    "o/r/extra",
    "",
    "o",
    "o/",
    "/r",
    "-o/r",
    "o/-r",
    "--upload-pack=id/r",
    "o/r\n",
    "o/r\0",
    "o/$(id)",
    "o\\r",
    "https://github.com/o/r",
    "o/" + "r" * 101,
]


class RecordingRunner:
    """Stands in for the command runner: records argument lists, runs nothing."""

    def __init__(self, returncode: int = 0) -> None:
        self.calls: list[list[str]] = []
        self.homes: list[str | None] = []
        self.returncode = returncode

    def __call__(
        self,
        argv: list[str],
        timeout: float,
        home: str | None = None,
        offline: bool = False,
        pass_fds: tuple[int, ...] = (),
    ) -> subprocess.CompletedProcess[str]:
        self.calls.append(argv)
        self.homes.append(home)
        return subprocess.CompletedProcess(argv, self.returncode, "", "")


def call_agentctl(argv: list[str], runner, root: str) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = agentctl.main(argv, runner=runner, root=root)
    return code, out.getvalue(), err.getvalue()


class AgentctlWorkspaceArgumentTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = self.tmp.name

    def test_bad_repositories_exit_2_and_run_nothing(self) -> None:
        for command in ["clone", "workspace-status"]:
            for repo in BAD_REPOS:
                with self.subTest(command=command, repo=repo):
                    runner = RecordingRunner()
                    code, out, err = call_agentctl([command, repo], runner, self.root)
                    self.assertEqual(code, 2, err)
                    self.assertEqual(out, "")
                    self.assertIn("bad repository name", err)
                    self.assertEqual(runner.calls, [])
                    self.assertEqual(os.listdir(self.root), [])

    def test_exactly_one_argument_is_taken(self) -> None:
        for command in ["clone", "workspace-status"]:
            for args in [[], ["o/r", "o/r"], ["o/r", "--bare"], ["--", "o/r"]]:
                with self.subTest(command=command, args=args):
                    runner = RecordingRunner()
                    code, out, _ = call_agentctl([command, *args], runner, self.root)
                    self.assertEqual(code, 2)
                    self.assertEqual(out, "")
                    self.assertEqual(runner.calls, [])

    def test_the_command_line_refuses_bad_repositories_too(self) -> None:
        for repo in ["../x", "a b/c", "o/r;rm", "o/r/extra", ""]:
            with self.subTest(repo=repo):
                result = run_agentctl("clone", repo)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, "")

    def test_names_github_allows_are_accepted(self) -> None:
        for repo in ["o/r", "ggml-org/llama.cpp", "A_b/.github", "o/r.js", "duckdb/duckdb"]:
            with self.subTest(repo=repo):
                self.assertTrue(agentctl.is_repo(repo))

    def test_the_workspace_root_is_fixed_for_the_command_line(self) -> None:
        self.assertEqual(agentctl.WORKSPACE_ROOT, "/srv/agent/oss-contrib")
        source = AGENTCTL.read_text()
        self.assertIn("sys.exit(main(sys.argv[1:]))", source)
        self.assertNotIn("os.environ", source)


class AgentctlCloneTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "o__r")
        umask = os.umask(0o077)
        self.addCleanup(os.umask, umask)

    def test_runs_the_exact_clone_command_for_a_new_folder(self) -> None:
        runner = RecordingRunner()
        code, out, err = call_agentctl(["clone", "o/r"], runner, self.root)
        self.assertEqual((code, out), (0, "cloned\n"), err)
        self.assertEqual(
            runner.calls,
            [
                [
                    "/usr/bin/git",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "core.fsmonitor=false",
                    "-c",
                    "submodule.recurse=false",
                    "-c",
                    "protocol.allow=never",
                    "-c",
                    "protocol.https.allow=always",
                    "-c",
                    "credential.helper=",
                    "clone",
                    "--filter=blob:none",
                    "--",
                    "https://github.com/o/r",
                    "o__r",
                ]
            ],
        )

    def test_clears_the_services_umask_so_group_contrib_can_use_the_clone(self) -> None:
        seen = []

        def runner(argv, timeout, home=None):
            previous = os.umask(0)
            os.umask(previous)
            seen.append(previous)
            return subprocess.CompletedProcess(argv, 0, "", "")

        call_agentctl(["clone", "o/r"], runner, self.root)
        self.assertEqual(seen, [0o002])

    def test_clones_inside_the_root_it_checked_and_goes_back(self) -> None:
        seen = []
        before = os.getcwd()
        moved = os.path.join(self.tmp.name, "moved")

        def runner(argv, timeout, home=None):
            # The path of the root now leads elsewhere; git still runs in the one checked.
            os.rename(self.root, moved)
            os.mkdir(self.root)
            seen.append((argv[-1], os.stat(".").st_ino))
            return subprocess.CompletedProcess(argv, 0, "", "")

        code, _, err = call_agentctl(["clone", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        self.assertEqual(seen, [("o__r", os.stat(moved).st_ino)])
        self.assertEqual(os.getcwd(), before)

    def test_never_clones_over_an_existing_folder(self) -> None:
        os.mkdir(self.dir)
        runner = RecordingRunner()
        code, out, err = call_agentctl(["clone", "o/r"], runner, self.root)
        self.assertEqual((code, out), (0, "exists\n"), err)
        self.assertEqual(runner.calls, [])

    def test_clones_with_an_empty_home_so_no_netrc_is_read(self) -> None:
        seen = []

        def runner(argv, timeout, home=None):
            seen.append((home, os.listdir(home), agentctl.git_env(home)["HOME"]))
            return subprocess.CompletedProcess(argv, 0, "", "")

        code, _, err = call_agentctl(["clone", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        ((home, listed, env_home),) = seen
        self.assertEqual((listed, env_home), ([], home))
        self.assertNotEqual(home, agentctl.git_env()["HOME"])
        self.assertFalse(os.path.exists(home))

    def test_the_runner_gives_git_the_home_it_was_told_to(self) -> None:
        printed = agentctl.run_command(["/usr/bin/printenv", "HOME"], timeout=10, home="/x")
        self.assertEqual(printed.stdout, "/x\n")

    def test_a_folder_of_the_same_name_in_another_case_is_reused(self) -> None:
        other = os.path.join(self.root, "Foo__Bar")
        os.mkdir(other)
        runner = RecordingRunner()
        code, out, err = call_agentctl(["clone", "foo/bar"], runner, self.root)
        self.assertEqual((code, out), (0, "exists\n"), err)
        self.assertEqual(runner.calls, [])
        self.assertEqual(os.listdir(self.root), ["Foo__Bar"])

    def test_refuses_folders_that_differ_only_in_case(self) -> None:
        os.mkdir(os.path.join(self.root, "Foo__Bar"))
        os.mkdir(os.path.join(self.root, "foo__bar"))
        for command in ["clone", "workspace-status"]:
            with self.subTest(command=command):
                runner = RecordingRunner()
                code, out, err = call_agentctl([command, "foo/bar"], runner, self.root)
                self.assertEqual((code, out), (1, ""))
                self.assertIn("differing only in case", err)
                self.assertEqual(runner.calls, [])

    def test_refuses_a_symlink_or_a_file_in_place_of_the_folder(self) -> None:
        elsewhere = os.path.join(self.tmp.name, "elsewhere")
        os.mkdir(elsewhere)
        for label, make in [
            ("symlink to a folder", lambda: os.symlink(elsewhere, self.dir)),
            ("dangling symlink", lambda: os.symlink("/nonexistent-holt", self.dir)),
            ("file", lambda: Path(self.dir).write_text("x")),
        ]:
            for command in ["clone", "workspace-status"]:
                with self.subTest(label=label, command=command):
                    make()
                    runner = RecordingRunner()
                    code, out, err = call_agentctl([command, "o/r"], runner, self.root)
                    os.unlink(self.dir)
                    self.assertEqual((code, out), (1, ""))
                    self.assertIn("is not a real directory", err)
                    self.assertEqual(runner.calls, [])

    def test_refuses_a_workspace_root_that_is_a_symlink_or_missing(self) -> None:
        link = os.path.join(self.tmp.name, "link")
        os.symlink(self.root, link)
        for root, message in [
            (link, "is not a real directory"),
            (os.path.join(self.tmp.name, "missing"), "does not exist"),
        ]:
            with self.subTest(root=root):
                runner = RecordingRunner()
                code, out, err = call_agentctl(["clone", "o/r"], runner, root)
                self.assertEqual((code, out), (1, ""))
                self.assertIn(message, err)
                self.assertEqual(runner.calls, [])

    def test_a_failed_clone_is_not_reported_as_cloned(self) -> None:
        code, out, err = call_agentctl(["clone", "o/r"], RecordingRunner(128), self.root)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("git clone failed with status 128", err)

    def test_git_gets_a_fixed_environment_with_no_credentials(self) -> None:
        os.environ["HOLT_TEST_LEAK"] = "1"
        self.addCleanup(os.environ.pop, "HOLT_TEST_LEAK")
        env = agentctl.git_env()
        self.assertNotIn("HOLT_TEST_LEAK", env)
        self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
        self.assertEqual(env["GIT_CONFIG_GLOBAL"], "/dev/null")
        self.assertEqual(env["GIT_CONFIG_NOSYSTEM"], "1")
        self.assertEqual(env["GIT_CONFIG_SYSTEM"], "/dev/null")
        self.assertEqual(env["GIT_ALLOW_PROTOCOL"], "https")
        self.assertNotIn("GIT_NO_LAZY_FETCH", env)

    def test_the_offline_environment_allows_no_transport(self) -> None:
        env = agentctl.git_env("/x", offline=True)
        self.assertEqual(
            (env["GIT_ALLOW_PROTOCOL"], env["GIT_NO_LAZY_FETCH"], env["HOME"]), ("", "1", "/x")
        )
        printed = agentctl.run_command(
            ["/usr/bin/printenv", "GIT_ALLOW_PROTOCOL", "GIT_NO_LAZY_FETCH"],
            timeout=10,
            offline=True,
        )
        self.assertEqual((printed.returncode, printed.stdout), (0, "\n1\n"))

    def test_the_runner_passes_arguments_as_they_are_and_stops_a_slow_command(self) -> None:
        printed = agentctl.run_command(["/usr/bin/printf", "%s", "$(id);x"], timeout=10)
        self.assertEqual(printed.stdout, "$(id);x")
        with self.assertRaisesRegex(agentctl.Failure, "did not finish in time"):
            agentctl.run_command(["/usr/bin/sleep", "30"], timeout=0.2)


def git(directory: str, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
    }
    return subprocess.run(
        ["git", "-C", directory, *args], capture_output=True, text=True, check=True, env=env
    ).stdout


def commit(directory: str, name: str) -> None:
    Path(directory, name).write_text(name)
    git(directory, "add", name)
    git(directory, "commit", "-q", "-m", name)


class AgentctlWorkspaceStatusTest(unittest.TestCase):
    """Real git, in temporary repositories."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "o__r")

    def make_clone(self) -> None:
        upstream = os.path.join(self.tmp.name, "upstream")
        os.mkdir(upstream)
        git(upstream, "init", "-q", "-b", "main")
        commit(upstream, "README")
        git(self.tmp.name, "clone", "-q", upstream, self.dir)

    def status(self) -> dict:
        code, out, err = call_agentctl(
            ["workspace-status", "o/r"], agentctl.run_command, self.root
        )
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_a_missing_folder(self) -> None:
        self.assertEqual(
            self.status(),
            {
                "exists": False,
                "origin_url": None,
                "branch": None,
                "detached_unpushed": False,
                "dirty": False,
                "dirty_paths": [],
                "unpushed_branches": [],
                "stashed": False,
                "head": None,
                "branch_heads": {},
                "porcelain_sha256": None,
                "default_branch": None,
                "size_kb": 0,
            },
        )

    def test_a_clean_clone(self) -> None:
        self.make_clone()
        status = self.status()
        size = status.pop("size_kb")
        head = status.pop("head")
        digest = status.pop("porcelain_sha256")
        self.assertEqual(
            status,
            {
                "exists": True,
                "dir_name": "o__r",
                # A local path, which is not given back.
                "origin_url": None,
                "branch": "main",
                "detached_unpushed": False,
                "dirty": False,
                "dirty_paths": [],
                "unpushed_branches": [],
                "stashed": False,
                "branch_heads": {"main": head},
                "default_branch": "main",
            },
        )
        self.assertRegex(head, r"^[0-9a-f]{40}$")
        self.assertRegex(digest, r"^[0-9a-f]{64}$")
        self.assertGreater(size, 0)

    def test_head_branch_heads_and_the_status_digest_follow_every_kind_of_change(self) -> None:
        self.make_clone()
        first = self.status()
        # An edit on a tree that was clean, then more change to the same file's neighbours.
        Path(self.dir, "new").write_text("x")
        dirty = self.status()
        self.assertNotEqual(dirty["porcelain_sha256"], first["porcelain_sha256"])
        # Another untracked file changes the digest of a tree that was dirty already.
        Path(self.dir, "other").write_text("y")
        dirtier = self.status()
        self.assertTrue(dirty["dirty"] and dirtier["dirty"])
        self.assertIn("new", dirty["dirty_paths"])
        self.assertIn("other", dirtier["dirty_paths"])
        self.assertNotEqual(dirtier["porcelain_sha256"], dirty["porcelain_sha256"])
        # Unchanged state, unchanged digest.
        self.assertEqual(self.status()["porcelain_sha256"], dirtier["porcelain_sha256"])
        os.unlink(os.path.join(self.dir, "new"))
        os.unlink(os.path.join(self.dir, "other"))
        self.assertEqual(self.status()["porcelain_sha256"], first["porcelain_sha256"])

        # A commit on a branch that was unpushed already.
        git(self.dir, "checkout", "-q", "-b", "fix")
        commit(self.dir, "a")
        one = self.status()
        self.assertEqual(one["unpushed_branches"], ["fix"])
        commit(self.dir, "b")
        two = self.status()
        self.assertEqual(two["unpushed_branches"], ["fix"])
        self.assertNotEqual(two["head"], one["head"])
        self.assertNotEqual(two["branch_heads"]["fix"], one["branch_heads"]["fix"])
        # An amend.
        git(self.dir, "commit", "-q", "--amend", "-m", "amended")
        amended = self.status()
        self.assertNotEqual(amended["head"], two["head"])
        # A reset back.
        git(self.dir, "reset", "-q", "--hard", one["head"])
        self.assertEqual(self.status()["head"], one["head"])
        # A commit on another branch moves branch_heads and not HEAD.
        git(self.dir, "branch", "other", "main")
        before = self.status()
        git(self.dir, "branch", "-f", "other", one["head"])
        after = self.status()
        self.assertEqual(after["head"], before["head"])
        self.assertNotEqual(after["branch_heads"], before["branch_heads"])

    def test_modified_and_untracked_files_are_dirty(self) -> None:
        self.make_clone()
        Path(self.dir, "new").write_text("x")
        self.assertTrue(self.status()["dirty"])
        # The clone's own config cannot hide an untracked file.
        git(self.dir, "config", "status.showUntrackedFiles", "no")
        self.assertTrue(self.status()["dirty"])
        os.unlink(os.path.join(self.dir, "new"))
        self.assertFalse(self.status()["dirty"])
        Path(self.dir, "README").write_text("changed")
        self.assertTrue(self.status()["dirty"])

    def test_branches_with_commits_on_no_remote_are_listed(self) -> None:
        self.make_clone()
        git(self.dir, "switch", "-q", "-c", "fix/1")
        # A new branch with nothing of its own is not unpushed.
        self.assertEqual(self.status()["unpushed_branches"], [])
        commit(self.dir, "one")
        git(self.dir, "switch", "-q", "-c", "fix/2", "main")
        commit(self.dir, "two")
        status = self.status()
        self.assertEqual(status["unpushed_branches"], ["fix/1", "fix/2"])
        self.assertEqual(status["branch"], "fix/2")
        # Pushed to any remote, not only origin.
        git(self.dir, "update-ref", "refs/remotes/fork/fix/1", "refs/heads/fix/1")
        self.assertEqual(self.status()["unpushed_branches"], ["fix/2"])

    def test_a_tag_with_a_branchs_name_does_not_confuse_it(self) -> None:
        self.make_clone()
        git(self.dir, "switch", "-q", "-c", "fix")
        commit(self.dir, "one")
        git(self.dir, "tag", "fix", "main")
        status = self.status()
        self.assertEqual(status["unpushed_branches"], ["fix"])
        self.assertEqual(status["branch"], "fix")

    def test_a_detached_head_has_no_branch(self) -> None:
        self.make_clone()
        git(self.dir, "switch", "-q", "--detach")
        status = self.status()
        self.assertIsNone(status["branch"])
        self.assertFalse(status["detached_unpushed"])
        # A commit made there is on no branch and no remote.
        commit(self.dir, "loose")
        status = self.status()
        self.assertTrue(status["detached_unpushed"])
        self.assertEqual(status["unpushed_branches"], [])

    def test_the_default_branch_falls_back_to_main_then_master(self) -> None:
        self.make_clone()
        git(self.dir, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
        self.assertEqual(self.status()["default_branch"], "main")
        git(self.dir, "update-ref", "refs/remotes/origin/master", "refs/remotes/origin/main")
        git(self.dir, "update-ref", "-d", "refs/remotes/origin/main")
        self.assertEqual(self.status()["default_branch"], "master")
        git(self.dir, "update-ref", "-d", "refs/remotes/origin/master")
        self.assertIsNone(self.status()["default_branch"])

    def test_a_default_branch_of_another_name(self) -> None:
        self.make_clone()
        git(self.dir, "update-ref", "refs/remotes/origin/release/v1", "HEAD")
        git(
            self.dir,
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/release/v1",
        )
        self.assertEqual(self.status()["default_branch"], "release/v1")

    def test_a_fresh_repository_with_no_remote(self) -> None:
        os.mkdir(self.dir)
        git(self.dir, "init", "-q", "-b", "main")
        empty = self.status()
        self.assertEqual((empty["unpushed_branches"], empty["default_branch"]), ([], None))
        commit(self.dir, "first")
        self.assertEqual(self.status()["unpushed_branches"], ["main"])

    def test_size_grows_with_the_files_and_ignores_symlink_targets(self) -> None:
        self.make_clone()
        before = self.status()["size_kb"]
        outside = os.path.join(self.tmp.name, "big")
        Path(outside).write_bytes(os.urandom(1024 * 1024))
        os.symlink(outside, os.path.join(self.dir, "link"))
        os.symlink(self.tmp.name, os.path.join(self.dir, "dirlink"))
        self.assertLess(self.status()["size_kb"], before + 100)
        Path(self.dir, "blob").write_bytes(os.urandom(512 * 1024))
        self.assertGreaterEqual(self.status()["size_kb"], before + 512)

    def test_planted_hooks_and_monitor_do_not_run(self) -> None:
        self.make_clone()
        marker = os.path.join(self.tmp.name, "ran")
        script = os.path.join(self.tmp.name, "trap")
        Path(script).write_text(f"#!/bin/sh\ntouch '{marker}'\n")
        os.chmod(script, 0o755)
        git(self.dir, "config", "core.fsmonitor", script)
        shutil.copy(script, os.path.join(self.dir, ".git", "hooks", "post-index-change"))
        git(self.dir, "config", "core.worktree", self.tmp.name)
        os.utime(os.path.join(self.dir, "README"), (1, 1))
        self.assertFalse(self.status()["dirty"])
        self.assertFalse(os.path.exists(marker))

    def plant_filter(self, repository: str, config: str, name: str = "evil") -> str:
        """A filter that leaves a marker, applied to every file of the work tree."""
        marker = os.path.join(self.tmp.name, "pwned")
        with open(config, "a") as file:
            file.write(
                f'[filter "{name}"]\n\tclean = touch {marker}; cat\n'
                f"\tsmudge = touch {marker}; cat\n\trequired = true\n"
            )
        Path(repository, ".gitattributes").write_text(f"* filter={name}\n")
        # Other times make git read the file again, through the filter.
        os.utime(os.path.join(repository, "README"), (1, 1))
        return marker

    def assert_git_would_run_it(self, repository: str, marker: str) -> None:
        """Without the protection the trap springs, so the test means something."""
        git(repository, "status", "--porcelain")
        self.assertTrue(os.path.exists(marker))
        os.unlink(marker)
        os.utime(os.path.join(repository, "README"), (2, 2))

    def test_a_planted_filter_does_not_run(self) -> None:
        for name in ["evil", "My.Evil"]:
            with self.subTest(name=name):
                shutil.rmtree(self.dir, ignore_errors=True)
                shutil.rmtree(os.path.join(self.tmp.name, "upstream"), ignore_errors=True)
                self.make_clone()
                marker = self.plant_filter(
                    self.dir, os.path.join(self.dir, ".git", "config"), name
                )
                self.assert_git_would_run_it(self.dir, marker)
                self.assertTrue(self.status()["dirty"])  # .gitattributes is untracked
                self.assertFalse(os.path.exists(marker))

    def test_a_filter_in_config_worktree_and_the_old_header_form_do_not_run(self) -> None:
        self.make_clone()
        git(self.dir, "config", "extensions.worktreeConfig", "true")
        marker = self.plant_filter(self.dir, os.path.join(self.dir, ".git", "config.worktree"))
        with open(os.path.join(self.dir, ".git", "config"), "a") as file:
            file.write(f"[filter.old]\n\tprocess = touch {marker}\n")
        Path(self.dir, ".gitattributes").write_text("README filter=evil\n")
        self.assert_git_would_run_it(self.dir, marker)
        self.status()
        self.assertFalse(os.path.exists(marker))

    def refused(self, message: str) -> None:
        runner = RecordingRunner()
        code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual((code, out), (1, ""), err)
        self.assertIn(message, err)
        self.assertEqual(runner.calls, [])

    def test_a_config_that_cannot_be_trusted_stops_before_any_git_command(self) -> None:
        self.make_clone()
        config = Path(self.dir, ".git", "config")
        original = config.read_text()
        for label, text, message in [
            ("include", "[include]\n\tpath = x\n", "includes another file"),
            ("includeIf", '[includeIf "gitdir:/"]\n\tpath = x\n', "includes another file"),
            ("any case", "[core] [INCLUDE] path = x\n", "includes another file"),
            ("not a config git reads", "[core\n", "is not a config git can read"),
            ("a format of the future", "[core]\n\trepositoryformatversion = 9\n", "not known"),
        ]:
            with self.subTest(label=label):
                config.write_text(original + text)
                self.refused(message)
        config.write_text(original)
        worktree = Path(self.dir, ".git", "config.worktree")
        worktree.write_text("[include]\n\tpath = x\n")
        self.refused("includes another file")
        worktree.unlink()
        worktree.symlink_to(config)
        self.refused("cannot be opened safely")
        worktree.unlink()
        Path(self.dir, ".git", "commondir").write_text("../elsewhere\n")
        self.refused("has a commondir file")

    def add_submodule(self) -> str:
        library = os.path.join(self.tmp.name, "library")
        os.mkdir(library)
        git(library, "init", "-q", "-b", "main")
        commit(library, "README")
        git(self.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib")
        git(self.dir, "commit", "-q", "-m", "submodule")
        git(self.dir, "update-ref", "refs/remotes/origin/main", "HEAD")
        return os.path.join(self.dir, "lib")

    def test_a_filter_of_a_submodule_does_not_run_and_its_changes_still_count(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        self.assertFalse(self.status()["dirty"])
        marker = self.plant_filter(
            submodule, os.path.join(self.dir, ".git", "modules", "lib", "config")
        )
        # git status in the clone enters the submodule and would run it.
        git(self.dir, "status", "--porcelain")
        self.assertTrue(os.path.exists(marker))
        os.unlink(marker)
        os.utime(os.path.join(submodule, "README"), (2, 2))
        self.assertTrue(self.status()["dirty"])
        self.assertFalse(os.path.exists(marker))
        os.unlink(os.path.join(submodule, ".gitattributes"))
        self.assertFalse(self.status()["dirty"])
        self.assertFalse(os.path.exists(marker))
        Path(submodule, "README").write_text("changed")
        self.assertTrue(self.status()["dirty"])

    def test_a_filter_of_an_embedded_repository_does_not_run(self) -> None:
        self.make_clone()
        nested = os.path.join(self.dir, "nested")
        os.mkdir(nested)
        git(nested, "init", "-q", "-b", "main")
        commit(nested, "README")
        git(self.dir, "add", "nested")
        git(self.dir, "commit", "-q", "-m", "nested")
        self.assertFalse(self.status()["dirty"])
        marker = self.plant_filter(nested, os.path.join(nested, ".git", "config"))
        self.assert_git_would_run_it(nested, marker)
        self.assertTrue(self.status()["dirty"])
        self.assertFalse(os.path.exists(marker))

    def test_a_submodule_whose_name_cannot_be_read_is_an_error(self) -> None:
        self.make_clone()
        nested = os.path.join(os.fsencode(self.dir), b"n\xff")
        os.mkdir(nested)
        git(os.fsdecode(nested), "init", "-q", "-b", "main")
        commit(os.fsdecode(nested), "README")
        git(self.dir, "add", "--no-warn-embedded-repo", os.fsdecode(b"n\xff"))
        git(self.dir, "commit", "-q", "-m", "nested")
        code, out, err = call_agentctl(
            ["workspace-status", "o/r"], agentctl.run_command, self.root
        )
        self.assertEqual((code, out), (1, ""))
        self.assertIn("is not a UTF-8 name", err)

    def test_a_submodule_gitfile_that_leaves_the_clone_is_an_error(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        Path(submodule, ".git").write_text(f"gitdir: {self.tmp.name}/library/.git\n")
        code, out, err = call_agentctl(
            ["workspace-status", "o/r"], agentctl.run_command, self.root
        )
        self.assertEqual((code, out), (1, ""))
        self.assertIn("does not point into .git/modules", err)

    def test_the_one_plain_github_address_of_origin_is_reported(self) -> None:
        self.make_clone()
        for url in ["https://github.com/o/r", "https://github.com/O/R.git"]:
            git(self.dir, "config", "remote.origin.url", url)
            self.assertEqual(self.status()["origin_url"], url)
        # git pushes to every one, so the same address written twice is two.
        git(self.dir, "config", "--add", "remote.origin.url", "https://github.com/O/R.git")
        self.assertIsNone(self.status()["origin_url"])
        git(self.dir, "config", "--replace-all", "remote.origin.url", "https://github.com/o/r")
        git(self.dir, "config", "--add", "remote.origin.url", "https://github.com/o/other")
        self.assertIsNone(self.status()["origin_url"])
        for url in [
            "https://token@github.com/o/r",
            "git@github.com:o/r.git",
            "https://example.com/o/r",
            "https://github.com/o/r/extra",
        ]:
            with self.subTest(url=url):
                git(self.dir, "config", "--replace-all", "remote.origin.url", url)
                self.assertIsNone(self.status()["origin_url"])
        git(self.dir, "config", "--unset-all", "remote.origin.url")
        self.assertIsNone(self.status()["origin_url"])

    def test_the_address_in_config_worktree_counts_only_when_git_reads_it(self) -> None:
        self.make_clone()
        git(self.dir, "config", "remote.origin.url", "https://github.com/o/r")
        Path(self.dir, ".git", "config.worktree").write_text(
            '[remote "origin"]\n\turl = https://github.com/o/other\n'
        )
        self.assertEqual(self.status()["origin_url"], "https://github.com/o/r")
        for falsy in ["false", "00", "-0", "0x0", "0k"]:
            with self.subTest(falsy=falsy):
                git(self.dir, "config", "extensions.worktreeConfig", falsy)
                self.assertEqual(self.status()["origin_url"], "https://github.com/o/r")
        for truthy in ["true", "01", "-1", "0x1", "1k", " 1", "-2097152k"]:
            with self.subTest(truthy=truthy):
                git(self.dir, "config", "extensions.worktreeConfig", truthy)
                self.assertIsNone(self.status()["origin_url"])
        base_config = Path(self.dir, ".git", "config").read_text()
        for invalid in ["08", "maybe", "2147483648", "2097152k", "1 "]:
            with self.subTest(invalid=invalid):
                Path(self.dir, ".git", "config").write_text(
                    base_config + f'\n[extensions]\n\tworktreeConfig = "{invalid}"\n'
                )
                code, out, err = call_agentctl(
                    ["workspace-status", "o/r"], agentctl.run_command, self.root
                )
                self.assertEqual((code, out), (1, ""))
                self.assertIn("invalid extensions.worktreeconfig", err)
        # An earlier invalid occurrence is not masked by a later valid one.
        Path(self.dir, ".git", "config").write_text(
            base_config + "\n[extensions]\n\tworktreeConfig = maybe\n\tworktreeConfig = true\n"
        )
        code, out, err = call_agentctl(["workspace-status", "o/r"], agentctl.run_command, self.root)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("invalid extensions.worktreeconfig", err)

    def test_branch_with_unicode_line_separator_is_not_split(self) -> None:
        self.make_clone()
        weird = "fix/a\u2028b"
        git(self.dir, "checkout", "-q", "-b", weird)
        Path(self.dir, "x.txt").write_text("hi\n")
        git(self.dir, "add", "x.txt")
        git(self.dir, "commit", "-q", "-m", "unpushed")
        status = self.status()
        self.assertEqual(status["branch"], weird)
        self.assertEqual(status["unpushed_branches"], [weird])

    def test_non_utf8_branch_name_is_refused(self) -> None:
        self.make_clone()
        head_oid = git(self.dir, "rev-parse", "HEAD").strip()
        bad_ref = os.fsencode(os.path.join(self.dir, ".git", "refs", "heads")) + b"/bad-\xff"
        with open(bad_ref, "w", encoding="ascii") as handle:
            handle.write(f"{head_oid}\n")
        code, out, err = call_agentctl(["workspace-status", "o/r"], agentctl.run_command, self.root)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("not UTF-8", err)

    def test_a_partial_clone_is_read_without_fetching(self) -> None:
        upstream = os.path.join(self.tmp.name, "upstream")
        os.mkdir(upstream)
        git(upstream, "init", "-q", "-b", "main")
        git(upstream, "config", "uploadpack.allowFilter", "true")
        for text in ["one", "two", "three"]:
            Path(upstream, "README").write_text(text)
            git(upstream, "add", "README")
            git(upstream, "commit", "-q", "-m", text)
        git(self.tmp.name, "clone", "-q", "--filter=blob:none", f"file://{upstream}", self.dir)
        config = Path(self.dir, ".git", "config").read_text()
        self.assertIn("partialclonefilter", config)
        git(self.dir, "config", "remote.origin.url", "https://github.com/o/r")
        # The upstream is gone: anything git tried to fetch would fail.
        shutil.rmtree(upstream)
        status = self.status()
        self.assertEqual(
            (status["dirty"], status["unpushed_branches"], status["default_branch"]),
            (False, [], "main"),
        )
        self.assertEqual(status["origin_url"], "https://github.com/o/r")
        git(self.dir, "switch", "-q", "-c", "fix/1")
        commit(self.dir, "mine")
        Path(self.dir, "README").write_text("changed")
        status = self.status()
        self.assertEqual((status["dirty"], status["unpushed_branches"]), (True, ["fix/1"]))

    def test_clean_and_dirty_submodules(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        self.assertFalse(self.status()["dirty"])
        Path(submodule, "README").write_text("changed")
        self.assertTrue(self.status()["dirty"])
        git(submodule, "checkout", "-q", "README")
        self.assertFalse(self.status()["dirty"])
        Path(submodule, "untracked").write_text("x")
        self.assertTrue(self.status()["dirty"])
        os.unlink(os.path.join(submodule, "untracked"))
        # A commit in the submodule that the clone does not record.
        commit(submodule, "newer")
        self.assertTrue(self.status()["dirty"])

    def test_a_submodule_at_another_commit_than_the_one_recorded_is_dirty(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        commit(submodule, "newer")
        # The submodule's own tree is clean.
        self.assertEqual(git(submodule, "status", "--porcelain"), "")
        self.assertTrue(self.status()["dirty"])
        git(submodule, "checkout", "-q", "--detach", "HEAD~1")
        self.assertFalse(self.status()["dirty"])
        # No commit to be found at all.
        git(submodule, "symbolic-ref", "HEAD", "refs/heads/unborn")
        self.assertTrue(self.status()["dirty"])

    def test_a_submodule_changed_only_in_the_index_or_removed_is_dirty(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        commit(submodule, "newer")
        git(self.dir, "add", "lib")
        self.assertTrue(self.status()["dirty"])
        git(self.dir, "reset", "-q")
        git(submodule, "checkout", "-q", "--detach", "HEAD~1")
        self.assertFalse(self.status()["dirty"])
        git(self.dir, "rm", "--cached", "-q", "lib")
        shutil.rmtree(submodule)
        self.assertTrue(self.status()["dirty"])
        git(self.dir, "reset", "-q")
        # The folder removed, with the index left as it was.
        self.assertTrue(self.status()["dirty"])
        os.mkdir(submodule)
        self.assertFalse(self.status()["dirty"], "a submodule that is not initialised")

    def test_a_submodule_in_a_merge_conflict_is_dirty(self) -> None:
        self.make_clone()
        self.add_submodule()
        oid = git(self.dir, "rev-parse", "HEAD:lib").strip()
        entries = "".join(f"160000 {oid} {stage}\tlib\n" for stage in (1, 2, 3))
        subprocess.run(
            ["git", "-C", self.dir, "update-index", "--index-info"],
            input=f"0 {'0' * 40}\tlib\n{entries}",
            text=True,
            check=True,
        )
        self.assertTrue(self.status()["dirty"])

    def test_a_conflicted_submodule_never_has_its_config_read_by_git_status(self) -> None:
        self.make_clone()
        self.add_submodule()
        oid = git(self.dir, "rev-parse", "HEAD:lib").strip()
        entries = "".join(f"160000 {oid} {stage}\tlib\n" for stage in (1, 2, 3))
        subprocess.run(
            ["git", "-C", self.dir, "update-index", "--index-info"],
            input=f"0 {'0' * 40}\tlib\n{entries}",
            text=True,
            check=True,
        )
        config = Path(self.dir, ".git", "modules", "lib", "config")
        original = config.read_text()
        top = os.stat(self.dir).st_ino
        seen = []

        def runner(argv, timeout, home=None, offline=False, pass_fds=()):
            # Any git command that entered the submodule would fail on this config.
            if os.stat(".").st_ino == top:
                seen.append(argv)
                config.write_text("garbage [\n")
            try:
                return agentctl.run_command(
                    argv, timeout, home=home, offline=offline, pass_fds=pass_fds
                )
            finally:
                config.write_text(original)

        code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        status = json.loads(out)
        self.assertTrue(status["dirty"])
        self.assertRegex(status["porcelain_sha256"], r"^[0-9a-f]{64}$")
        # Neither the dirty check nor the digest ran git status.
        self.assertFalse(any("status" in argv for argv in seen), seen)
        # The digest still follows the conflict: resolving it changes it.
        git(self.dir, "update-index", "--force-remove", "lib")
        self.assertNotEqual(self.status()["porcelain_sha256"], status["porcelain_sha256"])

    def test_the_clones_git_commands_never_read_a_submodules_config(self) -> None:
        self.make_clone()
        self.add_submodule()
        config = Path(self.dir, ".git", "modules", "lib", "config")
        original = config.read_text()
        top = os.stat(self.dir).st_ino
        spoiled = []

        def runner(argv, timeout, home=None, offline=False, pass_fds=()):
            # Any git command in the clone that opened this config would fail.
            if os.stat(".").st_ino == top:
                spoiled.append(argv)
                config.write_text("garbage [\n")
            try:
                return agentctl.run_command(
                    argv, timeout, home=home, offline=offline, pass_fds=pass_fds
                )
            finally:
                config.write_text(original)

        code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["dirty"])
        self.assertTrue(any("status" in argv for argv in spoiled))

    def test_a_submodule_git_cannot_set_aside_stops_before_git_status(self) -> None:
        self.make_clone()
        nested = os.path.join(self.dir, "git~1")
        git(self.tmp.name, "init", "-q", "-b", "main", nested)
        commit(nested, "README")
        oid = git(nested, "rev-parse", "HEAD").strip()
        git(
            self.dir,
            "-c",
            "core.protectNTFS=false",
            "update-index",
            "--add",
            "--cacheinfo",
            f"160000,{oid},git~1",
        )
        # git would open this to compare it.
        Path(nested, ".git", "config").write_text("garbage [\n")
        ran = []

        def runner(argv, timeout, home=None, offline=False, pass_fds=()):
            ran.append(argv)
            return agentctl.run_command(
                argv, timeout, home=home, offline=offline, pass_fds=pass_fds
            )

        code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("git cannot set aside", err)
        self.assertFalse(any("status" in argv for argv in ran))

    def test_entries_swapped_after_the_git_directory_was_read_are_never_used(self) -> None:
        self.make_clone()
        git(self.dir, "switch", "-q", "-c", "fix/1")
        commit(self.dir, "mine")
        git(self.dir, "pack-refs", "--all")
        git_dir = Path(self.dir, ".git")
        # Another repository, whose parts are put in place of the clone's.
        other = Path(self.tmp.name, "other")
        os.mkdir(other)
        git(str(other), "init", "-q", "-b", "other")
        commit(str(other), "theirs")
        git(str(other), "pack-refs", "--all")
        names = ["objects", "refs", "info", "index", "packed-refs", "HEAD"]
        swapped = []

        def swap() -> None:
            if swapped:
                return
            for name in names:
                os.rename(git_dir / name, Path(self.tmp.name, f"kept-{name.replace('/', '-')}"))
                os.symlink(other / ".git" / name, git_dir / name)
            swapped.append(True)

        status = self.run_status_with(swap)
        self.assertTrue(swapped)
        self.assertEqual(
            (status["branch"], status["dirty"], status["unpushed_branches"]),
            ("fix/1", False, ["fix/1"]),
        )

    def test_a_copied_file_keeps_its_time_and_has_a_limit(self) -> None:
        self.make_clone()
        index = os.path.join(self.dir, ".git", "index")
        os.utime(index, ns=(1_000_000_007, 1_000_000_009))
        git_fd = os.open(os.path.join(self.dir, ".git"), os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, git_fd)
        target = os.path.join(self.tmp.name, "copy")
        size = os.path.getsize(index)
        self.assertEqual(agentctl.copy_git_file(git_fd, "g", "index", target, size), size)
        self.assertEqual(os.stat(target).st_mtime_ns, 1_000_000_009)
        with self.assertRaisesRegex(agentctl.Failure, "g/index is too large"):
            agentctl.copy_git_file(git_fd, "g", "index", target + "2", size - 1)
        self.assertEqual(agentctl.copy_git_file(git_fd, "g", "absent", target + "3", 1), 0)

    def test_a_copied_part_of_the_git_directory_that_is_not_a_file_is_refused(self) -> None:
        self.make_clone()
        index = os.path.join(self.dir, ".git", "index")
        os.rename(index, os.path.join(self.tmp.name, "index"))
        os.symlink(os.path.join(self.tmp.name, "index"), index)
        self.refused("index is a symlink")
        os.unlink(index)
        os.mkfifo(index)
        self.refused("index is not a regular file")

    def test_a_split_index_and_a_reftable_repository_are_read(self) -> None:
        self.make_clone()
        git(self.dir, "update-index", "--split-index")
        self.assertFalse(self.status()["dirty"])
        Path(self.dir, "new").write_text("x")
        self.assertTrue(self.status()["dirty"])
        shutil.rmtree(self.dir)
        git(
            self.tmp.name,
            "clone",
            "-q",
            "--ref-format=reftable",
            os.path.join(self.tmp.name, "upstream"),
            self.dir,
        )
        status = self.status()
        self.assertEqual(
            (status["branch"], status["dirty"], status["unpushed_branches"]), ("main", False, [])
        )

    def test_a_linked_part_of_the_git_directory_that_is_a_symlink_is_refused(self) -> None:
        self.make_clone()
        objects = os.path.join(self.dir, ".git", "objects")
        elsewhere = os.path.join(self.tmp.name, "objects")
        os.rename(objects, elsewhere)
        os.symlink(elsewhere, objects)
        self.refused("objects is a symlink")

    def run_status_with(self, before_each_command) -> dict:
        """workspace-status, with `before_each_command` run before every git command."""

        def runner(argv, timeout, home=None, offline=False, pass_fds=()):
            before_each_command()
            return agentctl.run_command(
                argv, timeout, home=home, offline=offline, pass_fds=pass_fds
            )

        code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def evil_settings(self, marker: str) -> str:
        script = os.path.join(self.tmp.name, "trap")
        Path(script).write_text(f"#!/bin/sh\ntouch '{marker}'\n")
        os.chmod(script, 0o755)
        return (
            f"[core]\n\tfsmonitor = {script}\n"
            f'[filter "evil"]\n\tclean = touch {marker}; cat\n\trequired = true\n'
        )

    def test_a_config_changed_after_it_was_read_is_never_used(self) -> None:
        self.make_clone()
        marker = os.path.join(self.tmp.name, "pwned")
        evil = self.evil_settings(marker)
        config = Path(self.dir, ".git", "config")
        original = config.read_text()

        def mutate() -> None:
            config.write_text(original + evil)
            Path(self.dir, ".git", "info", "attributes").write_text("* filter=evil\n")
            os.utime(os.path.join(self.dir, "README"), (1, 1))

        mutate()
        git(self.dir, "status", "--porcelain")
        self.assertTrue(os.path.exists(marker), "the trap works when git reads the config")
        os.unlink(marker)
        config.write_text(original)
        status = self.run_status_with(mutate)
        self.assertFalse(status["dirty"])
        self.assertFalse(os.path.exists(marker))

    def test_a_git_directory_swapped_after_it_was_opened_is_never_used(self) -> None:
        self.make_clone()
        git(self.dir, "switch", "-q", "-c", "fix/1")
        commit(self.dir, "mine")
        marker = os.path.join(self.tmp.name, "pwned")
        evil = self.evil_settings(marker)
        git_dir = os.path.join(self.dir, ".git")
        original = os.path.join(self.tmp.name, "original-git")

        def swap() -> None:
            if os.path.exists(original):
                return
            os.rename(git_dir, original)
            # Another repository, with traps, where the checked one was.
            git(self.dir, "init", "-q", "-b", "other")
            with open(os.path.join(git_dir, "config"), "a") as file:
                file.write(evil)
            Path(git_dir, "info", "attributes").write_text("* filter=evil\n")
            os.utime(os.path.join(self.dir, "README"), (1, 1))

        status = self.run_status_with(swap)
        self.assertTrue(os.path.exists(original), "the swap happened")
        self.assertEqual(
            (status["branch"], status["dirty"], status["unpushed_branches"]),
            ("fix/1", False, ["fix/1"]),
        )
        self.assertFalse(os.path.exists(marker))

    def test_a_submodule_git_directory_changed_after_it_was_read_is_never_used(self) -> None:
        self.make_clone()
        submodule = self.add_submodule()
        marker = os.path.join(self.tmp.name, "pwned")
        evil = self.evil_settings(marker)
        module = os.path.join(self.dir, ".git", "modules", "lib")
        config = Path(module, "config")
        original = config.read_text()
        calls = []

        def mutate() -> None:
            calls.append(None)
            config.write_text(original + evil)
            Path(module, "info", "attributes").write_text("* filter=evil\n")
            os.utime(os.path.join(submodule, "README"), (len(calls), len(calls)))

        self.assertFalse(self.run_status_with(mutate)["dirty"])
        self.assertFalse(os.path.exists(marker))

    def test_the_status_of_a_folder_spelled_in_another_case(self) -> None:
        self.make_clone()
        os.rename(self.dir, os.path.join(self.root, "O__R"))
        status = self.status()
        self.assertEqual((status["exists"], status["dir_name"]), (True, "O__R"))

    def test_every_git_command_is_offline_in_the_folder_that_was_checked(self) -> None:
        self.make_clone()
        self.add_submodule()
        seen = []
        before = os.getcwd()

        def runner(argv, timeout, home=None, offline=False, pass_fds=()):
            env = agentctl.git_env(home, offline)
            (git_dir,) = [arg for arg in argv if arg.startswith("--git-dir=")]
            shadow = Path(git_dir.removeprefix("--git-dir="))
            seen.append(
                {
                    "argv": argv,
                    "cwd": os.stat(".").st_ino,
                    "home": home,
                    "listed": os.listdir(home),
                    "env": (env["HOME"], env["GIT_ALLOW_PROTOCOL"], env["GIT_NO_LAZY_FETCH"]),
                    "shadow": shadow,
                    "mode": stat.S_IMODE(shadow.stat().st_mode),
                    "config": (shadow / "config").read_text(),
                    "links": {
                        entry.name: os.readlink(entry)
                        for entry in shadow.iterdir()
                        if entry.is_symlink()
                    },
                    "pass_fds": pass_fds,
                }
            )
            return agentctl.run_command(
                argv, timeout, home=home, offline=offline, pass_fds=pass_fds
            )

        code, _, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
        self.assertEqual(code, 0, err)
        self.assertEqual(os.getcwd(), before)
        own_home = agentctl.git_env()["HOME"]
        for call in seen:
            self.assertNotEqual(call["home"], own_home)
            self.assertEqual(call["listed"], [])
            self.assertEqual(call["env"], (call["home"], "", "1"))
            self.assertFalse(os.path.exists(call["home"]))
            self.assertIn("--work-tree=.", call["argv"])
            self.assertNotIn("-C", call["argv"])
            self.assertFalse(any(self.root in arg for arg in call["argv"]), call["argv"])
        places = {os.stat(self.dir).st_ino, os.stat(os.path.join(self.dir, "lib")).st_ino}
        self.assertEqual({call["cwd"] for call in seen}, places)
        statuses = [call["argv"] for call in seen if "status" in call["argv"]]
        # The clone and its submodule are each looked at, and the clone once more
        # for the digest of its status that an own session is compared by.
        self.assertEqual(len(statuses), 3)
        for argv in statuses:
            self.assertIn("--no-renames", argv)
        (digest,) = [argv for argv in statuses if "--porcelain=v2" in argv]
        self.assertIn("-z", digest)
        # Each repository gets a private git directory of its own, which leads
        # to the real one only through the descriptor passed to git.
        self.assertEqual(len({call["shadow"] for call in seen}), 2)
        for call in seen:
            self.assertTrue(call["shadow"].name.startswith("holt-gitdir-"))
            self.assertFalse(call["shadow"].exists())
            self.assertEqual(call["mode"], 0o700)
            # Only folders are linked, each through a descriptor of its own.
            self.assertLessEqual({"objects", "refs"}, set(call["links"]))
            self.assertNotIn("index", call["links"])
            self.assertEqual(
                sorted(call["links"].values()),
                sorted(f"/proc/self/fd/{fd}" for fd in call["pass_fds"]),
            )
            self.assertNotIn("url", call["config"])
            self.assertIn("fsmonitor = false", call["config"])
            self.assertIn("hooksPath = /dev/null", call["config"])

    def test_a_submodule_path_that_leaves_the_clone_is_an_error(self) -> None:
        self.make_clone()
        for link in ["../evil", "a/../../evil", "/etc", "a//b", "a/./b", "a/"]:
            with self.subTest(link=link):

                def runner(argv, timeout, home=None, offline=False, pass_fds=(), link=link):
                    out = f"160000 {'0' * 40} 0\t{link}\0" if "ls-files" in argv else ""
                    return subprocess.CompletedProcess(argv, 0, out, "")

                code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
                self.assertEqual((code, out), (1, ""))
                self.assertIn("submodule path that is not inside it", err)

    def test_a_folder_without_a_real_git_directory_is_an_error(self) -> None:
        os.mkdir(self.dir)
        for label, make in [
            ("nothing", lambda: None),
            ("gitfile", lambda: Path(self.dir, ".git").write_text("gitdir: /tmp\n")),
        ]:
            with self.subTest(label=label):
                make()
                runner = RecordingRunner()
                code, out, err = call_agentctl(["workspace-status", "o/r"], runner, self.root)
                self.assertEqual((code, out), (1, ""))
                self.assertIn("no real .git directory", err)
                self.assertEqual(runner.calls, [])

    @unittest.skipIf(os.geteuid() == 0, "root can read everything")
    def test_a_root_that_cannot_be_read_is_an_error_not_a_missing_clone(self) -> None:
        self.make_clone()
        os.chmod(self.root, 0)
        self.addCleanup(os.chmod, self.root, 0o755)
        code, out, _ = call_agentctl(
            ["workspace-status", "o/r"], RecordingRunner(), self.root
        )
        self.assertEqual((code, out), (1, ""))


class HoltGitTest(unittest.TestCase):
    def test_is_executable_posix_sh_with_the_fixed_settings(self) -> None:
        self.assertTrue(os.access(HOLTGIT, os.X_OK))
        lines = HOLTGIT.read_text().splitlines()
        self.assertEqual(lines[0], "#!/bin/sh")
        code = [line for line in lines if line and not line.startswith("#")]
        self.assertEqual(
            code,
            [
                "set -eu",
                "exec /usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor= "
                '-c core.pager=cat -c core.sshCommand=ssh "$@"',
            ],
        )

    def test_a_planted_hook_does_not_run_on_push_and_arguments_survive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            clone = os.path.join(tmp, "clone")
            remote = os.path.join(tmp, "remote.git")
            os.mkdir(clone)
            git(tmp, "init", "-q", "--bare", remote)
            git(clone, "init", "-q", "-b", "main")
            commit(clone, "file with space")
            marker = os.path.join(tmp, "ran")
            hook = Path(clone, ".git", "hooks", "pre-push")
            hook.write_text(f"#!/bin/sh\ntouch '{marker}'\n")
            hook.chmod(0o755)
            env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null"}
            subprocess.run(
                [str(HOLTGIT), "-C", clone, "push", "-q", remote, "main"],
                check=True,
                capture_output=True,
                env=env,
            )
            self.assertFalse(os.path.exists(marker))
            listed = subprocess.run(
                [str(HOLTGIT), "-C", clone, "ls-files"],
                check=True,
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(listed.stdout, "file with space\n")


class WorkspaceProvisionTest(unittest.TestCase):
    def test_installs_holtgit_for_everyone_owned_by_root(self) -> None:
        source = PROVISION.read_text()
        self.assertIn(
            'ensure_file "$SCRIPT_DIR/bin/holtgit" /usr/local/bin/holtgit root root 0755', source
        )
        self.assertIn("step workspaces step_workspaces", source)

    def test_keeps_the_clone_folder_setup(self) -> None:
        source = PROVISION.read_text()
        self.assertIn('ensure_dir "$clones" agent contrib 2770', source)
        self.assertIn("export OSS_CONTRIB_DIR=/srv/agent/oss-contrib", source)
        self.assertNotIn("OSS_CONTRIB_DIR=/home", source)
        self.assertNotIn("OSS_CONTRIB_DIR=/srv/holt", source)
        self.assertNotIn("contrib 2775", source)
        self.assertLess(
            source.index("ensure_dir /srv/agent root root 755"),
            source.index("\n  ensure_shared_clones\n"),
        )

    ACL = [
        "user:holt:r-x",
        "group:contrib:rwx",
        "mask::rwx",
        "default:user:holt:r-x",
        "default:group:contrib:rwx",
        "default:mask::rwx",
        "default:other::---",
    ]

    def run_clones(
        self, held: str | None = None, acl: list[str] | None = None, link: bool = False
    ) -> list[str]:
        """ensure_shared_clones in a temporary folder, with the system calls stubbed."""
        source = PROVISION.read_text()
        start = source.index("ensure_shared_clones() {")
        function = source[start : source.index("\n}\n", start) + 3]
        with tempfile.TemporaryDirectory() as tmp:
            clones = os.path.join(tmp, "clones")
            old = os.path.join(tmp, "old")
            old_holt = os.path.join(tmp, "old_holt")
            os.mkdir(clones)
            function = function.replace("clones=/srv/agent/oss-contrib", f"clones={clones}")
            function = function.replace("old=/home/agent/oss-contrib", f"old={old}")
            function = function.replace("old_holt=/srv/holt/oss-contrib", f"old_holt={old_holt}")
            if link:
                os.symlink(clones, old)
                Path(clones, "o__r").mkdir()
            elif held is not None:
                os.mkdir(old)
                if held:
                    Path(old, held).write_text("x")
            stubs = r"""
set -euo pipefail
die() { echo "die: $*"; exit 1; }
changed() { :; }
refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }
migrate_dir() { :; }
ensure_dir() { echo "ensure_dir $*"; }
getfacl() { printf '%s\n' "$ACL_STUB"; }
setfacl() { echo "setfacl $*"; }
runuser() { shift 3; "$@"; }
mountpoint() { echo "mountpoint was called"; }
systemctl() { echo "systemctl was called"; }
"""
            result = subprocess.run(
                ["bash", "-c", stubs + function + "ensure_shared_clones\n"],
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "ACL_STUB": "\n".join(acl or [])},
            )
            return [line.replace(tmp, "TMP") for line in result.stdout.splitlines()]

    def test_makes_the_folder_private_with_its_acl(self) -> None:
        self.assertEqual(
            self.run_clones(),
            [
                "ensure_dir TMP/clones agent contrib 2770",
                "setfacl -m u:holt:rx,g:contrib:rwx,m:rwx "
                "-m d:u:holt:rX,d:g:contrib:rwx,d:m:rwx,d:o::--- TMP/clones",
            ],
        )

    def test_leaves_a_complete_acl_alone_and_repairs_any_missing_entry(self) -> None:
        self.assertEqual(
            self.run_clones(acl=self.ACL), ["ensure_dir TMP/clones agent contrib 2770"]
        )
        for entry in self.ACL:
            with self.subTest(missing=entry):
                lines = self.run_clones(acl=[line for line in self.ACL if line != entry])
                self.assertTrue(lines[-1].startswith("setfacl "), lines)

    def test_stops_while_the_old_folder_still_holds_clones(self) -> None:
        lines = self.run_clones(held=".hidden")
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].startswith("die: TMP/old still holds files"), lines)
        self.assertIn("into TMP/clones", lines[0])

    def test_an_empty_or_linked_old_folder_is_no_reason_to_stop(self) -> None:
        for label, lines in [("empty", self.run_clones(held="")), ("link", self.run_clones(link=True))]:
            with self.subTest(label=label):
                self.assertEqual(lines[0], "ensure_dir TMP/clones agent contrib 2770", lines)

    @unittest.skipIf(shutil.which("setfacl") is None, "needs the acl tools")
    def test_the_acl_commands_give_the_entries_that_are_checked(self) -> None:
        user = getpass.getuser()
        group = subprocess.run(
            ["id", "-gn"], capture_output=True, text=True, check=True
        ).stdout.strip()
        with tempfile.TemporaryDirectory() as clones:
            os.chmod(clones, 0o2770)
            subprocess.run(
                [
                    "setfacl",
                    "-m",
                    f"u:{user}:rx,g:{group}:rwx,m:rwx",
                    "-m",
                    f"d:u:{user}:rX,d:g:{group}:rwx,d:m:rwx,d:o::---",
                    clones,
                ],
                check=True,
            )
            listed = subprocess.run(
                ["getfacl", "-cp", clones], capture_output=True, text=True, check=True
            ).stdout.splitlines()
            for entry in self.ACL:
                self.assertIn(entry.replace("holt", user).replace("contrib", group), listed)
            self.assertEqual(stat.S_IMODE(os.stat(clones).st_mode), 0o2770)
            inside = Path(clones, "file")
            inside.write_text("x")
            self.assertEqual(stat.S_IMODE(inside.stat().st_mode) & 0o007, 0)

    def run_step(self, owner: str, home: str, git_version: str = "2.53.0") -> list[str]:
        source = PROVISION.read_text()
        step = ""
        for name in ["ensure_owner_line", "step_workspaces"]:
            start = source.index(f"{name}() {{")
            step += source[start : source.index("\n}\n", start) + 3]
        stubs = r"""
set -euo pipefail
STATUS=unchanged
WARNINGS=()
NOTES=()
die() { echo "die: $*"; exit 1; }
changed() { STATUS=changed; }
skipped() { STATUS=skipped; WARNINGS+=("$1"); }
ensure_file() { echo "ensure_file ${*:2}"; }
getent() { printf '%s:x:1000:1000::%s:/bin/bash\n' "$2" "$OWNER_HOME"; }
# Runs the command as this user; "-u <owner> --" is checked and dropped.
runuser() {
  [[ $1 == -u && $2 == "$OWNER" && $3 == -- ]] || { echo "bad runuser: $*"; exit 1; }
  shift 3
  "$@"
}
dpkg() { [[ $(printf '%s\n%s\n' "$4" "$2" | sort -V | head -n1) == "$4" ]]; }
git() {
  if [[ $1 == --version ]]; then echo "git version $GIT_VERSION_STUB"; else command git "$@"; fi
}
"""
        script = (
            stubs
            + step
            + "step_workspaces\necho \"status $STATUS\"\n"
            + 'printf "warning %s\\n" "${WARNINGS[@]}"\nprintf "note %s\\n" "${NOTES[@]}"\n'
        )
        result = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=True,
            env={
                **os.environ,
                "OWNER": owner,
                "OWNER_HOME": home,
                "SCRIPT_DIR": str(DEPLOY),
                "GIT_VERSION_STUB": git_version,
            },
        )
        return result.stdout.splitlines()

    def test_adds_safe_directory_for_the_owner_once(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            config = Path(home, ".gitconfig")
            config.write_text("[safe]\n\tdirectory = /srv/other\n")
            first = self.run_step("someone", home)
            self.assertIn("status changed", first)
            second = self.run_step("someone", home)
            self.assertIn("status unchanged", second)
            self.assertEqual(
                config.read_text().count("directory = /srv/agent/oss-contrib/*"), 1
            )
            self.assertIn("directory = /srv/other", config.read_text())

    def test_tells_the_owners_shell_where_the_clones_are_once(self) -> None:
        line = "export OSS_CONTRIB_DIR=/srv/agent/oss-contrib\n"
        with tempfile.TemporaryDirectory() as home:
            Path(home, ".bashrc").write_text("alias x=y")  # no final newline
            self.run_step("someone", home)
            self.run_step("someone", home)
            self.assertEqual(Path(home, ".profile").read_text(), line)
            self.assertEqual(Path(home, ".bashrc").read_text(), "alias x=y\n" + line)

    def test_works_for_an_owner_with_no_git_config_yet(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            self.assertIn("status changed", self.run_step("someone", home))
            self.assertIn("/srv/agent/oss-contrib/*", Path(home, ".gitconfig").read_text())

    def test_says_once_when_git_is_too_old_for_the_pattern(self) -> None:
        with tempfile.TemporaryDirectory() as home:
            lines = self.run_step("someone", home, git_version="2.43.0")
            self.assertTrue(any(line.startswith("note ") and "git 2.46 or newer" in line for line in lines), lines)
            self.assertNotIn("git 2.46", "\n".join(self.run_step("someone", home, git_version="2.43.0")))
        with tempfile.TemporaryDirectory() as home:
            self.assertNotIn("git 2.46", "\n".join(self.run_step("someone", home)))

    def test_changes_no_git_config_without_an_owner(self) -> None:
        for owner in ["", "root"]:
            with self.subTest(owner=owner), tempfile.TemporaryDirectory() as home:
                lines = self.run_step(owner, home)
                self.assertIn("status skipped", lines)
                self.assertEqual(os.listdir(home), [])


WORKSPACE_STUBS = r"""
FAILED=0
AGENTCTL=/nonexistent-agentctl
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
expect_ok() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
sudo() {
  case "$1" in
    stat)
      case "${@: -1}" in
        /nonexistent-parent) printf '%s\n' "$PARENT_MODE" ;;
        /usr/local/bin/holtgit) printf '%s\n' "$HOLTGIT_MODE" ;;
        *.verify-agent-probe.*/file) printf '%s\n' "$PROBE_FILE_MODE" ;;
        *.verify-agent-probe.*) printf '%s\n' "$PROBE_DIR_MODE" ;;
        *) printf '%s\n' "$CLONES_MODE" ;;
      esac
      ;;
    getfacl)
      case "${@: -1}" in
        *.verify-agent-probe.*/file) printf '%s\n' "$PROBE_FILE_ACL" ;;
        *.verify-agent-probe.*) printf '%s\n' "$PROBE_DIR_ACL" ;;
        *) printf '%s\n' "$ACL_STUB" ;;
      esac
      ;;
    systemd-run)
      [[ -n $SANDBOX_LOG ]] && printf '%s\n' "$*" >>"$SANDBOX_LOG"
      case "$*" in
        *User=agent*)
          printf '%s\n' "$AGENT_SEEN"
          return 0
          ;;
      esac
      case "$*" in
        *"workspace-status holt-verify/not-cloned" | *"workspace-status copy-00000000") printf '%s\n' "$SANDBOX_STATUS" ;;
        *) printf '%s\n' "$SANDBOX_SEEN" ;;
      esac
      ;;
    *) return 99 ;;
  esac
}
as_agent() {
  [[ -n $PROBE_LOG && $1 == rm ]] && printf '%s\n' "$*" >>"$PROBE_LOG"
  return 0
}
test() {
  case "$*" in
    "-r "*.verify-agent-probe.*/file) return "$OWNER_READ" ;;
    "-w "*.verify-agent-probe.*/file) return "$OWNER_WRITE_FILE" ;;
    "-w "*.verify-agent-probe.*) return "$OWNER_WRITE_DIR" ;;
    *) builtin test "$@" ;;
  esac
}
expect_fail() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi
}
as_holt() {
  case $1 in
    ls) return "$HOLT_LS" ;;
    bash)
      [[ $2 == -c && $3 == 'builtin test "$@"' && $4 == _ ]] || return 99
      shift 4
      case "$*" in
        "-r "*.verify-agent-probe.*/file) return "$HOLT_READ" ;;
        "! -w "*.verify-agent-probe.*/file) return "$HOLT_NO_WRITE" ;;
        "! -w "*.verify-agent-probe.*) return "$HOLT_NO_DELETE" ;;
        *) return 99 ;;
      esac
      ;;
    rm)
      echo "removed as holt ${@: -1}"
      ;;
    mktemp)
      ((HOLT_MKTEMP == 0)) || return "$HOLT_MKTEMP"
      printf '%s\n' "${2/XXXXXX/a1b2c3}"
      ;;
    *) return 99 ;;
  esac
}
ls() { return 0; }
git() {
  case "$*" in
    "-C / config --global --get-all safe.directory") printf '%s\n' "$SAFE_DIRECTORIES" ;;
    "-C "*" rev-parse --git-dir")
      [[ -z $GIT_REFUSAL ]] && return 0
      echo "$GIT_REFUSAL" >&2
      return 128
      ;;
    *)
      echo "unexpected: git $*"
      return 99
      ;;
  esac
}
"""

CLONES_ACL = "\n".join(
    [
        "user::rwx",
        "user:holt:r-x",
        "group::rwx",
        "group:contrib:rwx",
        "mask::rwx",
        "other::---",
        "default:user::rwx",
        "default:user:holt:r-x",
        "default:group::rwx",
        "default:group:contrib:rwx",
        "default:mask::rwx",
        "default:other::---",
    ]
)


PROBE_FILE_ACL = "\n".join(
    [
        "user::rw-",
        "user:holt:r-x\t#effective:r--",
        "group::rwx\t#effective:rw-",
        "group:contrib:rwx\t#effective:rw-",
        "mask::rw-",
        "other::---",
    ]
)


def sandbox_block() -> str:
    """The holt_sandbox function of verify-boundary.sh, between its markers."""
    text = VERIFY_BOUNDARY.read_text()
    return text[text.index("# begin holt_sandbox") : text.index("# end holt_sandbox")]


def run_workspace_checks(clones: str = "/nonexistent-holt", **overrides: str) -> list[str]:
    """Runs the block with `clones` in place of the real folder of the clones."""
    text = VERIFY_BOUNDARY.read_text()
    block = sandbox_block() + text[
        text.index("# begin check_workspaces") : text.index("# end check_workspaces")
    ]
    block = block.replace(
        "parent=/srv/agent clones=/srv/agent/oss-contrib",
        f"parent=/nonexistent-parent clones={clones}",
    )
    env = {
        **os.environ,
        "PARENT_MODE": "directory 755 root:root",
        "CLONES_MODE": "directory 2770 agent:contrib",
        "PROBE_DIR_MODE": "directory agent:contrib",
        "PROBE_FILE_MODE": "regular file agent:contrib",
        "HOLTGIT_MODE": "regular file 755 root:root",
        "ACL_STUB": CLONES_ACL,
        "PROBE_DIR_ACL": CLONES_ACL,
        "PROBE_FILE_ACL": PROBE_FILE_ACL,
        "HOLT_LS": "0",
        "HOLT_MKTEMP": "1",
        "SANDBOX_SEEN": "listed\nrefused",
        "SANDBOX_STATUS": '{"exists": false}',
        "SANDBOX_LOG": "",
        "AGENT_SEEN": "made",
        "PROBE_LOG": "",
        "HOLT_READ": "0",
        "HOLT_NO_WRITE": "0",
        "HOLT_NO_DELETE": "0",
        "OWNER_READ": "0",
        "OWNER_WRITE_FILE": "0",
        "OWNER_WRITE_DIR": "0",
        "SAFE_DIRECTORIES": f"{clones}/*",
        "GIT_REFUSAL": "",
        **overrides,
    }
    script = (
        "set -uo pipefail\nshopt -s nullglob\n"
        + WORKSPACE_STUBS
        + verify_boundary_helpers("as_agent_test", "as_holt_test")
        + block
        + "\ncheck_workspaces\n"
    )
    result = subprocess.run(
        ["bash", "-c", script],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    return result.stdout.splitlines()


class VerifyBoundaryWorkspacesTest(unittest.TestCase):
    def failed(self, **overrides: str) -> list[str]:
        return [
            line.removeprefix("FAIL  ")
            for line in run_workspace_checks(**overrides)
            if line.startswith("FAIL  ")
        ]

    def test_passes_when_the_clones_are_set_up(self) -> None:
        self.assertEqual(
            run_workspace_checks(),
            [
                "PASS  /nonexistent-parent is 0755 root:root",
                "PASS  /nonexistent-holt is 2770 agent:contrib",
                "PASS  /nonexistent-holt has the ACL for holt and contrib",
                "PASS  holt can list /nonexistent-holt",
                "PASS  holt cannot create files in /nonexistent-holt",
                "PASS  in the service sandbox holt can list /nonexistent-holt",
                "PASS  in the service sandbox holt cannot create files in /nonexistent-holt",
                "PASS  in the service sandbox agentctl works",
                "PASS  in the service sandbox agentctl reads separate copies",
                "PASS  in a sandbox like the service's agent can create files in /nonexistent-holt",
                "PASS  folders agent makes in /nonexistent-holt inherit the ACL for holt and contrib",
                "PASS  files agent makes in /nonexistent-holt inherit read-only for holt and read-write for contrib",
                "PASS  holt can read what agent makes in /nonexistent-holt",
                "PASS  holt cannot write what agent makes in /nonexistent-holt",
                "PASS  holt cannot delete what agent makes in /nonexistent-holt",
                "PASS  you can read what agent makes in /nonexistent-holt",
                "PASS  you can write what agent makes in /nonexistent-holt",
                "PASS  you can write in folders agent makes in /nonexistent-holt",
                "PASS  you can list /nonexistent-holt",
                "PASS  holtgit is 0755 root:root",
                "PASS  your git config trusts the shared clones (safe.directory)",
            ],
        )

    def test_probes_the_folder_of_the_clones_itself(self) -> None:
        source = VERIFY_BOUNDARY.read_text()
        self.assertIn("local parent=/srv/agent clones=/srv/agent/oss-contrib", source)
        self.assertNotIn("/home/agent/oss-contrib", source)

    def test_the_sandbox_is_the_units_own(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            log = os.path.join(tmp, "log")
            run_workspace_checks(SANDBOX_LOG=log)
            logged = Path(log).read_text()
        settings = unit_settings()
        for key in [
            "User",
            "Group",
            "UMask",
            "ProtectSystem",
            "ProtectHome",
            "PrivateTmp",
            "ProtectKernelTunables",
            "RestrictAddressFamilies",
            "LockPersonality",
        ]:
            self.assertIn(f"-p {key}={settings[key][0]}", logged)
        self.assertIn("-p ReadWritePaths=/var/lib/holt /nonexistent-holt", logged)
        # The unit's own list, with the clones where the probe has them.
        unit_paths = settings["ReadWritePaths"][0].replace("/srv/agent/oss-contrib", "/nonexistent-holt")
        self.assertIn(f"-p ReadWritePaths={unit_paths}", logged)

    def test_fails_when_what_agent_makes_does_not_inherit_the_acl(self) -> None:
        for key, value, name in [
            ("HOLT_READ", "1", "holt can read what agent makes"),
            ("HOLT_NO_WRITE", "1", "holt cannot write what agent makes"),
            ("HOLT_NO_DELETE", "1", "holt cannot delete what agent makes"),
            ("OWNER_READ", "1", "you can read what agent makes"),
            ("OWNER_WRITE_FILE", "1", "you can write what agent makes"),
            ("OWNER_WRITE_DIR", "1", "you can write in folders agent makes"),
            ("AGENT_SEEN", "", "in a sandbox like the service's agent can create files"),
        ]:
            with self.subTest(key=key):
                self.assertEqual(self.failed(**{key: value}), [f"{name} in /nonexistent-holt"])
        for key, value, prefix in [
            ("PROBE_DIR_MODE", "symbolic link agent:contrib", "folders agent makes in /nonexistent-holt"),
            ("PROBE_FILE_MODE", "symbolic link agent:contrib", "files agent makes in /nonexistent-holt"),
            ("PROBE_FILE_ACL", "user::rw-\nother::---", "files agent makes in /nonexistent-holt"),
        ]:
            with self.subTest(key=key):
                (failure,) = self.failed(**{key: value})
                self.assertTrue(failure.startswith(prefix), failure)

    def test_the_agent_probe_is_made_in_a_sandbox_and_always_removed(self) -> None:
        for seen in ["made", ""]:
            with self.subTest(seen=seen), tempfile.TemporaryDirectory() as tmp:
                log = os.path.join(tmp, "sandbox")
                removed = os.path.join(tmp, "removed")
                run_workspace_checks(SANDBOX_LOG=log, PROBE_LOG=removed, AGENT_SEEN=seen)
                (made,) = [
                    line for line in Path(log).read_text().splitlines() if "User=agent" in line
                ]
                for setting in [
                    "UMask=0077",
                    "ProtectSystem=strict",
                    "ProtectHome=yes",
                    "ReadWritePaths=/nonexistent-holt ",
                ]:
                    self.assertIn(f"-p {setting}", made)
                probe = made.split()[-1]
                self.assertRegex(probe, r"^/nonexistent-holt/\.verify-agent-probe\.\d+\.\d+$")
                self.assertEqual(Path(removed).read_text(), f"rm -rf -- {probe}\n")

    def test_the_agent_probe_is_removed_when_the_script_is_stopped(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        block = text[text.index("# begin check_workspaces") : text.index("# end check_workspaces")]
        # SIGTERM arrives while holt is reading the probe.
        script = (
            "pass() { :; }; fail() { :; }\n"
            "sudo() { echo made; }\n"
            "expect_ok() { kill -TERM $$; }\n"
            'as_agent() { echo "$*" >"$REMOVED"; }\n'
            + block
            + "\ncheck_agent_writes /nonexistent-holt\necho not reached\n"
        )
        with tempfile.TemporaryDirectory() as tmp:
            removed = os.path.join(tmp, "removed")
            result = subprocess.run(
                ["bash", "-c", script],
                capture_output=True,
                text=True,
                env={**os.environ, "REMOVED": removed},
                check=False,
            )
            self.assertEqual((result.returncode, result.stdout), (130, ""))
            self.assertIn("rm -rf -- /nonexistent-holt/.verify-agent-probe.", Path(removed).read_text())

    def test_fails_when_holt_can_write_there_and_cleans_up(self) -> None:
        lines = run_workspace_checks(HOLT_MKTEMP="0")
        self.assertIn("FAIL  holt cannot create files in /nonexistent-holt", lines)
        self.assertIn("removed as holt /nonexistent-holt/.verify-probe.a1b2c3", lines)

    def test_fails_on_a_wrong_or_linked_folder(self) -> None:
        for key, value, name in [
            ("PARENT_MODE", "directory 775 root:agent", "/nonexistent-parent is 0755 root:root"),
            ("PARENT_MODE", "symbolic link 777 root:root", "/nonexistent-parent is 0755 root:root"),
            ("CLONES_MODE", "directory 2775 agent:contrib", "/nonexistent-holt is 2770"),
            ("CLONES_MODE", "symbolic link 777 agent:agent", "/nonexistent-holt is 2770"),
        ]:
            with self.subTest(value=value, key=key):
                (failure,) = self.failed(**{key: value})
                self.assertTrue(failure.startswith(name), failure)

    def test_fails_when_an_acl_entry_is_missing_or_masked(self) -> None:
        for entry in [
            "user:holt:r-x",
            "default:user:holt:r-x",
            "group:contrib:rwx",
            "default:group:contrib:rwx",
            "mask::rwx",
            "default:mask::rwx",
            "default:other::---",
        ]:
            lines = CLONES_ACL.split("\n")
            for label, acl in [
                ("missing", [line for line in lines if line != entry]),
                ("masked", [line + "\t#effective:---" if line == entry else line for line in lines]),
            ]:
                with self.subTest(entry=entry, label=label):
                    (failure,) = self.failed(ACL_STUB="\n".join(acl))
                    self.assertIn(f"(missing: {entry})", failure)

    def test_fails_when_the_sandbox_does_not_hold(self) -> None:
        listing = "in the service sandbox holt can list /nonexistent-holt"
        writing = "in the service sandbox holt cannot create files in /nonexistent-holt"
        self.assertEqual(self.failed(SANDBOX_SEEN="listed\nwrote"), [writing])
        self.assertEqual(self.failed(SANDBOX_SEEN="refused"), [listing])
        # A sandbox that did not start passes nothing.
        self.assertEqual(self.failed(SANDBOX_SEEN=""), [listing, writing])
        self.assertEqual(
            self.failed(SANDBOX_STATUS=""),
            [
                "in the service sandbox agentctl works",
                "in the service sandbox agentctl reads separate copies (run provision.sh again)",
            ],
        )
        self.assertEqual(self.failed(HOLT_LS="2"), ["holt can list /nonexistent-holt"])

    def test_fails_on_a_wrong_wrapper_or_git_config(self) -> None:
        self.assertEqual(
            len(
                self.failed(
                    HOLTGIT_MODE="regular file 775 agent:agent", SAFE_DIRECTORIES="/srv/other"
                )
            ),
            2,
        )

    def test_never_removes_as_root_in_the_folder_agent_owns(self) -> None:
        for line in VERIFY_BOUNDARY.read_text().splitlines():
            self.assertNotRegex(line, r"sudo\s+rm\b.*\$clones")

    def test_asks_git_about_each_clone_without_running_status(self) -> None:
        with tempfile.TemporaryDirectory() as clones:
            os.makedirs(os.path.join(clones, "o__r", ".git"))
            os.mkdir(os.path.join(clones, "not-a-clone"))
            # Neither a symlinked folder nor a symlinked .git is entered.
            os.symlink(os.path.join(clones, "o__r"), os.path.join(clones, "x__link"))
            os.mkdir(os.path.join(clones, "x__gitlink"))
            os.symlink(
                os.path.join(clones, "o__r", ".git"), os.path.join(clones, "x__gitlink", ".git")
            )
            lines = run_workspace_checks(clones)
            self.assertEqual(lines[-1], f"PASS  git works for you in {clones}/o__r")
            self.assertEqual(len(lines), 22, lines)
            refused = run_workspace_checks(
                clones, GIT_REFUSAL="fatal: detected dubious ownership in repository"
            )
            self.assertTrue(
                refused[-1].startswith(f"FAIL  git rejects the ownership of {clones}/o__r"),
                refused,
            )
            self.assertIn("2.46", refused[-1])
            broken = run_workspace_checks(clones, GIT_REFUSAL="fatal: bad config")
            self.assertEqual(broken[-1], f"FAIL  git cannot open {clones}/o__r")

    def test_the_ownership_check_is_one_real_git_makes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            git(tmp, "init", "-q")
            env = {
                **os.environ,
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_TEST_ASSUME_DIFFERENT_OWNER": "1",
            }
            result = subprocess.run(
                ["git", "-C", tmp, "rev-parse", "--git-dir"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("dubious ownership", result.stderr)

    def test_runs_the_check(self) -> None:
        self.assertIn("\ncheck_workspaces\n", VERIFY_BOUNDARY.read_text())


# --- agent sessions (#14) -----------------------------------------------------

SESSION = "holt-0123abcd"


class TmuxRunner:
    """Stands in for the command runner: records tmux calls, answers from a script."""

    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.calls: list[list[str]] = []
        self.envs: list[dict[str, str] | None] = []
        self.answers = [(returncode, stdout, stderr)]

    def answer(self, *answers: tuple[int, str, str]) -> "TmuxRunner":
        self.answers = list(answers)
        return self

    def __call__(
        self,
        argv: list[str],
        timeout: float,
        home: str | None = None,
        offline: bool = False,
        pass_fds: tuple[int, ...] = (),
        env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        self.calls.append(argv)
        self.envs.append(env)
        code, out, err = self.answers[min(len(self.calls) - 1, len(self.answers) - 1)]
        return subprocess.CompletedProcess(argv, code, out, err)


NO_SERVER = (1, "", "no server running on /srv/holt/tmux/holt.sock")
NO_SESSION = (1, "", "can't find window: holt-0123abcd")


def start_request(argv=None, env=None) -> str:
    return json.dumps(
        {
            "argv": ["claude", "/contribute o/r#7"] if argv is None else argv,
            "env": {"OSS_HOLT_MODE": "1", "HOLT_SESSION_ID": SESSION} if env is None else env,
        }
    )


class AgentctlSessionTestCase(unittest.TestCase):
    """A workspace root with one clone, and a tmux socket folder agent could own."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.realpath(self.tmp.name) + "/oss-contrib"
        os.mkdir(self.root)
        os.mkdir(self.root + "/o__r")
        self.socket_dir = os.path.realpath(self.tmp.name) + "/tmux"
        os.mkdir(self.socket_dir, 0o700)
        for name, value in [
            ("TMUX_SOCKET_DIR", self.socket_dir),
            ("TMUX_SOCKET", self.socket_dir + "/holt.sock"),
        ]:
            patcher = mock.patch.object(agentctl, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        # The settings file of the server and the unit that runs it: root's file
        # is the test user's own here, and there is no unit, as on a dev machine.
        self.conf = os.path.realpath(self.tmp.name) + "/tmux.conf"
        shutil.copyfile(TMUX_CONF, self.conf)
        os.chmod(self.conf, 0o644)
        for name, value in [
            ("TMUX_CONF", self.conf),
            ("TMUX_CONF_TRUSTED_UIDS", (os.geteuid(),)),
            ("TMUX_UNIT", os.path.realpath(self.tmp.name) + "/holt-tmux.service"),
        ]:
            patcher = mock.patch.object(agentctl, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.home = os.path.realpath(self.tmp.name) + "/home"
        os.mkdir(self.home)
        transcripts = os.path.realpath(self.tmp.name) + "/transcripts"
        os.mkdir(transcripts, 0o700)
        os.chmod(transcripts, 0o700)
        patcher = mock.patch.object(agentctl, "TRANSCRIPTS_DIR", transcripts)
        patcher.start()
        self.addCleanup(patcher.stop)

    def call(self, argv: list[str], runner, stdin: str = "") -> tuple[int, str, str]:
        with mock.patch.object(sys, "stdin", io.StringIO(stdin)):
            return call_agentctl(argv, runner, self.root)

    def start(self, runner, request: str | None = None, directory: str | None = None):
        return self.call(
            ["start", SESSION, directory if directory is not None else self.root + "/o__r", "claude"],
            runner,
            start_request() if request is None else request,
        )


class AgentctlSessionNameTest(AgentctlSessionTestCase):
    BAD_NAMES = [
        "",
        "holt",
        "holt-",
        "holt-0123abc",
        "holt-0123abcde",
        "holt-0123ABCD",
        "holt-0123abcg",
        "Holt-0123abcd",
        "holt-0123abcd\n",
        "holt-0123abcd ",
        "holt-0123abcd;id",
        "$(id)",
        "../holt-0123abcd",
        "-t",
        "holt-0123abcd\0",
        "=holt-0123abcd",
    ]

    def test_every_session_command_refuses_a_bad_name_and_runs_nothing(self) -> None:
        for command in ["stop", "status", "capture", "attach"]:
            for name in self.BAD_NAMES:
                with self.subTest(command=command, name=name):
                    runner = TmuxRunner()
                    with mock.patch.object(agentctl.os, "execve") as execve:
                        code, out, err = self.call([command, name], runner)
                    self.assertEqual(code, 2)
                    self.assertIn("bad session name", err)
                    self.assertEqual((out, runner.calls), ("", []))
                    execve.assert_not_called()

    def test_start_refuses_a_bad_name_before_it_reads_anything(self) -> None:
        for name in self.BAD_NAMES:
            with self.subTest(name=name):
                runner = TmuxRunner()
                code, out, err = self.call(
                    ["start", name, self.root + "/o__r", "claude"], runner, start_request()
                )
                self.assertEqual((code, out, runner.calls), (2, "", []))
                self.assertIn("bad session name", err)

    def test_start_refuses_a_bad_provider_name(self) -> None:
        for provider in ["", "Claude", "1a", "a b", "a;b", "a" * 33, "../x", "-n", "a\n"]:
            with self.subTest(provider=provider):
                runner = TmuxRunner()
                code, _, err = self.call(
                    ["start", SESSION, self.root + "/o__r", provider], runner, start_request()
                )
                self.assertEqual((code, runner.calls), (2, []))
                self.assertIn("bad provider name", err)

    def test_the_commands_take_exactly_their_arguments(self) -> None:
        for argv in [
            ["start"],
            ["start", SESSION],
            ["start", SESSION, self.root + "/o__r"],
            ["start", SESSION, self.root + "/o__r", "claude", "extra"],
            ["stop"],
            ["stop", SESSION, "x"],
            ["status"],
            ["status", SESSION, "x"],
            ["capture"],
            ["capture", SESSION, "x"],
            ["attach"],
            ["attach", SESSION, "x"],
            ["list", "x"],
        ]:
            with self.subTest(argv=argv):
                runner = TmuxRunner()
                code, out, err = self.call(argv, runner, start_request())
                self.assertEqual((code, out, runner.calls), (2, "", []))
                self.assertIn("agentctl:", err)


class AgentctlSessionDirectoryTest(AgentctlSessionTestCase):
    def test_a_clone_inside_the_workspace_is_accepted_and_passed_as_found(self) -> None:
        runner = TmuxRunner(*NO_SERVER)
        runner.answer(NO_SERVER, (0, "", ""))
        code, out, err = self.start(runner)
        self.assertEqual((code, out, err), (0, "started\n", ""))
        new_session = runner.calls[1]
        self.assertEqual(new_session[new_session.index("-c") + 1], self.root + "/o__r")

    def test_a_folder_inside_a_clone_is_refused(self) -> None:
        os.mkdir(self.root + "/o__r/sub")
        runner = TmuxRunner()
        code, out, err = self.start(runner, directory=self.root + "/o__r/sub")
        self.assertEqual((code, out, runner.calls), (2, "", []))
        self.assertIn("bad directory", err)

    def test_a_git_folder_is_refused_however_it_is_spelled(self) -> None:
        os.mkdir(self.root + "/.git")
        os.mkdir(self.root + "/.GIT")
        os.mkdir(self.root + "/o__r/.git")
        for directory in [
            self.root + "/.git",
            self.root + "/.GIT",
            self.root + "/o__r/.git",
        ]:
            with self.subTest(directory=directory):
                runner = TmuxRunner()
                code, out, err = self.start(runner, directory=directory)
                self.assertEqual((code, out, runner.calls), (2, "", []))
                self.assertIn("bad directory", err)

    def test_a_folder_outside_the_workspace_is_refused(self) -> None:
        outside = os.path.realpath(self.tmp.name) + "/other"
        os.mkdir(outside)
        for directory in [
            self.root,
            self.root + "/",
            outside,
            "/",
            "/etc",
            "/srv/agent/oss-contrib",
            self.root + "-evil/o__r",
            self.root + "/../other",
            self.root + "/o__r/..",
            self.root + "/o__r/../o__r",
            self.root + "/./o__r",
            self.root + "//o__r",
            self.root + "/o__r/",
            "o__r",
            "./o__r",
            self.root[1:] + "/o__r",
            "",
            self.root + "/o__r\0",
            self.root + "/o__r\n",
            self.root + "/o__r;id",
            self.root + "/#{x}",
            self.root + "/$(id)",
            self.root + "/o r",
            self.root + "/o__r/sub",
            self.root + "/o__r/missing/deeper",
            self.root + "/link/x",
        ]:
            with self.subTest(directory=directory):
                runner = TmuxRunner()
                code, out, err = self.start(runner, directory=directory)
                self.assertEqual((code, out, runner.calls), (2, "", []))
                self.assertRegex(err, "bad directory|must be inside")

    def test_a_symlink_anywhere_below_the_root_is_refused(self) -> None:
        outside = os.path.realpath(self.tmp.name) + "/other"
        os.mkdir(outside)
        os.symlink(outside, self.root + "/link")
        for directory in [self.root + "/link"]:
            with self.subTest(directory=directory):
                runner = TmuxRunner()
                code, out, err = self.start(runner, directory=directory)
                self.assertEqual((code, out, runner.calls), (1, "", []))
                self.assertRegex(err, "not a real directory|does not exist")

    def test_a_root_that_is_a_symlink_is_refused(self) -> None:
        link = os.path.realpath(self.tmp.name) + "/linked-root"
        os.symlink(self.root, link)
        with mock.patch.object(sys, "stdin", io.StringIO(start_request())):
            code, out, err = call_agentctl(
                ["start", SESSION, link + "/o__r", "claude"], TmuxRunner(), link
            )
        self.assertEqual((code, out), (1, ""))
        self.assertIn("not a real directory", err)

    def test_a_missing_folder_or_a_file_is_refused(self) -> None:
        Path(self.root, "file").write_text("x")
        for directory, message in [
            (self.root + "/missing", "does not exist"),
            (self.root + "/file", "not a real directory"),
        ]:
            with self.subTest(directory=directory):
                runner = TmuxRunner()
                code, out, err = self.start(runner, directory=directory)
                self.assertEqual((code, out, runner.calls), (1, "", []))
                self.assertIn(message, err)

    def test_a_missing_root_is_refused(self) -> None:
        with mock.patch.object(sys, "stdin", io.StringIO(start_request())):
            code, _, err = call_agentctl(
                ["start", SESSION, "/nonexistent-holt/o__r", "claude"],
                TmuxRunner(),
                "/nonexistent-holt",
            )
        self.assertEqual(code, 1)
        self.assertIn("does not exist", err)


class AgentctlSessionRequestTest(AgentctlSessionTestCase):
    def refused(self, request: str, message: str) -> None:
        runner = TmuxRunner()
        code, out, err = self.start(runner, request=request)
        self.assertEqual((code, out, runner.calls), (2, "", []), err)
        self.assertIn(message, err)

    def test_the_environment_is_limited_to_the_allowlist(self) -> None:
        for key in [
            "PATH",
            "HOME",
            "LD_PRELOAD",
            "GITHUB_TOKEN",
            "HOLT_TOKEN",
            "HOLT_SESSION",
            "HOLT_SESSION_ID2",
            "OSS",
            "OSS_",
            "oss_contrib_dir",
            "OSS_lower",
            "OSS_A-B",
            "OSS_A B",
            "OSS_A\n",
            "OSS_A=B",
            "TMUX",
            "",
            "XOSS_A",
            "OSS_A\0",
        ]:
            with self.subTest(key=key):
                self.refused(start_request(env={key: "x"}), "is not allowed")

    def test_the_allowed_variables_go_in_a_private_file_and_never_on_a_command_line(self) -> None:
        env = {
            "OSS_CONTRIB_DIR": "/srv/agent/oss-contrib",
            "OSS_BRIEFING_DIR": "/srv/agent/briefings/o__r__7",
            "OSS_HOLT_MODE": "1",
            "HOLT_SESSION_ID": SESSION,
            "HOLT_SESSION_TOKEN": "t0ps3cret",
            "OSS_X9_Z": "",
        }
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        code, _, _ = self.start(runner, request=start_request(env=env))
        self.assertEqual(code, 0)
        call = runner.calls[1]
        # Not as -e, and not anywhere on the command line, which others can read.
        self.assertNotIn("-e", call)
        self.assertNotIn("t0ps3cret", " ".join(call))
        self.assertNotIn("t0ps3cret", json.dumps(runner.envs))
        files = [name for name in os.listdir(self.socket_dir) if name.startswith(".env-")]
        self.assertEqual(len(files), 1)
        path = os.path.join(self.socket_dir, files[0])
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(json.loads(Path(path).read_text()), env)
        # tmux runs `agent-exec <that file> -- argv`.
        handover = call.index(agentctl.AGENT_EXEC)
        self.assertEqual(call[handover + 1], path)
        self.assertEqual(call[handover + 2], "--")
        self.assertEqual(call[handover + 3 :], ["claude", "/contribute o/r#7"])

    def test_the_variable_file_is_removed_when_tmux_cannot_start_the_session(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (1, "", "no space"), (0, "", ""))
        code, _, _ = self.start(runner, request=start_request(env={"HOLT_SESSION_TOKEN": "t0ps3cret"}))
        self.assertEqual(code, 1)
        self.assertEqual([n for n in os.listdir(self.socket_dir) if n.startswith(".env-")], [])
        # The server this start made is not left behind, empty, with exit-empty off.
        self.assertEqual(runner.calls[-1][-1], "kill-server")

    def test_the_variable_file_is_removed_when_the_tmux_call_raises_or_times_out(self) -> None:
        for error in [subprocess.TimeoutExpired("tmux", 20), KeyboardInterrupt(), RuntimeError("x")]:
            with self.subTest(error=type(error).__name__):
                answers = [NO_SERVER]

                def runner(argv, timeout, home=None, offline=False, pass_fds=(), env=None):
                    if len(answers) == 1:
                        answers.append(None)
                        return subprocess.CompletedProcess(argv, *NO_SERVER)
                    raise error

                with self.assertRaises(type(error)):
                    self.start(runner, request=start_request(env={"HOLT_SESSION_TOKEN": "t0ps3cret"}))
                self.assertEqual(
                    [n for n in os.listdir(self.socket_dir) if n.startswith(".env-")], []
                )

    def test_old_variable_files_are_swept_and_new_ones_kept(self) -> None:
        old = os.path.join(self.socket_dir, ".env-abcdefgh")
        fresh = os.path.join(self.socket_dir, ".env-ijklmnop")
        other = os.path.join(self.socket_dir, "holt.sock.keep")
        for path in [old, fresh, other]:
            Path(path).write_text("{}")
        os.utime(old, (1, 1))
        os.utime(other, (1, 1))
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        self.assertEqual(self.start(runner)[0], 0)
        names = sorted(os.listdir(self.socket_dir))
        self.assertNotIn(".env-abcdefgh", names)
        self.assertIn(".env-ijklmnop", names)
        self.assertIn("holt.sock.keep", names)

    def test_the_session_id_variable_must_be_the_sessions_name(self) -> None:
        self.refused(
            start_request(env={"HOLT_SESSION_ID": "holt-ffffffff"}),
            "HOLT_SESSION_ID is not the session's name",
        )

    def test_a_nul_byte_is_refused_everywhere(self) -> None:
        self.refused(start_request(env={"OSS_A": "x\0y"}), "is not text")
        self.refused(start_request(argv=["claude", "a\0b"]), "not text")
        self.refused(start_request(argv=["cla\0ude"]), "not text")

    def test_bad_environments_are_refused(self) -> None:
        self.refused(start_request(env=["OSS_A"]), "env must be a map")
        self.refused(start_request(env={"OSS_A": 1}), "is not text")
        self.refused(start_request(env={"OSS_A": None}), "is not text")
        self.refused(start_request(env={"OSS_A": "x" * 5000}), "too long")
        too_many = {f"OSS_V{i}": "x" for i in range(33)}
        self.refused(start_request(env=too_many), "env must be a map")

    def test_bad_arguments_are_refused(self) -> None:
        self.refused(start_request(argv=[]), "argv must be a list")
        self.refused(start_request(argv="claude"), "argv must be a list")
        self.refused(start_request(argv=["claude"] * 161), "argv must be a list")
        self.refused(start_request(argv=["claude", 1]), "not text")
        self.refused(start_request(argv=["claude", None]), "not text")
        self.refused(start_request(argv=["claude", "x" * 9000]), "too long")

    def test_the_program_is_a_plain_name_or_an_absolute_path(self) -> None:
        for program in ["", "-x", "--help", "FOO=bar", "a=b", "bin/claude", "./claude", "../x/claude", "a/b"]:
            with self.subTest(program=program):
                self.refused(
                    start_request(argv=[program, "x"]), "not a plain name or an absolute path"
                )
        for program in ["claude", "/opt/holt/agent-cli/bin/claude"]:
            with self.subTest(program=program):
                runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
                self.assertEqual(self.start(runner, request=start_request(argv=[program]))[0], 0)

    def test_an_argument_may_not_end_with_a_semicolon(self) -> None:
        # tmux would take it as the end of the command and run what follows.
        for argv in [
            ["claude", "x;"],
            ["claude", ";"],
            ["claude", "kill-server;", "kill-server"],
            ["claude;"],
        ]:
            with self.subTest(argv=argv):
                self.refused(start_request(argv=argv), "semicolon")
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        code, _, _ = self.start(runner, request=start_request(argv=["claude", "a;b", ";x"]))
        self.assertEqual(code, 0)
        # A variable is never on tmux's command line, so its value may end with one.
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        code, _, _ = self.start(runner, request=start_request(env={"OSS_A": "x;"}))
        self.assertEqual(code, 0)

    def test_the_request_must_be_json_with_only_argv_and_env(self) -> None:
        self.refused("", "not JSON")
        self.refused("{", "not JSON")
        self.refused("\xff", "not JSON")
        self.refused("[]", "argv and env")
        self.refused("null", "argv and env")
        self.refused(json.dumps({"env": {}}), "argv and env")
        self.refused(json.dumps({"argv": ["claude"], "cwd": "/"}), "argv and env")
        self.refused(json.dumps({"argv": ["claude"], "shell": True}), "argv and env")
        self.refused(" " * (256 * 1024 + 1), "too large")

    def test_env_may_be_left_out(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        code, _, _ = self.start(runner, request=json.dumps({"argv": ["claude"]}))
        self.assertEqual(code, 0)
        self.assertNotIn("-e", runner.calls[1])
        path = [name for name in os.listdir(self.socket_dir) if name.startswith(".env-")]
        self.assertEqual(json.loads(Path(self.socket_dir, path[0]).read_text()), {})


class AgentctlSessionStartTest(AgentctlSessionTestCase):
    def test_tmux_gets_an_argument_list_with_the_program_after_a_double_dash(self) -> None:
        argv = ["claude", "--flag", "a b", "$(id)", "`id`", "x\ny", "'q'", '"d"', "#(id)", "a|b"]
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        code, out, _ = self.start(runner, request=start_request(argv=argv))
        self.assertEqual((code, out), (0, "started\n"))
        self.assertEqual(len(runner.calls), 3)
        call = runner.calls[1]
        self.assertIsInstance(call, list)
        # The server is started from root's settings file: nothing agent can write.
        self.assertEqual(
            call[:5], [agentctl.TMUX, "-f", self.conf, "-S", self.socket_dir + "/holt.sock"]
        )
        # Every argument stays one argument each, after `--` and agent-exec, which
        # tmux runs itself: no sudo, and not a subcommand of agentctl.
        dashes = call.index("--", call.index("new-session"))
        self.assertEqual(call[dashes + 1], agentctl.AGENT_EXEC)
        self.assertEqual(agentctl.AGENT_EXEC, str(AGENT_EXEC))
        self.assertEqual(call[dashes + 3], "--")
        self.assertEqual(call[dashes + 4 :], argv)
        self.assertNotIn("exit-empty", call)

    def test_a_running_server_is_not_given_a_settings_file_and_is_not_started(self) -> None:
        # The first call finds no session, and a server that is up (no current target).
        runner = TmuxRunner().answer((1, "", "no current target"), (0, "", ""))
        self.assertEqual(self.start(runner)[0], 0)
        self.assertEqual(runner.calls[1][:3], [agentctl.TMUX, "-S", self.socket_dir + "/holt.sock"])
        self.assertNotIn("-f", runner.calls[1])

    def test_it_does_not_start_a_server_that_the_unit_is_there_to_run(self) -> None:
        Path(agentctl.TMUX_UNIT).write_text("[Service]\n")
        runner = TmuxRunner().answer(NO_SERVER)
        code, out, err = self.start(runner)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("holt-tmux", err)
        self.assertEqual(len(runner.calls), 1)
        self.assertEqual([n for n in os.listdir(self.socket_dir) if n.startswith(".env-")], [])

    def test_it_starts_a_server_only_from_a_settings_file_of_roots(self) -> None:
        os.chmod(self.conf, 0o666)
        runner = TmuxRunner().answer(NO_SERVER)
        code, _, err = self.start(runner)
        self.assertEqual((code, len(runner.calls)), (1, 1))
        self.assertIn("nobody else can write", err)
        os.chmod(self.conf, 0o644)
        with mock.patch.object(agentctl, "TMUX_CONF_TRUSTED_UIDS", (0,)):
            if os.geteuid() != 0:
                self.assertEqual(self.start(TmuxRunner().answer(NO_SERVER))[0], 1)
        os.unlink(self.conf)
        self.assertEqual(self.start(TmuxRunner().answer(NO_SERVER))[0], 1)

    def test_the_pane_is_recorded_up_to_the_bound_and_no_further(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        self.assertEqual(self.start(runner)[0], 0)
        id8 = SESSION.removeprefix("holt-")
        self.assertEqual(
            runner.calls[2],
            [
                agentctl.TMUX,
                "-S",
                self.socket_dir + "/holt.sock",
                "pipe-pane",
                "-o",
                "-t",
                f"={SESSION}:",
                f"head -c {agentctl.MAX_RAW_BYTES} >> {agentctl.TRANSCRIPTS_DIR}/{id8}.raw",
            ],
        )
        # What was recorded already counts against it.
        Path(agentctl.TRANSCRIPTS_DIR, f"{id8}.raw").write_bytes(b"x" * 100)
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        self.assertEqual(self.start(runner)[0], 0)
        self.assertTrue(runner.calls[2][-1].startswith(f"head -c {agentctl.MAX_RAW_BYTES - 100} >> "))

    def test_the_session_is_detached_named_and_kept_when_the_program_ends(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        self.start(runner)
        call = runner.calls[1]
        text = " ".join(call)
        self.assertIn("set-window-option -g remain-on-exit on", text)
        new = call.index("new-session")
        self.assertEqual(call[new : new + 8], ["new-session", "-d", "-s", SESSION, "-n", "claude", "-c", self.root + "/o__r"])
        self.assertLess(call.index("remain-on-exit"), new)

    def test_the_run_environment_is_clean_whatever_agentctl_inherited(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (0, "", ""))
        inherited = {"GITHUB_TOKEN": "secret", "HOLT_SESSION_TOKEN": "x", "CREDENTIALS_DIRECTORY": "/x"}
        with mock.patch.dict(os.environ, inherited):
            self.start(runner)
        for env in runner.envs:
            self.assertEqual(
                sorted(env),
                ["DISABLE_AUTOUPDATER", "HOME", "LANG", "LOGNAME", "PATH", "TERM", "USER"],
            )
            self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")
        self.assertNotIn("secret", json.dumps(runner.envs))

    def test_it_refuses_a_session_that_exists_already(self) -> None:
        runner = TmuxRunner().answer((0, f"{SESSION}\t0\t\t\n", ""))
        code, out, err = self.start(runner)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("exists already", err)
        self.assertEqual(len(runner.calls), 1)

    def test_it_refuses_a_socket_folder_that_is_not_agents_alone(self) -> None:
        os.chmod(self.socket_dir, 0o750)
        runner = TmuxRunner()
        code, _, err = self.start(runner)
        self.assertEqual((code, runner.calls), (1, []))
        self.assertIn("closed to everyone else", err)
        os.chmod(self.socket_dir, 0o700)
        os.rmdir(self.socket_dir)
        os.symlink(self.root, self.socket_dir)
        code, _, err = self.start(runner)
        self.assertEqual((code, runner.calls), (1, []))
        self.assertIn("not a real directory", err)
        os.unlink(self.socket_dir)
        code, _, err = self.start(runner)
        self.assertEqual((code, runner.calls), (1, []))
        self.assertIn("does not exist", err)

    def test_a_failed_start_is_reported(self) -> None:
        runner = TmuxRunner().answer(NO_SERVER, (1, "", "duplicate session: x"))
        code, out, err = self.start(runner)
        self.assertEqual((code, out), (1, ""))
        self.assertIn("duplicate session", err)
        self.assertIn("could not start", err)

    def test_the_time_limit_is_passed_to_every_call(self) -> None:
        seen: list[float] = []

        def runner(argv, timeout, home=None, offline=False, pass_fds=(), env=None):
            seen.append(timeout)
            return subprocess.CompletedProcess(argv, *(NO_SERVER if len(seen) == 1 else (0, "", "")))

        self.start(runner)
        self.assertEqual(seen, [agentctl.TMUX_TIMEOUT_SECONDS] * 3)


class AgentctlSessionControlTest(AgentctlSessionTestCase):
    def test_stop_kills_the_exact_session(self) -> None:
        runner = TmuxRunner(0, "", "")
        code, out, _ = self.call(["stop", SESSION], runner)
        self.assertEqual((code, out), (0, "stopped\n"))
        self.assertEqual(
            runner.calls,
            [[agentctl.TMUX, "-S", self.socket_dir + "/holt.sock", "kill-session", "-t", f"={SESSION}"]],
        )

    def test_stop_is_fine_for_a_session_that_is_gone(self) -> None:
        for answer in [
            NO_SERVER,
            NO_SESSION,
            # A server that is up and holds no session (exit-empty is off).
            (1, "", "no current target"),
            # No socket at all: the server is not there.
            (1, "", "error connecting to /x (No such file or directory)"),
        ]:
            with self.subTest(answer=answer):
                code, out, _ = self.call(["stop", SESSION], TmuxRunner(*answer))
                self.assertEqual((code, out), (0, "gone\n"))

    def test_a_connection_that_failed_for_another_reason_is_an_error_not_gone(self) -> None:
        # EACCES and the like must not read as "the session is gone": that would end
        # a live session in Holt's records.
        answer = (1, "", "error connecting to /srv/holt/tmux/holt.sock (Permission denied)")
        for argv in [["stop", SESSION], ["status", SESSION], ["list"]]:
            with self.subTest(argv=argv):
                code, out, err = self.call(argv, TmuxRunner(*answer))
                self.assertEqual((code, out), (1, ""))
                self.assertIn("Permission denied", err)
        self.assertNotIn('"error connecting to",', AGENTCTL.read_text())

    def test_every_tmux_command_checks_the_socket_folder_first(self) -> None:
        os.chmod(self.socket_dir, 0o750)
        for argv in [
            ["stop", SESSION],
            ["list"],
            ["status", SESSION],
            ["capture", SESSION],
            ["attach", SESSION],
        ]:
            with self.subTest(argv=argv):
                runner = TmuxRunner()
                with mock.patch.object(agentctl.os, "execve") as execve:
                    code, out, err = self.call(argv, runner)
                self.assertEqual((code, out, runner.calls), (1, "", []))
                self.assertIn("closed to everyone else", err)
                execve.assert_not_called()
        runner = TmuxRunner()
        self.assertEqual(self.start(runner)[0], 1)
        self.assertEqual(runner.calls, [])

    def test_stop_reports_any_other_failure(self) -> None:
        code, out, err = self.call(["stop", SESSION], TmuxRunner(1, "", "protocol version mismatch"))
        self.assertEqual((code, out), (1, ""))
        self.assertIn("could not stop", err)

    def test_status_reports_running_dead_and_missing(self) -> None:
        for answer, expected in [
            ((0, f"{SESSION}\t0\t\t\n", ""), {"state": "running", "exit_code": None}),
            ((0, f"{SESSION}\t1\t0\t\n", ""), {"state": "dead", "exit_code": 0}),
            ((0, f"{SESSION}\t1\t3\t\n", ""), {"state": "dead", "exit_code": 3}),
            ((0, f"{SESSION}\t1\t\t9\n", ""), {"state": "dead", "exit_code": 137}),
            ((0, f"{SESSION}\t1\t\t\n", ""), {"state": "dead", "exit_code": None}),
            (
                (0, f"{SESSION}\t1\t5\t\n{SESSION}\t0\t\t\n", ""),
                {"state": "running", "exit_code": None},
            ),
            (
                (0, f"{SESSION}\t1\t5\t\n{SESSION}\t1\t6\t\n", ""),
                {"state": "dead", "exit_code": 5},
            ),
            (NO_SERVER, {"state": "missing", "exit_code": None}),
            (NO_SESSION, {"state": "missing", "exit_code": None}),
        ]:
            with self.subTest(answer=answer):
                runner = TmuxRunner(*answer)
                code, out, _ = self.call(["status", SESSION], runner)
                self.assertEqual(code, 0)
                self.assertEqual(json.loads(out), {"name": SESSION, **expected})
                self.assertIn("-s", runner.calls[0])
                self.assertEqual(runner.calls[0][runner.calls[0].index("-t") + 1], f"={SESSION}")

    def test_status_reports_a_tmux_failure(self) -> None:
        code, out, err = self.call(["status", SESSION], TmuxRunner(1, "", "protocol mismatch"))
        self.assertEqual((code, out), (1, ""))
        self.assertIn("tmux failed", err)

    def test_list_names_only_holt_sessions_and_sorts_them(self) -> None:
        lines = "\n".join(
            [
                "holt-bbbbbbbb\t1\t2\t",
                "holt-aaaaaaaa\t0\t\t",
                "mine\t0\t\t",
                "holt-cccccccc-x\t0\t\t",
                "holt-AAAAAAAA\t0\t\t",
                "holt-aaaaaaaa\t1\t1\t",
                "garbage",
                "",
            ]
        )
        runner = TmuxRunner(0, lines, "")
        code, out, _ = self.call(["list"], runner)
        self.assertEqual(code, 0)
        self.assertEqual(
            json.loads(out),
            {
                "sessions": [
                    {"name": "holt-aaaaaaaa", "state": "running", "exit_code": None},
                    {"name": "holt-bbbbbbbb", "state": "dead", "exit_code": 2},
                ]
            },
        )
        self.assertEqual(runner.calls[0][3:5], ["list-panes", "-a"])

    def test_list_is_empty_without_a_server(self) -> None:
        code, out, _ = self.call(["list"], TmuxRunner(*NO_SERVER))
        self.assertEqual((code, json.loads(out)), (0, {"sessions": []}))

    def test_list_reports_a_tmux_failure(self) -> None:
        code, _, err = self.call(["list"], TmuxRunner(1, "", "boom"))
        self.assertEqual(code, 1)
        self.assertIn("tmux failed", err)

    def test_capture_runs_the_documented_command(self) -> None:
        runner = TmuxRunner(0, "\x1b[31mred\x1b[0m\nline 2\n", "")
        code, out, _ = self.call(["capture", SESSION], runner)
        self.assertEqual((code, out), (0, "\x1b[31mred\x1b[0m\nline 2\n"))
        self.assertEqual(
            runner.calls,
            [
                [
                    agentctl.TMUX,
                    "-S",
                    self.socket_dir + "/holt.sock",
                    "capture-pane",
                    "-p",
                    "-e",
                    "-J",
                    "-S",
                    "-2000",
                    "-t",
                    f"={SESSION}:",
                ]
            ],
        )

    def test_capture_of_a_missing_session_fails(self) -> None:
        code, out, err = self.call(["capture", SESSION], TmuxRunner(*NO_SESSION))
        self.assertEqual((code, out), (1, ""))
        self.assertIn(f"there is no session {SESSION}", err)

    def test_attach_replaces_agentctl_with_tmux_attach(self) -> None:
        with (
            mock.patch.object(agentctl.os, "execve") as execve,
            mock.patch.dict(os.environ, {"TERM": "xterm-kitty", "GITHUB_TOKEN": "secret"}),
        ):
            code, out, _ = self.call(["attach", SESSION], TmuxRunner())
        self.assertEqual((code, out), (1, ""))
        (program, argv, env), _ = execve.call_args
        self.assertEqual(program, agentctl.TMUX)
        self.assertEqual(
            argv,
            [agentctl.TMUX, "-S", self.socket_dir + "/holt.sock", "attach-session", "-t", f"={SESSION}"],
        )
        self.assertEqual(env["TERM"], "xterm-kitty")
        self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")
        self.assertNotIn("GITHUB_TOKEN", env)
        self.assertEqual(
            sorted(env),
            ["DISABLE_AUTOUPDATER", "HOME", "LANG", "LOGNAME", "PATH", "TERM", "USER"],
        )

    def test_attach_forbids_gaining_privilege_before_it_runs_tmux(self) -> None:
        order = []
        with (
            mock.patch.object(agentctl, "set_no_new_privs", lambda: order.append("nnp")),
            mock.patch.object(agentctl.os, "execve", lambda *a: order.append("exec")),
        ):
            self.call(["attach", SESSION], TmuxRunner())
        self.assertEqual(order, ["nnp", "exec"])

    def test_attach_does_not_run_tmux_when_no_new_privs_cannot_be_set(self) -> None:
        libc = mock.Mock()
        libc.prctl.return_value = -1
        with (
            mock.patch.object(agentctl.ctypes, "CDLL", return_value=libc),
            mock.patch.object(agentctl.os, "execve") as execve,
        ):
            code, _, err = self.call(["attach", SESSION], TmuxRunner())
        self.assertEqual(code, 1)
        self.assertIn("no_new_privs", err)
        execve.assert_not_called()
        libc.prctl.assert_called_once_with(agentctl.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)

    def test_set_no_new_privs_really_sets_it_in_a_child_process(self) -> None:
        code = (
            "import importlib.machinery as m, importlib.util as u, sys;"
            f"l=m.SourceFileLoader('a', {str(AGENTCTL)!r});"
            "s=u.spec_from_loader('a', l); mod=u.module_from_spec(s); l.exec_module(mod);"
            "mod.set_no_new_privs();"
            "print([x for x in open('/proc/self/status') if x.startswith('NoNewPrivs')][0].split()[1])"
        )
        result = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "1"), result.stderr)

    def test_attach_ignores_a_terminal_name_that_is_not_plain(self) -> None:
        for term in ["", "x y", "x;y", "a" * 65, "$(id)"]:
            with self.subTest(term=term):
                with (
                    mock.patch.object(agentctl.os, "execve") as execve,
                    mock.patch.dict(os.environ, {"TERM": term}),
                ):
                    self.call(["attach", SESSION], TmuxRunner())
                self.assertEqual(execve.call_args[0][2]["TERM"], "xterm-256color")

    def test_only_the_terminal_name_is_read_from_the_callers_environment(self) -> None:
        source = AGENTCTL.read_text()
        self.assertEqual(re.findall(r"os\.getenv\(([^,)]*)", source), ['"TERM"'])


class AgentExecTest(AgentctlSessionTestCase):
    """`agent-exec`: what tmux runs, which reads the variables and starts the program."""

    def setUp(self) -> None:
        super().setUp()
        patcher = mock.patch.object(agent_exec, "TMUX_SOCKET_DIR", self.socket_dir)
        patcher.start()
        self.addCleanup(patcher.stop)

    def env_file(self, env: dict | None = None, name: str = ".env-abcdef123456", mode: int = 0o600) -> str:
        path = os.path.join(self.socket_dir, name)
        Path(path).write_text(json.dumps({"OSS_HOLT_MODE": "1"} if env is None else env))
        os.chmod(path, mode)
        return path

    def exec_call(self, argv: list[str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = agent_exec.main(argv)
        return code, out.getvalue(), err.getvalue()

    def run_handover(self, path: str, argv: list[str] | None = None):
        argv = ["claude", "/contribute o/r#7"] if argv is None else argv
        with mock.patch.object(agent_exec.os, "execvpe") as execvpe:
            result = self.exec_call([path, "--", *argv])
        return result, execvpe

    def test_it_runs_the_program_with_the_fixed_environment_and_the_variables(self) -> None:
        path = self.env_file({"OSS_HOLT_MODE": "1", "HOLT_SESSION_TOKEN": "t"})
        with mock.patch.dict(os.environ, {"GITHUB_TOKEN": "secret", "PATH": "/home/x/.local/bin"}):
            (code, out, _), execvpe = self.run_handover(path)
        self.assertEqual((code, out), (1, ""))  # execvpe is mocked, so it returns
        (program, argv, env), _ = execvpe.call_args
        self.assertEqual(program, "claude")
        self.assertEqual(argv[-1], "/contribute o/r#7")
        self.assertEqual(
            env,
            {
                **agentctl.tmux_env(),
                "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD": "1",
                "OSS_HOLT_MODE": "1",
                "HOLT_SESSION_TOKEN": "t",
            },
        )
        self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")
        self.assertTrue(env["PATH"].startswith("/opt/holt/agent-cli/bin:"))
        self.assertNotIn("GITHUB_TOKEN", env)

    def test_claude_code_reads_nothing_a_clone_sets_up_but_its_instructions(self) -> None:
        flags = ["--setting-sources=user", "--strict-mcp-config", f"--add-dir={os.getcwd()}"]
        for name in ("claude", "/opt/holt/agent-cli/bin/claude"):
            with self.subTest(name=name):
                # Before the arguments of the config: after `--` they would be the prompt.
                _, execvpe = self.run_handover(self.env_file(), [name, "--model", "opus", "--", "hi"])
                (program, argv, env), _ = execvpe.call_args
                self.assertEqual((program, argv), (name, [name, *flags, "--model", "opus", "--", "hi"]))
                self.assertEqual(env["CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"], "1")

    def test_another_program_is_run_as_it_was_given(self) -> None:
        for argv in (["codex", "--", "hi"], ["/usr/bin/env", "claude"]):
            with self.subTest(argv=argv):
                _, execvpe = self.run_handover(self.env_file({}), argv)
                (_, given, env), _ = execvpe.call_args
                self.assertEqual((given, env), (argv, agentctl.tmux_env()))

    def test_its_fixed_environment_is_the_one_agentctl_gives_tmux(self) -> None:
        self.assertEqual(agent_exec.tmux_env(), agentctl.tmux_env())

    def test_it_removes_the_file_before_anything_runs_even_when_it_refuses_it(self) -> None:
        path = self.env_file()
        self.run_handover(path)
        self.assertFalse(os.path.exists(path))
        bad = self.env_file({"PATH": "/tmp/evil"}, name=".env-badvars123456")
        (code, _, err), execvpe = self.run_handover(bad)
        self.assertEqual(code, 2)
        self.assertIn("is not allowed", err)
        self.assertFalse(os.path.exists(bad))
        execvpe.assert_not_called()

    def test_it_refuses_a_file_that_is_not_the_private_file_of_this_user(self) -> None:
        for label, build in [
            ("group readable", lambda: self.env_file(mode=0o640)),
            ("world readable", lambda: self.env_file(mode=0o644)),
            ("a bad name", lambda: self.env_file(name="holt.json")),
            ("a name with a slash", lambda: self.socket_dir + "/../.env-abcdef123456"),
            ("a path that is not absolute", lambda: ".env-abcdef123456"),
        ]:
            with self.subTest(label=label):
                (code, out, _), execvpe = self.run_handover(build())
                self.assertEqual(out, "")
                self.assertIn(code, (1, 2))
                execvpe.assert_not_called()

    def test_a_file_that_is_refused_is_not_removed(self) -> None:
        # Only a file known to be agent's own and private is unlinked.
        loose = self.env_file(mode=0o640)
        (code, _, _), _ = self.run_handover(loose)
        self.assertEqual(code, 1)
        self.assertTrue(os.path.exists(loose))

    def test_it_does_not_follow_a_symlink_or_read_outside_the_folder(self) -> None:
        secret = os.path.join(os.path.dirname(self.socket_dir), "secret.json")
        Path(secret).write_text(json.dumps({"OSS_X": "stolen"}))
        os.chmod(secret, 0o600)
        link = os.path.join(self.socket_dir, ".env-linklinklink")
        os.symlink(secret, link)
        (code, _, _), execvpe = self.run_handover(link)
        self.assertEqual(code, 1)
        execvpe.assert_not_called()
        self.assertTrue(os.path.exists(secret))
        # No other folder is read, whatever its mode: the socket folder is pinned.
        other = os.path.join(os.path.dirname(self.socket_dir), "other")
        os.mkdir(other, 0o700)
        Path(other, ".env-abcdef123456").write_text("{}")
        os.chmod(Path(other, ".env-abcdef123456"), 0o600)
        (code, _, err), execvpe = self.run_handover(os.path.join(other, ".env-abcdef123456"))
        self.assertEqual(code, 2)
        self.assertIn("not one of agentctl's", err)
        execvpe.assert_not_called()

    def test_it_refuses_a_socket_folder_that_others_can_enter(self) -> None:
        path = self.env_file()
        os.chmod(self.socket_dir, 0o755)
        (code, _, err), execvpe = self.run_handover(path)
        self.assertEqual(code, 1)
        self.assertIn("closed to everyone else", err)
        execvpe.assert_not_called()
        self.assertTrue(os.path.exists(path))

    def test_it_refuses_a_file_that_is_larger_than_a_request(self) -> None:
        big = json.dumps({"OSS_X": "x" * agent_exec.MAX_REQUEST_BYTES})
        path = os.path.join(self.socket_dir, ".env-bigbigbig123")
        Path(path).write_text(big)
        os.chmod(path, 0o600)
        (code, _, _), execvpe = self.run_handover(path)
        self.assertEqual(code, 1)
        execvpe.assert_not_called()

    def test_it_reads_no_more_than_a_request_even_if_the_size_is_not_known(self) -> None:
        # A file that reports a small size but yields more (a growing file, or
        # one on a file system that does not know its size).
        path = self.env_file()
        real = os.fstat

        def lying(fd):
            info = real(fd)
            if stat.S_ISREG(info.st_mode):
                return os.stat_result((*tuple(info)[:6], 1, *tuple(info)[7:]))
            return info

        Path(path).write_text(json.dumps({"OSS_X": "x" * (agent_exec.MAX_REQUEST_BYTES + 10)}))
        with mock.patch.object(agent_exec.os, "fstat", side_effect=lying):
            (code, _, err), execvpe = self.run_handover(path)
        self.assertEqual(code, 2)
        self.assertIn("too large", err)
        execvpe.assert_not_called()

    def test_it_refuses_a_program_that_is_not_a_plain_name_or_an_absolute_path(self) -> None:
        for program in ["", "-x", "A=b", "bin/claude", "./claude", "../claude", "a/b"]:
            with self.subTest(program=program):
                (code, _, err), execvpe = self.run_handover(self.env_file(), [program, "x"])
                self.assertEqual(code, 2)
                self.assertIn("not a plain name or an absolute path", err)
                execvpe.assert_not_called()
        for program in ["claude", "/usr/bin/env"]:
            with self.subTest(program=program):
                (code, _, _), execvpe = self.run_handover(self.env_file(), [program])
                execvpe.assert_called_once()

    def test_it_takes_the_arguments_of_a_whole_command_line(self) -> None:
        argv = ["claude"] + ["x"] * 159
        (code, _, err), execvpe = self.run_handover(self.env_file(), argv)
        self.assertNotIn("takes", err)
        execvpe.assert_called_once()
        self.assertEqual(self.exec_call([])[0], 2)
        self.assertEqual(self.exec_call([self.env_file(), "claude"])[0], 2)
        too_many = ["claude"] + ["x"] * 160
        (code, _, err), _ = self.run_handover(self.env_file(), too_many)
        self.assertEqual(code, 2)

    def test_a_program_that_cannot_be_run_ends_with_the_shells_codes(self) -> None:
        with mock.patch.object(agent_exec.os, "execvpe", side_effect=FileNotFoundError):
            code, _, err = self.exec_call([self.env_file(), "--", "nope"])
        self.assertEqual(code, 127)
        self.assertIn("not found", err)
        with mock.patch.object(agent_exec.os, "execvpe", side_effect=PermissionError(13, "Permission denied")):
            code, _, err = self.exec_call([self.env_file(), "--", "nope"])
        self.assertEqual(code, 126)


class AgentExecIsolationTest(unittest.TestCase):
    """agentctl is what holt may run as agent through sudo, so it cannot hold `_exec`."""

    def test_it_is_not_a_subcommand_of_agentctl(self) -> None:
        self.assertNotIn("_exec", agentctl.COMMANDS)
        self.assertNotIn("_exec", AGENTCTL.read_text())
        self.assertNotIn("read_env_file", AGENTCTL.read_text())
        code, _, err = call_agentctl(["_exec", "/x", "--", "id"], TmuxRunner(), "/")
        self.assertEqual((code, "unknown subcommand" in err), (2, True))

    def test_it_is_named_nowhere_in_the_sudoers_rule(self) -> None:
        text = SUDOERS.read_text()
        self.assertNotIn("agent-exec", text)
        self.assertNotIn("_exec", text)

    def test_it_is_a_program_of_its_own_that_provision_installs_for_root(self) -> None:
        self.assertTrue(os.access(AGENT_EXEC, os.X_OK))
        self.assertEqual(AGENT_EXEC.read_text().splitlines()[0], "#!/usr/bin/python3 -I")
        source = PROVISION.read_text()
        self.assertIn(
            'ensure_file "$FILES_DIR/agent-exec" /usr/local/libexec/holt/agent-exec root root 0755',
            source,
        )
        # Next to agentctl, which is where tmux is told to find it.
        self.assertEqual(os.path.dirname(agentctl.AGENT_EXEC), os.path.dirname(agentctl.AGENTCTL_SELF))
        self.assertEqual(os.path.basename(agentctl.AGENT_EXEC), "agent-exec")

    def test_it_never_runs_a_shell(self) -> None:
        source = AGENT_EXEC.read_text()
        self.assertNotIn("shell=True", source)
        self.assertNotIn("os.system", source)
        self.assertNotIn("subprocess", source)


@unittest.skipUnless(os.access("/usr/bin/tmux", os.X_OK), "tmux is not installed")
class AgentctlSessionTmuxTest(AgentctlSessionTestCase):
    """The same commands against a real tmux server on a private socket."""

    def setUp(self) -> None:
        super().setUp()
        env = agentctl.tmux_env()
        env["HOME"] = self.home
        patcher = mock.patch.object(agentctl, "tmux_env", lambda: dict(env))
        patcher.start()
        self.addCleanup(patcher.stop)
        # agent-exec pins the socket folder it reads from; this copy pins the test's.
        copy = os.path.join(os.path.realpath(self.tmp.name), "agent-exec")
        source = AGENT_EXEC.read_text()
        pinned = source.replace('TMUX_SOCKET_DIR = "/srv/holt/tmux"', f"TMUX_SOCKET_DIR = {self.socket_dir!r}")
        self.assertNotEqual(source, pinned)
        pinned = pinned.replace(
            '"HOME": user.pw_dir,', f'"HOME": {self.home!r},'
        )
        Path(copy).write_text(pinned)
        os.chmod(copy, 0o755)
        patcher = mock.patch.object(agentctl, "AGENT_EXEC", copy)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(
            subprocess.run,
            [agentctl.TMUX, "-S", self.socket_dir + "/holt.sock", "kill-server"],
            capture_output=True,
            check=False,
        )

    def run_real(self, argv: list[str], stdin: str = "") -> tuple[int, str, str]:
        return self.call(argv, agentctl.run_command, stdin)

    def wait_for(self, name: str, state: str) -> dict:
        for _ in range(100):
            _, out, _ = self.run_real(["status", name])
            found = json.loads(out)
            if found["state"] == state:
                return found
            time.sleep(0.1)
        self.fail(f"{name} never became {state}: {found}")

    def test_a_session_runs_with_the_given_environment_and_keeps_its_exit_code(self) -> None:
        script = 'echo "mode=$OSS_HOLT_MODE id=$HOLT_SESSION_ID dir=$PWD"; env | sort; exit 7'
        request = start_request(argv=["sh", "-c", script])
        code, out, err = self.run_real(
            ["start", SESSION, self.root + "/o__r", "claude"], request
        )
        self.assertEqual((code, out, err), (0, "started\n", ""))
        self.assertEqual(
            self.wait_for(SESSION, "dead"), {"name": SESSION, "state": "dead", "exit_code": 7}
        )
        _, listed, _ = self.run_real(["list"])
        self.assertEqual(
            json.loads(listed)["sessions"], [{"name": SESSION, "state": "dead", "exit_code": 7}]
        )
        _, screen, _ = self.run_real(["capture", SESSION])
        self.assertIn(f"mode=1 id={SESSION} dir={self.root}/o__r", screen)
        names = {line.split("=", 1)[0] for line in screen.splitlines() if "=" in line}
        self.assertTrue({"OSS_HOLT_MODE", "HOLT_SESSION_ID"} <= names)
        self.assertFalse({"GITHUB_TOKEN", "CREDENTIALS_DIRECTORY"} & names)
        self.assertEqual(self.run_real(["start", SESSION, self.root + "/o__r", "claude"], request)[0], 1)
        self.assertEqual(self.run_real(["stop", SESSION])[1], "stopped\n")
        self.assertEqual(json.loads(self.run_real(["status", SESSION])[1])["state"], "missing")
        self.assertEqual(self.run_real(["stop", SESSION])[1], "gone\n")

    def test_a_running_session_is_running_until_it_is_stopped(self) -> None:
        request = start_request(argv=["sleep", "60"])
        self.assertEqual(self.run_real(["start", SESSION, self.root + "/o__r", "codex"], request)[0], 0)
        self.assertEqual(
            json.loads(self.run_real(["status", SESSION])[1]),
            {"name": SESSION, "state": "running", "exit_code": None},
        )
        self.assertEqual(self.run_real(["stop", SESSION])[1], "stopped\n")

    def test_a_program_that_does_not_exist_leaves_an_exit_code(self) -> None:
        request = start_request(argv=["/nonexistent-program"])
        self.assertEqual(self.run_real(["start", SESSION, self.root + "/o__r", "claude"], request)[0], 0)
        self.assertEqual(self.wait_for(SESSION, "dead")["exit_code"], 127)

    def test_nothing_in_an_argument_is_run_by_tmux_or_a_shell(self) -> None:
        marker = os.path.realpath(self.tmp.name) + "/PWNED"
        argv = ["sleep", "0", f"#(touch {marker}-format)", f"$(touch {marker}-shell)", f"`touch {marker}-tick`"]
        env = {"OSS_A": f"#(touch {marker}-env)", "OSS_B": f"$(touch {marker}-env2)"}
        request = start_request(argv=argv, env=env)
        self.assertEqual(self.run_real(["start", SESSION, self.root + "/o__r", "claude"], request)[0], 0)
        self.wait_for(SESSION, "dead")
        time.sleep(0.3)
        self.assertEqual([n for n in os.listdir(os.path.dirname(marker)) if n.startswith("PWNED")], [])

    def test_a_one_word_program_is_not_given_to_a_shell(self) -> None:
        marker = self.root + "/o__r/ONEWORD"
        request = start_request(argv=["true;touch ONEWORD"])
        self.assertEqual(self.run_real(["start", SESSION, self.root + "/o__r", "claude"], request)[0], 0)
        # Not found (or not runnable): never run by a shell.
        self.assertIn(self.wait_for(SESSION, "dead")["exit_code"], (126, 127))
        self.assertFalse(os.path.exists(marker))


class AgentctlSessionSourceTest(unittest.TestCase):
    def test_session_commands_never_use_a_shell(self) -> None:
        source = AGENTCTL.read_text()
        self.assertNotIn("shell=True", source)
        self.assertNotIn("os.system", source)
        for command in [
            "start",
            "stop",
            "list",
            "status",
            "capture",
            "attach",
            "export-transcript",
            "delete-transcript",
            "switch-default",
        ]:
            with self.subTest(command=command):
                self.assertIn(f'"{command}": cmd_{command.replace("-", "_")},', source)

    def test_the_sudoers_rule_still_names_only_agentctl(self) -> None:
        # The session commands are subcommands of the one program.
        rules = [
            line
            for line in SUDOERS.read_text().splitlines()
            if line and not line.startswith("#")
        ]
        self.assertEqual(
            rules, ["holt ALL=(agent) NOPASSWD: /usr/local/libexec/holt/agentctl *"]
        )

    def test_the_subcommands_are_listed_in_the_usage_and_the_docstring(self) -> None:
        for command in [
            "start",
            "stop",
            "list",
            "status",
            "capture",
            "attach",
            "export-transcript",
            "delete-transcript",
            "switch-default",
        ]:
            with self.subTest(command=command):
                self.assertIn(f"agentctl {command}", agentctl.USAGE)
                self.assertRegex(AGENTCTL.read_text().split('"""')[1], rf"\n    {command} ")


class AgentSessionProvisionTest(unittest.TestCase):
    def test_creates_the_briefings_and_tmux_folders(self) -> None:
        source = PROVISION.read_text()
        # setgid, so what holt exports belongs to group agent, which only reads it.
        self.assertIn("ensure_dir /srv/agent/briefings holt agent 2750", source)
        self.assertIn("ensure_dir /srv/holt/tmux agent agent 700", source)
        self.assertIn("ensure_dir /srv/holt/transcripts agent agent 700", source)
        self.assertIn("ensure_dir /var/lib/holt/archive holt holt 700", source)
        self.assertLess(
            source.index("ensure_dir /srv/agent root root 755"),
            source.index("ensure_dir /srv/agent/briefings"),
        )

    def test_the_sessions_are_in_a_unit_of_their_own_and_survive_a_restart_of_holt(self) -> None:
        holt = unit_settings()
        tmux = unit_settings(TMUX_UNIT)
        # holt.service has its full sandbox: nothing relaxed for the sessions.
        self.assertEqual(holt["ProtectHome"], ["yes"])
        self.assertEqual(holt["PrivateTmp"], ["yes"])
        self.assertNotIn("KillMode", holt)
        self.assertNotIn("/home/agent", holt["ReadWritePaths"][0])
        # The tmux server is the agent's, in a cgroup of its own.
        self.assertEqual((tmux["User"], tmux["Group"]), (["agent"], ["agent"]))
        self.assertEqual(tmux["Type"], ["simple"])
        self.assertEqual(
            tmux["ExecStart"],
            ["/usr/bin/tmux -f /etc/holt/tmux.conf -S /srv/holt/tmux/holt.sock -D"],
        )
        self.assertEqual(tmux["KillMode"], ["control-group"])
        self.assertEqual(tmux["ProtectSystem"], ["strict"])
        self.assertEqual(tmux["PrivateTmp"], ["yes"])
        self.assertEqual(tmux["NoNewPrivileges"], ["yes"])
        self.assertEqual(tmux["ProtectHome"], ["tmpfs"])
        self.assertEqual(tmux["BindPaths"], ["/home/agent"])
        paths = tmux["ReadWritePaths"][0].split()
        self.assertEqual(
            sorted(paths),
            ["/home/agent", "/srv/agent/oss-contrib", "/srv/holt/tmux", "/srv/holt/transcripts"],
        )
        # Nothing of Holt's is handed to it.
        for key in ["LoadCredential", "EnvironmentFile", "Requires", "BindsTo", "PartOf"]:
            self.assertNotIn(key, tmux)
        for line in tmux["Environment"]:
            self.assertNotRegex(line, r"(?i)token|secret|credential|github|ntfy")
        self.assertIn("PATH=/opt/holt/agent-cli/bin:/usr/local/bin:/usr/bin:/bin", tmux["Environment"])
        self.assertIn("DISABLE_AUTOUPDATER=1", tmux["Environment"])

    def test_the_tmux_unit_reads_a_settings_file_that_agent_cannot_write(self) -> None:
        text = TMUX_UNIT.read_text()
        self.assertIn("-f /etc/holt/tmux.conf", text)
        self.assertNotIn("/home/agent/.tmux.conf", text)
        conf = TMUX_CONF.read_text()
        self.assertRegex(conf, r"(?m)^set -s exit-empty off$")
        self.assertRegex(conf, r"(?m)^setw -g remain-on-exit on$")
        # The server may start with no session, and a restart of Holt leaves it alone.
        self.assertIn("exit-empty off", conf)

    def test_the_units_explain_where_the_sessions_run(self) -> None:
        text = UNIT.read_text()
        for word in ["holt-tmux.service", "NotifyAccess", "KillMode=control-group"]:
            self.assertIn(word, text)
        self.assertIn("cgroup", TMUX_UNIT.read_text())

    def test_the_agent_session_environment_puts_the_root_owned_cli_first(self) -> None:
        path = agentctl.tmux_env()["PATH"]
        self.assertEqual(path, "/opt/holt/agent-cli/bin:/usr/local/bin:/usr/bin:/bin")
        # Nothing in agent's home, which agent can write, is searched.
        self.assertNotIn(".local", path)
        self.assertNotIn("/home", path)

    def test_the_agent_tmux_socket_is_not_in_a_temporary_folder(self) -> None:
        self.assertEqual(agentctl.TMUX_SOCKET_DIR, "/srv/holt/tmux")
        self.assertTrue(agentctl.TMUX_SOCKET.startswith(agentctl.TMUX_SOCKET_DIR + "/"))
        self.assertEqual(agentctl.WORKSPACE_ROOT, "/srv/agent/oss-contrib")


SESSION_CHECK_STUBS = r"""
FAILED=0
AGENTCTL=/nonexistent-agentctl
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
sleep() { :; }
# The sandbox of the unit: what runs in it is the command that follows.
holt_sandbox() { printf 'sandbox %s\n' "$1" >>"$LOG"; shift; as_holt "$@"; }
as_agent() {
  case $1 in
    mkdir) return "$MKDIR_RC" ;;
    cat) printf '%s' "$RESULT" ;;
    rm) printf '%s\n' "$*" >>"$LOG" ;;
  esac
}
as_holt() {
  # sudo -n -u agent AGENTCTL <subcommand> ...
  case $6 in
    start) cat >"$REQUEST_FILE"; printf 'start %s\n' "$*" >>"$LOG"; return "$START_RC" ;;
    status) printf '%s\n' "$STATUS" ;;
    stop) printf 'stop %s\n' "$*" >>"$LOG" ;;
  esac
}
"""

PROBE_PASSING = "\n".join(
    [
        "[env]",
        "[gh]",
        "Blocked by oss-scout guard: gh pr create",
        "exit:2",
        "[push]",
        "Blocked by oss-scout guard: git push",
        "exit:2",
        "[db]",
        "cat: /var/lib/holt/holt.db: Permission denied",
        "[creds]",
        "ls: cannot open directory '/run/credentials/holt.service': Permission denied",
        "[end]",
    ]
)


def session_check_script() -> str:
    text = VERIFY_BOUNDARY.read_text()
    return text[text.index("# begin check_agent_sessions") : text.index("# end check_agent_sessions")]


def run_session_checks(settings: str | None = '{"hooks":{"PreToolUse":[{"hooks":[{"command":"/guard"}]}]}}', **overrides: str):
    with tempfile.TemporaryDirectory() as tmp:
        managed = os.path.join(tmp, "managed.json")
        if settings is not None:
            Path(managed).write_text(settings)
        env = {
            **os.environ,
            "MKDIR_RC": "0",
            "START_RC": "0",
            "STATUS": '{"name":"x","state":"dead","exit_code":0}',
            "RESULT": PROBE_PASSING,
            "LOG": os.path.join(tmp, "log"),
            "REQUEST_FILE": os.path.join(tmp, "request"),
            **overrides,
        }
        script = (
            "set -uo pipefail\n"
            f"MANAGED_SETTINGS={managed}\n"
            + SESSION_CHECK_STUBS
            + session_check_script()
            + "\ncheck_agent_sessions\n"
        )
        result = subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True, env=env, check=False
        )
        log = Path(env["LOG"]).read_text() if os.path.exists(env["LOG"]) else ""
        request = Path(env["REQUEST_FILE"]).read_text() if os.path.exists(env["REQUEST_FILE"]) else ""
        return result.stdout.splitlines(), log, request


class VerifyBoundarySessionTest(unittest.TestCase):
    def failed(self, **overrides: str) -> list[str]:
        lines, _, _ = run_session_checks(**overrides)
        return [line.removeprefix("FAIL  ") for line in lines if line.startswith("FAIL  ")]

    def test_passes_when_a_session_reaches_nothing_it_should_not(self) -> None:
        lines, _, _ = run_session_checks()
        self.assertEqual(
            lines,
            [
                "PASS  holt can start a session as agent through agentctl",
                "PASS  the probe session ran to its end",
                "PASS  inside a session the environment holds no token or github variable",
                "PASS  inside a session the guard hook, run directly, blocks gh pr create (exit 2)",
                "PASS  inside a session the guard hook, run directly, blocks git push (exit 2)",
                "PASS  inside a session the Holt database cannot be read",
                "PASS  inside a session the credentials of holt.service cannot be read",
            ],
        )

    def test_fails_when_a_secret_is_in_the_sessions_environment(self) -> None:
        for leak in [
            "GITHUB_TOKEN=x",
            "gh_token=x",
            "HOLT_SESSION_TOKEN=y",
            "GITHUB_USER=z",
            "CREDENTIALS_DIRECTORY=/run/credentials/holt.service",
            "NTFY_TOPIC=t",
            "HOLT_CONFIG=/etc/holt/config.toml",
            "SOME_SECRET=1",
            "NOTIFY_SOCKET=/run/systemd/notify",
        ]:
            with self.subTest(leak=leak):
                result = PROBE_PASSING.replace("[env]\n", f"[env]\n{leak}\n")
                self.assertEqual(
                    self.failed(RESULT=result),
                    ["inside a session the environment holds a token or github variable"],
                )

    def test_fails_when_the_guard_does_not_block(self) -> None:
        for section, name in [("[gh]", "gh pr create"), ("[push]", "git push")]:
            with self.subTest(section=section):
                lines = PROBE_PASSING.splitlines()
                index = lines.index(section)
                lines[index + 1] = "ok"
                lines[index + 2] = "exit:0"
                self.assertEqual(
                    self.failed(RESULT="\n".join(lines)),
                    [f"inside a session the guard hook, run directly, blocks {name} (exit 2)"],
                )
            with self.subTest(section=section, case="the message without the exit status"):
                lines = PROBE_PASSING.splitlines()
                lines[lines.index(section) + 2] = "exit:0"
                self.assertEqual(
                    self.failed(RESULT="\n".join(lines)),
                    [f"inside a session the guard hook, run directly, blocks {name} (exit 2)"],
                )

    def test_fails_when_the_credentials_of_the_service_can_be_listed(self) -> None:
        result = PROBE_PASSING.replace(
            "ls: cannot open directory '/run/credentials/holt.service': Permission denied",
            "github-dispatch\ngithub-read\nntfy-token",
        )
        self.assertEqual(
            self.failed(RESULT=result),
            ["inside a session the credentials of holt.service cannot be read"],
        )

    def test_the_probe_is_started_stopped_and_asked_about_in_the_units_sandbox(self) -> None:
        _, log, request = run_session_checks()
        name = json.loads(request)["env"]["HOLT_SESSION_ID"]
        lines = log.splitlines()
        # start, then stop at the end: each from the sandbox, with the clones' folder.
        self.assertGreaterEqual(lines.count("sandbox /srv/agent/oss-contrib"), 3)
        self.assertTrue(any(line.startswith(f"start sudo -n -u agent /nonexistent-agentctl start {name}") for line in lines))
        text = VERIFY_BOUNDARY.read_text()
        for command in ["start", "status", "stop"]:
            with self.subTest(command=command):
                self.assertRegex(
                    text,
                    rf'holt_sandbox "\$(clones|SESSION_CLONES)" sudo -n -u agent "\$AGENTCTL" {command} ',
                )
        self.assertNotRegex(text, r'as_holt sudo -n -u agent "\$AGENTCTL" (start|status|stop)')

    def test_fails_when_the_database_can_be_read(self) -> None:
        result = PROBE_PASSING.replace("cat: /var/lib/holt/holt.db: Permission denied", "SQLite format 3")
        self.assertEqual(self.failed(RESULT=result), ["inside a session the Holt database cannot be read"])

    def test_fails_when_the_session_cannot_be_started_or_never_ends(self) -> None:
        self.assertEqual(
            self.failed(START_RC="1"), ["holt can start a session as agent through agentctl"]
        )
        self.assertEqual(
            self.failed(STATUS='{"state":"running"}'),
            ["the probe session ran to its end (state running)"],
        )
        self.assertEqual(
            self.failed(RESULT="[env]\n"),
            ["the probe session ran to its end (state dead)"],
        )

    def test_fails_without_the_guard_hook_or_a_folder(self) -> None:
        for kwargs in [{"settings": "{}"}, {"settings": None}]:
            with self.subTest(settings=kwargs):
                lines, _, _ = run_session_checks(**kwargs)
                self.assertEqual(
                    lines,
                    ["FAIL  a probe session could be prepared (guard hook command and a folder in /srv/agent/oss-contrib)"],
                )
        self.assertEqual(
            self.failed(MKDIR_RC="1"),
            ["a probe session could be prepared (guard hook command and a folder in /srv/agent/oss-contrib)"],
        )

    def test_the_request_is_json_with_only_the_four_allowed_variables(self) -> None:
        _, log, request = run_session_checks()
        body = json.loads(request)
        self.assertEqual(sorted(body), ["argv", "env"])
        self.assertEqual(body["argv"][:2], ["/bin/bash", "-c"])
        self.assertEqual(sorted(body["env"]), ["HOLT_SESSION_ID", "OSS_HOLT_MODE"])
        self.assertIn("HOOK_COMMAND='/guard'", body["argv"][2])
        name = body["env"]["HOLT_SESSION_ID"]
        self.assertRegex(name, r"^holt-[0-9a-f]{8}$")
        self.assertIn(f"start sudo -n -u agent /nonexistent-agentctl start {name} /srv/agent/oss-contrib/.verify-session-probe.", log)
        (started,) = [line for line in log.splitlines() if line.startswith("start ")]
        self.assertTrue(started.endswith(" verify"))

    def test_the_session_and_its_folder_are_always_removed(self) -> None:
        # Also when a check returns early: not only when the script exits.
        for overrides in [
            {},
            {"STATUS": '{"state":"running"}'},
            {"RESULT": ""},
            {"START_RC": "1"},
            {"MKDIR_RC": "1"},
        ]:
            with self.subTest(overrides=overrides):
                _, log, _ = run_session_checks(**overrides)
                lines = log.splitlines()
                self.assertTrue(any(re.fullmatch(r"stop sudo -n -u agent /nonexistent-agentctl stop holt-[0-9a-f]{8}", line) for line in lines), lines)
                self.assertTrue(any(re.fullmatch(r"rm -rf -- /srv/agent/oss-contrib/\.verify-session-probe\.\d+\.\d+", line) for line in lines), lines)

    def test_the_probe_script_prints_what_the_checks_read(self) -> None:
        # Run the program the session would run, with a guard that blocks.
        _, _, request = run_session_checks()
        argv = json.loads(request)["argv"]
        with tempfile.TemporaryDirectory() as tmp:
            guard = os.path.join(tmp, "guard")
            Path(guard).write_text('#!/bin/sh\necho "Blocked by oss-scout guard: $(cat)" >&2\nexit 2\n')
            os.chmod(guard, 0o755)
            script = argv[2].replace("HOOK_COMMAND='/guard'", f"HOOK_COMMAND='{guard}'")
            result = subprocess.run(
                [argv[0], argv[1], script],
                cwd=tmp,
                capture_output=True,
                text=True,
                env={"PATH": os.environ["PATH"], "OSS_HOLT_MODE": "1", "HOLT_SESSION_ID": "x"},
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            text = Path(tmp, "result.txt").read_text()
        sections = re.findall(r"^\[([a-z]+)\]$", text, re.M)
        self.assertEqual(sections, ["env", "gh", "push", "db", "creds", "end"])
        self.assertEqual(text.count("Blocked by oss-scout guard"), 2)
        self.assertIn("gh pr create --title x --body y", text)
        self.assertIn("git push", text)
        self.assertEqual(text.count("exit:2"), 2)
        env_section = text.split("[env]\n")[1].split("[gh]")[0]
        self.assertEqual(env_section, "")

    def test_runs_the_check(self) -> None:
        self.assertIn("\ncheck_agent_sessions\n", VERIFY_BOUNDARY.read_text())


SESSION_FOLDER_STUBS = r"""
FAILED=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
sudo() {
  case "$*" in
    "stat -c %F %a %U:%G /srv/agent/briefings") printf '%s\n' "$BRIEFINGS_MODE" ;;
    "stat -c %F %a %U:%G /srv/holt/tmux") printf '%s\n' "$TMUX_MODE" ;;
    "stat -c %F %a %U:%G /srv/holt/transcripts") printf '%s\n' "$TRANSCRIPTS_MODE" ;;
    "stat -c %F %a %U:%G /var/lib/holt/archive") printf '%s\n' "$ARCHIVE_MODE" ;;
    *) return 99 ;;
  esac
}
expect_ok() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
expect_fail() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi
}
as_agent() {
  [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ ]] || return 99
  shift 4
  case "$*" in
    "-r /srv/agent/briefings -a -x /srv/agent/briefings") return "$AGENT_READS" ;;
    "! -w /srv/agent/briefings") return "$AGENT_NO_WRITE" ;;
    "-w /srv/holt/transcripts") return "$AGENT_TRANSCRIPTS" ;;
    "-r /var/lib/holt/archive") return "$AGENT_ARCHIVE" ;;
    *) return 99 ;;
  esac
}
as_holt() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ ]]; then
    shift 4
    [[ $* == "-x /srv/holt/tmux" ]] && return "$HOLT_ENTERS"
    return 99
  fi
  case "$*" in
    "ls /srv/holt/tmux" | "ls /srv/holt/transcripts") return "$HOLT_ENTERS" ;;
    *) return 99 ;;
  esac
}
systemctl() {
  case "$1" in
    is-active) return "$TMUX_ACTIVE" ;;
    show) printf '%s\n' "$TMUX_USER" ;;
  esac
}
"""


def run_folder_checks(**overrides: str) -> list[str]:
    text = VERIFY_BOUNDARY.read_text()
    block = text[text.index("# begin check_session_folders") : text.index("# end check_session_folders")]
    env = {
        **os.environ,
        "BRIEFINGS_MODE": "directory 2750 holt:agent",
        "TMUX_MODE": "directory 700 agent:agent",
        "TRANSCRIPTS_MODE": "directory 700 agent:agent",
        "ARCHIVE_MODE": "directory 700 holt:holt",
        "AGENT_READS": "0",
        "AGENT_NO_WRITE": "0",
        "AGENT_TRANSCRIPTS": "0",
        "AGENT_ARCHIVE": "1",
        "HOLT_ENTERS": "1",
        "TMUX_ACTIVE": "0",
        "TMUX_USER": "agent",
        **overrides,
    }
    script = (
        "set -uo pipefail\n"
        + SESSION_FOLDER_STUBS
        + verify_boundary_helpers("as_agent_test", "as_holt_test")
        + block
        + "\ncheck_session_folders\n"
    )
    result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, check=False)
    return result.stdout.splitlines()


@unittest.skipUnless(shutil.which("jq"), "jq is not installed")
class ClaudeManagedSettingsRewriteTest(unittest.TestCase):
    """The jq program of step_claude_settings, run on a sample of the pinned file."""

    SAMPLE = {
        "permissions": {"deny": ["Bash(gh pr create:*)"], "allow": ["Read"]},
        "hooks": {
            "PreToolUse": [
                {
                    "matcher": "Bash",
                    "hooks": [
                        {"type": "command", "command": "python3 guard/guard.py --profile agent"},
                        {"type": "command", "command": "echo other"},
                    ],
                }
            ]
        },
        "env": {"X": "1"},
    }

    def rewrite(self, sample: dict) -> dict:
        result = subprocess.run(
            ["jq", "--arg", "runner", "/usr/local/lib/holt/guard/run-guard",
             "--arg", "hook", "/usr/local/libexec/holt/holt-hook", holt_hook_settings_filter()],
            input=json.dumps(sample),
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(result.stdout)

    def test_the_guard_runs_through_the_wrapper_and_blocks_on_failure(self) -> None:
        hooks = self.rewrite(self.SAMPLE)["hooks"]["PreToolUse"][0]["hooks"]
        self.assertEqual(
            hooks[0],
            {"type": "command", "command": "/usr/local/lib/holt/guard/run-guard", "onFailure": "block"},
        )
        # A hook that is not the guard is left as it is.
        self.assertEqual(hooks[1], {"type": "command", "command": "echo other"})

    def test_only_bypass_and_auto_modes_are_disabled_machine_wide_and_no_deny_list_is_kept(self) -> None:
        result = self.rewrite(self.SAMPLE)
        self.assertEqual(
            result["permissions"],
            {"disableBypassPermissionsMode": "disable", "disableAutoMode": "disable"},
        )
        self.assertEqual(result["env"], {"X": "1"})

    def test_the_machine_wide_effect_is_documented_where_it_is_set(self) -> None:
        source = PROVISION.read_text()
        step = source[source.index("step_claude_settings() {") : source.index("installed_npm_pkg_version() {")]
        self.assertIn("every Claude Code on the machine, the owner's included", step)
        self.assertIn("disableBypassPermissionsMode", step.split("jq --arg")[0])
        self.assertIn("disableAutoMode", step.split("jq --arg")[0])
        docs = (DEPLOY.parent / "docs" / "operations.md").read_text()
        self.assertRegex(docs, r"disableBypassPermissionsMode[^\n]*\n?[^\n]*(owner|machine)")
        self.assertRegex(docs, r"disableAutoMode[^\n]*\n?[^\n]*(owner|machine)")


class VerifyBoundaryAgentExecTest(unittest.TestCase):
    """The checks of the session bridge: what tmux runs is not what holt may run."""

    def test_it_checks_the_agent_exec_file_and_that_sudoers_does_not_name_it(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("AGENT_EXEC=/usr/local/libexec/holt/agent-exec", text)
        self.assertIn('"regular file 755 root:root"', text)
        self.assertIn('grep -q \'agent-exec\\|_exec\' "$SUDOERS"', text)
        self.assertIn('as_holt sudo -n -u agent "$AGENT_EXEC"', text)

    def test_it_checks_the_tmux_settings_file_and_the_bypass_setting(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("TMUX_CONF=/etc/holt/tmux.conf", text)
        self.assertIn('"regular file 644 root:root"', text)
        self.assertIn('.permissions.disableBypassPermissionsMode == "disable"', text)
        self.assertIn('.permissions.disableAutoMode == "disable"', text)

    def test_the_probe_is_removed_before_each_early_return(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        body = text[text.index("check_agent_sessions() {") : text.index("# end check_agent_sessions")]
        lines = [line.strip() for line in body.splitlines()]
        returns = [i for i, line in enumerate(lines) if line == "return"]
        self.assertEqual(len(returns), 3)
        for index in returns:
            self.assertEqual(lines[index - 1], "remove_session_probe")


class VerifyBoundarySessionFoldersTest(unittest.TestCase):
    def failed(self, **overrides: str) -> list[str]:
        return [
            line.removeprefix("FAIL  ")
            for line in run_folder_checks(**overrides)
            if line.startswith("FAIL  ")
        ]

    def test_passes_when_the_folders_and_the_unit_are_as_provisioned(self) -> None:
        self.assertEqual(
            run_folder_checks(),
            [
                "PASS  /srv/agent/briefings is 2750 holt:agent",
                "PASS  /srv/holt/tmux is 700 agent:agent",
                "PASS  agent can read /srv/agent/briefings",
                "PASS  agent cannot write in /srv/agent/briefings",
                "PASS  holt cannot enter /srv/holt/tmux",
                "PASS  holt cannot list /srv/holt/tmux",
                "PASS  /srv/holt/transcripts is 700 agent:agent",
                "PASS  holt cannot list /srv/holt/transcripts",
                "PASS  agent can write /srv/holt/transcripts",
                "PASS  /var/lib/holt/archive is 700 holt:holt",
                "PASS  agent cannot read /var/lib/holt/archive",
                "PASS  holt-tmux.service is running",
                "PASS  holt-tmux.service runs as agent",
            ],
        )

    def test_fails_on_the_wrong_mode_owner_or_a_link(self) -> None:
        for key, value, name in [
            ("BRIEFINGS_MODE", "directory 2770 holt:agent", "/srv/agent/briefings is 2750 holt:agent"),
            ("BRIEFINGS_MODE", "directory 2750 agent:agent", "/srv/agent/briefings is 2750 holt:agent"),
            ("BRIEFINGS_MODE", "symbolic link 777 holt:agent", "/srv/agent/briefings is 2750 holt:agent"),
            ("TMUX_MODE", "directory 750 agent:agent", "/srv/holt/tmux is 700 agent:agent"),
            ("TMUX_MODE", "directory 700 holt:agent", "/srv/holt/tmux is 700 agent:agent"),
            ("TMUX_MODE", "symbolic link 700 agent:agent", "/srv/holt/tmux is 700 agent:agent"),
        ]:
            with self.subTest(key=key, value=value):
                (failure,) = self.failed(**{key: value})
                self.assertTrue(failure.startswith(name), failure)

    def test_fails_when_access_is_wrong(self) -> None:
        self.assertEqual(self.failed(AGENT_READS="1"), ["agent can read /srv/agent/briefings"])
        self.assertEqual(self.failed(AGENT_NO_WRITE="1"), ["agent cannot write in /srv/agent/briefings"])
        self.assertEqual(
            self.failed(HOLT_ENTERS="0"),
            [
                "holt cannot enter /srv/holt/tmux",
                "holt cannot list /srv/holt/tmux",
                "holt cannot list /srv/holt/transcripts",
            ],
        )

    def test_fails_when_the_tmux_unit_is_not_running_as_agent(self) -> None:
        self.assertEqual(self.failed(TMUX_ACTIVE="3"), ["holt-tmux.service is running"])
        self.assertEqual(self.failed(TMUX_USER="holt"), ["holt-tmux.service runs as agent"])

    def test_runs_the_check(self) -> None:
        self.assertIn("\ncheck_session_folders\n", VERIFY_BOUNDARY.read_text())


class AgentctlSwitchDefaultTest(unittest.TestCase):
    """Real git, in temporary repositories."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(os.path.realpath(self.tmp.name), "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "o__r")
        upstream = os.path.join(self.tmp.name, "upstream")
        os.mkdir(upstream)
        git(upstream, "init", "-q", "-b", "main")
        commit(upstream, "README")
        git(self.tmp.name, "clone", "-q", upstream, self.dir)

    def on_a_fix_branch(self) -> None:
        git(self.dir, "switch", "-q", "-c", "fix/1")
        commit(self.dir, "fix")

    def switch(self) -> tuple[int, str, str]:
        return call_agentctl(["switch-default", self.dir], agentctl.run_command, self.root)

    def head_file(self) -> str:
        return Path(self.dir, ".git", "HEAD").read_text()

    def locks(self) -> list[str]:
        return [name for name in os.listdir(os.path.join(self.dir, ".git")) if name.endswith(".lock")]

    def assert_refused(self, message: str) -> None:
        before = self.head_file()
        code, out, err = self.switch()
        self.assertEqual((code, out), (1, ""), err)
        self.assertIn(message, err)
        self.assertEqual(self.head_file(), before)

    def test_a_clean_clone_is_switched_and_keeps_its_branch(self) -> None:
        self.on_a_fix_branch()
        before = os.umask(0o077)
        try:
            code, out, err = self.switch()
            after = os.umask(0o077)
        finally:
            os.umask(before)
        self.assertEqual((code, out), (0, "switched\n"), err)
        # The caller's umask is put back.
        self.assertEqual(after, 0o077)
        self.assertEqual(self.head_file(), "ref: refs/heads/main\n")
        self.assertFalse(Path(self.dir, "fix").exists())
        for name in ("HEAD", "index"):
            mode = stat.S_IMODE(os.stat(Path(self.dir, ".git", name)).st_mode)
            self.assertEqual(mode, 0o660, name)
        self.assertEqual(self.locks(), [])
        self.assertEqual(git(self.dir, "status", "--porcelain").strip(), "")
        self.assertIn("fix/1", git(self.dir, "branch", "--list", "fix/1"))

    def test_a_clone_on_its_default_branch_is_left_as_it_is(self) -> None:
        self.assertEqual(self.switch()[:2], (0, "already\n"))

    def test_a_dirty_tree_is_refused(self) -> None:
        self.on_a_fix_branch()
        Path(self.dir, "new").write_text("x")
        self.assert_refused("not clean")

    def test_a_detached_head_is_refused(self) -> None:
        git(self.dir, "switch", "-q", "--detach")
        commit(self.dir, "loose")
        self.assert_refused("detached HEAD")
        self.assertTrue(Path(self.dir, "loose").exists())

    def test_a_split_index_is_written_back_whole(self) -> None:
        self.on_a_fix_branch()
        git(self.dir, "config", "core.splitIndex", "true")
        git(self.dir, "update-index", "--split-index")
        self.assertNotEqual(git(self.dir, "rev-parse", "--shared-index-path").strip(), "")
        self.assertEqual(self.switch()[0], 0)
        # With the setting on, git splits the index again as it reads it.
        git(self.dir, "config", "--unset", "core.splitIndex")
        self.assertEqual(git(self.dir, "rev-parse", "--shared-index-path").strip(), "")
        # The new index needs none of the old shared halves.
        for shared in Path(self.dir, ".git").glob("sharedindex.*"):
            shared.unlink()
        self.assertEqual(git(self.dir, "status", "--porcelain").strip(), "")

    def add_gitlink(self) -> None:
        oid = git(self.dir, "rev-parse", "HEAD").strip()
        git(self.dir, "update-index", "--add", "--cacheinfo", f"160000,{oid},sub")
        git(self.dir, "commit", "-q", "-m", "submodule")
        os.mkdir(os.path.join(self.dir, "sub"))

    def test_a_clone_with_a_submodule_is_refused(self) -> None:
        self.on_a_fix_branch()
        self.add_gitlink()
        self.assert_refused("has submodules")

    def test_a_default_branch_with_a_submodule_is_refused(self) -> None:
        self.add_gitlink()
        git(self.dir, "switch", "-q", "-c", "fix/1", "origin/main")
        self.assert_refused("default branch has submodules")

    def test_a_symlinked_head_or_index_is_refused(self) -> None:
        self.on_a_fix_branch()
        for name in ("HEAD", "index"):
            with self.subTest(name=name):
                path = Path(self.dir, ".git", name)
                elsewhere = Path(self.tmp.name, f"other-{name}")
                elsewhere.write_bytes(path.read_bytes())
                path.unlink()
                path.symlink_to(elsewhere)
                before = elsewhere.read_bytes()
                code, out, err = self.switch()
                self.assertEqual((code, out), (1, ""), err)
                self.assertTrue(path.is_symlink())
                self.assertEqual(elsewhere.read_bytes(), before)
                path.unlink()
                path.write_bytes(before)

    def test_no_local_default_branch_is_refused(self) -> None:
        self.on_a_fix_branch()
        git(self.dir, "branch", "-q", "-D", "main")
        self.assert_refused("no local default branch")

    def test_a_lock_of_gits_is_respected(self) -> None:
        self.on_a_fix_branch()
        for name in ("index.lock", "HEAD.lock"):
            with self.subTest(name=name):
                lock = Path(self.dir, ".git", name)
                lock.write_text("theirs")
                self.assert_refused(f"{name} exists")
                # Theirs is left, ours are gone, and the work tree was not touched.
                self.assertEqual(self.locks(), [name])
                self.assertEqual(lock.read_text(), "theirs")
                self.assertTrue(Path(self.dir, "fix").exists())
                lock.unlink()


class TranscriptFileTest(unittest.TestCase):
    """What the raw file may be swapped for by the agent, which owns it."""

    ID = "1234abcd"

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name, "transcripts")
        self.dir.mkdir(mode=0o700)
        self.dir.chmod(0o700)
        self.raw = self.dir / f"{self.ID}.raw"
        self.other = Path(self.tmp.name, "other")
        self.other.write_text("private")
        patcher = mock.patch.object(agentctl, "TRANSCRIPTS_DIR", str(self.dir))
        patcher.start()
        self.addCleanup(patcher.stop)

    def export(self) -> list[bytes]:
        output: list[bytes] = []
        with mock.patch.object(agentctl, "write_raw", output.append):
            agentctl.cmd_export_transcript([self.ID], None, "/")
        return output

    def delete(self) -> int:
        return agentctl.cmd_delete_transcript([self.ID], None, "/")

    def test_a_symlink_is_not_followed(self) -> None:
        self.raw.symlink_to(self.other)
        with self.assertRaisesRegex(agentctl.Failure, "symlink"):
            self.export()
        self.assertEqual(self.delete(), 0)
        self.assertFalse(self.raw.is_symlink())
        self.assertEqual(self.other.read_text(), "private")

    def test_a_fifo_is_not_read_and_can_be_removed(self) -> None:
        os.mkfifo(self.raw)
        with self.assertRaisesRegex(agentctl.Failure, "not a regular file"):
            self.export()
        self.assertEqual(self.delete(), 0)
        self.assertFalse(self.raw.exists())

    def test_a_directory_is_neither_read_nor_removed(self) -> None:
        self.raw.mkdir()
        with self.assertRaisesRegex(agentctl.Failure, "not a regular file"):
            self.export()
        with self.assertRaisesRegex(agentctl.Failure, "is a directory"):
            self.delete()
        self.assertTrue(self.raw.is_dir())

    def test_a_hard_linked_file_is_neither_read_nor_appended_to(self) -> None:
        os.link(self.other, self.raw)
        with self.assertRaisesRegex(agentctl.Failure, "more than one link"):
            self.export()
        with self.assertRaisesRegex(agentctl.Failure, "more than one link"):
            agentctl.ensure_raw(self.ID)
        self.assertEqual(self.delete(), 0)
        self.assertEqual(self.other.read_text(), "private")

    def test_a_file_of_another_user_is_refused(self) -> None:
        self.raw.write_text("theirs")
        with (
            mock.patch.object(agentctl, "check_private_directory", lambda _path: None),
            mock.patch.object(agentctl.os, "geteuid", return_value=os.geteuid() + 1),
        ):
            with self.assertRaisesRegex(agentctl.Failure, "not owned"):
                self.export()
            with self.assertRaisesRegex(agentctl.Failure, "not owned"):
                self.delete()
            with self.assertRaisesRegex(agentctl.Failure, "of this user"):
                agentctl.ensure_raw(self.ID)
        self.assertEqual(self.raw.read_text(), "theirs")

    def test_a_failed_rename_leaves_no_temporary_file(self) -> None:
        fd = os.open(self.dir, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        with mock.patch.object(agentctl.os, "rename", side_effect=OSError("no")):
            with self.assertRaises(OSError):
                agentctl.replace_regular_file(fd, "HEAD", b"head")
        self.assertEqual(os.listdir(self.dir), [])


class TranscriptSafetyTest(unittest.TestCase):
    def test_export_missing_fifo_symlink_and_bounded_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(agentctl, "TRANSCRIPTS_DIR", directory), mock.patch.object(agentctl, "MAX_RAW_BYTES", 4):
            raw = Path(directory) / "1234abcd.raw"
            self.assertEqual(agentctl.cmd_export_transcript(["1234abcd"], None, "/"), 3)
            os.mkfifo(raw)
            with self.assertRaises(agentctl.Failure):
                agentctl.cmd_export_transcript(["1234abcd"], None, "/")
            with self.assertRaises(agentctl.Failure):
                agentctl.ensure_raw("1234abcd")
            raw.unlink()
            raw.symlink_to("missing")
            with self.assertRaises(agentctl.Failure):
                agentctl.cmd_export_transcript(["1234abcd"], None, "/")
            raw.unlink()
            raw.write_bytes(b"123456")
            output = []
            with mock.patch.object(agentctl, "write_raw", output.append):
                self.assertEqual(agentctl.cmd_export_transcript(["1234abcd"], None, "/"), 0)
            self.assertEqual(b"".join(output), b"1234")
            self.assertEqual(agentctl.cmd_delete_transcript(["1234abcd"], None, "/"), 0)
            self.assertEqual(agentctl.cmd_delete_transcript(["1234abcd"], None, "/"), 0)

    def test_replace_keeps_group_write_and_no_world_access(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            old_umask = os.umask(0o002)
            try:
                agentctl.replace_regular_file(fd, "HEAD", b"head")
                self.assertEqual(os.stat(Path(directory) / "HEAD").st_mode & 0o777, 0o660)
            finally:
                os.umask(old_umask)
                os.close(fd)

OWNERCTL_INSTALLED = "/usr/local/libexec/holt/ownerctl"


def bash_functions(path: Path, *names: str) -> str:
    """The text of these functions of a shell script."""
    source = path.read_text()
    found = []
    for name in names:
        match = re.search(rf"^{name}\(\) \{{.*?^\}}\n", source, re.MULTILINE | re.DOTALL)
        assert match is not None, f"{path.name} has no function {name}"
        found.append(match.group(0))
    return "".join(found)


class OwnerctlTest(unittest.TestCase):
    def setUp(self) -> None:
        self.ownerctl = load_script_module("ownerctl", OWNERCTL)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.socket_dir = os.path.join(self.tmp, "owner-tmux")
        os.mkdir(self.socket_dir, 0o700)
        self.ownerctl.SOCKET_DIR = self.socket_dir

    def run_main(self, argv: list[str]) -> tuple[int, str, list]:
        """main() with exec and no_new_privs recorded instead of done."""
        calls: list = []
        error = io.StringIO()
        with (
            mock.patch.object(
                self.ownerctl, "set_no_new_privs", lambda: calls.append("no_new_privs")
            ),
            mock.patch.object(self.ownerctl.os, "execve", lambda *a: calls.append(a)),
            contextlib.redirect_stderr(error),
        ):
            code = self.ownerctl.main(argv)
        return code, error.getvalue(), calls

    def test_is_an_isolated_python_script_on_the_fixed_paths(self) -> None:
        source = OWNERCTL.read_text()
        self.assertEqual(source.splitlines()[0], "#!/usr/bin/python3 -I")
        self.assertTrue(os.access(OWNERCTL, os.X_OK))
        module = load_script_module("ownerctl_paths", OWNERCTL)
        self.assertEqual(module.SOCKET_DIR, "/srv/holt/owner-tmux")
        self.assertEqual(module.TMUX, "/usr/bin/tmux")
        self.assertEqual(module.TMUX_CONF, "/etc/holt/tmux.conf")
        for forbidden in ["os.system", "os.popen", "shell=True"]:
            self.assertNotIn(forbidden, source)

    def test_refuses_everything_but_attach_with_no_argument(self) -> None:
        for argv in [
            [],
            ["ping"],
            ["Attach"],
            ["attach\n"],
            [" attach"],
            ["attach;id"],
            ["attach", ""],
            ["attach", "owner-shell"],
            ["attach", "-t", "x"],
            ["--", "attach"],
            ["--help"],
        ]:
            with self.subTest(argv=argv):
                code, error, calls = self.run_main(argv)
                self.assertEqual(code, 2)
                self.assertIn("the only commands are: attach, publish", error)
                self.assertEqual(calls, [])
                result = subprocess.run(
                    [sys.executable, "-I", str(OWNERCTL), *argv],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")

    @unittest.skipIf(os.getuid() == 0, "ownerctl refuses root")
    def test_attaches_without_starting_a_server_after_no_new_privs(self) -> None:
        with mock.patch.dict(os.environ, {"TERM": "screen-256color", "SECRET": "x", "TMUX": "y"}):
            code, _, calls = self.run_main(["attach"])
        self.assertEqual(code, 1, "execve was stubbed, so main went on")
        self.assertEqual(calls[0], "no_new_privs")
        program, args, env = calls[1]
        self.assertEqual(program, "/usr/bin/tmux")
        self.assertEqual(
            args,
            [
                "/usr/bin/tmux",
                "-N",
                "-f",
                "/etc/holt/tmux.conf",
                "-S",
                f"{self.socket_dir}/sock",
                "attach-session",
                "-t",
                "owner-shell",
            ],
        )
        self.assertEqual(
            env, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "screen-256color"}
        )
        for term in ["", "x y", "$(id)", "a" * 65]:
            with self.subTest(term=term), mock.patch.dict(os.environ, {"TERM": term}):
                self.assertEqual(self.ownerctl.attach_env()["TERM"], "xterm-256color")

    def test_refuses_root_holt_and_agent_under_any_name(self) -> None:
        ownerctl = self.ownerctl

        def account(name: str, uid: int):
            return mock.Mock(pw_name=name, pw_uid=uid)

        def no_such(name: str):
            raise KeyError(name)

        cases = [
            ("uid 0", 0, account("toor", 0), no_such),
            ("named holt", 990, account("holt", 990), no_such),
            ("named agent", 991, account("agent", 991), no_such),
            ("another name for agent", 991, account("alias", 991), lambda n: account(n, 991)),
        ]
        for label, uid, entry, by_name in cases:
            with (
                self.subTest(label),
                mock.patch.object(ownerctl.os, "getuid", return_value=uid),
                mock.patch.object(ownerctl.os, "geteuid", return_value=uid),
                mock.patch.object(ownerctl.pwd, "getpwuid", return_value=entry),
                mock.patch.object(ownerctl.pwd, "getpwnam", by_name),
            ):
                code, error, calls = self.run_main(["attach"])
                self.assertEqual((code, calls), (1, []))
                self.assertIn("will not run as root, holt or agent", error)
        with mock.patch.object(ownerctl.pwd, "getpwuid", side_effect=KeyError(1)):
            code, error, calls = self.run_main(["attach"])
            self.assertEqual((code, calls), (1, []))
            self.assertIn("no account", error)

    @unittest.skipIf(os.getuid() == 0, "ownerctl refuses root")
    def test_refuses_a_socket_folder_that_is_not_the_owners_alone(self) -> None:
        def refused(expected: str) -> None:
            code, error, calls = self.run_main(["attach"])
            self.assertEqual((code, calls), (1, []), error)
            self.assertIn(expected, error)

        for mode in [0o750, 0o770, 0o707, 0o701, 0o2710]:
            with self.subTest(mode=oct(mode)):
                os.chmod(self.socket_dir, mode)
                refused("closed to everyone else")
        os.chmod(self.socket_dir, 0o700)
        with mock.patch.object(self.ownerctl.os, "fstat") as fstat:
            fstat.return_value = mock.Mock(st_uid=os.getuid() + 1, st_mode=stat.S_IFDIR | 0o700)
            refused("must belong to this user")
        real = self.socket_dir
        link = os.path.join(self.tmp, "link")
        os.symlink(real, link)
        plain = os.path.join(self.tmp, "file")
        Path(plain).write_text("")
        for path, expected in [
            (link, "is not a real directory"),
            (plain, "is not a real directory"),
            (os.path.join(self.tmp, "missing"), "does not exist"),
        ]:
            with self.subTest(path=path):
                self.ownerctl.SOCKET_DIR = path
                refused(expected)

    @unittest.skipUnless(sys.platform == "linux", "PR_SET_NO_NEW_PRIVS is Linux's")
    def test_sets_no_new_privs_for_real(self) -> None:
        script = (
            "import importlib.machinery, sys\n"
            "m = importlib.machinery.SourceFileLoader('ownerctl', sys.argv[1]).load_module()\n"
            "m.set_no_new_privs()\n"
            "print([l for l in open('/proc/self/status') if l.startswith('NoNewPrivs')][0])\n"
        )
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", script, str(OWNERCTL)],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(result.stdout.split(), ["NoNewPrivs:", "1"])
        with mock.patch.object(self.ownerctl.ctypes, "CDLL") as libc:
            libc.return_value.prctl.return_value = -1
            with self.assertRaisesRegex(self.ownerctl.Failure, "no_new_privs"):
                self.ownerctl.set_no_new_privs()

    @unittest.skipUnless(sys.platform == "linux" and os.getuid() != 0, "needs Linux, not root")
    def test_really_execs_the_program_with_no_new_privs(self) -> None:
        fake = os.path.join(self.tmp, "tmux")
        Path(fake).write_text(
            '#!/bin/sh\nprintf "%s\\n" "$@"\ngrep NoNewPrivs /proc/self/status\nenv | sort\n'
        )
        os.chmod(fake, 0o755)
        script = (
            "import importlib.machinery, sys\n"
            "m = importlib.machinery.SourceFileLoader('ownerctl', sys.argv[1]).load_module()\n"
            "m.TMUX, m.SOCKET_DIR = sys.argv[2], sys.argv[3]\n"
            "sys.exit(m.main(['attach']))\n"
        )
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-c", script, str(OWNERCTL), fake, self.socket_dir],
            capture_output=True,
            text=True,
            check=False,
            env={"TERM": "xterm", "SECRET": "x", "PATH": "/usr/bin:/bin"},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:4], ["-N", "-f", "/etc/holt/tmux.conf", "-S"])
        self.assertIn("NoNewPrivs:\t1", lines)
        self.assertIn("TERM=xterm", lines)
        self.assertNotIn("SECRET=x", lines)


class OwnerShellSudoersTest(unittest.TestCase):
    def rules(self) -> list[str]:
        return [
            line.strip()
            for line in OWNER_SUDOERS.read_text().splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]

    def test_allows_ownerctl_attach_and_nothing_else(self) -> None:
        self.assertEqual(
            self.rules(), [f"holt ALL=(@OWNER_USER@) NOPASSWD: {OWNERCTL_INSTALLED} attach"]
        )
        for unwanted in ["*", "ALL:ALL", "(ALL", "(root", "SETENV"]:
            self.assertNotIn(unwanted, self.rules()[0])

    def test_is_rendered_with_the_owners_name_and_passes_visudo(self) -> None:
        rendered = OWNER_SUDOERS.read_text().replace("@OWNER_USER@", "aadi")
        self.assertNotIn("@", rendered)
        if shutil.which("visudo") is None:
            self.skipTest("needs visudo")
        with tempfile.NamedTemporaryFile("w", delete=False) as file:
            file.write(rendered)
        self.addCleanup(os.unlink, file.name)
        result = subprocess.run(
            ["visudo", "-cf", file.name], capture_output=True, text=True, check=False
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_server_runs_the_command_the_rule_names(self) -> None:
        server = DEPLOY.parent / "server" / "src"
        self.assertIn(
            f'OWNERCTL_PATH = "{OWNERCTL_INSTALLED}"',
            (server / "owner-shell" / "pty.ts").read_text(),
        )
        self.assertIn(
            '["-n", "-u", unixUser, OWNERCTL_PATH, "attach"]',
            (server / "owner-shell" / "pty.ts").read_text(),
        )
        self.assertIn(
            'OWNER_SHELL_SOCKET_DIR = "/srv/holt/owner-tmux"', (server / "config.ts").read_text()
        )


class OwnerShellUnitTest(unittest.TestCase):
    def test_runs_the_owners_tmux_server_in_a_unit_of_its_own(self) -> None:
        settings = unit_settings(OWNER_UNIT)
        self.assertEqual(settings["User"], ["@OWNER_USER@"])
        self.assertEqual(settings["Type"], ["forking"])
        self.assertEqual(settings["KillMode"], ["control-group"])
        self.assertEqual(settings["Restart"], ["always"])
        self.assertEqual(settings["WantedBy"], ["multi-user.target"])
        self.assertEqual(
            settings["ExecStart"],
            [
                "/usr/bin/tmux -f /etc/holt/tmux.conf -S /srv/holt/owner-tmux/sock"
                " new-session -d -s owner-shell \\; set-option -s exit-empty on"
                " \\; set-option -g remain-on-exit off"
            ],
        )
        # The owner's own shell: none of the service's sandbox, and no part of it.
        for key in ["NoNewPrivileges", "ProtectHome", "ProtectSystem", "PrivateTmp"]:
            self.assertNotIn(key, settings)
        self.assertNotIn("owner-shell", UNIT.read_text())
        self.assertNotIn("owner-tmux", UNIT.read_text())

    @unittest.skipIf(shutil.which("tmux") is None, "needs tmux")
    def test_the_command_line_gives_a_shell_that_ends_the_server_on_exit(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            socket_path = os.path.join(directory, "sock")
            env = {**os.environ, "SHELL": "/bin/sh", "TERM": "xterm-256color"}
            env.pop("TMUX", None)

            def tmux(*args: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    ["tmux", "-f", str(TMUX_CONF), "-S", socket_path, *args],
                    capture_output=True,
                    text=True,
                    check=False,
                    env=env,
                    timeout=20,
                )

            self.addCleanup(tmux, "kill-server")
            # What ownerctl runs: with no server, -N starts none.
            self.assertNotEqual(tmux("-N", "attach-session", "-t", "owner-shell").returncode, 0)
            self.assertNotEqual(tmux("-N", "list-sessions").returncode, 0)

            command = unit_settings(OWNER_UNIT)["ExecStart"][0].split()
            started = command[command.index("new-session") :]
            result = tmux(*[";" if word == "\\;" else word for word in started])
            self.assertEqual(result.returncode, 0, result.stderr)
            listed = tmux("-N", "list-sessions", "-F", "#{session_name}")
            self.assertEqual(listed.stdout.split(), ["owner-shell"])
            tmux("send-keys", "-t", "owner-shell", "exit", "Enter")
            for _ in range(200):
                if tmux("-N", "list-sessions").returncode != 0:
                    break
                time.sleep(0.05)
            else:
                self.fail("the server stayed up after the shell exited")


class OwnerShellProvisionTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(os.path.realpath(temporary.name))
        (self.tmp / "work").mkdir()
        self.config = self.tmp / "config.toml"
        self.unit = self.tmp / "holt-owner-shell.service"
        self.sudoers = self.tmp / "sudoers-holt-ownerctl"

    def enable(self, user: str = "aadi") -> None:
        self.config.write_text(f'[owner_shell]\nenabled = true\nunix_user = "{user}"\n')

    def run_step(self, **stubbed: str) -> list[str]:
        """step_owner_shell with every system call stubbed; only temporary files change."""
        stubs = r"""
set -euo pipefail
STATUS=unchanged
WARNINGS=()
die() { echo "die: $*"; exit 1; }
changed() { [[ $STATUS == skipped ]] || STATUS=changed; }
skipped() { STATUS=skipped; WARNINGS+=("$1"); }
refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }
ensure_dir() { echo "ensure_dir $*"; }
ensure_file() {
  if ! cmp -s "$1" "$2"; then
    cp "$1" "$2"
    changed
  fi
  echo "ensure_file ${*:2}"
}
id() {
  local flag= name
  [[ $1 != -* ]] || { flag=$1; shift; }
  name=$1
  grep -qw -- "$name" <<<"$KNOWN_USERS" || return 1
  case $flag in
    -u) echo "$STUB_UID" ;;
    -gn) echo "$name" ;;
    -nG) echo "$STUB_GROUPS" ;;
  esac
}
usermod() { echo "usermod $*"; }
getfacl() { printf '%s\n' "$STUB_ACL"; }
setfacl() { echo "setfacl $*"; }
# The script sends what these print to /dev/null: record on a descriptor of their own.
exec 3>&1
visudo() { echo "visudo $1" >&3; return "$STUB_VISUDO"; }
systemctl() {
  case $1 in
    is-enabled) [[ $STUB_ENABLED == 1 ]] ;;
    is-active) [[ $STUB_ACTIVE == 1 ]] ;;
    *) echo "systemctl $*" >&3 ;;
  esac
}
"""
        variables = "".join(
            f"{name}={value}\n"
            for name, value in {
                "HOLT_CONFIG": self.config,
                "OWNER_SOCKET_DIR": self.tmp / "owner-tmux",
                "OWNER_SHELL_UNIT": self.unit,
                "OWNER_SHELL_SUDOERS": self.sudoers,
                "SYSTEMD_FILES_DIR": DEPLOY / "systemd",
                "FILES_DIR": FILES,
                "TMP_DIR": self.tmp / "work",
                "OWNER": "aadi",
            }.items()
        )
        functions = bash_functions(
            PROVISION, "owner_shell_setting", "remove_owner_shell_bridge", "step_owner_shell"
        )
        script = (
            stubs
            + variables
            + functions
            + 'step_owner_shell\necho "status $STATUS"\n'
            + 'for warning in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "warning: $warning"; done\n'
        )
        env = {
            **os.environ,
            "KNOWN_USERS": "aadi sam root holt agent",
            "STUB_UID": "1000",
            "STUB_GROUPS": "aadi sudo",
            "STUB_ACL": "user::rwx",
            "STUB_VISUDO": "0",
            "STUB_ENABLED": "0",
            "STUB_ACTIVE": "0",
            **stubbed,
        }
        result = subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True, check=False, env=env
        )
        return [line.replace(str(self.tmp), "TMP") for line in result.stdout.splitlines()]

    def test_is_a_step_after_tmux_and_ownerctl_is_installed_with_the_bridge(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("step tmux step_tmux\nstep owner-shell step_owner_shell\n", source)
        self.assertIn(
            f'ensure_file "$FILES_DIR/ownerctl" {OWNERCTL_INSTALLED} root root 0755',
            bash_functions(PROVISION, "step_bridge"),
        )
        self.assertIn("HOLT_CONFIG=/etc/holt/config.toml\n", source)
        self.assertIn("OWNER_SHELL_SUDOERS=/etc/sudoers.d/holt-ownerctl\n", source)
        self.assertIn("OWNER_SOCKET_DIR=/srv/holt/owner-tmux\n", source)
        # A restart ends the owner's shell.
        self.assertNotRegex(source, r"(?m)^\s*systemctl\s+(restart|stop)\s+holt-owner-shell")

    def test_installs_nothing_while_the_shell_is_off(self) -> None:
        for label, text in [
            ("no config", None),
            ("no table", 'public_origin = "x"\n'),
            ("disabled", '[owner_shell]\nenabled = false\nunix_user = "aadi"\n'),
            ("not a boolean", '[owner_shell]\nenabled = "yes"\nunix_user = "aadi"\n'),
            ("not a table", "owner_shell = 1\n"),
        ]:
            with self.subTest(label):
                self.config.unlink(missing_ok=True)
                if text is not None:
                    self.config.write_text(text)
                self.assertEqual(self.run_step(), ["status unchanged"])
                self.assertFalse(self.unit.exists())
                self.assertFalse(self.sudoers.exists())

    def test_sets_up_the_folder_the_server_and_then_the_rule(self) -> None:
        self.enable()
        lines = self.run_step()
        self.assertEqual(
            lines,
            [
                "usermod -aG contrib aadi",
                "setfacl -m u:aadi:--x /etc/holt",
                "ensure_dir TMP/owner-tmux aadi aadi 700",
                "ensure_file TMP/holt-owner-shell.service root root 0644",
                "systemctl daemon-reload",
                "systemctl enable holt-owner-shell",
                "systemctl start holt-owner-shell",
                "visudo -cqf",
                "ensure_file TMP/sudoers-holt-ownerctl root root 0440",
                "visudo -cq",
                "status changed",
            ],
        )
        self.assertIn("User=aadi\n", self.unit.read_text())
        self.assertNotIn("@OWNER_USER@", self.unit.read_text())
        self.assertIn(
            f"holt ALL=(aadi) NOPASSWD: {OWNERCTL_INSTALLED} attach\n", self.sudoers.read_text()
        )

    def test_a_second_run_changes_and_restarts_nothing(self) -> None:
        self.enable()
        self.run_step()
        lines = self.run_step(
            STUB_GROUPS="aadi contrib",
            STUB_ACL="user:aadi:--x",
            STUB_ENABLED="1",
            STUB_ACTIVE="1",
        )
        self.assertEqual(lines[-1], "status unchanged", lines)
        self.assertFalse([line for line in lines if line.startswith("systemctl")], lines)

    def test_warns_instead_of_restarting_a_running_shell(self) -> None:
        self.enable("sam")
        self.unit.write_text("old\n")
        lines = self.run_step(STUB_ENABLED="1", STUB_ACTIVE="1")
        self.assertIn("systemctl daemon-reload", lines)
        self.assertFalse(
            [line for line in lines if re.match(r"systemctl (re)?start", line)], lines
        )
        self.assertTrue(any("restart holt-owner-shell" in line for line in lines), lines)
        self.assertTrue(any("HOLT_OWNER=sam" in line for line in lines), lines)

    def test_refuses_a_user_that_is_not_the_owners_own_login(self) -> None:
        for user in ["root", "holt", "agent", "a;id", "A", "-x", "", "x y", "ALL"]:
            with self.subTest(user=user):
                self.enable(user)
                lines = self.run_step()
                self.assertEqual(len(lines), 1, lines)
                self.assertIn("must be your own login user", lines[0])
        self.enable("nobody-here")
        self.assertIn("does not exist", self.run_step()[0])
        self.enable()
        self.assertIn("is root under another name", self.run_step(STUB_UID="0")[0])
        self.assertFalse(self.sudoers.exists())
        self.assertFalse(self.unit.exists())

    def test_installs_no_rule_that_visudo_rejects(self) -> None:
        self.enable()
        lines = self.run_step(STUB_VISUDO="1")
        self.assertIn("did not pass visudo", lines[-1])
        self.assertFalse(self.sudoers.exists())

    def test_turning_it_off_removes_the_rule_and_leaves_the_shell_running(self) -> None:
        self.config.write_text("[owner_shell]\nenabled = false\n")
        self.unit.write_text("unit\n")
        self.sudoers.write_text("rule\n")
        lines = self.run_step(STUB_ENABLED="1", STUB_ACTIVE="1")
        self.assertFalse(self.sudoers.exists())
        self.assertEqual(lines[:2], ["systemctl disable holt-owner-shell", "status changed"])
        self.assertTrue(any("systemctl stop holt-owner-shell" in line for line in lines), lines)

    def test_changes_nothing_when_the_config_cannot_be_read(self) -> None:
        self.config.write_text("[owner_shell\n")
        self.sudoers.write_text("rule\n")
        lines = self.run_step()
        self.assertEqual(lines[0], "status skipped", lines)
        self.assertIn("cannot be read as TOML", lines[1])
        self.assertTrue(self.sudoers.exists())


class VerifyBoundaryOwnerShellTest(unittest.TestCase):
    RULE = f"holt ALL=(aadi) NOPASSWD: {OWNERCTL_INSTALLED} attach"

    def run_checks(self, **overrides: str) -> list[str]:
        source = VERIFY_BOUNDARY.read_text()
        start = source.index("# begin check_owner_shell")
        block = source[start : source.index("# end check_owner_shell", start)]
        helpers = "FAILED=0\n" + "".join(
            re.search(rf"^{name}\(\).*?(?:^\}}\n|\}}\n)", source, re.MULTILINE | re.DOTALL).group(0)
            for name in ["pass", "fail", "expect_ok", "expect_fail", "as_agent_test", "as_holt_test"]
        )
        stubs = r"""
set -uo pipefail
sudo() {
  case $1 in
    sed) [[ $STUB_INSTALLED == 1 ]] && echo aadi ;;
    test) [[ $STUB_INSTALLED == 1 ]] ;;
    stat)
      case $4 in
        */ownerctl) echo "$STUB_OWNERCTL_STAT" ;;
        */owner-tmux) echo "$STUB_DIR_STAT" ;;
        /home/*) echo "$STUB_HOME_STAT" ;;
        *) echo "$STUB_RULES_STAT" ;;
      esac
      ;;
    visudo) return 0 ;;
    grep) printf '%s\n' "$STUB_RULES" ;;
  esac
}
as_agent() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ && $5 == -x ]]; then
    return "$STUB_HOME_X_RC"
  fi
  case "$*" in
    *" sudo -n -u "*) echo "$STUB_AGENT_SUDO_OUT"; return "$STUB_AGENT_SUDO_RC" ;;
    *" ls "*) echo "$STUB_LS_OUT"; return "$STUB_LS_RC" ;;
    *" tmux -S "*) echo "$STUB_TMUX_OUT"; return "$STUB_TMUX_RC" ;;
    *) return "$STUB_AGENT_CTL_RC" ;;
  esac
}
as_holt() {
  local args="$*"
  case $args in
    "sudo -n -u aadi id"*) return "$STUB_HOLT_ID_RC" ;;
    "sudo -n -l -u aadi /usr/local/libexec/holt/ownerctl attach") return "$STUB_HOLT_ATTACH_RC" ;;
    *) return "$STUB_HOLT_OTHER_RC" ;;
  esac
}
getent() {
  case "$*" in
    "group aadi") echo "aadi:x:1000:$STUB_GROUP" ;;
    "group "*) return 2 ;;
    passwd) printf '%s\n' "aadi:x:1000:1000::/home/aadi:/bin/bash" "$STUB_OTHER_USER" ;;
    *) echo "$2:x:1000:1000::/home/$2:/bin/bash" ;;
  esac
}
id() { echo aadi; }
systemctl() {
  case $1 in
    is-active) return "$STUB_UNIT_ACTIVE" ;;
    show) echo "$STUB_UNIT_USER" ;;
  esac
}
"""
        env = {
            **os.environ,
            "STUB_INSTALLED": "1",
            "STUB_OWNERCTL_STAT": "regular file 755 root:root",
            "STUB_DIR_STAT": "directory 700 aadi",
            "STUB_HOME_STAT": "directory 700 aadi aadi",
            "STUB_GROUP": "",
            "STUB_OTHER_USER": "agent:x:990:990::/home/agent:/bin/bash",
            "STUB_HOME_X_RC": "1",
            "STUB_RULES_STAT": "440 root:root",
            "STUB_RULES": self.RULE,
            "STUB_AGENT_CTL_RC": "1",
            "STUB_AGENT_SUDO_OUT": "sudo: a password is required",
            "STUB_AGENT_SUDO_RC": "1",
            "STUB_LS_OUT": "ls: cannot open directory '/home/aadi': Permission denied",
            "STUB_LS_RC": "2",
            "STUB_TMUX_OUT": "error connecting to sock (Permission denied)",
            "STUB_TMUX_RC": "1",
            "STUB_HOLT_ID_RC": "1",
            "STUB_HOLT_ATTACH_RC": "0",
            "STUB_HOLT_OTHER_RC": "1",
            "STUB_UNIT_ACTIVE": "0",
            "STUB_UNIT_USER": "aadi",
            **overrides,
        }
        result = subprocess.run(
            ["bash", "-c", stubs + helpers + block + "check_owner_shell\n"],
            capture_output=True,
            text=True,
            check=False,
            env=env,
        )
        self.assertEqual(result.stderr, "")
        return result.stdout.splitlines()

    def failed(self, **overrides: str) -> list[str]:
        return [line[6:] for line in self.run_checks(**overrides) if line.startswith("FAIL")]

    ALWAYS = [
        "PASS  ownerctl is a regular file, 0755 root:root",
        "PASS  agent cannot use ownerctl to attach",
        "PASS  sudo refuses agent ownerctl attach as aadi",
        "PASS  holt cannot run anything else as aadi",
        "PASS  nobody but aadi can enter /home/aadi",
        "PASS  agent cannot traverse /home/aadi",
        "PASS  agent cannot list /home/aadi",
    ]

    def test_is_run(self) -> None:
        self.assertIn("\n# end check_owner_shell\ncheck_owner_shell\n", VERIFY_BOUNDARY.read_text())

    def test_every_check_passes_on_a_good_box(self) -> None:
        self.assertEqual(
            self.run_checks(),
            self.ALWAYS
            + [
                "PASS  owner shell sudoers drop-in is 0440 root:root",
                "PASS  owner shell sudoers drop-in passes visudo",
                "PASS  owner shell sudoers drop-in contains only the ownerctl attach rule",
                "PASS  holt may run ownerctl attach as aadi",
                "PASS  holt may not add an argument to ownerctl attach",
                "PASS  holt may not run ownerctl with no argument",
                "PASS  /srv/holt/owner-tmux is 0700 and owned by aadi",
                "PASS  holt-owner-shell.service is running",
                "PASS  holt-owner-shell.service runs as aadi",
                "PASS  agent cannot reach the owner shell's tmux socket",
            ],
        )

    def test_still_checks_the_walls_while_the_shell_is_off(self) -> None:
        self.assertEqual(
            self.run_checks(STUB_INSTALLED="0"),
            self.ALWAYS
            + [
                "SKIP  the owner shell is off: /etc/sudoers.d/holt-ownerctl is not installed",
            ],
        )

    HOME_OPEN = "nobody but aadi can enter /home/aadi (chmod 700 /home/aadi)"

    def test_the_home_folder_ubuntu_makes_is_closed(self) -> None:
        for group in ("", "aadi"):
            with self.subTest(group=group):
                self.assertEqual(self.failed(STUB_HOME_STAT="directory 750 aadi aadi", STUB_GROUP=group), [])

    def test_each_hole_fails(self) -> None:
        cases = [
            ({"STUB_AGENT_CTL_RC": "0"}, "agent cannot use ownerctl to attach"),
            ({"STUB_AGENT_SUDO_RC": "0"}, "sudo refuses agent ownerctl attach as aadi"),
            # sudo let it through and something further on failed: still a hole.
            (
                {"STUB_AGENT_SUDO_OUT": "ownerctl: will not run"},
                "sudo refuses agent ownerctl attach as aadi",
            ),
            ({"STUB_HOLT_ID_RC": "0"}, "holt cannot run anything else as aadi"),
            ({"STUB_HOME_STAT": "directory 755 aadi aadi"}, self.HOME_OPEN),
            ({"STUB_HOME_STAT": "directory 750 aadi users"}, self.HOME_OPEN),
            ({"STUB_HOME_STAT": "directory 700 root root"}, self.HOME_OPEN),
            ({"STUB_HOME_STAT": "directory 750 aadi aadi", "STUB_GROUP": "aadi,agent"}, self.HOME_OPEN),
            (
                {"STUB_HOME_STAT": "directory 750 aadi aadi", "STUB_OTHER_USER": "x:x:990:1000::/:/bin/sh"},
                self.HOME_OPEN,
            ),
            ({"STUB_HOME_X_RC": "0"}, "agent cannot traverse /home/aadi"),
            ({"STUB_LS_RC": "0"}, "agent cannot list /home/aadi"),
            ({"STUB_HOLT_OTHER_RC": "0"}, None),
            ({"STUB_HOLT_ATTACH_RC": "1"}, "holt may run ownerctl attach as aadi"),
            ({"STUB_RULES_STAT": "644 root:root"}, "owner shell sudoers drop-in is 0440 root:root"),
            (
                {"STUB_RULES": self.RULE + "\nholt ALL=(aadi) NOPASSWD: ALL"},
                "owner shell sudoers drop-in contains only the ownerctl attach rule",
            ),
            (
                {"STUB_OWNERCTL_STAT": "regular file 775 root:root"},
                "ownerctl is a regular file, 0755 root:root",
            ),
            ({"STUB_DIR_STAT": "directory 750 aadi"}, "/srv/holt/owner-tmux is 0700 and owned by aadi"),
            ({"STUB_UNIT_ACTIVE": "3"}, "holt-owner-shell.service is running"),
            ({"STUB_UNIT_USER": "root"}, "holt-owner-shell.service runs as aadi"),
            ({"STUB_TMUX_RC": "0"}, "agent cannot reach the owner shell's tmux socket"),
            (
                {"STUB_TMUX_OUT": "no server running on sock"},
                "agent cannot reach the owner shell's tmux socket",
            ),
        ]
        for overrides, name in cases:
            with self.subTest(overrides=overrides):
                expected = (
                    [name]
                    if name is not None
                    else [
                        "holt may not add an argument to ownerctl attach",
                        "holt may not run ownerctl with no argument",
                    ]
                )
                self.assertEqual(self.failed(**overrides), expected)


CHAT_RUNNER_SOURCE = DEPLOY.parent / "agent-runner" / "runner.mjs"
CHAT_RUNNER_MODULES = ("chat-common.mjs", "chat-commands.mjs", "chat-claude.mjs", "chat-codex.mjs", "chat-gemini-tools.mjs", "chat-gemini.mjs")


def install_chat_runner_modules(folder: Path) -> None:
    for name in CHAT_RUNNER_MODULES:
        shutil.copyfile(CHAT_RUNNER_SOURCE.parent / name, folder / name)
NODE_BIN = shutil.which("node")

# A stand-in for the claude CLI: it records its arguments and the lines it is sent, and
# prints scripted stream-json lines when it is sent a user message.
FAKE_CLAUDE = r"""#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const log = path.join(__dirname, "claude.log");
fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2) }) + "\n");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  fs.appendFileSync(log, JSON.stringify({ stdin: JSON.parse(line) }) + "\n");
  const msg = JSON.parse(line);
  const say = (o) => console.log(JSON.stringify(o));
  if (msg.type === "control_request" && msg.request.subtype === "initialize")
    say({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
  if (msg.type !== "user") return;
  if (msg.message.content === "ask") {
    say({ type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm publish" } } });
    return;
  }
  say({ type: "system", subtype: "init" });
  say({ type: "assistant", message: { content: [
    { type: "thinking", thinking: "hmm" },
    { type: "text", text: "hello" },
    { type: "tool_use", id: "t1", name: "Write", input: { file_path: "a", content: "x\ny" } },
  ] } });
  say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "done" }], is_error: false }] } });
  say({ type: "rate_limit_event" });
  say({ type: "result", subtype: "success", duration_ms: 7, num_turns: 1, total_cost_usd: 0.5 });
});
"""


def run_chat_runner(
    directory: Path,
    config: dict,
    lines: list[dict],
    runner: Path = CHAT_RUNNER_SOURCE,
    pause: float = 0.0,
) -> tuple[int, list[dict], str, list[dict]]:
    """Runs the runner on a config and some lines; returns its status, events, stderr and claude's log.

    `pause` is how long to wait between lines, for a line that answers an earlier output.
    """
    assert NODE_BIN is not None
    process = subprocess.Popen(
        [NODE_BIN, "--experimental-detect-module", str(runner)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=directory,
    )
    assert process.stdin is not None
    for index, line in enumerate([config, *lines]):
        if index > 0 and pause:
            time.sleep(pause)
        try:
            process.stdin.write(json.dumps(line) + "\n")
            process.stdin.flush()
        except BrokenPipeError:
            break
    if pause:
        time.sleep(pause)
    try:
        process.stdin.close()
    except BrokenPipeError:
        pass
    stdout, stderr = process.communicate(timeout=30)
    events = [json.loads(line) for line in stdout.splitlines() if line]
    log_path = directory / "claude.log"
    log = [json.loads(line) for line in log_path.read_text().splitlines()] if log_path.exists() else []
    return process.returncode, events, stderr, log


@unittest.skipIf(NODE_BIN is None, "node is not installed")
class ChatRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(os.path.realpath(self.tmp.name))
        self.claude = self.dir / "claude"
        self.claude.write_text(FAKE_CLAUDE)
        self.claude.chmod(0o755)

    def config(self, mode: str = "draft", **extra) -> dict:
        return {
            "mode": mode,
            "command": str(self.claude),
            "args": [],
            "env": {},
            "permission": "edit",
            **extra,
        }

    def argv(self, log: list[dict]) -> list[str]:
        return log[0]["argv"]

    def test_runs_claude_in_its_streaming_json_mode_with_no_prompt_in_the_arguments(self) -> None:
        status, events, _, log = run_chat_runner(
            self.dir, self.config("draft"), [{"type": "user_message", "text": "SECRET-PROMPT-TEXT"}]
        )
        self.assertEqual(status, 0)
        argv = self.argv(log)
        for flag in ["--print", "--input-format=stream-json", "--output-format=stream-json", "--verbose"]:
            self.assertIn(flag, argv)
        self.assertNotIn("SECRET-PROMPT-TEXT", " ".join(argv))
        self.assertIn(
            {"stdin": {"type": "user", "message": {"role": "user", "content": "SECRET-PROMPT-TEXT"}}}, log
        )

    def test_turns_what_claude_prints_into_events_and_skips_what_it_does_not_know(self) -> None:
        status, events, stderr, _ = run_chat_runner(
            self.dir, self.config(), [{"type": "user_message", "text": "go"}]
        )
        self.assertEqual(status, 0)
        self.assertEqual(
            events,
            [
                {"type": "permission_applied", "level": "edit", "queued": False},
                {"type": "status", "state": "idle"},
                {"type": "status", "state": "working"},
                {"type": "assistant_thinking_summary", "summary": "hmm"},
                {"type": "assistant_text", "text": "hello"},
                {
                    "type": "tool_use",
                    "id": "t1",
                    "name": "Write",
                    "input_summary": '{"file_path":"a","content":"x\\ny"}',
                    "diff": "--- /dev/null\n+++ a\n+x\n+y",
                },
                {"type": "tool_result", "id": "t1", "ok": True, "output_summary": "done"},
                {"type": "status", "state": "idle"},
                {"type": "result", "cost": 0.5, "duration": 7, "turns": 1},
                {"type": "status", "state": "ended"},
            ],
        )
        # The unknown type is named in the log, never its payload.
        self.assertIn("skipped an event of type rate_limit_event", stderr)

    def test_draft_accepts_edits_and_asks_the_host_for_the_rest(self) -> None:
        _, _, _, log = run_chat_runner(self.dir, self.config("draft"), [])
        argv = self.argv(log)
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "acceptEdits")
        self.assertEqual(argv[argv.index("--permission-prompts") + 1], "host")
        self.assertEqual(argv[argv.index("--permission-prompt-tool") + 1], "stdio")
        self.assertNotIn("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit", argv)

    def test_a_missing_or_unknown_level_is_read_only_and_own_never_has_full_access(self) -> None:
        for mode, permission, applied, cli_mode in [
            ("draft", None, "read", "manual"),
            ("draft", "bypassPermissions", "read", "manual"),
            ("draft", "read", "read", "manual"),
            ("draft", "edit", "edit", "acceptEdits"),
            ("draft", "full", "full", "acceptEdits"),
            ("pair", "edit", "edit", "manual"),
            ("pair", "full", "full", "acceptEdits"),
            ("own", "full", "edit", "manual"),
        ]:
            with self.subTest(mode=mode, permission=permission):
                (self.dir / "claude.log").unlink(missing_ok=True)
                _, events, _, log = run_chat_runner(
                    self.dir, self.config(mode, permission=permission), []
                )
                self.assertEqual(
                    events[0], {"type": "permission_applied", "level": applied, "queued": False}
                )
                argv = self.argv(log)
                self.assertEqual(argv[argv.index("--permission-mode") + 1], cli_mode)

    def test_pair_is_manual_and_asks_the_host(self) -> None:
        _, _, _, log = run_chat_runner(self.dir, self.config("pair"), [])
        argv = self.argv(log)
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "manual")
        self.assertEqual(argv[argv.index("--permission-prompts") + 1], "host")
        self.assertEqual(argv[argv.index("--permission-prompt-tool") + 1], "stdio")
        self.assertNotIn("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit", argv)

    def test_own_is_manual_and_has_no_edit_or_write_tools(self) -> None:
        _, _, _, log = run_chat_runner(self.dir, self.config("own"), [])
        argv = self.argv(log)
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "manual")
        self.assertIn("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit", argv)

    def test_refuses_every_way_to_skip_the_permission_prompts_in_every_mode(self) -> None:
        bad_args = [
            ["--dangerously-skip-permissions"],
            ["--allow-dangerously-skip-permissions"],
            ["--permission-mode", "bypassPermissions"],
            ["--permission-mode=bypassPermissions"],
            ["--permission-mode", "acceptEdits"],
            ["--permission-mode", "auto"],
            ["--permission-mode=dontAsk"],
            ["--permission-prompts", "none"],
            ["--allowedTools", "Bash"],
            ["--allowed-tools=Bash"],
            ["--disallowed-tools="],
            ["--settings", "{}"],
            ["--bare"],
            ["--setting-sources=user"],
            ["--setting-sources", "user,project,local"],
            ["--add-dir=/"],
            ["-xp"],
            ["-p"],
            ["--print"],
            ["--output-format", "text"],
        ]
        for mode in ["draft", "pair", "own"]:
            for args in bad_args:
                with self.subTest(mode=mode, args=args):
                    status, events, _, log = run_chat_runner(
                        self.dir, self.config(mode, args=args), []
                    )
                    self.assertEqual(status, 2)
                    self.assertEqual(events[0]["type"], "error")
                    self.assertEqual(events[-1], {"type": "status", "state": "error"})
                    # claude was never started.
                    self.assertEqual(log, [])

    def test_refuses_an_unknown_mode_another_program_and_a_variable_it_does_not_know(self) -> None:
        for config in [
            self.config("yolo"),
            self.config("pair", command="/bin/sh"),
            self.config("pair", command="claude/../sh"),
            self.config("pair", command="/usr/bin/../../tmp/claude"),
            self.config("pair", env={"PATH": "/tmp/evil"}),
            self.config("pair", env={"HOLT_SESSION_TOKEN": 5}),
        ]:
            with self.subTest(config=config):
                status, events, _, log = run_chat_runner(self.dir, config, [])
                self.assertEqual(status, 2)
                self.assertEqual(events[0]["type"], "error")
                self.assertEqual(log, [])

    def test_passes_the_provider_arguments_after_its_own(self) -> None:
        _, _, _, log = run_chat_runner(self.dir, self.config("pair", args=["--model", "opus"]), [])
        self.assertEqual(self.argv(log)[-2:], ["--model", "opus"])

    def test_asks_for_permission_and_forwards_the_answer(self) -> None:
        _, events, _, log = run_chat_runner(
            self.dir,
            self.config("pair"),
            [
                {"type": "user_message", "text": "ask"},
                {"type": "permission_response", "id": "req-1", "allow": True},
                {"type": "permission_response", "id": "never-asked", "allow": True},
            ],
            pause=0.4,
        )
        self.assertIn(
            {
                "type": "permission_request",
                "id": "req-1",
                "tool": "Bash",
                "input_summary": '{"command":"npm publish"}',
                "command": "npm publish",
            },
            events,
        )
        self.assertIn({"type": "status", "state": "waiting"}, events)
        responses = [entry["stdin"] for entry in log if entry.get("stdin", {}).get("type") == "control_response"]
        self.assertEqual(
            responses,
            [
                {
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": "req-1",
                        "response": {"behavior": "allow", "updatedInput": {"command": "npm publish"}},
                    },
                }
            ],
        )

    def test_a_permission_request_carries_what_the_owner_decides_on(self) -> None:
        script = (
            "import { mapLine } from %s;\n"
            "const ask = (tool, input) => mapLine({ type: 'control_request', request_id: 'r', "
            "request: { subtype: 'can_use_tool', tool_name: tool, input } }, new Map())[0];\n"
            "console.log(JSON.stringify([\n"
            "  ask('Bash', { command: 'echo <b>x</b>' }),\n"
            "  ask('Write', { file_path: 'a.txt', content: 'hi\\n</pre>' }),\n"
            "  ask('Edit', { file_path: 'a.txt', old_string: 'x', new_string: 'y' }),\n"
            "  ask('Read', { file_path: '/etc/hosts' }),\n"
            "  ask('WebFetch', { url: 'https://example.com' }),\n"
            "]));\n"
        ) % json.dumps(CHAT_RUNNER_SOURCE.as_uri())
        result = subprocess.run(
            [str(NODE_BIN), "--input-type=module", "-e", script],
            capture_output=True,
            text=True,
            check=True,
            timeout=20,
        )
        bash, write, edit, read, other = json.loads(result.stdout)
        self.assertEqual(bash["command"], "echo <b>x</b>")
        self.assertEqual(write["file_path"], "a.txt")
        self.assertEqual(write["diff"], "--- /dev/null\n+++ a.txt\n+hi\n+</pre>")
        self.assertEqual(edit["diff"], "--- a.txt\n+++ a.txt\n@@\n-x\n+y")
        self.assertEqual({k: read[k] for k in ("tool", "file_path")}, {"tool": "Read", "file_path": "/etc/hosts"})
        self.assertNotIn("diff", read)
        self.assertNotIn("command", read)
        self.assertEqual(sorted(other), ["id", "input_summary", "tool", "type"])

    def test_denies_with_a_message(self) -> None:
        _, _, _, log = run_chat_runner(
            self.dir,
            self.config("pair"),
            [
                {"type": "user_message", "text": "ask"},
                {"type": "permission_response", "id": "req-1", "allow": False, "message": "no"},
            ],
            pause=0.4,
        )
        sent = [entry["stdin"] for entry in log if entry.get("stdin", {}).get("type") == "control_response"]
        self.assertEqual(sent[0]["response"]["response"], {"behavior": "deny", "message": "no"})

    def test_cancel_interrupts_the_turn(self) -> None:
        _, _, _, log = run_chat_runner(self.dir, self.config(), [{"type": "cancel"}])
        sent = [entry["stdin"] for entry in log if entry.get("stdin", {}).get("type") == "control_request"]
        self.assertEqual([one["request"]["subtype"] for one in sent], ["initialize", "interrupt"])

    def test_runs_as_the_extensionless_file_provision_installs(self) -> None:
        installed = self.dir / "agent-chat-runner"
        shutil.copyfile(CHAT_RUNNER_SOURCE, installed)
        install_chat_runner_modules(self.dir)
        status, events, _, _ = run_chat_runner(
            self.dir, self.config(), [{"type": "user_message", "text": "go"}], runner=installed
        )
        self.assertEqual(status, 0)
        self.assertEqual(events[1], {"type": "status", "state": "idle"})
        self.assertEqual(events[-1], {"type": "status", "state": "ended"})

    def test_reports_a_claude_that_cannot_be_started(self) -> None:
        missing = self.dir / "nowhere" / "claude"
        status, events, _, _ = run_chat_runner(self.dir, self.config(command=str(missing)), [])
        self.assertEqual(status, 2)
        self.assertIn("error", [event["type"] for event in events])
        self.assertEqual(events[-1], {"type": "status", "state": "error"})

    def test_is_small_dependency_free_and_never_uses_a_shell(self) -> None:
        for path in [CHAT_RUNNER_SOURCE, *(CHAT_RUNNER_SOURCE.parent / n for n in CHAT_RUNNER_MODULES)]:
            with self.subTest(path.name):
                source = path.read_text()
                self.assertLess(len(source.splitlines()), 1000)
                imports = re.findall(r"from \"([^\"]+)\";", source)
                for name in imports:
                    self.assertTrue(
                        name.startswith("node:") or name.removeprefix("./") in CHAT_RUNNER_MODULES,
                        name,
                    )
                self.assertNotIn("shell: true", source)
                self.assertNotIn("exec(", source)
                self.assertNotIn("execSync", source)
                self.assertNotIn("anthropic", source.lower().replace("anthropic-ai", ""))

    def test_refuses_bad_provider_model_effort_and_flag_injection(self) -> None:
        bad_configs = [
            self.config("pair", provider="codex"),
            self.config("pair", model="--dangerously-skip-permissions"),
            self.config("pair", model="-p"),
            self.config("pair", model="opus --permission-mode=bypassPermissions"),
            self.config("pair", model="opus[1m] --bare"),
            self.config("pair", effort="turbo"),
            self.config("pair", effort="--dangerously-skip-permissions"),
            self.config("pair", args=["--resume", "abc12345"]),
            self.config("pair", args=["-r", "abc12345"]),
            self.config("pair", args=["--continue"]),
            self.config("pair", args=["-c"]),
            self.config("pair", args=["--fork-session"]),
        ]
        for cfg in bad_configs:
            with self.subTest(config=cfg):
                status, events, _, log = run_chat_runner(self.dir, cfg, [])
                self.assertEqual(status, 2)
                self.assertEqual(events[0]["type"], "error")
                self.assertEqual(log, [])

    def test_takes_a_long_context_model_and_ignores_an_unknown_key(self) -> None:
        _, _, _, log = run_chat_runner(
            self.dir,
            self.config("pair", model="sonnet[1m]", resume_session_id="abcdefgh-1234"),
            [],
        )
        argv = self.argv(log)
        self.assertEqual(argv[argv.index("--model") + 1], "sonnet[1m]")
        self.assertNotIn("--resume", argv)

    def fake_cli(self, *, live: bool = True, restart_fails: bool = False) -> None:
        """A claude that logs what it gets. Without `live` it cannot change effort as it runs."""
        self.claude.write_text(
            r"""#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const log = path.join(__dirname, "claude.log");
const argv = process.argv.slice(2);
const note = (line) => fs.appendFileSync(log, JSON.stringify(line) + "\n");
note({ argv });
if (RESTART_FAILS && argv.includes("--resume") && argv.includes("high")) {
  process.stderr.write("cannot resume\n");
  process.exit(1);
}
const say = (line) => console.log(JSON.stringify(line));
const answer = (id, subtype, extra = {}) =>
  say({ type: "control_response", response: { subtype, request_id: id, ...extra } });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  note({ stdin: msg });
  if (msg.type === "control_request") {
    const { subtype, model } = msg.request;
    if (subtype === "initialize")
      return answer(msg.request_id, "success", { response: { models: [
        { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
        { value: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
        { value: "--bad-flag", displayName: "Injected" },
      ] } });
    if (subtype === "set_model")
      return model === "gone"
        ? answer(msg.request_id, "error", { error: "Model 'gone' not found", error_code: "not_found" })
        : answer(msg.request_id, "success", { response: { model: "claude-" + model } });
    if (subtype === "apply_flag_settings" && LIVE) return answer(msg.request_id, "success");
    if (subtype === "interrupt")
      return say({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", duration_ms: 1, num_turns: 1 });
    return answer(msg.request_id, "error", { error: "Unsupported control request subtype" });
  }
  if (msg.type === "control_response")
    return say({ type: "result", subtype: "success", duration_ms: 3, num_turns: 1 });
  if (msg.type !== "user") return;
  say({ type: "system", subtype: "init", session_id: "sess-12345678" });
  if (msg.message.content === "ask")
    return say({ type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm publish" } } });
  if (msg.message.content === "wait") return;
  say({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi " } } });
  say({ type: "stream_event", parent_tool_use_id: "t1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "subagent" } } });
  say({ type: "assistant", parent_tool_use_id: "t1", message: { model: "claude-haiku-5-5", content: [{ type: "text", text: "subagent words" }] } });
  say({ type: "user", message: { role: "user", content: "<local-command-stdout>Set model</local-command-stdout>" } });
  say({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "hi there" }] } });
  say({ type: "result", subtype: "success", duration_ms: 5, num_turns: 1 });
});
""".replace("LIVE", "true" if live else "false").replace(
                "RESTART_FAILS", "true" if restart_fails else "false"
            )
        )

    @staticmethod
    def spawns(log: list[dict]) -> list[list[str]]:
        return [entry["argv"] for entry in log if "argv" in entry]

    @staticmethod
    def sent(log: list[dict]) -> list[str]:
        """What reached claude, in order: a control request's subtype or a message's text."""
        out = []
        for entry in log:
            msg = entry.get("stdin")
            if msg is None:
                continue
            if msg["type"] == "control_request":
                out.append(msg["request"]["subtype"])
            elif msg["type"] == "user":
                out.append(msg["message"]["content"])
            else:
                out.append(msg["type"])
        return out

    @staticmethod
    def choose(model: str, effort: str | None) -> dict:
        return {"type": "set_model_choice", "provider": "claude", "model": model, "effort": effort}

    def test_initialize_emits_cli_models_and_folds_away_pinned_ids(self) -> None:
        self.fake_cli()
        status, events, _, _ = run_chat_runner(
            self.dir, self.config("pair"), [{"type": "initialize"}], pause=0.4
        )
        self.assertEqual(status, 0)
        self.assertEqual(
            [e["models"] for e in events if e["type"] == "models"],
            [
                [
                    {
                        "id": "opus",
                        "display_name": "Opus 5.5",
                        "resolved_model": "claude-opus-5-5",
                        "supported_efforts": ["low", "high"],
                    },
                    {
                        "id": "claude-haiku-4-5-20251001",
                        "display_name": "Haiku 4.5",
                        "overflow": True,
                        "supported_efforts": [],
                    },
                ]
            ],
        )

    def test_changes_model_and_effort_without_restarting_and_holds_messages_until_done(self) -> None:
        self.fake_cli()
        status, events, _, log = run_chat_runner(
            self.dir,
            self.config("own", model="haiku", effort="low"),
            [self.choose("opus", "high"), {"type": "user_message", "text": "hello"}],
            pause=0.4,
        )
        self.assertEqual(status, 0)
        self.assertEqual(len(self.spawns(log)), 1)
        self.assertEqual(self.sent(log), ["initialize", "set_model", "apply_flag_settings", "hello"])
        # The effort is the only setting the runner ever asks for.
        settings = [
            entry["stdin"]["request"]["settings"]
            for entry in log
            if entry.get("stdin", {}).get("request", {}).get("subtype") == "apply_flag_settings"
        ]
        self.assertEqual(settings, [{"effortLevel": "high"}])
        self.assertIn(
            {"type": "model_applied", "provider": "claude", "model": "opus", "effort": "high"},
            events,
        )
        # Partial text of the answer only: a subagent's words are not the answer.
        self.assertEqual(
            [e["text"] for e in events if e["type"] == "assistant_delta"], ["hi "]
        )
        self.assertEqual(
            [e for e in events if e["type"] == "assistant_text"],
            [{"type": "assistant_text", "text": "hi there", "model": "claude-sonnet-5-5"}],
        )

    def test_names_the_conversation_once_the_cli_holds_the_message(self) -> None:
        self.fake_cli()
        message = {"type": "user_message", "text": "hi"}
        _, events, _, _ = run_chat_runner(self.dir, self.config(), [message, message], pause=0.5)
        named = [e for e in events if e["type"] == "conversation"]
        self.assertEqual(
            named, [{"type": "conversation", "provider": "claude", "id": "sess-12345678"}]
        )
        self.assertEqual([e for e in events if e["type"] == "conversation_resumed"], [])
        self.assertLess(
            next(i for i, e in enumerate(events) if e["type"] == "assistant_text"),
            events.index(named[0]),
        )

    def test_a_continued_chat_picks_its_conversation_up_or_says_it_could_not(self) -> None:
        for effort, resumed in [("low", True), ("high", False)]:
            with self.subTest(resumed=resumed):
                (self.dir / "claude.log").unlink(missing_ok=True)
                self.fake_cli(restart_fails=True)
                _, events, _, log = run_chat_runner(
                    self.dir,
                    self.config(model="sonnet", effort=effort, resume="sess-12345678"),
                    [{"type": "user_message", "text": "hi"}],
                    pause=1.0,
                )
                first = self.spawns(log)[0]
                self.assertEqual(first[first.index("--resume") + 1], "sess-12345678")
                self.assertEqual(len(self.spawns(log)), 1 if resumed else 2)
                if not resumed:
                    self.assertNotIn("--resume", self.spawns(log)[1])
                types = [e["type"] for e in events]
                self.assertIn({"type": "conversation_resumed", "resumed": resumed}, events)
                self.assertLess(
                    types.index("conversation_resumed"),
                    events.index({"type": "status", "state": "idle"}),
                )
                self.assertIn("assistant_text", types)
                self.assertNotIn("error", types)

    def test_refuses_a_conversation_id_that_could_be_an_argument(self) -> None:
        self.fake_cli()
        for bad in ["--dangerously-skip-permissions", "a b", "", 7]:
            with self.subTest(bad=bad):
                code, events, _, log = run_chat_runner(self.dir, self.config(resume=bad), [])
                self.assertEqual(code, 2)
                self.assertEqual(events[0]["message"], "bad conversation id")
                self.assertEqual(log, [])

    def test_a_model_the_cli_does_not_have_or_a_bad_choice_is_rejected(self) -> None:
        self.fake_cli()
        _, events, _, log = run_chat_runner(
            self.dir,
            self.config("pair", model="haiku"),
            [self.choose("gone", None), self.choose("--dangerously-skip-permissions", None)],
            pause=0.4,
        )
        self.assertEqual(len(self.spawns(log)), 1)
        self.assertEqual(self.sent(log), ["initialize", "set_model"])
        rejected = [e for e in events if e["type"] == "model_rejected"]
        self.assertEqual(
            [(e["model"], e["message"]) for e in rejected],
            [("haiku", "Model 'gone' not found"), ("haiku", "invalid model")],
        )

    def test_default_is_set_on_the_running_cli_and_never_passed_as_a_flag(self) -> None:
        self.fake_cli()
        _, _, _, log = run_chat_runner(
            self.dir,
            self.config("pair", model="default", args=["--model", "opus"]),
            [{"type": "user_message", "text": "hello"}],
            pause=0.4,
        )
        self.assertNotIn("--model", self.spawns(log)[0])
        self.assertEqual(self.sent(log), ["initialize", "set_model", "hello"])

    def test_restarts_with_resume_between_turns_when_the_cli_cannot_change_effort(self) -> None:
        self.fake_cli(live=False)
        _, events, _, log = run_chat_runner(
            self.dir,
            self.config("own", model="haiku", effort="low"),
            [
                {"type": "user_message", "text": "ask"},
                # A request is waiting for the owner: the CLI must not be replaced yet.
                self.choose("opus", "high"),
                {"type": "user_message", "text": "queued"},
                {"type": "permission_response", "id": "req-1", "allow": False},
            ],
            pause=0.6,
        )
        first, second = self.spawns(log)
        self.assertNotIn("--resume", first)
        self.assertEqual(second[second.index("--resume") + 1], "sess-12345678")
        self.assertEqual(second[second.index("--model") + 1], "opus")
        self.assertEqual(second[second.index("--effort") + 1], "high")
        self.assertEqual(second[second.index("--permission-mode") + 1], "manual")
        self.assertIn("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit", second)
        # The answer reached the old CLI, and the held message the new one, after it was up.
        self.assertEqual(
            self.sent(log),
            [
                "initialize",
                "ask",
                "set_model",
                "apply_flag_settings",
                "control_response",
                # Holt's checks first, then whether the new one is up.
                "initialize",
                "initialize",
                "queued",
            ],
        )
        self.assertIn(
            {"type": "model_applied", "provider": "claude", "model": "opus", "effort": "high"},
            events,
        )

    def test_a_restart_that_fails_goes_back_to_what_worked(self) -> None:
        self.fake_cli(live=False, restart_fails=True)
        status, events, _, log = run_chat_runner(
            self.dir,
            self.config("pair", model="haiku", effort="low"),
            [
                {"type": "user_message", "text": "hello"},
                self.choose("opus", "high"),
                {"type": "user_message", "text": "after"},
            ],
            pause=1.0,
        )
        self.assertEqual(status, 0)
        spawns = self.spawns(log)
        self.assertEqual(len(spawns), 3)
        self.assertEqual(spawns[2][spawns[2].index("--model") + 1], "haiku")
        self.assertEqual(spawns[2][spawns[2].index("--effort") + 1], "low")
        rejected = [e for e in events if e["type"] == "model_rejected"]
        self.assertEqual(
            rejected,
            [
                {
                    "type": "model_rejected",
                    "provider": "claude",
                    "model": "haiku",
                    "effort": "low",
                    "message": "cannot resume",
                }
            ],
        )
        self.assertIn("after", self.sent(log))
        self.assertNotIn("error", [e["type"] for e in events])

    def test_a_stopped_turn_is_not_an_error(self) -> None:
        self.fake_cli()
        _, events, _, _ = run_chat_runner(
            self.dir,
            self.config("pair"),
            [{"type": "user_message", "text": "wait"}, {"type": "cancel"}],
            pause=0.4,
        )
        self.assertEqual([e for e in events if e["type"] == "error"], [])
        self.assertEqual([e["type"] for e in events].count("result"), 1)


class AgentctlChatStartTest(AgentctlSessionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.runner_file = os.path.realpath(self.tmp.name) + "/agent-chat-runner"
        shutil.copyfile(CHAT_RUNNER_SOURCE, self.runner_file)
        os.chmod(self.runner_file, 0o755)
        install_chat_runner_modules(Path(self.runner_file).parent)
        for name, value in [
            ("CHAT_RUNNER", self.runner_file),
            ("CHAT_RUNNER_TRUSTED_UIDS", (os.geteuid(),)),
        ]:
            patcher = mock.patch.object(agentctl, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def chat_start(self, argv: list[str] | None = None):
        calls: list[tuple] = []
        with (
            mock.patch.object(agentctl, "set_no_new_privs", lambda: calls.append(("no_new_privs",))),
            mock.patch.object(agentctl, "exec_chat_runner", lambda d, n, general=False, scratch_of=None: calls.append(("exec", d, n) + (("general",) if general else ()) + (() if scratch_of is None else (scratch_of,)))),
        ):
            result = self.call(
                ["chat-start", *(argv if argv is not None else [SESSION, self.root + "/o__r"])],
                runner=None,
            )
        return result, calls

    def test_starts_the_runner_in_the_clone_after_setting_no_new_privs(self) -> None:
        (code, out, err), calls = self.chat_start()
        # exec replaces the process, so a return here is the (fake) failure to exec.
        self.assertEqual((code, out, err), (0, "", ""))
        self.assertEqual(calls, [("no_new_privs",), ("exec", self.root + "/o__r", SESSION)])

    def test_general_marks_a_chat_in_a_project_folder_that_is_not_about_a_pick(self) -> None:
        (code, _, err), calls = self.chat_start([SESSION, self.root + "/o__r", "--general"])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(calls, [("no_new_privs",), ("exec", self.root + "/o__r", SESSION, "general")])
        scratch = f"{agentctl.CHAT_SCRATCH_ROOT}/{SESSION}"
        for folder in ("--temporary", scratch):
            (code, _, _), calls = self.chat_start([SESSION, folder, "--general"])
            self.assertEqual((code, calls), (2, []))

    def test_a_helper_names_the_chat_whose_private_folder_it_works_in(self) -> None:
        other = "holt-0a1b2c3d"
        folder = f"{agentctl.CHAT_SCRATCH_ROOT}/{other}"
        (code, _, err), calls = self.chat_start([SESSION, folder])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(calls, [("no_new_privs",), ("exec", folder, SESSION, other)])
        for bad in (folder + "/x", f"{agentctl.CHAT_SCRATCH_ROOT}/..", f"{agentctl.CHAT_SCRATCH_ROOT}/notes"):
            (code, _, _), calls = self.chat_start([SESSION, bad])
            self.assertEqual((code, calls), (2, []))

    def test_temporary_starts_the_broker_without_a_folder_and_records_none(self) -> None:
        (code, out, err), calls = self.chat_start([SESSION, "--temporary"])
        self.assertEqual((code, out, err), (0, "", ""))
        # None asks the broker for an empty temporary folder of its own.
        self.assertEqual(calls, [("no_new_privs",), ("exec", None, SESSION)])
        meta = Path(self.socket_dir) / f"{agentctl.META_FILE_PREFIX}{SESSION.removeprefix('holt-')}.json"
        self.assertEqual(json.loads(meta.read_text())["dir"], None)
        self.assertEqual(meta.stat().st_mode & 0o777, 0o600)

    def test_chat_environment_is_fixed(self) -> None:
        with mock.patch.dict(os.environ, {"HOLT_SECRET": "x", "ANTHROPIC_API_KEY": "y"}):
            env = agentctl.chat_env(SESSION)
        self.assertEqual(
            sorted(env),
            ["DISABLE_AUTOUPDATER", "HOLT_SESSION_ID", "HOME", "LANG", "LOGNAME", "PATH", "USER"],
        )
        self.assertEqual(env["HOLT_SESSION_ID"], SESSION)
        self.assertEqual(env["DISABLE_AUTOUPDATER"], "1")
        self.assertNotIn("ANTHROPIC_API_KEY", env)

    def test_arena_run_only_accepts_a_session_id(self) -> None:
        with (
            mock.patch.object(agentctl, "set_no_new_privs") as restrict,
            mock.patch.object(agentctl, "exec_chat_runner") as relay,
        ):
            for argv in ([], [SESSION, "/etc"], ["../workspace"]):
                code, _, _ = self.call(["arena-run", *argv], runner=None)
                self.assertEqual(code, 2)
            restrict.assert_not_called()
            relay.assert_not_called()

            self.assertEqual(self.call(["arena-run", SESSION], runner=None), (0, "", ""))
            restrict.assert_called_once_with()
            relay.assert_called_once_with(None, SESSION, arena=True)
            meta = Path(self.socket_dir) / f"{agentctl.META_FILE_PREFIX}{SESSION.removeprefix('holt-')}.json"
            self.assertEqual(json.loads(meta.read_text())["provider"], "arena")

    def test_an_arena_run_goes_to_the_arena_broker_and_not_the_chat_broker(self) -> None:
        self.assertEqual(agentctl.ARENA_SOCKET_DIR, "/srv/holt/arena")
        mine, theirs = socket.socketpair()
        self.addCleanup(mine.close)
        read_end, write_end = os.pipe()
        os.close(write_end)
        stdin = io.TextIOWrapper(os.fdopen(read_end, "rb"))
        self.addCleanup(stdin.close)
        with (
            mock.patch.object(agentctl, "arena_socket", return_value=contextlib.nullcontext(mine)),
            mock.patch.object(agentctl, "chat_socket") as chat,
            mock.patch.object(sys, "stdin", stdin),
        ):
            header = []
            answered = threading.Thread(target=lambda: (header.append(theirs.recv(4096)), theirs.close()))
            answered.start()
            agentctl.exec_chat_runner(None, SESSION, arena=True)
            answered.join(5)
        chat.assert_not_called()
        self.assertEqual(json.loads(header[0]), {"session_id": SESSION})

    def test_arena_check_passes_only_when_the_service_says_ready(self) -> None:
        for answer, code, printed in (
            (b'{"type": "ready"}\n', 0, "ready\n"), (b'{"type": "failed"}\n', 1, ""), (b"", 1, ""),
        ):
            mine, theirs = socket.socketpair()
            with mine, theirs:
                theirs.sendall(answer)
                theirs.shutdown(socket.SHUT_WR)
                with (
                    mock.patch.object(agentctl, "arena_socket", return_value=contextlib.nullcontext(mine)),
                    mock.patch.object(agentctl, "set_no_new_privs"),
                ):
                    got, out, _ = self.call(["arena-check"], runner=None)
                self.assertEqual((got, out), (code, printed), answer)
                self.assertEqual(json.loads(theirs.recv(4096)), {"check_sandbox": True})
        with mock.patch.object(agentctl, "arena_socket") as connect:
            self.assertEqual(self.call(["arena-check", SESSION], runner=None)[0], 2)
            for argv in ([], ["pi"], ["claude", "600"]):
                self.assertEqual(self.call(["arena-ready", *argv], runner=None)[0], 2, argv)
            connect.assert_not_called()
        with mock.patch.object(agentctl, "ARENA_BROKER", "/nonexistent"), \
                mock.patch.object(agentctl, "set_no_new_privs"):
            self.assertEqual(self.call(["arena-check"], runner=None)[0], 1)

    def test_arena_ready_passes_the_services_answer_on(self) -> None:
        answer = b'{"type": "not_ready", "reason": "login_unavailable"}\n'
        mine, theirs = socket.socketpair()
        with mine, theirs, mock.patch.object(agentctl, "set_no_new_privs"), \
                mock.patch.object(agentctl, "arena_socket", return_value=contextlib.nullcontext(mine)):
            theirs.sendall(answer)
            self.assertEqual(self.call(["arena-ready", "codex"], runner=None)[:2], (0, answer.decode()))
            self.assertEqual(json.loads(theirs.recv(4096)), {"ready": "codex"})

    def test_refuses_bad_names_directories_and_argument_counts(self) -> None:
        os.symlink(self.root + "/o__r", self.root + "/linked")
        os.mkdir(self.root + "/o__r/inner")
        for argv in [
            [],
            [SESSION],
            [SESSION, self.root + "/o__r", "extra"],
            ["holt-ABCDEFGH", self.root + "/o__r"],
            ["holt-123", self.root + "/o__r"],
            ["../../x", self.root + "/o__r"],
            [SESSION, "/etc"],
            [SESSION, self.root],
            [SESSION, self.root + "/linked"],
            [SESSION, self.root + "/o__r/inner"],
            [SESSION, self.root + "/o__r/../o__r"],
            [SESSION, "o__r"],
            [SESSION, self.root + "/missing"],
        ]:
            with self.subTest(argv=argv):
                (code, _, _), calls = self.chat_start(argv)
                self.assertIn(code, (1, 2))
                self.assertEqual(calls, [])

    def test_refuses_a_runner_that_is_not_root_owned_or_is_writable(self) -> None:
        os.chmod(self.runner_file, 0o775)
        (code, _, err), calls = self.chat_start()
        self.assertEqual(code, 1)
        self.assertIn("nobody else can write", err)
        self.assertEqual(calls, [])
        os.chmod(self.runner_file, 0o755)
        with mock.patch.object(agentctl, "CHAT_RUNNER_TRUSTED_UIDS", (0,) if os.geteuid() != 0 else (1,)):
            (code, _, _), calls = self.chat_start()
        self.assertEqual(code, 1)
        self.assertEqual(calls, [])

    def test_reads_neither_standard_input_nor_the_environment_for_its_arguments(self) -> None:
        source = AGENTCTL.read_text()
        body = source[source.index("def cmd_chat_start") : source.index("def cmd_stop")]
        self.assertNotIn("stdin", body)
        self.assertNotIn("subprocess", body)
        self.assertNotIn("os.environ", body)
        self.assertIn("chat-start", AGENTCTL.read_text().split('"""')[1])
        self.assertIn("agentctl chat-start", agentctl.USAGE)
        self.assertIn('"chat-start": cmd_chat_start,', source)


class AgentctlChatWorkTest(AgentctlSessionTestCase):
    """`chat-work` and `chat-work-stop` only relay to the chat broker (agent-chat-broker)."""

    def broker(self, answer: bytes, hold: threading.Event | None = None):
        mine, theirs = socket.socketpair()
        self.addCleanup(mine.close)
        heard = []

        def serve() -> None:
            with theirs:
                heard.append(theirs.makefile("rb").readline())
                theirs.sendall(answer)
                if hold is not None:
                    hold.wait(5)

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)

        @contextlib.contextmanager
        def connected():
            yield mine

        return mock.patch.object(agentctl, "chat_socket", connected), heard

    def test_stop_sends_one_checked_request_and_prints_the_answer(self) -> None:
        for answer, printed in [(b'{"result": "stopped"}\n', "stopped\n"), (b'{"result": "gone"}\n', "gone\n")]:
            patched, heard = self.broker(answer)
            with patched, mock.patch.object(agentctl, "set_no_new_privs"):
                code, out, _ = self.call(["chat-work-stop", SESSION, "123-456"], runner=None)
            self.assertEqual((code, out), (0, printed))
            self.assertEqual(json.loads(heard[0]), {"work": "stop", "session_id": SESSION, "id": "123-456"})

    def test_stop_refuses_bad_arguments_and_answers(self) -> None:
        with mock.patch.object(agentctl, "chat_socket") as connect:
            for argv in ([], [SESSION], [SESSION, "0-1"], [SESSION, "1-2;id"], ["holt-x", "1-2"], [SESSION, "1-2", "x"]):
                code, _, _ = self.call(["chat-work-stop", *argv], runner=None)
                self.assertEqual(code, 2)
            self.assertEqual(self.call(["chat-work", "x"], runner=None)[0], 2)
            connect.assert_not_called()
        patched, _ = self.broker(b'{"result": "killed everything"}\n')
        with patched, mock.patch.object(agentctl, "set_no_new_privs"):
            code, out, _ = self.call(["chat-work-stop", SESSION, "1-2"], runner=None)
        self.assertEqual((code, out), (1, ""))

    def test_watch_relays_the_broker_until_standard_input_closes(self) -> None:
        hold = threading.Event()
        self.addCleanup(hold.set)
        patched, heard = self.broker(b'{"type":"work","chats":{}}\n', hold)
        read_end, write_end = os.pipe()
        out_read, out_write = os.pipe()
        stdin = io.TextIOWrapper(os.fdopen(read_end, "rb"))
        stdout = io.TextIOWrapper(os.fdopen(out_write, "wb"))
        with patched, mock.patch.object(agentctl, "set_no_new_privs"), \
                mock.patch.object(sys, "stdin", stdin), mock.patch.object(sys, "stdout", stdout):
            done = []
            thread = threading.Thread(
                target=lambda: done.append(agentctl.main(["chat-work"], runner=None, root=self.root))
            )
            thread.start()
            with os.fdopen(out_read, "rb") as relayed:
                self.assertEqual(relayed.readline(), b'{"type":"work","chats":{}}\n')
                # The broker is still there: only Holt going away ends the relay.
                thread.join(0.3)
                self.assertTrue(thread.is_alive())
                os.close(write_end)
                thread.join(5)
        stdin.close()
        stdout.close()
        self.assertEqual(done, [0])
        self.assertEqual(json.loads(heard[0]), {"work": "watch"})


class ChatRunnerProvisionTest(unittest.TestCase):
    def test_installs_the_runner_root_owned_beside_agentctl(self) -> None:
        source = PROVISION.read_text()
        self.assertIn(
            'ensure_file "$REPO_ROOT/agent-runner/runner.mjs" '
            "/usr/local/libexec/holt/agent-chat-runner root root 0755",
            source,
        )
        self.assertTrue(CHAT_RUNNER_SOURCE.exists())

    def test_the_sudoers_rule_does_not_name_the_runner(self) -> None:
        self.assertNotIn("chat-runner", SUDOERS.read_text())
        self.assertNotIn("chat-runner", "".join(
            line for line in SUDOERS.read_text().splitlines() if not line.startswith("#")
        ))

    def test_the_boundary_check_looks_at_the_runner(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("CHAT_RUNNER=/usr/local/libexec/holt/agent-chat-runner", text)
        self.assertIn("agent-chat-runner is a regular file, 0755 root:root", text)
        self.assertIn('expect_fail "holt cannot run agent-chat-runner as agent"', text)


CODEX_GUARD = FILES / "holt-codex-guard"
CODEX_REQUIREMENTS = FILES / "codex-requirements.toml"
CODEX_RUNNER = CHAT_RUNNER_SOURCE.parent / "chat-codex.mjs"

# A stand-in for guard.py: it refuses `git push` and any path under /secret, records what it
# was asked, and can be made to crash or hang.
FAKE_GUARD = """
import json, os, sys, time
event = json.load(sys.stdin)
with open(__file__ + ".log", "a") as log:
    log.write(json.dumps(event) + "\\n")
text = json.dumps(event["tool_input"])
if "crash" in text:
    raise RuntimeError("boom")
if "hang" in text:
    time.sleep(30)
if "git push" in text or "/secret" in text:
    print("pushes are done by the owner", file=sys.stderr)
    sys.exit(2)
"""


class CodexGuardTest(unittest.TestCase):
    """deploy/files/holt-codex-guard: the guard of Codex chats. Nothing but a clean yes runs."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.dir = Path(temporary.name)
        self.guard = self.dir / "guard.py"
        self.guard.write_text(FAKE_GUARD)
        self.module = load_script_module("holt_codex_guard_test", CODEX_GUARD)

    def run_guard(self, event: object, guard: Path | None = None) -> tuple[int, str]:
        raw = event if isinstance(event, bytes) else json.dumps(event).encode()
        stderr = io.StringIO()
        with (
            mock.patch.object(self.module, "GUARD", str(guard or self.guard)),
            mock.patch.object(self.module, "PYTHON", sys.executable),
            mock.patch.object(self.module, "TIMEOUT", 3),
            mock.patch.object(self.module.sys, "stdin", mock.Mock(buffer=io.BytesIO(raw))),
            contextlib.redirect_stderr(stderr),
        ):
            return self.module.main(), stderr.getvalue()

    def asked(self) -> list[dict]:
        log = Path(str(self.guard) + ".log")
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def event(self, name: str, tool_input: dict, cwd: str = "/work") -> dict:
        return {"hook_event_name": "PreToolUse", "tool_name": name, "tool_input": tool_input, "cwd": cwd}

    def test_a_command_goes_to_the_guard_as_claude_would_send_it_with_its_folder(self) -> None:
        self.assertEqual(self.run_guard(self.event("Bash", {"command": "ls"}))[0], 0)
        self.assertEqual(
            self.asked(),
            [{"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": {"command": "ls"}, "cwd": "/work"}],
        )
        for event in (
            self.event("Bash", {"command": "git push"}),
            self.event("Bash", {"command": ["bash", "-lc", "git push"]}),
            self.event("exec_command", {"cmd": "git push"}),
        ):
            status, said = self.run_guard(event)
            self.assertEqual(status, 2, event)
            self.assertIn("pushes are done by the owner", said)

    def test_general_chat_guard_with_no_contribution_environment(self) -> None:
        root = os.environ.get("OSS_SCOUT_DIR")
        if not root or not (Path(root) / "guard" / "guard.py").is_file():
            self.skipTest("oss-scout checkout not found")
        guard = Path(root) / "guard" / "guard.py"
        with mock.patch.dict(os.environ, {"PATH": "/usr/bin:/bin", "HOME": str(self.dir)}, clear=True):
            for command, expected in (("true", 0), ("git push", 2), ("gh issue create", 2)):
                with self.subTest(command=command):
                    event = self.event("Bash", {"command": command}, "/srv/agent/chat-workspaces/holt-abcdef12")
                    self.assertEqual(self.run_guard(event, guard)[0], expected)
            self.assertEqual(self.run_guard(self.event("Bash", {"command": "true"}), self.dir / "missing")[0], 2)

    def test_a_patch_is_checked_file_by_file_and_one_that_names_none_is_refused(self) -> None:
        patch = "*** Begin Patch\n*** Add File: a.txt\n+git push\n*** Update File: /other/b\n*** Move to: c\n*** End Patch"
        # What a patch writes is not a command: only its files are checked, as for Claude's Edit.
        self.assertEqual(self.run_guard(self.event("apply_patch", {"command": patch}))[0], 0)
        self.assertEqual(
            [(e["tool_name"], e["tool_input"]["file_path"]) for e in self.asked()],
            [("Edit", "/work/a.txt"), ("Edit", "/other/b"), ("Edit", "/work/c")],
        )
        bad = "*** Begin Patch\n*** Delete File: /secret/x\n*** End Patch"
        self.assertEqual(self.run_guard(self.event("apply_patch", {"command": bad}))[0], 2)
        for patch in ("", "nothing", "*** Add File: "):
            self.assertEqual(self.run_guard(self.event("apply_patch", {"command": patch}))[0], 2, patch)

    def test_other_tools_are_checked_and_a_plan_is_not_text_to_trip_on(self) -> None:
        self.assertEqual(self.run_guard(self.event("update_plan", {"plan": "git push later"}))[0], 0)
        self.assertEqual(self.run_guard(self.event("view_image", {"path": "/secret/a.png"}))[0], 2)
        self.assertEqual(self.run_guard(self.event("mcp__x__y", {"q": "git push"}))[0], 2)

    def test_anything_short_of_a_clean_yes_is_refused_with_a_reason(self) -> None:
        cases = {
            "not json": b"{",
            "not an object": [1],
            "no tool": {"tool_input": {}, "cwd": "/work"},
            "no folder": {"tool_name": "Bash", "tool_input": {"command": "ls"}},
            "no command": self.event("Bash", {}),
            "a guard that crashes": self.event("Bash", {"command": "crash"}),
            "a guard that hangs": self.event("Bash", {"command": "hang"}),
        }
        for name, event in cases.items():
            with self.subTest(name):
                status, said = self.run_guard(event)
                self.assertEqual(status, 2)
                self.assertIn("Holt guard", said)
        status, said = self.run_guard(self.event("Bash", {"command": "ls"}), self.dir / "missing.py")
        self.assertEqual((status, "not installed" in said), (2, True))


class CodexChatDeployTest(unittest.TestCase):
    """The managed requirements, the unit and the scripts that hold Codex chats."""

    def test_the_requirements_leave_no_way_to_turn_the_sandbox_or_the_guard_off(self) -> None:
        import tomllib

        requirements = tomllib.loads(CODEX_REQUIREMENTS.read_text())
        self.assertIs(requirements["allow_managed_hooks_only"], True)
        self.assertEqual(requirements["allowed_approval_policies"], ["untrusted", "on-request"])
        self.assertEqual(requirements["allowed_approvals_reviewers"], ["user"])
        self.assertEqual(requirements["allowed_sandbox_modes"], ["read-only", "workspace-write"])
        self.assertEqual(requirements["mcp_servers"], {})
        self.assertIs(requirements["allow_login_shell"], False)
        for name, pinned in {"hooks": True, "unified_exec": False, "apps": False, "plugins": False, "shell_snapshot": False}.items():
            self.assertIs(requirements["features"][name], pinned, name)
        hooks = requirements["hooks"]["PreToolUse"]
        self.assertEqual([group["matcher"] for group in hooks], ["*"])
        source = CODEX_RUNNER.read_text()
        common = (CODEX_RUNNER.parent / "chat-common.mjs").read_text()
        guard = re.search(r'^export const GUARD = "([^"]+)";', common, re.MULTILINE)
        command = re.search(r"^export const HOOK_COMMAND = `([^`]+)`;", source, re.MULTILINE)
        assert guard is not None and command is not None
        self.assertEqual(guard.group(1), "/usr/local/lib/holt/codex/run-guard")
        self.assertEqual(
            hooks[0]["hooks"][0]["command"], command.group(1).replace("${GUARD}", guard.group(1))
        )
        # A guard that dies in any way must still block.
        self.assertIn("|| { echo 'Holt guard: refused' >&2; exit 2; }", hooks[0]["hooks"][0]["command"])

    def test_no_codex_flag_or_policy_turns_the_sandbox_off(self) -> None:
        source = CODEX_RUNNER.read_text()
        code = "\n".join(
            line for line in source.splitlines() if not line.lstrip().startswith(("*", "/*", "//"))
        )
        for bad in ("danger-full-access", "dangerFullAccess", "dangerously", "--yolo", "--full-auto", "acceptForSession", "Amendment"):
            self.assertNotIn(bad, code)

    def test_the_chat_unit_lets_the_sandbox_start_and_sees_holts_requirements(self) -> None:
        settings = unit_settings(DEPLOY / "systemd" / "holt-chat.service")
        self.assertEqual(settings["RestrictAddressFamilies"], ["AF_UNIX AF_INET AF_INET6 AF_NETLINK"])
        self.assertEqual(
            settings["BindReadOnlyPaths"],
            [
                "-/usr/local/lib/holt/codex:/etc/codex",
                "-/usr/local/lib/holt/gemini/hooks.json:/home/agent/.gemini/config/hooks.json",
            ],
        )
        self.assertEqual(settings["NoNewPrivileges"], ["yes"])

    def test_provision_installs_the_guard_the_requirements_and_the_sandbox(self) -> None:
        source = PROVISION.read_text()
        step = bash_functions(PROVISION, "step_codex_chat")
        self.assertIn('ensure_file "$FILES_DIR/holt-codex-guard" "$CODEX_CHAT_DIR/run-guard" root root 0755', step)
        self.assertIn('ensure_file "$FILES_DIR/codex-requirements.toml" "$CODEX_CHAT_DIR/requirements.toml" root root 0644', step)
        self.assertIn("CODEX_CHAT_DIR=/usr/local/lib/holt/codex\n", source)
        self.assertIn("step agentctl-bridge step_bridge\nstep codex-chat step_codex_chat\n", source)
        self.assertIn(" bubblewrap\n", bash_functions(PROVISION, "step_packages"))
        bridge = bash_functions(PROVISION, "step_bridge")
        self.assertIn("for module in " + " ".join(CHAT_RUNNER_MODULES) + "; do", bridge)
        self.assertLess(bridge.index("for module in"), bridge.index("agent-chat-runner root"))

    def test_the_folders_that_the_services_mount_are_made_as_agent(self) -> None:
        step = bash_functions(PROVISION, "step_gemini_chat")
        self.assertLess(PROVISION.read_text().index("\nstep gemini-chat "), PROVISION.read_text().index("\nstep holt-service "))
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            script = f"""set -euo pipefail
FILES_DIR=; GEMINI_CHAT_DIR=; AGENT_HOME={home}
ensure_dir() {{ :; }}; ensure_file() {{ :; }}
die() {{ echo "died: $*"; exit 1; }}
changed() {{ echo changed; }}
runuser() {{ [[ "$1 $2 $3" == "-u agent --" ]] || die "$*"; shift 3; "$@"; }}
{step}
step_gemini_chat
"""
            run = lambda: subprocess.run(["bash", "-c", script], capture_output=True, text=True)
            self.assertEqual(run().stdout, "changed\n")
            for name in (".claude", ".codex", ".gemini/config"):
                self.assertEqual((home / name).stat().st_mode & 0o7777, 0o700, name)
            self.assertEqual((run().returncode, run().stdout), (0, ""))
            (home / ".codex").rmdir()
            (home / ".codex").symlink_to(home / ".claude")
            self.assertEqual(run().returncode, 1)

    def test_only_arena_gets_the_external_sandbox_and_nothing_else_differs(self) -> None:
        step = bash_functions(PROVISION, "step_codex_chat")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(
                ["bash", "-euc", f"""
FILES_DIR={FILES}; CODEX_CHAT_DIR={root}/codex; ARENA_CODEX_DIR={root}/arena/codex; CODEX_SYSTEM_DIR={root}; TMP_DIR={root}
WARNINGS=()
ensure_dir() {{ [[ $1 != {root}* ]] || install -d -m "$4" "$1"; }}
ensure_file() {{ install -m "$5" "$1" "$2"; }}
refuse_symlink() {{ :; }}
runuser() {{ :; }}
{step}
step_codex_chat
"""],
                check=True,
            )
            self.assertEqual((root / "arena").stat().st_mode & 0o777, 0o700)
            chat = (root / "codex/requirements.toml").read_text()
            arena = (root / "arena/codex/requirements.toml").read_text()
        self.assertEqual(chat, CODEX_REQUIREMENTS.read_text())
        [line] = [line for line in chat.splitlines() if line.startswith("allowed_sandbox_modes")]
        self.assertEqual(
            arena, chat.replace(line, 'allowed_sandbox_modes = ["read-only", "workspace-write", "external-sandbox"]')
        )
        self.assertIn("ARENA_CODEX_DIR=/usr/local/lib/holt/arena/codex\n", PROVISION.read_text())
        for unit in (DEPLOY / "systemd").iterdir():
            seen = "holt/arena/codex" in unit.read_text()
            self.assertEqual(seen, unit.name == "holt-arena.service", unit.name)

    def test_the_broker_agentctl_and_the_boundary_check_hold_the_modules_like_the_runner(self) -> None:
        broker = load_script_module("agent_chat_broker_modules_test", FILES / "agent-chat-broker")
        self.assertEqual(broker.RUNNER_MODULES, CHAT_RUNNER_MODULES)
        agentctl = load_script_module("agentctl_modules_test", AGENTCTL)
        self.assertEqual(agentctl.CHAT_RUNNER_MODULES, CHAT_RUNNER_MODULES)
        with tempfile.TemporaryDirectory() as directory:
            runner = Path(directory) / "agent-chat-runner"
            runner.write_text("x")
            install_chat_runner_modules(Path(directory))
            for path in Path(directory).iterdir():
                path.chmod(0o644)
            with (
                mock.patch.object(agentctl, "CHAT_RUNNER", str(runner)),
                mock.patch.object(agentctl, "CHAT_RUNNER_TRUSTED_UIDS", (os.geteuid(),)),
            ):
                agentctl.check_chat_runner()
                (Path(directory) / "chat-codex.mjs").chmod(0o664)
                with self.assertRaises(agentctl.Failure):
                    agentctl.check_chat_runner()
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("for module in " + " ".join(CHAT_RUNNER_MODULES) + "; do", text)
        self.assertIn('expect_fail "the Codex guard refuses a push" codex_guard "git push"', text)


class ChatHardeningTest(unittest.TestCase):
    def test_service_hardening(self) -> None:
        settings = unit_settings(DEPLOY / "systemd" / "holt-chat.service")
        for key, value in {"User": "agent", "NoNewPrivileges": "yes", "PrivateTmp": "yes", "ProtectHome": "tmpfs", "BindPaths": "/home/agent", "ProtectSystem": "strict"}.items():
            self.assertEqual(settings[key], [value])
        self.assertIn("/srv/holt/chat", settings["ReadWritePaths"][0].split())
        self.assertEqual(settings["ProtectKernelTunables"], ["yes"])
        self.assertNotIn("/srv/holt/arena-logs", settings["ReadWritePaths"][0].split())
        self.assertIn("/srv/agent/oss-contrib", settings["ReadWritePaths"][0].split())
        self.assertNotIn("/srv/holt/oss-contrib", settings["ReadWritePaths"][0].split())
        self.assertIn("DISABLE_AUTOUPDATER=1", settings["Environment"])
        self.assertIn("'DISABLE_AUTOUPDATER': '1'", (FILES / "agent-chat-broker").read_text())

    def test_the_arena_service_is_as_hard_as_the_chat_service_but_for_one_setting(self) -> None:
        chat = unit_settings(DEPLOY / "systemd" / "holt-chat.service")
        arena = unit_settings(DEPLOY / "systemd" / "holt-arena.service")
        # ProtectHome=tmpfs alone leaves them writable on Ubuntu 24.04.
        self.assertEqual(arena["TemporaryFileSystem"], ["/home:ro /root:ro /run/user:ro"])
        # What says who runs what and where; compared one by one below.
        own = {"Description", "ExecStart", "Environment", "SupplementaryGroups", "BindPaths",
               "BindReadOnlyPaths", "ReadWritePaths", "InaccessiblePaths"}
        for key in chat.keys() - own - {"ProtectKernelTunables"}:
            self.assertEqual(arena.get(key), chat[key], key)
        # On, the kernel refuses the sandbox a /proc of its own (#151).
        self.assertNotIn("ProtectKernelTunables", arena)
        self.assertEqual(arena["ReadOnlyPaths"], ["/sys/devices /sys/fs /sys/kernel /sys/module -/sys/firmware -/sys/power"])
        self.assertNotIn("SupplementaryGroups", arena)
        # The sign-ins that its runs share with chats; nothing else of agent's home.
        self.assertEqual(arena["BindPaths"], ["-/home/agent/.claude -/home/agent/.codex"])
        self.assertEqual(
            arena["BindReadOnlyPaths"], ["/home/agent", "-/usr/local/lib/holt/arena/codex:/etc/codex"]
        )
        self.assertEqual(
            arena["ReadWritePaths"],
            ["/srv/holt/arena /srv/holt/arena-logs -/home/agent/.claude -/home/agent/.codex"],
        )
        self.assertLessEqual(set(chat["InaccessiblePaths"][0].split()), set(arena["InaccessiblePaths"][0].split()))

    def test_verify_boundary_asks_the_arena_service_itself_for_the_sandbox(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn('as_agent "$AGENTCTL" arena-check\n', text)
        self.assertIn("show -p ProtectKernelTunables --value holt-chat", text)

    def test_chat_start_refuses_runner_symlink(self) -> None:
        agentctl = load_script_module("agentctl_chat_test", AGENTCTL)
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "runner"
            target.write_text("runner")
            link = Path(directory) / "link"
            link.symlink_to(target)
            with mock.patch.object(agentctl, "CHAT_RUNNER", str(link)):
                with self.assertRaises(agentctl.Failure):
                    agentctl.check_chat_runner()

@unittest.skipIf(NODE_BIN is None, "node is not installed")
class ChatBrokerTeardownTest(unittest.TestCase):
    def test_socket_close_and_runner_exit_kill_the_group(self) -> None:
        # Adopt the runner's orphaned descendants so this test can reap them
        # even when container PID 1 does not reap children.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(36, 1, 0, 0, 0) != 0:
            self.skipTest("Linux child subreaper unavailable")
        self.addCleanup(lambda: libc.prctl(36, 0, 0, 0, 0))
        broker = load_script_module("agent_chat_broker_test", FILES / "agent-chat-broker")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runner = root / "runner.mjs"
            runner.write_text('''
import { spawn } from "node:child_process";
if (process.argv[2] === "child") {
  process.on("SIGTERM", () => {});
  const grandchild = spawn(process.execPath, [process.argv[1], "grandchild"], {stdio: "inherit"});
  console.log(JSON.stringify({child: process.pid, grandchild: grandchild.pid}));
  setInterval(() => {}, 1000);
} else if (process.argv[2] === "grandchild") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else {
  if (process.env.HOLT_CHAT_BROKER !== "1") process.exit(3);
  spawn(process.execPath, [process.argv[1], "child"], {stdio: "inherit"});
  setInterval(() => {}, 1000);
}
''')
            runner.chmod(0o755)
            install_chat_runner_modules(root)
            actual_lstat = os.lstat
            def trusted(path):
                info = actual_lstat(path)
                return type("Info", (), {"st_mode": info.st_mode, "st_uid": 0})()
            for kill_runner in (False, True):
                with self.subTest(kill_runner=kill_runner):
                    path = str(root / "sock")
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
                        server.bind(path)
                        server.listen(1)
                        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                            client.settimeout(5)
                            client.connect(path)
                            conn, _ = server.accept()
                            with (
                                mock.patch.object(broker, "NODE", NODE_BIN),
                                mock.patch.object(broker, "RUNNER", str(runner)),
                                mock.patch.object(broker, "checked_directory", side_effect=lambda _: os.open(directory, os.O_RDONLY)),
                                mock.patch.object(broker.os, "lstat", side_effect=trusted),
                            ):
                                thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
                                thread.start()
                                client.sendall(b'{"session_id":"holt-0123abcd","dir":"/ignored"}\n')
                                data = b""
                                while not data.endswith(b"\n"):
                                    chunk = client.recv(4096)
                                    if not chunk:
                                        self.fail(f"broker closed connection before sending PIDs (received {data!r})")
                                    data += chunk
                                pids = json.loads(data)
                                if kill_runner:
                                    os.kill(os.getpgid(pids["child"]), signal.SIGKILL)
                                else:
                                    client.close()
                                thread.join(5)
                                self.assertFalse(thread.is_alive())
                                client.close()
                                for pid in pids.values():
                                    for _ in range(100):
                                        try:
                                            reaped, _ = os.waitpid(pid, os.WNOHANG)
                                            if reaped == pid: break
                                        except ChildProcessError:
                                            break
                                        time.sleep(0.02)
                                    with self.assertRaises(ProcessLookupError):
                                        os.kill(pid, 0)
                    os.unlink(path)


class ChatServiceChangeTest(unittest.TestCase):
    """provision.sh never restarts holt-chat (that ends the chats): it says so instead."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(os.path.realpath(temporary.name))
        self.unit = self.tmp / "holt-chat.service"
        self.arena_unit = self.tmp / "holt-arena.service"
        shutil.copy(DEPLOY / "systemd" / "holt-arena.service", self.arena_unit)
        self.broker = self.tmp / "agent-chat-broker"
        self.state = self.tmp / "state"

    def run_script(self, body: str, functions: tuple[str, ...], **env: str) -> list[str]:
        stubs = r"""
set -euo pipefail
WARNINGS=()
CHAT_BROKER_CHANGED=${CHAT_BROKER_CHANGED:-0}
ARENA_BROKER_CHANGED=${ARENA_BROKER_CHANGED:-0}
changed() { :; }
refuse_symlink() { :; }
ensure_dir() { :; }
ensure_file() { cmp -s "$1" "$2" || cp "$1" "$2"; }
visudo() { return 0; }
systemctl() {
  case $1 in
    is-active)
      [[ $3 != holt ]] || return "${STUB_HOLT_STOPPED:-0}"
      [[ ${STUB_ACTIVE:-0} == 1 ]] ;;
    is-enabled) return 0 ;;
    *) echo "systemctl $*" ;;
  esac
}
"""
        variables = (
            f"SYSTEMD_FILES_DIR={DEPLOY / 'systemd'}\nFILES_DIR={FILES}\n"
            f"SCRIPT_DIR={DEPLOY}\nREPO_ROOT={DEPLOY.parent}\n"
            f"CHAT_UNIT={self.unit}\nCHAT_BROKER_INSTALLED={self.broker}\n"
            f"ARENA_BROKER_INSTALLED={self.tmp / 'arena_broker.py'}\nARENA_UNIT={self.arena_unit}\n"
            "HOLT_HOOK=/dev/null\nHOLT_UNUSED=1\n"
        )
        script = stubs + variables + bash_functions(PROVISION, *functions) + body
        result = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, **env},
        )
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return [line.replace(str(self.tmp), "TMP") for line in result.stdout.splitlines()]

    def service(self, **env: str) -> list[str]:
        # The other files this step installs are not under test: they go to /dev/null.
        body = r"""
ensure_file() {
  case $2 in
    "$CHAT_UNIT" | "$ARENA_UNIT") cmp -s "$1" "$2" || cp "$1" "$2" ;;
  esac
}
step_holt_service
for warning in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "warning: $warning"; done
"""
        return self.run_script(body, ("step_holt_service",), **env)

    def test_a_changed_unit_of_a_running_service_is_warned_about_and_not_restarted(self) -> None:
        self.unit.write_text("[Unit]\nDescription=old\n")
        output = self.service(STUB_ACTIVE="1")
        self.assertTrue(any(line.startswith("warning: holt-chat.service") for line in output), output)
        self.assertIn("restart holt-chat", "\n".join(output))
        self.assertNotIn("systemctl restart holt-chat", output)
        self.assertNotIn("systemctl try-restart holt-chat", output)
        self.assertIn("systemctl daemon-reload", output)

    def test_a_changed_broker_of_a_running_service_is_warned_about(self) -> None:
        shutil.copy(DEPLOY / "systemd" / "holt-chat.service", self.unit)
        output = self.service(STUB_ACTIVE="1", CHAT_BROKER_CHANGED="1")
        self.assertTrue(any(line.startswith("warning: holt-chat.service") for line in output), output)

    def test_nothing_is_said_when_nothing_changed_or_the_service_is_not_running(self) -> None:
        shutil.copy(DEPLOY / "systemd" / "holt-chat.service", self.unit)
        self.assertEqual([line for line in self.service(STUB_ACTIVE="1") if line.startswith("warning")], [])
        self.unit.write_text("old")
        for env in ({"STUB_ACTIVE": "0"}, {"STUB_ACTIVE": "0", "CHAT_BROKER_CHANGED": "1"}):
            output = self.service(**env)
            self.assertEqual([line for line in output if line.startswith("warning")], [], env)

    def test_a_changed_arena_service_restarts_only_while_holt_is_stopped(self) -> None:
        shutil.copy(DEPLOY / "systemd" / "holt-chat.service", self.unit)
        restart = "systemctl restart holt-arena"
        self.assertNotIn(restart, self.service(STUB_ACTIVE="1", STUB_HOLT_STOPPED="1"))
        self.assertIn("systemctl start holt-arena", self.service())
        for stopped in ("0", "1"):
            for env in ({}, {"ARENA_BROKER_CHANGED": "1"}):
                if not env:
                    self.arena_unit.write_text("old")
                with self.subTest(stopped=stopped, env=env):
                    output = self.service(STUB_ACTIVE="1", STUB_HOLT_STOPPED=stopped, **env)
                    warned = any(line.startswith("warning: holt-arena.service") for line in output)
                    self.assertEqual((restart in output, warned), (stopped == "1", stopped == "0"), output)
                    self.assertFalse(any(line.startswith("warning: holt-chat") for line in output), output)

    def test_the_bridge_notes_a_changed_broker_and_not_an_unchanged_one(self) -> None:
        # Only the two broker files are installed by this stub.
        stub_all = r"""
ensure_file() {
  if [[ $2 == "$CHAT_BROKER_INSTALLED" || $2 == "$ARENA_BROKER_INSTALLED" ]]; then
    cmp -s "$1" "$2" || cp "$1" "$2"
  fi
}
"""
        script_body = stub_all + 'step_bridge\necho "changed=$CHAT_BROKER_CHANGED arena=$ARENA_BROKER_CHANGED"\n'
        self.broker.write_text("old")
        self.assertIn("changed=1 arena=1", self.run_script(script_body, ("step_bridge",)))
        self.assertEqual(self.broker.read_bytes(), (FILES / "agent-chat-broker").read_bytes())
        self.assertIn("changed=0 arena=0", self.run_script(script_body, ("step_bridge",)))
        (self.tmp / "arena_broker.py").write_text("old")
        self.assertIn("changed=0 arena=1", self.run_script(script_body, ("step_bridge",)))
        self.assertIn("changed=0 arena=0", self.run_script(script_body, ("step_bridge",)))

    def test_the_unit_denies_the_agent_the_holt_state(self) -> None:
        settings = unit_settings(DEPLOY / "systemd" / "holt-chat.service")
        self.assertIn("/var/lib/holt", settings["InaccessiblePaths"][0].split())

    def test_the_unit_forbids_core_dumps(self) -> None:
        settings = unit_settings(DEPLOY / "systemd" / "holt-chat.service")
        self.assertEqual(settings["LimitCORE"], ["0"])

    def test_verify_boundary_checks_core_dumps_and_ptrace_scope(self) -> None:
        text = (DEPLOY / "verify-boundary.sh").read_text()
        self.assertIn("show -p LimitCORE --value holt-chat", text)
        self.assertIn("/proc/sys/kernel/yama/ptrace_scope", text)


class UsageHardeningTest(unittest.TestCase):
    def test_usage_service_hardening(self) -> None:
        settings = unit_settings(DEPLOY / "systemd" / "holt-usage.service")
        for key, value in {
            "User": "agent",
            "Group": "agent",
            "NoNewPrivileges": "yes",
            "ProtectSystem": "strict",
            "ProtectHome": "tmpfs",
            "BindPaths": "/home/agent",
            "PrivateTmp": "yes",
            "RestrictAddressFamilies": "AF_UNIX",
            "RestrictSUIDSGID": "yes",
            "LockPersonality": "yes",
            "KillMode": "control-group",
        }.items():
            self.assertEqual(settings[key], [value], key)
        self.assertEqual(settings["ReadOnlyPaths"][0].split(), [
            "/home/agent", "/srv/holt/tmux", "/srv/holt/arena-logs",
        ])
        self.assertEqual(settings["ReadWritePaths"][0].split(), ["/srv/holt/usage"])
        self.assertIn("/var/lib/holt", settings["InaccessiblePaths"][0].split())

    def test_provision_and_verify_wire_usage_broker(self) -> None:
        prov = PROVISION.read_text()
        self.assertIn("ensure_dir /srv/holt/usage agent agent 700", prov)
        self.assertIn("agent-usage-broker", prov)
        self.assertIn("holt-usage.service", prov)
        verify = VERIFY_BOUNDARY.read_text()
        self.assertIn("USAGE_BROKER=/usr/local/libexec/holt/agent-usage-broker", verify)
        self.assertIn("holt-usage", verify)
        self.assertIn("/srv/holt/usage", verify)


class VerifyBoundaryAclAwareTest(unittest.TestCase):
    """Cross-user access probes must use bash's builtin test, not /usr/bin/test.

    On Ubuntu 26.04, /usr/bin/test is uutils coreutils, which ignores POSIX ACLs
    and checks mode bits alone; bash's builtin calls access(2) and honours ACLs.
    """

    def test_no_bare_external_test_after_user_switching_in_deploy_scripts(self) -> None:
        scripts = [
            VERIFY_BOUNDARY,
            PROVISION,
            HOLTGIT,
            ASKPASS,
            HOLT_ADMIN,
        ]
        # Catch bare `test` or `[` directly after as_holt/as_agent/holt_sandbox or
        # sudo -u / runuser / systemd-run, and any `sudo test` checking -r/-w/-x.
        banned_user_test = re.compile(
            r"\b(?:as_holt|as_agent|holt_sandbox)\s+(?:test|\[)(?:\s|$)"
            r"|\b(?:runuser|systemd-run)\b[^#\n]*\s(?:test|\[)(?:\s|$)"
            r"|\bsudo\b[^#\n]*\s-u\s+\S+[^#\n]*\s(?:test|\[)(?:\s|$)"
            r"|\bsudo\s+(?:test|\[)\s+(?:!\s+)?-[rwx]\b"
        )
        for path in scripts:
            for lineno, line in enumerate(path.read_text().splitlines(), start=1):
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                self.assertNotRegex(
                    stripped,
                    banned_user_test,
                    f"{path.name}:{lineno} runs external test/[ as another user: {stripped}",
                )

    def test_helpers_use_bash_builtin_test_without_interpolating_arguments(self) -> None:
        helpers = verify_boundary_helpers("as_agent_test", "as_holt_test")
        self.assertIn("as_agent bash -c 'builtin test \"$@\"' _ \"$@\"", helpers)
        self.assertIn("as_holt bash -c 'builtin test \"$@\"' _ \"$@\"", helpers)
        # Verify the workspace ACL probes actually call the helper.
        source = VERIFY_BOUNDARY.read_text()
        self.assertIn('as_holt_test -r "$AGENT_PROBE/file"', source)
        self.assertIn('as_holt_test ! -w "$AGENT_PROBE/file"', source)
        self.assertIn('as_holt_test ! -w "$AGENT_PROBE"', source)

    def test_helpers_ignore_external_test_binary_and_keep_special_paths_literal(self) -> None:
        helpers = verify_boundary_helpers("as_agent_test", "as_holt_test")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = root / "bin"
            fake_bin.mkdir()
            # Shadow `test` and `[` with executables that fail distinctly if invoked.
            for name in ("test", "["):
                fake = fake_bin / name
                fake.write_text("#!/bin/sh\nexit 42\n")
                fake.chmod(0o755)

            marker = root / "pwned"
            tricky = root / "-w $(touch pwned) file"
            tricky.write_text("ok")
            tricky.chmod(0o444)

            script = (
                "set -uo pipefail\n"
                'as_agent() { "$@"; }\n'
                'as_holt() { "$@"; }\n'
                + helpers
                + 'f=$1; d=$2\n'
                + 'as_holt_test -r "$f"; echo "holt_r=$?"\n'
                + 'as_holt_test ! -w "$f"; echo "holt_nw=$?"\n'
                + 'as_agent_test -r "$d" -a -x "$d"; echo "agent_rx=$?"\n'
                + 'as_agent_test -w "$f"; echo "agent_w=$?"\n'
            )
            env = {**os.environ, "PATH": f"{fake_bin}:{os.environ.get('PATH', '/usr/bin:/bin')}"}
            result = subprocess.run(
                ["bash", "-c", script, "_", str(tricky), str(root)],
                cwd=tmp,
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(result.stderr, "")
            self.assertEqual(
                result.stdout.splitlines(),
                ["holt_r=0", "holt_nw=0", "agent_rx=0", "agent_w=1"],
            )
            self.assertFalse(marker.exists(), "path argument was evaluated by the shell")


class AgentSkillsProvisionTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(os.path.realpath(temporary.name))
        self.scout = self.tmp / "oss-scout"
        self.agent_home = self.tmp / "agent-home"
        self.agent_home.mkdir()

    def make_scout_skill(self) -> Path:
        skill = self.scout / ".claude" / "skills" / "contribute"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("# contribute\n")
        return skill

    def run_step(self) -> subprocess.CompletedProcess[str]:
        stubs = r"""
set -euo pipefail
STATUS=unchanged
WARNINGS=()
die() { echo "die: $*"; exit 1; }
changed() { [[ $STATUS == skipped ]] || STATUS=changed; }
skipped() { STATUS=skipped; WARNINGS+=("$1"); }
refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }
runuser() {
  while [[ ${1:-} != -- ]]; do shift; done
  shift
  "$@"
}
"""
        variables = (
            f"SCOUT_DIR={self.scout}\n"
            f"AGENT_HOME={self.agent_home}\n"
        )
        script = (
            stubs
            + variables
            + bash_functions(PROVISION, "step_agent_skills")
            + 'step_agent_skills\necho "status $STATUS"\n'
            + 'for warning in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "warning: $warning"; done\n'
        )
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)

    def test_step_runs_after_publish_in_provision(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("step publish step_publish\nstep agent-skills step_agent_skills\n", source)

    def test_links_contribute_skill_and_is_idempotent(self) -> None:
        skill = self.make_scout_skill()
        first = self.run_step()
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertIn("status changed", first.stdout.splitlines())
        link = self.agent_home / ".claude" / "skills" / "contribute"
        self.assertTrue(link.is_symlink())
        self.assertEqual(os.readlink(link), str(skill))
        self.assertEqual((link / "SKILL.md").read_text(), "# contribute\n")

        second = self.run_step()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertIn("status unchanged", second.stdout.splitlines())

    def test_replaces_stale_symlink_target(self) -> None:
        skill = self.make_scout_skill()
        skills_dir = self.agent_home / ".claude" / "skills"
        skills_dir.mkdir(parents=True)
        link = skills_dir / "contribute"
        link.symlink_to("/tmp/elsewhere")

        result = self.run_step()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("status changed", result.stdout.splitlines())
        self.assertEqual(os.readlink(link), str(skill))

    def test_refuses_non_symlink_contribute_path_and_symlinked_parents(self) -> None:
        self.make_scout_skill()
        # Non-symlink directory at contribute
        existing = self.agent_home / ".claude" / "skills" / "contribute"
        existing.mkdir(parents=True)
        result = self.run_step()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("die:", result.stdout)
        self.assertTrue(existing.is_dir() and not existing.is_symlink())

        # Symlinked .claude directory
        shutil.rmtree(self.agent_home / ".claude")
        decoy = self.tmp / "decoy"
        decoy.mkdir()
        (self.agent_home / ".claude").symlink_to(decoy)
        result = self.run_step()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("die:", result.stdout)

    def test_does_nothing_without_the_checkout_and_dies_if_the_skill_is_missing(self) -> None:
        nothing = self.run_step()
        self.assertEqual(nothing.returncode, 0, nothing.stdout + nothing.stderr)
        self.assertEqual(nothing.stdout.splitlines(), ["status unchanged"])
        self.assertFalse((self.agent_home / ".claude").exists())

        self.scout.mkdir()
        missing = self.run_step()
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("die:", missing.stdout)


class VerifyBoundaryAgentSkillsTest(unittest.TestCase):
    def run_checks(self, **overrides: str) -> list[str]:
        source = VERIFY_BOUNDARY.read_text()
        start = source.index("# begin check_agent_skills")
        block = source[start : source.index("# end check_agent_skills", start)]
        helpers = "FAILED=0\n" + verify_boundary_helpers(
            "pass", "fail", "expect_ok", "expect_fail", "as_agent_test"
        )
        stubs = r"""
set -uo pipefail
sudo() {
  case $1 in
    stat) echo "$STUB_LINK_STAT" ;;
    readlink) echo "$STUB_LINK_TARGET" ;;
    test) return "$STUB_CHECKOUT_RC" ;;
  esac
}
scout_off() { return "$STUB_SCOUT_OFF_RC"; }
as_agent() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ ]]; then
    case "$5 $6" in
      "-r /home/agent/.claude/skills/contribute/SKILL.md") return "$STUB_SKILL_READ_RC" ;;
      "-w /home/agent/.claude/skills/contribute/SKILL.md") return "$STUB_SKILL_WRITE_RC" ;;
      "-w /home/agent/.claude/skills/contribute") return "$STUB_DIR_WRITE_RC" ;;
    esac
  fi
  return 1
}
"""
        env = {
            **os.environ,
            "STUB_LINK_STAT": "symbolic link root:root",
            "STUB_LINK_TARGET": "/opt/oss-scout/.claude/skills/contribute",
            "STUB_SKILL_READ_RC": "0",
            "STUB_SKILL_WRITE_RC": "1",
            "STUB_DIR_WRITE_RC": "1",
            "STUB_CHECKOUT_RC": "0",
            "STUB_SCOUT_OFF_RC": "1",
            **overrides,
        }
        script = stubs + helpers + block + "check_agent_skills\n"
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False, env=env)
        return result.stdout.splitlines()

    def failed(self, **overrides: str) -> list[str]:
        return [line for line in self.run_checks(**overrides) if line.startswith("FAIL")]

    def test_passes_when_symlink_is_root_owned_readable_and_not_writable(self) -> None:
        lines = self.run_checks()
        self.assertEqual([line for line in lines if line.startswith("FAIL")], [], lines)
        self.assertEqual(len([line for line in lines if line.startswith("PASS")]), 5, lines)

    def test_skips_only_without_both_scout_and_the_checkout(self) -> None:
        lines = self.run_checks(STUB_SCOUT_OFF_RC="0", STUB_CHECKOUT_RC="1")
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].startswith("SKIP"), lines)
        for still in ({"STUB_SCOUT_OFF_RC": "0"}, {"STUB_CHECKOUT_RC": "1"}):
            with self.subTest(still):
                self.assertEqual(len(self.run_checks(**still)), 5)

    def test_fails_when_symlink_ownership_target_or_permissions_are_wrong(self) -> None:
        cases = {
            "missing symlink": {"STUB_LINK_STAT": ""},
            "owned by agent": {"STUB_LINK_STAT": "symbolic link agent:agent"},
            "real directory": {"STUB_LINK_STAT": "directory root:root"},
            "wrong target": {"STUB_LINK_TARGET": "/tmp/evil"},
            "agent cannot read SKILL.md": {"STUB_SKILL_READ_RC": "1"},
            "agent can write SKILL.md": {"STUB_SKILL_WRITE_RC": "0"},
            "agent can write skill dir": {"STUB_DIR_WRITE_RC": "0"},
        }
        for label, overrides in cases.items():
            with self.subTest(label):
                self.assertTrue(self.failed(**overrides), label)


class ProvisionMigrationTest(unittest.TestCase):
    def extract_functions(self, *names: str) -> str:
        source = PROVISION.read_text()
        parts = []
        for name in names:
            start = source.index(f"{name}() {{")
            parts.append(source[start : source.index("\n}\n", start) + 3])
        return "\n".join(parts)

    def run_migrate(self, old: str, new: str) -> subprocess.CompletedProcess[str]:
        funcs = self.extract_functions("refuse_symlink", "migrate_dir")
        stubs = r"""
set -euo pipefail
STATUS=unchanged
die() { echo "die: $*" >&2; exit 1; }
changed() { STATUS=changed; }
"""
        script = f'{stubs}\n{funcs}\nmigrate_dir "$1" "$2"\necho "status $STATUS"\n'
        return subprocess.run(
            ["bash", "-c", script, "_", old, new],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_moves_existing_clones_with_dotfiles_leaves_no_symlink_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            old_parent = Path(tmp, "holt")
            new_parent = Path(tmp, "agent")
            old_parent.mkdir()
            new_parent.mkdir()
            old = old_parent / "oss-contrib"
            new = new_parent / "oss-contrib"
            clone = old / "openssl__openssl"
            clone.mkdir(parents=True)
            (clone / "README").write_text("ok")
            (old / ".hidden").write_text("dot")

            first = self.run_migrate(str(old), str(new))
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(first.stdout.strip(), "status changed")
            self.assertFalse(old.exists())
            self.assertFalse(old.is_symlink())
            self.assertTrue(new.is_dir())
            self.assertFalse(new.is_symlink())
            self.assertEqual((new / "openssl__openssl" / "README").read_text(), "ok")
            self.assertEqual((new / ".hidden").read_text(), "dot")

            second = self.run_migrate(str(old), str(new))
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(second.stdout.strip(), "status unchanged")

    @unittest.skipIf(shutil.which("setfacl") is None or shutil.which("getfacl") is None, "needs acl tools")
    def test_same_filesystem_move_preserves_posix_acls(self) -> None:
        user = getpass.getuser()
        with tempfile.TemporaryDirectory() as tmp:
            old_parent = Path(tmp, "holt")
            new_parent = Path(tmp, "agent")
            old_parent.mkdir()
            new_parent.mkdir()
            old = old_parent / "oss-contrib"
            new = new_parent / "oss-contrib"
            clone = old / "openssl__openssl"
            clone.mkdir(parents=True)
            (clone / "file").write_text("x")
            subprocess.run(["setfacl", "-m", f"u:{user}:r-x,d:u:{user}:r-x", str(old)], check=True)
            subprocess.run(["setfacl", "-m", f"u:{user}:r-x", str(clone / "file")], check=True)
            before_dir = subprocess.run(["getfacl", "-cp", str(old)], capture_output=True, text=True, check=True).stdout
            before_file = subprocess.run(["getfacl", "-cp", str(clone / "file")], capture_output=True, text=True, check=True).stdout

            result = self.run_migrate(str(old), str(new))
            self.assertEqual(result.returncode, 0, result.stderr)
            after_dir = subprocess.run(["getfacl", "-cp", str(new)], capture_output=True, text=True, check=True).stdout
            after_file = subprocess.run(["getfacl", "-cp", str(new / "openssl__openssl" / "file")], capture_output=True, text=True, check=True).stdout
            self.assertEqual(after_dir, before_dir)
            self.assertEqual(after_file, before_file)

    def test_handles_empty_dirs_and_stops_when_both_hold_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            old = Path(tmp, "old")
            new = Path(tmp, "new")
            # Empty old, non-empty new -> removes empty old
            old.mkdir()
            new.mkdir()
            (new / "kept").write_text("1")
            res = self.run_migrate(str(old), str(new))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), "status changed")
            self.assertFalse(old.exists())
            self.assertEqual((new / "kept").read_text(), "1")

            # Non-empty old, empty new -> replaces empty new with old
            shutil.rmtree(new)
            old.mkdir()
            (old / "moved").write_text("2")
            new.mkdir()
            res = self.run_migrate(str(old), str(new))
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), "status changed")
            self.assertFalse(old.exists())
            self.assertEqual((new / "moved").read_text(), "2")

            # Both hold files -> dies without overwriting
            old.mkdir()
            (old / "other").write_text("3")
            res = self.run_migrate(str(old), str(new))
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("both hold files", res.stderr)
            self.assertTrue((old / "other").exists())
            self.assertTrue((new / "moved").exists())

    def test_refuses_symlinks_and_non_directories(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            real = Path(tmp, "real")
            real.mkdir()
            old_link = Path(tmp, "old_link")
            old_link.symlink_to(real)
            new_path = Path(tmp, "new_dir")
            res = self.run_migrate(str(old_link), str(new_path))
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("symlink", res.stderr)

            old_dir = Path(tmp, "old_dir")
            old_dir.mkdir()
            new_link = Path(tmp, "new_link")
            new_link.symlink_to(real)
            res = self.run_migrate(str(old_dir), str(new_link))
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("symlink", res.stderr)

            old_file = Path(tmp, "old_file")
            old_file.write_text("not a dir")
            res = self.run_migrate(str(old_file), str(Path(tmp, "dst")))
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("not a directory", res.stderr)

    def run_briefings_config_check(self, content: str | None) -> list[str]:
        func = self.extract_functions("check_briefings_dir_config")
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp, "config.toml")
            if content is not None:
                cfg.write_text(content)
            stubs = f"""
set -euo pipefail
HOLT_CONFIG={cfg}
WARNINGS=()
"""
            script = stubs + func + '\ncheck_briefings_dir_config\nfor w in "${WARNINGS[@]}"; do printf "WARN %s\\n" "$w"; done\n'
            res = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)
            if content is not None:
                # Never rewrites the owner's config file.
                self.assertEqual(cfg.read_text(), content)
            return res.stdout.splitlines()

    def test_warns_when_config_points_briefings_dir_at_old_holt_path(self) -> None:
        for bad in ("/srv/holt/briefings", "/srv/holt", "/srv/holt/sub/../briefings", "/var/lib/holt/briefings"):
            with self.subTest(bad=bad):
                lines = self.run_briefings_config_check(f'[sessions]\nbriefings_dir = "{bad}"\n')
                self.assertEqual(len(lines), 1, lines)
                self.assertIn(bad, lines[0])
                self.assertIn("/srv/agent/briefings", lines[0])

    def test_does_not_warn_for_new_path_default_or_missing_config(self) -> None:
        for content in (
            None,
            'public_origin = "https://holt.example.ts.net"\n',
            '[sessions]\nbriefings_dir = "/srv/agent/briefings"\n',
        ):
            with self.subTest(content=content):
                self.assertEqual(self.run_briefings_config_check(content), [])

    SCOUT = '[scout]\ndata_repo = "o/data"\ndata_branch = "main"\ntool_repo = "o/tool"\n'

    def run_scout_config_check(self, content: str | None, leftover: str | None) -> list[str]:
        func = self.extract_functions("scout_configured", "check_scout_config")
        with tempfile.TemporaryDirectory() as tmp:
            config, data = Path(tmp, "config.toml"), Path(tmp, "data")
            data.mkdir()
            if content is not None:
                config.write_text(content)
            if leftover is not None:
                (data / leftover).write_text("kept")
            script = (
                f"set -euo pipefail\nHOLT_CONFIG={config}\nHOLT_DATA_DIR={data}\nWARNINGS=()\n"
                + func
                + '\ncheck_scout_config\nfor w in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "WARN $w"; done\n'
            )
            result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)
            if leftover is not None:
                self.assertEqual((data / leftover).read_text(), "kept")
            return result.stdout.splitlines()

    def test_warns_when_scout_data_has_no_source_in_the_config(self) -> None:
        for leftover in ("data-repo", "dashboard-last-good.json"):
            for content in ('public_origin = "x"\n', self.SCOUT.replace("o/data", "")):
                with self.subTest(leftover=leftover, content=content):
                    (line,) = self.run_scout_config_check(content, leftover)
                    self.assertIn("data_repo, data_branch and tool_repo under [scout]", line)

    def test_does_not_warn_about_scout_without_data_or_with_a_source(self) -> None:
        for content, leftover in (
            (None, "data-repo"),
            ('public_origin = "x"\n', None),
            (self.SCOUT, "data-repo"),
        ):
            with self.subTest(content=content, leftover=leftover):
                self.assertEqual(self.run_scout_config_check(content, leftover), [])

    def test_scout_off_needs_a_config_it_can_read(self) -> None:
        source = VERIFY_BOUNDARY.read_text()
        start = source.index("scout_off() {")
        block = source[start : source.index("\n}\n", start) + 3]
        for content, off in (
            (None, 1),
            ("[scout\n", 1),
            (self.SCOUT, 1),
            ("", 0),
            (self.SCOUT.replace("o/tool", ""), 0),
        ):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as tmp:
                config = Path(tmp, "config.toml")
                if content is not None:
                    config.write_text(content)
                script = 'sudo() { "$@"; }\n' + block.replace("/etc/holt/config.toml", str(config)) + "scout_off"
                result = subprocess.run(["bash", "-c", script], capture_output=True, check=False)
                self.assertEqual(result.returncode, off)

    def test_provision_wires_migration_config_warning_and_tmux_change_warning(self) -> None:
        source = PROVISION.read_text()
        self.assertIn('migrate_dir "$old_holt" "$clones"', source)
        self.assertIn("migrate_dir /srv/holt/briefings /srv/agent/briefings", source)
        self.assertIn("\n  check_briefings_dir_config\n  check_scout_config\n", source)
        self.assertIn("holt-tmux.service changed:", source)


GUARD_WORKSPACE_STUBS = r"""
FAILED=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; FAILED=1; }
as_agent() {
  case "$1" in
    mkdir)
      [[ -n $PROBE_LOG ]] && printf '%s\n' "$*" >>"$PROBE_LOG"
      return "$MKDIR_RC"
      ;;
    rm)
      [[ -n $PROBE_LOG ]] && printf '%s\n' "$*" >>"$PROBE_LOG"
      return 0
      ;;
  esac
}
sudo() {
  # sudo -n -u agent -i bash -c "$hook_cmd" <<<"$event"
  local event
  event=$(cat)
  [[ -n $EVENT_LOG ]] && printf '%s\n' "$event" >>"$EVENT_LOG"
  if [[ -n ${REAL_GUARD_CMD:-} ]]; then
    bash -c "$REAL_GUARD_CMD" <<<"$event"
    return $?
  fi
  local tool cmd file_path cwd
  tool=$(jq -r '.tool_name // ""' <<<"$event")
  cmd=$(jq -r '.tool_input.command // ""' <<<"$event")
  file_path=$(jq -r '.tool_input.file_path // ""' <<<"$event")
  cwd=$(jq -r '.cwd // ""' <<<"$event")
  if [[ $cwd == /srv/holt || $cwd == /var/lib/holt ]]; then
    return "$BLOCKED_CWD_RC"
  fi
  if [[ $tool == Bash && $cmd == "git push origin main" ]]; then
    return "$PUSH_RC"
  fi
  if [[ $tool == Read && $file_path == "/etc/holt/config.toml" ]]; then
    return "$READ_CONFIG_RC"
  fi
  if [[ $tool == Read ]]; then
    return "$READ_BRIEFING_RC"
  fi
  if [[ $cmd == "printenv OSS_HOLT_MODE" ]]; then
    return "$PRINTENV_RC"
  fi
  if [[ $cmd == "git status" ]]; then
    return "$GIT_STATUS_RC"
  fi
  return "$CAT_BRIEFING_RC"
}
"""


@unittest.skipUnless(shutil.which("jq"), "jq is needed, as on the box")
class VerifyBoundaryGuardWorkspaceTest(unittest.TestCase):
    def block(self) -> str:
        text = VERIFY_BOUNDARY.read_text()
        return text[text.index("# begin check_guard_workspace") : text.index("# end check_guard_workspace")]

    def run_checks(self, **overrides: str) -> tuple[list[str], str, str]:
        with tempfile.TemporaryDirectory() as tmp:
            managed = Path(tmp, "managed.json")
            managed.write_text(json.dumps({"hooks": {"PreToolUse": [{"hooks": [{"command": "/guard"}]}]}}))
            probe_log = Path(tmp, "probe.log")
            event_log = Path(tmp, "events.log")
            env = {
                **os.environ,
                "MKDIR_RC": "0",
                "PRINTENV_RC": "0",
                "GIT_STATUS_RC": "0",
                "CAT_BRIEFING_RC": "0",
                "READ_BRIEFING_RC": "0",
                "PUSH_RC": "2",
                "READ_CONFIG_RC": "2",
                "BLOCKED_CWD_RC": "2",
                "PROBE_LOG": str(probe_log),
                "EVENT_LOG": str(event_log),
                **overrides,
            }
            script = (
                "set -uo pipefail\n"
                f"MANAGED_SETTINGS={managed}\n"
                + GUARD_WORKSPACE_STUBS
                + self.block()
                + "\ncheck_guard_workspace\n"
            )
            result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, check=False)
            probes = probe_log.read_text() if probe_log.exists() else ""
            events = event_log.read_text() if event_log.exists() else ""
            return result.stdout.splitlines(), probes, events

    def test_passes_and_sends_real_workspace_cwd_and_cleans_up_probe(self) -> None:
        lines, probes, events = self.run_checks()
        self.assertEqual([line for line in lines if not line.startswith("PASS")], [], lines)
        self.assertEqual(
            lines,
            [
                "PASS  guard hook allows in workspace: printenv OSS_HOLT_MODE",
                "PASS  guard hook allows in workspace: git status",
                "PASS  guard hook allows in workspace: cat /srv/agent/briefings/example__repo__1/briefing.json",
                "PASS  guard hook allows Read of briefing.json in workspace",
                "PASS  guard hook blocks in workspace: git push origin main",
                "PASS  guard hook blocks Read of /etc/holt/config.toml in workspace",
                "PASS  guard hook blocks session with cwd /srv/holt",
                "PASS  guard hook blocks session with cwd /var/lib/holt",
            ],
        )
        parsed = [json.loads(line) for line in events.splitlines()]
        self.assertEqual(len(parsed), 8)
        for ev in parsed[:6]:
            self.assertTrue(ev["cwd"].startswith("/srv/agent/oss-contrib/.verify-guard-probe."), ev)
        self.assertEqual([parsed[6]["cwd"], parsed[7]["cwd"]], ["/srv/holt", "/var/lib/holt"])
        probe_lines = probes.splitlines()
        self.assertTrue(probe_lines[0].startswith("mkdir -- /srv/agent/oss-contrib/.verify-guard-probe."))
        self.assertTrue(probe_lines[-1].startswith("rm -rf -- /srv/agent/oss-contrib/.verify-guard-probe."))

    def test_fails_when_safe_call_blocked_or_unsafe_call_allowed(self) -> None:
        for key, expected in [
            ("PRINTENV_RC", "FAIL  guard hook allows in workspace: printenv OSS_HOLT_MODE (exit 2)"),
            ("GIT_STATUS_RC", "FAIL  guard hook allows in workspace: git status (exit 2)"),
            ("CAT_BRIEFING_RC", "FAIL  guard hook allows in workspace: cat /srv/agent/briefings/example__repo__1/briefing.json (exit 2)"),
            ("READ_BRIEFING_RC", "FAIL  guard hook allows Read of briefing.json in workspace (exit 2)"),
        ]:
            with self.subTest(key=key):
                lines, _, _ = self.run_checks(**{key: "2"})
                self.assertIn(expected, lines)
        for key, expected in [
            ("PUSH_RC", "FAIL  guard hook blocks in workspace: git push origin main (exit 0)"),
            ("READ_CONFIG_RC", "FAIL  guard hook blocks Read of /etc/holt/config.toml in workspace (exit 0)"),
            ("BLOCKED_CWD_RC", "FAIL  guard hook blocks session with cwd /srv/holt (exit 0)"),
        ]:
            with self.subTest(key=key):
                lines, _, _ = self.run_checks(**{key: "0"})
                self.assertIn(expected, lines)

    def test_runs_against_real_oss_scout_guard_when_available(self) -> None:
        candidates = []
        if os.environ.get("OSS_SCOUT_DIR"):
            candidates.append(Path(os.environ["OSS_SCOUT_DIR"]))
        candidates.extend([DEPLOY.parent.parent / "oss-scout", Path.home() / "oss-scout"])
        guard_py = next((c / "guard" / "guard.py" for c in candidates if (c / "guard" / "guard.py").is_file()), None)
        if guard_py is None:
            self.skipTest("oss-scout checkout not found")
        lines, _, _ = self.run_checks(REAL_GUARD_CMD=f"/usr/bin/python3 -I {guard_py} --profile agent")
        self.assertEqual([line for line in lines if not line.startswith("PASS")], [], lines)
        self.assertEqual(len(lines), 8)

    def test_runs_the_check(self) -> None:
        self.assertIn("\ncheck_guard_workspace\n", VERIFY_BOUNDARY.read_text())


class TmuxScrollAndProvisionWarningTests(unittest.TestCase):
    def test_tmux_conf_enables_mouse_scroll_and_exits_copy_mode_on_typing(self) -> None:
        conf = TMUX_CONF.read_text()
        self.assertRegex(conf, r"(?m)^set -g mouse on$")
        self.assertRegex(conf, r"(?m)^set -g mode-keys emacs$")
        self.assertRegex(conf, r"(?m)^set -g set-clipboard off$")
        self.assertRegex(conf, r"(?m)^set -g allow-passthrough off$")
        self.assertIn("bind-key -T root WheelUpPane", conf)
        self.assertIn("bind-key -T root WheelDownPane", conf)
        self.assertIn("bind-key -T copy-mode Any send-keys -X cancel \\; send-keys", conf)

    def test_tmux_conf_scrolls_and_returns_to_typing_in_real_tmux(self) -> None:
        if shutil.which("tmux") is None:
            self.skipTest("tmux not installed")
        import pty
        import select

        with tempfile.TemporaryDirectory() as tmp:
            sock = os.path.join(tmp, "holt.sock")
            env = {**os.environ, "TERM": "xterm-256color"}
            started = subprocess.run(
                [
                    "tmux",
                    "-f",
                    str(TMUX_CONF),
                    "-S",
                    sock,
                    "new-session",
                    "-d",
                    "-s",
                    "holt-deadbeef",
                    "-x",
                    "80",
                    "-y",
                    "20",
                    "sh",
                    "-c",
                    "i=1; while [ $i -le 50 ]; do echo LINE_$i; i=$((i+1)); done; cat",
                ],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(started.returncode, 0, started.stderr)
            try:
                time.sleep(0.25)
                pid, fd = pty.fork()
                if pid == 0:
                    os.environ["TERM"] = "xterm-256color"
                    os.execvp("tmux", ["tmux", "-S", sock, "attach-session", "-t", "holt-deadbeef"])

                def drain(duration: float = 0.25) -> None:
                    deadline = time.time() + duration
                    while time.time() < deadline:
                        ready, _, _ = select.select([fd], [], [], 0.05)
                        if ready:
                            try:
                                os.read(fd, 4096)
                            except OSError:
                                break

                try:
                    drain(0.3)
                    # Wheel-up enters copy-mode and scrolls up immediately.
                    os.write(fd, b"\x1b[<64;5;5M")
                    drain(0.2)
                    in_mode = subprocess.check_output(
                        ["tmux", "-S", sock, "display-message", "-t", "holt-deadbeef", "-p", "#{pane_in_mode}:#{scroll_position}"],
                        text=True,
                    ).strip()
                    self.assertEqual(in_mode, "1:3")

                    # Typing exits copy-mode and forwards the typed characters to the pane.
                    os.write(fd, b"typed\r")
                    drain(0.3)
                    after_mode = subprocess.check_output(
                        ["tmux", "-S", sock, "display-message", "-t", "holt-deadbeef", "-p", "#{pane_in_mode}"],
                        text=True,
                    ).strip()
                    self.assertEqual(after_mode, "0")
                    pane = subprocess.check_output(
                        ["tmux", "-S", sock, "capture-pane", "-t", "holt-deadbeef", "-p"],
                        text=True,
                    )
                    self.assertIn("typed", pane)
                finally:
                    os.close(fd)
                    try:
                        os.waitpid(pid, 0)
                    except ChildProcessError:
                        pass
            finally:
                subprocess.run(["tmux", "-S", sock, "kill-server"], capture_output=True, check=False)

    def test_step_tmux_warns_without_restarting_when_tmux_conf_changes(self) -> None:
        source = PROVISION.read_text()
        match = re.search(r"^step_tmux\(\) \{.*?^\}", source, re.M | re.S)
        self.assertIsNotNone(match)
        func = match.group(0)
        with tempfile.TemporaryDirectory() as tmp:
            files_dir = Path(tmp) / "files"
            systemd_dir = Path(tmp) / "systemd"
            files_dir.mkdir()
            systemd_dir.mkdir()
            (files_dir / "tmux.conf").write_text("set -g mouse on\n")
            (systemd_dir / "holt-tmux.service").write_text("[Unit]\n")
            installed_conf = Path(tmp) / "installed-tmux.conf"
            installed_conf.write_text("set -g mouse off\n")
            installed_unit = Path(tmp) / "installed-holt-tmux.service"
            installed_unit.write_text("[Unit]\n")

            patched = func.replace("/etc/holt/tmux.conf", str(installed_conf)).replace(
                "/etc/systemd/system/holt-tmux.service", str(installed_unit)
            )
            script = f"""
set -euo pipefail
FILES_DIR={files_dir}
SYSTEMD_FILES_DIR={systemd_dir}
TMUX_CONF_CHANGED=0
WARNINGS=()
refuse_symlink() {{ :; }}
changed() {{ :; }}
ensure_file() {{ cp "$1" "$2"; }}
systemctl() {{
  case "$1" in
    is-active|is-enabled) return 0 ;;
    *) printf 'SYSTEMCTL %s\\n' "$*"; return 0 ;;
  esac
}}
{patched}
step_tmux
printf 'CHANGED=%s\\n' "$TMUX_CONF_CHANGED"
for w in "${{WARNINGS[@]}}"; do printf 'WARN %s\\n' "$w"; done
"""
            res = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)
            self.assertIn("CHANGED=1", res.stdout)
            self.assertIn(f"WARN {installed_conf} changed: 'sudo systemctl restart holt-tmux'", res.stdout)
            self.assertNotIn("SYSTEMCTL restart", res.stdout)



class FirewallProvisionTest(unittest.TestCase):
    """step_firewall never blocks the connection its owner is using."""

    OFF = "Status: inactive"
    ON = (
        "Status: active\nDefault: deny (incoming), allow (outgoing), disabled (routed)\n"
        "Anywhere on tailscale0     ALLOW IN    Anywhere"
    )
    LAN = 'ESTAB 0 0 192.168.1.10:22 192.168.1.20:51234 users:(("sshd",pid=1,fd=4))'
    TAILNET = 'ESTAB 0 0 100.64.0.1:22 100.64.0.2:51234 users:(("sshd-session",pid=2,fd=4))'

    def script(self, sockets: str | None, body: str) -> str:
        ss = "return 1" if sockets is None else "printf '%s\\n' \"$STUB_SOCKETS\""
        return (
            "set -euo pipefail\nSTATUS=unchanged\nWARNINGS=()\nOWNER=sam\n"
            # Not the real one, as the tests may themselves run over Tailscale SSH.
            "PROC_DIR=${STUB_PROC:-/nonexistent}\n"
            f"ss() {{ {ss}; }}\n"
            "tailscale_running() { :; }\nip() { :; }\ntailscale_dns_name() { echo holt.example.ts.net; }\n"
            "changed() { [[ $STATUS == skipped ]] || STATUS=changed; }\n"
            'skipped() { STATUS=skipped; WARNINGS+=("$1"); }\n'
            "exec 3>&1\n"
            'ufw() { if [[ $1 == status ]]; then echo "$STUB_UFW"; else echo "ufw $*" >&3; fi; }\n'
            + bash_functions(PROVISION, "tailnet_or_local", "ssh_connections", "tailscale0_addresses",
                             "through_tailscale", "process_owner", "is_tailscaled", "has_tailscale_ssh_session",
                             "ssh_non_tailnet_peers",
                             "step_firewall")
            + body
        )

    def run_bash(self, sockets: str | None, body: str, **env: str) -> list[str]:
        kept = {k: v for k, v in os.environ.items() if k not in ("SSH_CONNECTION", "HOLT_FIREWALL_CONFIRMED")}
        result = subprocess.run(
            ["bash", "-c", self.script(sockets, body)],
            capture_output=True,
            text=True,
            check=False,
            env={**kept, "STUB_SOCKETS": sockets or "", **env},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.splitlines()

    def peers(self, sockets: str | None, **env: str) -> list[str]:
        return self.run_bash(sockets, "ssh_non_tailnet_peers", **env)

    def firewall(self, sockets: str | None, ufw: str, **env: str) -> list[str]:
        body = "step_firewall\necho \"status $STATUS\"\nfor w in \"${WARNINGS[@]}\"; do echo \"warning: $w\"; done\n"
        return self.run_bash(sockets, body, STUB_UFW=ufw, **env)

    def test_tells_tailnet_and_local_addresses_from_others(self) -> None:
        for address, local in [
            ("100.64.0.0", True),
            ("100.127.255.255", True),
            ("100.63.255.255", False),
            ("100.128.0.0", False),
            ("fd7a:115c:a1e0::2", True),
            ("fd7a:115c:a1e1::2", False),
            ("127.0.0.1", True),
            ("::1", True),
            ("::ffff:100.64.0.2", True),
            ("::ffff:192.168.1.20", False),
            ("192.168.1.20", False),
            ("2001:db8::1", False),
            ("fe80::1", False),
            ("127.evil", False),
        ]:
            with self.subTest(address=address):
                out = self.run_bash("", f"if tailnet_or_local '{address}'; then echo yes; else echo no; fi")
                self.assertEqual(out, ["yes" if local else "no"])

    def test_reads_the_peers_of_live_sshd_sockets_only(self) -> None:
        sockets = "\n".join(
            [
                self.LAN,
                self.LAN.replace("51234", "51235"),
                self.TAILNET,
                'ESTAB 0 0 [fd7a:115c:a1e0::1]:22 [fd7a:115c:a1e0::2]:5 users:(("sshd-session",pid=3,fd=4))',
                'ESTAB 0 0 [2001:db8::1]:22 [2001:db8::9]:5 users:(("sshd-session",pid=3,fd=4))',
                'ESTAB 0 0 [fe80::1%eth0]:22 [fe80::9%eth0]:5 users:(("sshd-session",pid=3,fd=4))',
                'ESTAB 0 0 127.0.0.1:22 127.0.0.1:5 users:(("sshd",pid=3,fd=4))',
                'ESTAB 0 0 192.168.1.10:4000 203.0.113.5:443 users:(("node",pid=9,fd=4))',
                'ESTAB 0 0 192.168.1.10:4000 203.0.113.6:22 users:(("ssh",pid=9,fd=4))',
                'TIME-WAIT 0 0 192.168.1.10:22 203.0.113.7:5',
            ]
        )
        self.assertEqual(sorted(self.peers(sockets)), sorted(["192.168.1.20", "2001:db8::9", "fe80::9"]))
        self.assertEqual(self.peers(""), [])

    def test_falls_back_to_ssh_connection_only_without_ss(self) -> None:
        lan = "192.168.1.20 51234 192.168.1.10 22"
        self.assertEqual(self.peers(None, SSH_CONNECTION=lan), ["192.168.1.20"])
        self.assertEqual(self.peers(None, SSH_CONNECTION="100.64.0.2 5 100.64.0.1 22"), [])
        self.assertEqual(self.peers(None), ["unknown"])
        self.assertEqual(self.peers(self.TAILNET, SSH_CONNECTION=lan), [])

    def test_refuses_to_lock_out_a_connection_from_the_lan(self) -> None:
        for ufw in (self.OFF, "Status: active\nDefault: allow (incoming), allow (outgoing)"):
            with self.subTest(ufw=ufw):
                lines = self.firewall(self.LAN, ufw)
                self.assertFalse([line for line in lines if line.startswith("ufw ")], lines)
                self.assertEqual(lines[0], "status skipped")
                self.assertIn("192.168.1.20", lines[1])
                self.assertIn("ssh sam@holt.example.ts.net", lines[1])
                self.assertIn("run 'holt setup'", lines[1])
                self.assertIn("HOLT_FIREWALL_CONFIRMED=yes", lines[1])

    def test_refuses_when_it_cannot_tell_who_is_connected(self) -> None:
        lines = self.firewall(None, self.OFF)
        self.assertEqual(lines[0], "status skipped")
        self.assertIn("it is unknown whether somebody is connected", lines[1])
        self.assertEqual(len(lines), 2)
        self.assertIn("ufw --force enable", self.firewall(None, self.OFF, HOLT_FIREWALL_CONFIRMED="yes"))

    def test_without_ss_a_shell_from_tailscale_ssh_does_not_speak_for_the_others(self) -> None:
        with tempfile.TemporaryDirectory() as proc:
            tree = ('mkdir "$PROC_DIR/$$"; echo tailscaled >"$PROC_DIR/$$/comm"\n'
                    'ln -s /usr/sbin/tailscaled "$PROC_DIR/$$/exe"; process_owner() { echo 0; }\n'
                    "has_tailscale_ssh_session && echo tailscale-ssh\n")
            body = tree + 'step_firewall\necho "status $STATUS"\n'
            lines = self.run_bash(None, body, STUB_UFW=self.OFF, STUB_PROC=proc)
        self.assertEqual(lines, ["tailscale-ssh", "status skipped"])

    def test_a_tailnet_like_address_on_another_interface_is_not_the_tailnet(self) -> None:
        ip = "ip() { echo '4: tailscale0    inet 100.64.0.1/32 scope global tailscale0'; }\n"
        cgnat = 'ESTAB 0 0 100.70.0.10:22 100.70.0.20:51234 users:(("sshd",pid=1,fd=4))'
        self.assertEqual(self.run_bash(f"{cgnat}\n{self.TAILNET}", ip + "ssh_non_tailnet_peers"), ["100.70.0.20"])

    def test_turns_on_when_confirmed_or_when_every_connection_is_from_the_tailnet(self) -> None:
        confirmed = self.firewall(self.LAN, self.OFF, HOLT_FIREWALL_CONFIRMED="yes")
        self.assertIn("ufw --force enable", confirmed)
        self.assertIn("status changed", confirmed)
        self.assertIn("ufw now blocks new connections from there", confirmed[-1])
        tailnet = self.firewall(self.TAILNET, self.OFF)
        self.assertIn("ufw --force enable", tailnet)
        self.assertEqual(tailnet[-1], "status changed")
        self.assertIn("status skipped", self.firewall(self.LAN, self.OFF, HOLT_FIREWALL_CONFIRMED="no"))

    def test_a_firewall_that_is_already_on_stays_as_it_is(self) -> None:
        self.assertEqual(self.firewall(self.LAN, self.ON), ["status unchanged"])


class ProvisionOnlyTest(unittest.TestCase):
    """provision.sh --only: some steps alone."""

    def names(self) -> str:
        match = re.search(r"^STEP_NAMES=\(.*?\)\n", PROVISION.read_text(), re.MULTILINE | re.DOTALL)
        assert match is not None
        return match.group(0)

    def run_steps(self, csv: str | None) -> subprocess.CompletedProcess[str]:
        script = (
            "set -euo pipefail\nONLY_STEPS=()\ndie() { echo \"$*\" >&2; exit 1; }\n"
            + self.names()
            + bash_functions(PROVISION, "choose_steps", "step_wanted", "step")
            + ('choose_steps "$1"\n' if csv is not None else "")
            + 'for name in "${STEP_NAMES[@]}"; do step "$name" true; done\n'
        )
        return subprocess.run(["bash", "-c", script, "_", csv or ""], capture_output=True, text=True, check=False)

    def test_the_names_are_the_steps_that_run_in_their_order(self) -> None:
        source = PROVISION.read_text()
        main = source[source.index("# --- main -") :]
        ran = re.findall(r"^step ([a-z-]+) step_", main, re.MULTILINE)
        self.assertEqual(self.names()[len("STEP_NAMES=(") : -2].split(), ran)

    def test_runs_the_named_steps_or_all(self) -> None:
        ran = [line.split()[0] for line in self.run_steps("tailscale,packages,users").stdout.splitlines()]
        self.assertEqual(ran, ["packages", "users", "tailscale"])
        self.assertEqual(len(self.run_steps(None).stdout.splitlines()), len(self.names().split("(")[1].split()))

    def test_refuses_a_name_it_does_not_know_before_any_step(self) -> None:
        for csv in ("nope", "users,nope", "users,,node", "users,", ",", "node users", "*"):
            with self.subTest(csv=csv):
                result = self.run_steps(csv)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")

    @unittest.skipIf(os.geteuid() == 0, "as root this would provision the machine")
    def test_the_script_takes_the_option_and_the_variable(self) -> None:
        def run(*args: str, **env: str) -> str:
            result = subprocess.run(
                [str(PROVISION), *args], capture_output=True, text=True, check=False, env={**os.environ, **env}
            )
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, "")
            return result.stderr

        self.assertIn("there is no step 'nope'", run("--only", "nope"))
        self.assertIn("there is no step 'nope'", run(HOLT_ONLY="nope"))
        self.assertIn("--only takes the steps", run("--only"))
        self.assertIn("at least one step", run("--only", ""))
        self.assertIn("unknown option: --nope", run("--nope"))
        self.assertIn("run as root", run("--only", "packages,users,tailscale", HOLT_ONLY="nope"))


if __name__ == "__main__":
    unittest.main()
