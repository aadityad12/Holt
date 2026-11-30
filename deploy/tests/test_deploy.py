"""Tests for the files that deploy/provision.sh installs.

Run with: python3 -m unittest discover -s deploy/tests
"""

import getpass
import importlib.machinery
import importlib.util
import os
import subprocess
import sys
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
FILES = DEPLOY / "files"
AGENTCTL = FILES / "agentctl"
GUARD_HOOK = FILES / "holt-guard-hook"
SUDOERS = FILES / "holt-agentctl.sudoers"
PROVISION = DEPLOY / "provision.sh"
UNIT = DEPLOY / "systemd" / "holt.service"
HOLT_ADMIN = FILES / "holt-admin"


def load_script_module(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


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
        for banned in ["subprocess", "os.system", "os.popen", "shell=True", "eval(", "exec("]:
            with self.subTest(banned=banned):
                self.assertNotIn(banned, source)

    def test_runs_in_isolated_mode(self) -> None:
        first_line = AGENTCTL.read_text().splitlines()[0]
        self.assertEqual(first_line, "#!/usr/bin/python3 -I")


class GuardHookTest(unittest.TestCase):
    def test_runs_in_isolated_mode_without_shell(self) -> None:
        source = GUARD_HOOK.read_text()
        self.assertEqual(source.splitlines()[0], "#!/usr/bin/python3 -I")
        for banned in ["subprocess", "os.system", "os.popen", "shell=True", "eval(", "exec("]:
            with self.subTest(banned=banned):
                self.assertNotIn(banned, source)

    def test_enforces_only_for_target_user_and_fails_closed(self) -> None:
        mod = load_script_module("holt_guard_hook", GUARD_HOOK)
        me = getpass.getuser()
        my_uid = os.geteuid()
        self.assertTrue(mod.should_enforce(my_uid, target_user=me))
        self.assertFalse(mod.should_enforce(my_uid + 1, target_user=me))
        self.assertTrue(mod.should_enforce(my_uid, target_user="nonexistent-holt-user-xyz"))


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


def unit_settings() -> dict[str, list[str]]:
    """The non-comment `Key=value` lines of the unit, grouped by key."""
    settings: dict[str, list[str]] = {}
    for line in UNIT.read_text().splitlines():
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
            "ReadWritePaths": "/var/lib/holt",
            "ProtectKernelTunables": "yes",
            "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
            "LockPersonality": "yes",
        }
        for key, value in expected.items():
            with self.subTest(key=key):
                self.assertEqual(settings.get(key), [value])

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

    def test_explains_that_home_and_tmp_isolation_reach_agentctl_children(self) -> None:
        text = UNIT.read_text()
        self.assertIn("sudo agentctl", text)
        self.assertIn("#14", text)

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
        self.assertEqual(unit_settings()["RestartPreventExitStatus"], ["78"])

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
        self.assertEqual(settings["RestartPreventExitStatus"], ["78"])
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
        self.assertIn("systemctl daemon-reload", source)

    def test_provision_does_not_start_or_enable_the_service(self) -> None:
        for line in PROVISION.read_text().splitlines():
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            self.assertNotRegex(stripped, r"systemctl\s+(enable|start|restart)\s+.*holt\b")


if __name__ == "__main__":
    unittest.main()
