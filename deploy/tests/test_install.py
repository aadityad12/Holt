"""Tests for install.sh, upgrade.sh, uninstall.sh, the backup units and check_backups.

They run the scripts' own functions against temporary folders, with stand-ins for
what needs root (systemctl, runuser, provision.sh). The whole scripts are run on
a clean virtual machine instead (docs/install.md, "How this was tested").

Run with: python3 -m unittest discover -s deploy/tests
"""

import grp
import json
import os
import pwd
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
ROOT = DEPLOY.parent
COMMON = DEPLOY / "install-common.sh"
INSTALL = DEPLOY / "install.sh"
UPGRADE = DEPLOY / "upgrade.sh"
UNINSTALL = DEPLOY / "uninstall.sh"
PROVISION = DEPLOY / "provision.sh"
VERIFY_BOUNDARY = DEPLOY / "verify-boundary.sh"
CONFIG_EXAMPLE = ROOT / "server" / "config.example.toml"
BACKUP_UNIT = DEPLOY / "systemd" / "holt-backup.service"
BACKUP_TIMER = DEPLOY / "systemd" / "holt-backup.timer"
HOLT_ADMIN = DEPLOY / "files" / "holt-admin"
BUILD_RELEASE = ROOT / "scripts" / "build-release.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"


def function(path: Path, name: str) -> str:
    """The text of one shell function, from `name() {` to the `}` that closes it."""
    text = path.read_text()
    match = re.search(rf"^{name}\(\) \{{ .*\}}\n", text, re.MULTILINE) or re.search(
        rf"^{name}\(\) \{{\n.*?^\}}\n", text, re.MULTILINE | re.DOTALL
    )
    assert match is not None, f"{path.name} has no function {name}"
    return match.group(0)


def bash(script: str, cwd: str | None = None, stdin: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.run(["bash", "-c", script], capture_output=True, text=True, input=stdin, cwd=cwd, check=False)


def common(overrides: str = "") -> str:
    """install-common.sh, then the given paths set to temporary ones."""
    return f"set -euo pipefail\nPROG=test\n. {COMMON}\n{overrides}\n"


class VersionTest(unittest.TestCase):
    def older(self, a: str, b: str) -> bool:
        return bash(common() + f"version_lt '{a}' '{b}'").returncode == 0

    def test_orders_releases_as_semantic_versions(self) -> None:
        for a, b in [
            ("0.1.0", "0.1.1"),
            ("0.1.9", "0.1.10"),
            ("0.9.0", "1.0.0"),
            ("0.1.0-rc1", "0.1.0"),
            ("0.1.0-rc1", "0.1.0-rc2"),
            ("0.1.0", "0.1.1-test"),
        ]:
            with self.subTest(a=a, b=b):
                self.assertTrue(self.older(a, b))
                self.assertFalse(self.older(b, a))

    def test_a_version_is_not_older_than_itself(self) -> None:
        for version in ["0.1.0", "0.1.0-rc1"]:
            self.assertFalse(self.older(version, version))

    def test_release_version_reads_only_a_well_formed_release_file(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            release = Path(folder, "RELEASE")
            for text, expected in [
                ("0.1.0\n", "0.1.0"),
                ("0.1.0-test.2\n", "0.1.0-test.2"),
                ("0.1\n", None),
                ("0.1.0; rm -rf /\n", None),
                ("$(id)\n", None),
            ]:
                with self.subTest(text=text):
                    release.write_text(text)
                    result = bash(common() + f"release_version {folder}")
                    if expected is None:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertEqual(result.stdout, "")
                    else:
                        self.assertEqual(result.stdout, expected + "\n")
            release.unlink()
            self.assertNotEqual(bash(common() + f"release_version {folder}").returncode, 0)


class SpaceTest(unittest.TestCase):
    def test_free_space_is_a_number_also_for_a_path_not_made_yet(self) -> None:
        for path in ["/", "/tmp/holt-no-such/folder"]:
            with self.subTest(path=path):
                result = bash(common() + f"free_mb {path}")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertRegex(result.stdout, r"^[0-9]+$")

    def test_too_little_space_stops_with_what_to_do(self) -> None:
        result = bash(common() + "need_space / 999999999 'Installing Holt'; echo went-on")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("went-on", result.stdout)
        self.assertRegex(result.stderr, r"Installing Holt needs about 999999999 MB free on /, and only [0-9]+ MB are free")


class MarkerTest(unittest.TestCase):
    def test_writes_what_it_reads_back_and_only_root_can_read_it(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            paths = f"HOLT_ETC={folder}; MARKER={folder}/install.conf"
            result = bash(
                common(paths)
                + "write_marker latex=no owner=sam login=sam@example.com\n"
                + "marker_get latex; marker_get owner; marker_get login; marker_get missing"
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "no\nsam\nsam@example.com\n")
            self.assertEqual(stat.S_IMODE(os.stat(f"{folder}/install.conf").st_mode), 0o600)
            self.assertEqual([p.name for p in Path(folder).iterdir()], ["install.conf"])

    def test_a_holt_without_the_marker_is_left_alone(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            result = bash(common(f"MARKER={folder}/install.conf") + "require_managed_holt; echo went-on")
            self.assertEqual(result.returncode, 1)
            self.assertNotIn("went-on", result.stdout)
            self.assertIn("was not set up by deploy/install.sh", result.stderr)


class EvidenceTest(unittest.TestCase):
    """What counts as a Holt on the machine, for install.sh's refusal."""

    def evidence(self, folder: str) -> str:
        paths = (
            f"APP_DIR={folder}/opt/holt/app; CONFIG={folder}/etc/holt/config.toml; "
            f"DATA_DIR={folder}/var/lib/holt; UNIT_DIR={folder}/etc/systemd/system"
        )
        return bash(common(paths) + "holt_evidence").stdout.strip()

    def test_any_part_of_a_holt_is_found(self) -> None:
        for part in [
            "opt/holt/app/server",
            "etc/holt/config.toml",
            "var/lib/holt/holt.db",
            "etc/systemd/system/holt.service",
        ]:
            with self.subTest(part=part), tempfile.TemporaryDirectory() as folder:
                Path(folder, part).parent.mkdir(parents=True)
                Path(folder, part).write_text("")
                self.assertEqual(self.evidence(folder), f"{folder}/{part}")

    def test_an_empty_machine_has_none(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            # provision.sh makes these folders, which hold no Holt yet.
            Path(folder, "opt/holt/app/arena").mkdir(parents=True)
            Path(folder, "var/lib/holt").mkdir(parents=True)
            self.assertEqual(self.evidence(folder), "")


class PreflightTest(unittest.TestCase):
    """install.sh's step_preflight, with what needs root stood in for."""

    def preflight(
        self, folder: str, adopt: int, marker: bool, kept_schema: int = 0, serve: object = None
    ) -> subprocess.CompletedProcess[str]:
        release = Path(folder, "release")
        release.mkdir(exist_ok=True)
        (release / "RELEASE").write_text("0.1.0\n")
        Path(folder, "etc/holt").mkdir(parents=True, exist_ok=True)
        if marker:
            Path(folder, "etc/holt/install.conf").write_text("latex = yes\n")
        paths = (
            f"APP_DIR={folder}/opt/holt/app; CONFIG={folder}/etc/holt/config.toml; "
            f"MARKER={folder}/etc/holt/install.conf; DATA_DIR={folder}/var/lib/holt; "
            f"UNIT_DIR={folder}/etc/systemd/system; UPGRADE_STATE={folder}/opt/holt/upgrade-state; "
            f"RELEASE_DIR={release}; ADOPT={adopt}; LATEX=yes\n"
            f"take_lock() {{ :; }}\nneed_space() {{ echo need-space; }}\nneed_network() {{ echo need-network; }}\n"
            f"database_schema() {{ echo {kept_schema}; }}\nrelease_schema() {{ echo 27; }}\n"
        )
        # Not signed in to Tailscale, unless the test says what port 443 does.
        Path(folder, "status").write_text(json.dumps(tailscale_status() if serve is not None else {}))
        Path(folder, "serve").write_text(json.dumps(serve))
        paths += f'tailscale() {{ if [[ $1 == status ]]; then cat {folder}/status; else cat {folder}/serve; fi; }}\n'
        return bash(common(paths) + function(INSTALL, "check_port_443") + function(INSTALL, "step_preflight") + "step_preflight")

    def test_says_early_when_port_443_is_not_holts_alone(self) -> None:
        host = "holt.example.ts.net:443"
        holt = {"/": {"Proxy": "unix:/run/holt/web.sock"}}
        shared = {"Web": {host: {"Handlers": {**holt, "/other/": {"Proxy": "http://127.0.0.1:3000"}}}}}
        clean = {"Web": {host: {"Handlers": holt}}}
        for serve, message in [
            (shared, "holt.example.ts.net/other/ -> http://127.0.0.1:3000"),
            ({**clean, "AllowFunnel": {host: True}}, "Tailscale Funnel"),
            (clean, None),
            ({}, None),
        ]:
            with self.subTest(serve=serve), tempfile.TemporaryDirectory() as folder:
                result = self.preflight(folder, adopt=0, marker=True, serve=serve)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertRegex(result.stdout, r"preflight +ok")
                if message is None:
                    self.assertEqual(result.stderr, "")
                else:
                    self.assertRegex(result.stdout, r"port 443 +needs you")
                    self.assertIn(message, result.stderr)

    def test_refuses_a_holt_it_did_not_set_up_and_changes_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "etc/holt").mkdir(parents=True)
            Path(folder, "etc/holt/config.toml").write_text("owner's config")
            result = self.preflight(folder, adopt=0, marker=False)
            self.assertEqual(result.returncode, 1)
            self.assertIn("already has a Holt that install.sh did not set up", result.stderr)
            self.assertIn("--adopt", result.stderr)
            self.assertEqual(result.stdout, "")
            self.assertEqual(Path(folder, "etc/holt/config.toml").read_text(), "owner's config")
            self.assertFalse(Path(folder, "etc/holt/install.conf").exists())

    def test_goes_on_with_adopt_or_with_its_own_marker(self) -> None:
        for adopt, marker in [(1, False), (0, True)]:
            with self.subTest(adopt=adopt, marker=marker), tempfile.TemporaryDirectory() as folder:
                Path(folder, "etc/holt").mkdir(parents=True)
                Path(folder, "etc/holt/config.toml").write_text("")
                result = self.preflight(folder, adopt=adopt, marker=marker)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("preflight", result.stdout)

    def test_checks_space_and_network_before_a_first_install_only(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            self.assertIn("need-network", self.preflight(folder, adopt=0, marker=False).stdout)
        with tempfile.TemporaryDirectory() as folder:
            self.assertNotIn("need-network", self.preflight(folder, adopt=0, marker=True).stdout)

    def test_refuses_a_release_older_than_the_kept_database_before_changing_anything(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            result = self.preflight(folder, adopt=0, marker=True, kept_schema=28)
            self.assertEqual(result.returncode, 1)
            self.assertIn("comes from a newer Holt (schema 28) than 0.1.0 (schema 27)", result.stderr)
            self.assertIn("Nothing was changed", result.stderr)
            self.assertEqual(result.stdout, "")
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(self.preflight(folder, adopt=0, marker=True, kept_schema=27).returncode, 0)

    def test_refuses_while_an_upgrade_is_unfinished(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "opt/holt").mkdir(parents=True)
            Path(folder, "opt/holt/upgrade-state").write_text("stage=4\n")
            result = self.preflight(folder, adopt=0, marker=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn("an upgrade did not finish", result.stderr)

    def test_refuses_a_folder_that_is_not_a_release(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            self.preflight(folder, adopt=0, marker=False)
            Path(folder, "release", "RELEASE").unlink()
            paths = f"RELEASE_DIR={folder}/release; ADOPT=0; LATEX=yes\ntake_lock() {{ :; }}\n"
            result = bash(common(paths) + function(INSTALL, "step_preflight") + "step_preflight")
            self.assertEqual(result.returncode, 1)
            self.assertIn("is not a Holt release", result.stderr)


class ArgumentTest(unittest.TestCase):
    """The checks every value passes before it reaches the config or a command."""

    def valid(self, kind: str, value: str) -> bool:
        functions = "".join(function(INSTALL, f"valid_{name}") for name in ("login", "repo", "branch", "origin", "user"))
        return subprocess.run(["bash", "-c", functions + f'valid_{kind} "$1"', "_", value], check=False).returncode == 0

    def test_accepts_ordinary_values(self) -> None:
        for kind, value in [
            ("login", "you@example.com"),
            ("login", "you@github"),
            ("repo", "you/oss-scout-data"),
            ("branch", "claude/scout-data"),
            ("origin", "https://box.tail1234.ts.net"),
            ("user", "sam"),
        ]:
            with self.subTest(kind=kind, value=value):
                self.assertTrue(self.valid(kind, value))

    def test_refuses_what_could_break_out_of_the_config_or_a_command(self) -> None:
        for kind, value in [
            ("login", 'you@example.com"\nlog_level = "trace'),
            ("login", "$(id)@example.com"),
            ("login", "you"),
            ("repo", "you/../x"),
            ("repo", "you/.."),
            ("repo", "you/x y"),
            ("repo", 'you/x"'),
            ("branch", "a..b"),
            ("branch", "/abs"),
            ("branch", "a b"),
            ("origin", "http://box.ts.net"),
            ("origin", "https://box.ts.net/"),
            ("origin", "https://box.ts.net/pair"),
            ("origin", "https://box"),
            ("user", "root"),
            ("user", "holt"),
            ("user", "agent"),
            ("user", "Sam"),
            ("user", "sam;id"),
        ]:
            with self.subTest(kind=kind, value=value):
                self.assertFalse(self.valid(kind, value))


class RenderConfigTest(unittest.TestCase):
    def render(self, *pairs: str) -> tuple[subprocess.CompletedProcess[str], str]:
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder, "config.toml")
            script = function(INSTALL, "render_config") + 'render_config "$@"'
            result = subprocess.run(
                ["bash", "-c", script, "_", str(CONFIG_EXAMPLE), str(out), *pairs],
                capture_output=True, text=True, check=False,
            )
            return result, out.read_text() if out.exists() else ""

    def test_sets_the_values_and_keeps_the_rest_of_the_example(self) -> None:
        result, text = self.render(
            "top.public_origin=https://box.tail1234.ts.net",
            "owner.tailscale_login=you@example.com",
            "ntfy.topic=holt-0123456789abcdef",
            "scout.data_repo=you/data",
            "scout.data_branch=scout/data",
            "scout.tool_repo=you/oss-scout",
            "owner_shell.enabled=true",
            "owner_shell.unix_user=sam",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        config = tomllib.loads(text)
        example = tomllib.loads(CONFIG_EXAMPLE.read_text())
        self.assertEqual(config["public_origin"], "https://box.tail1234.ts.net")
        self.assertEqual(config["owner"]["tailscale_login"], "you@example.com")
        self.assertEqual(config["ntfy"]["topic"], "holt-0123456789abcdef")
        self.assertEqual(config["scout"]["data_branch"], "scout/data")
        self.assertIs(config["owner_shell"]["enabled"], True)
        self.assertEqual(config["owner_shell"]["unix_user"], "sam")
        # Nothing else moved: same keys, same other values, the comments kept.
        self.assertEqual(config["providers"], example["providers"])
        self.assertEqual(config["actions"], example["actions"])
        self.assertEqual(len(text.splitlines()), len(CONFIG_EXAMPLE.read_text().splitlines()))
        self.assertIn('tailscale_login = "you@example.com" # used by the sign-in issue', text)

    def test_writes_nothing_for_a_key_the_example_does_not_have(self) -> None:
        result, text = self.render("owner.no_such_key=x")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("has no owner.no_such_key", result.stderr)
        self.assertEqual(text, "")


class ConfigValuesTest(unittest.TestCase):
    def test_reads_back_what_install_compares(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder, "config.toml")
            config.write_text(
                'public_origin = "https://box.ts.net"\n[owner]\ntailscale_login = "a@b"\n'
                '[owner_shell]\nenabled = true\n'
            )
            result = bash(f"CONFIG={config}\n" + function(INSTALL, "config_values") + "config_values")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                result.stdout.splitlines(),
                [
                    "top.public_origin=https://box.ts.net",
                    "owner.tailscale_login=a@b",
                    "scout.data_repo=",
                    "scout.data_branch=",
                    "scout.tool_repo=",
                    "owner_shell.enabled=true",
                ],
            )


class AppStepTest(unittest.TestCase):
    """install.sh's step_app, into a temporary /opt/holt."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.release = Path(self.folder, "release")
        (self.release / "server" / "dist").mkdir(parents=True)
        (self.release / "RELEASE").write_text("0.2.0\n")
        (self.release / "server" / "dist" / "index.js").write_text("")
        self.app = Path(self.folder, "opt", "app")
        (self.app / "arena").mkdir(parents=True)

    def step(self, kept_schema: int = 0, local_socket_active: bool = False) -> subprocess.CompletedProcess[str]:
        active = "true" if local_socket_active else "false"
        paths = (
            f"APP_DIR={self.app}; OPT_DIR={self.folder}/opt; RELEASE_DIR={self.release}\n"
            f"prepare_app() {{ :; }}\nneed_space() {{ :; }}\n"
            f"local_socket_active() {{ {active}; }}\n"
            f"systemctl() {{ echo \"systemctl $*\"; }}\n"
            f"database_schema() {{ echo {kept_schema}; }}\nrelease_schema() {{ echo 27; }}\n"
        )
        return bash(common(paths) + function(INSTALL, "step_app") + "step_app; echo APP_CHANGED=${APP_CHANGED:-0}")

    def test_puts_the_release_in_the_empty_folder_and_then_leaves_it(self) -> None:
        first = self.step()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn("app                    changed (0.2.0)", first.stdout)
        self.assertIn("APP_CHANGED=1", first.stdout)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.2.0\n")
        self.assertFalse(Path(f"{self.app}.new").exists())
        second = self.step()
        self.assertIn("app                    unchanged (0.2.0)", second.stdout)
        self.assertIn("APP_CHANGED=0", second.stdout)

    def test_sends_another_installed_version_to_upgrade(self) -> None:
        (self.app / "server").mkdir()
        (self.app / "RELEASE").write_text("0.1.0\n")
        result = self.step()
        self.assertEqual(result.returncode, 1)
        self.assertIn("Holt 0.1.0 is in", result.stderr)
        self.assertIn("upgrade.sh", result.stderr)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")

    def test_leaves_files_that_are_not_holts_alone(self) -> None:
        (self.app / "notes.txt").write_text("mine")
        result = self.step()
        self.assertEqual(result.returncode, 1)
        self.assertIn("holds files that are not Holt's", result.stderr)
        self.assertEqual((self.app / "notes.txt").read_text(), "mine")

    def test_a_copy_left_by_a_run_that_was_stopped_is_replaced(self) -> None:
        Path(f"{self.app}.new").mkdir()
        Path(f"{self.app}.new", "half").write_text("")
        result = self.step()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.app / "half").exists())

    def test_stops_local_socket_before_replacing_app_folder(self) -> None:
        result = self.step(local_socket_active=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("systemctl stop holt-local.socket", result.stdout)


class InstallCliTest(unittest.TestCase):
    """install.sh's option parsing and step_service socket activation handling."""

    def test_unknown_option_always_exits_even_if_usage_fails(self) -> None:
        source = INSTALL.read_text()
        self.assertNotIn("usage >&2 && die", source)
        result = subprocess.run([str(INSTALL), "--no-such-flag"], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("unknown option: --no-such-flag", result.stderr)
        # Even if stderr is closed so usage fails, die still runs and exits non-zero.
        closed = bash(f'"{INSTALL}" --no-such-flag 2>&-')
        self.assertEqual(closed.returncode, 1)

    def test_missing_option_values_report_clearly(self) -> None:
        for flag in ("--tailscale-login", "--owner", "--origin"):
            with self.subTest(flag=flag):
                result = subprocess.run([str(INSTALL), flag], capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"{flag} takes a value", result.stderr)

    def run_service_step(
        self,
        *,
        holt_enabled: bool,
        holt_active: bool,
        sock_enabled: bool,
        sock_active: bool,
        app_changed: int = 0,
        config_changed: int = 0,
    ) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder, "log")
            enabled = set()
            active = set()
            if holt_enabled:
                enabled.add("holt")
            if holt_active:
                active.add("holt")
            if sock_enabled:
                enabled.add("holt-local.socket")
            if sock_active:
                active.add("holt-local.socket")
            stubs = f"""
UNIT_DIR={folder}/units
CREDENTIALS_MISSING=0; APP_CHANGED={app_changed}; CONFIG_CHANGED={config_changed}
ENABLED=" {' '.join(sorted(enabled))} "
ACTIVE=" {' '.join(sorted(active))} "
systemctl() {{
  case $1 in
    is-enabled) [[ $ENABLED == *" ${{*: -1}} "* ]] ;;
    is-active) [[ $ACTIVE == *" ${{*: -1}} "* ]] ;;
    *) echo "systemctl $*" >>{log} ;;
  esac
}}
"""
            result = bash(common(stubs) + function(INSTALL, "step_service") + "step_service")
            calls = log.read_text().splitlines() if log.exists() else []
            return result, calls

    def test_step_service_starts_local_socket_with_holt_only_when_enabled(self) -> None:
        res_on, calls_on = self.run_service_step(
            holt_enabled=True, holt_active=False, sock_enabled=True, sock_active=False
        )
        self.assertEqual(res_on.returncode, 0, res_on.stderr)
        self.assertIn("systemctl start holt-local.socket holt", calls_on)

        res_off, calls_off = self.run_service_step(
            holt_enabled=True, holt_active=False, sock_enabled=False, sock_active=False
        )
        self.assertEqual(res_off.returncode, 0, res_off.stderr)
        self.assertIn("systemctl start holt", calls_off)
        self.assertFalse(any("holt-local.socket" in c for c in calls_off))

    def test_step_service_restarts_with_socket_when_enabled_but_not_active(self) -> None:
        res, calls = self.run_service_step(
            holt_enabled=True, holt_active=True, sock_enabled=True, sock_active=False
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("service                changed", res.stdout)
        self.assertIn("systemctl stop holt", calls)
        self.assertIn("systemctl start holt-local.socket holt", calls)

    def test_step_service_is_unchanged_when_both_are_already_active(self) -> None:
        res, calls = self.run_service_step(
            holt_enabled=True, holt_active=True, sock_enabled=True, sock_active=True
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("service                unchanged", res.stdout)
        self.assertEqual(calls, [])

    def test_start_holt_stops_local_socket_if_start_fails(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder, "log")
            stubs = f"""
systemctl() {{
  echo "systemctl $*" >>{log}
  [[ $1 != start ]] || return 1
}}
journalctl() {{ :; }}
"""
            res = bash(common(stubs) + "start_holt 1")
            self.assertNotEqual(res.returncode, 0)
            self.assertEqual(
                log.read_text().splitlines(),
                [
                    "systemctl reset-failed holt",
                    "systemctl start holt-local.socket holt",
                    "systemctl stop holt-local.socket",
                ],
            )


class SchemaTest(unittest.TestCase):
    """install.sh will not put a release over a database a newer one made."""

    def schema(self, name: str, folder: str) -> str:
        script = f"DATA_DIR={folder}\n" + function(INSTALL, name) + f"{name} {folder}"
        result = bash(script)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.strip()

    def test_reads_the_newest_migration_of_a_release(self) -> None:
        self.assertEqual(self.schema("release_schema", str(ROOT)), str(len(list((ROOT / "server" / "migrations").glob("*.sql")))))

    def test_reads_the_schema_of_a_kept_database_and_zero_without_one(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(self.schema("database_schema", folder), "0")
            db = sqlite3.connect(Path(folder, "holt.db"))
            db.execute("CREATE TABLE schema_migrations (version INTEGER)")
            db.executemany("INSERT INTO schema_migrations VALUES (?)", [(1,), (29,), (3,)])
            db.commit()
            db.close()
            self.assertEqual(self.schema("database_schema", folder), "29")

    def test_is_checked_before_provision_runs(self) -> None:
        source = INSTALL.read_text()
        self.assertIn("database_schema", function(INSTALL, "step_preflight"))
        self.assertLess(source.index("\nstep_preflight\n"), source.index("\nstep_provision\n"))


class RollbackTest(unittest.TestCase):
    """upgrade.sh's rollback, wherever the two moves of the app had got to."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.app = Path(self.folder, "app")
        self.log = Path(self.folder, "log")

    def make(self, path: Path, version: str) -> None:
        (path / "deploy").mkdir(parents=True)
        (path / "RELEASE").write_text(version + "\n")

    def rollback(
        self,
        stage: int,
        backup: str = "/backups/holt-1.db",
        *,
        local_socket_active: int = 0,
        local_socket_enabled: bool = False,
        provision_fails: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        app = self.app
        unit_dir = Path(self.folder, "units")
        unit_dir.mkdir(exist_ok=True)
        (unit_dir / "holt-local.socket").write_text("")
        sock_enabled_cmd = "true" if local_socket_enabled else "false"
        provision_body = (
            'echo "boom from provision"; return 1' if provision_fails else 'log "provision $(cat "$1/../RELEASE")"'
        )
        stubs = f"""
OPT_DIR={self.folder}; APP_DIR={app}; NEW_DIR={app}.new; OLD_DIR={app}.old; FAILED_DIR={app}.failed
ROLLBACK_LOG={self.folder}/rollback-provision.log
DATA_DIR={self.folder}/data; UPGRADE_STATE={self.folder}/state; MARKER={self.folder}/marker
UNIT_DIR={unit_dir}
STAGE={stage}; BACKUP={backup}; OLD_VERSION=0.1.0; LOCAL_SOCKET_ACTIVE={local_socket_active}
log() {{ echo "$*" >>{self.log}; }}
local_socket_active() {{ return 1; }}
local_socket_enabled() {{ {sock_enabled_cmd}; }}
systemctl() {{ log systemctl "$@"; }}
holt_admin() {{ log "holt_admin $(cat "$1/RELEASE") ${{*:2}}"; }}
run_provision() {{ {provision_body}; }}
start_holt() {{ log "start $(cat {app}/RELEASE) socket=${{1:-0}}"; }}
"""
        Path(self.folder, "state").write_text("stage=4\n")
        return bash(common() + stubs + function(UPGRADE, "rollback") + "rollback")

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines()

    def test_after_both_moves_the_old_app_and_database_come_back(self) -> None:
        self.make(self.app, "0.2.0")
        self.make(Path(f"{self.app}.old"), "0.1.0")
        result = self.rollback(4)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")
        self.assertEqual(Path(f"{self.app}.failed", "RELEASE").read_text(), "0.2.0\n")
        self.assertFalse(Path(f"{self.app}.old").exists())
        self.assertEqual(
            self.calls(),
            [
                "systemctl stop holt-local.socket holt",
                "holt_admin 0.2.0 restore /backups/holt-1.db",
                "provision 0.1.0",
                "start 0.1.0 socket=0",
                "holt_admin 0.1.0 check",
            ],
        )
        self.assertFalse(Path(self.folder, "state").exists())
        self.assertFalse(Path(self.folder, "rollback-provision.log").exists())
        self.assertIn("Holt 0.1.0 is running again", result.stdout)

    def test_brings_back_local_socket_only_if_it_was_active_before(self) -> None:
        self.make(self.app, "0.2.0")
        self.make(Path(f"{self.app}.old"), "0.1.0")
        res_on = self.rollback(4, local_socket_active=1, local_socket_enabled=True)
        self.assertEqual(res_on.returncode, 0, res_on.stderr)
        self.assertIn("start 0.1.0 socket=1", self.calls())

        # Enabled, but was NOT active before the upgrade: stays off.
        self.log.unlink()
        self.make(Path(f"{self.app}.old"), "0.1.0")
        Path(self.app, "RELEASE").write_text("0.2.0\n")
        res_off = self.rollback(4, local_socket_active=0, local_socket_enabled=True)
        self.assertEqual(res_off.returncode, 0, res_off.stderr)
        self.assertIn("start 0.1.0 socket=0", self.calls())

    def test_writes_failed_rollback_provision_log_under_opt_holt_with_0600_and_names_it(self) -> None:
        self.make(self.app, "0.2.0")
        self.make(Path(f"{self.app}.old"), "0.1.0")
        result = self.rollback(4, provision_fails=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        log_path = Path(self.folder, "rollback-provision.log")
        self.assertTrue(log_path.exists())
        self.assertEqual(stat.S_IMODE(log_path.stat().st_mode), 0o600)
        self.assertIn("boom from provision", log_path.read_text())
        self.assertIn(f"FAILED (see {log_path})", result.stdout)
        self.assertTrue(Path(self.folder, "state").exists())

    def test_after_the_first_move_only(self) -> None:
        self.make(Path(f"{self.app}.old"), "0.1.0")
        self.make(Path(f"{self.app}.new"), "0.2.0")
        result = self.rollback(4)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")
        self.assertIn("holt_admin 0.2.0 restore /backups/holt-1.db", self.calls())
        self.assertFalse(Path(f"{self.app}.new").exists())

    def test_before_the_moves_the_installed_app_stays(self) -> None:
        self.make(self.app, "0.1.0")
        self.make(Path(f"{self.app}.new"), "0.2.0")
        result = self.rollback(4)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")
        self.assertFalse(Path(f"{self.app}.failed").exists())

    def test_a_second_rollback_after_a_crash_in_the_first_ends_the_same(self) -> None:
        self.make(self.app, "0.1.0")
        self.make(Path(f"{self.app}.failed"), "0.2.0")
        result = self.rollback(4)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")
        self.assertIn("holt_admin 0.2.0 restore /backups/holt-1.db", self.calls())

    def test_before_the_new_app_ran_the_database_is_left_alone(self) -> None:
        self.make(self.app, "0.1.0")
        self.make(Path(f"{self.app}.new"), "0.2.0")
        for stage, provision in [(1, False), (2, False), (3, True)]:
            with self.subTest(stage=stage):
                self.log.unlink(missing_ok=True)
                if not Path(f"{self.app}.new").exists():
                    self.make(Path(f"{self.app}.new"), "0.2.0")
                self.assertEqual(self.rollback(stage).returncode, 0)
                self.assertFalse(any("restore" in call for call in self.calls()))
                self.assertEqual(any("provision" in call for call in self.calls()), provision)
                self.assertEqual((self.app / "RELEASE").read_text(), "0.1.0\n")

    def test_with_no_database_before_it_removes_the_one_the_new_release_made(self) -> None:
        self.make(self.app, "0.2.0")
        self.make(Path(f"{self.app}.old"), "0.1.0")
        data = Path(self.folder, "data")
        data.mkdir()
        (data / "holt.db").write_text("")
        self.assertEqual(self.rollback(4, backup="none").returncode, 0)
        self.assertFalse((data / "holt.db").exists())
        self.assertFalse(any("restore" in call for call in self.calls()))

    def test_says_so_and_keeps_the_state_when_the_database_did_not_come_back(self) -> None:
        self.make(self.app, "0.2.0")
        self.make(Path(f"{self.app}.old"), "0.1.0")
        result = self.rollback(4, backup="")
        self.assertIn("database               NOT restored", result.stdout)
        self.assertIn("the rollback did not finish", result.stdout)
        self.assertTrue(Path(self.folder, "state").exists())


class UpgradeScriptTest(unittest.TestCase):
    def test_reads_the_version_from_the_file_name(self) -> None:
        for name, expected in [
            ("holt-0.1.1-linux-x64.tar.gz", "0.1.1"),
            ("holt-0.1.1-vmtest-linux-x64.tar.gz", "0.1.1-vmtest"),
            ("holt-0.1.1-rc.2-linux-x64.tar.gz", "0.1.1-rc.2"),
            ("holt-0.1-linux-x64.tar.gz", None),
            ("holt-0.1.1-linux-arm64.tar.gz", None),
            ("holt-0.1.1;id-linux-x64.tar.gz", None),
            ("other-0.1.1-linux-x64.tar.gz", None),
        ]:
            with self.subTest(name=name):
                result = bash(common() + function(UPGRADE, "tarball_version") + f"tarball_version '{name}'")
                self.assertEqual(result.stdout, "" if expected is None else expected + "\n")
                self.assertEqual(result.returncode == 0, expected is not None)

    def test_every_failure_after_the_stop_rolls_back(self) -> None:
        source = UPGRADE.read_text()
        trap = source.index("trap on_exit EXIT")
        self.assertLess(trap, source.index("stop_holt\n"))
        self.assertIn("trap 'echo; say \"stopped\"; exit 130' INT TERM HUP", source)
        # The tarball is checked, and Holt keeps running, before the trap is set.
        for check in ("sha256sum --check", "version_lt", "need_space", "need_network", "--wait-for-apt"):
            self.assertLess(source.index(check), trap, check)
        self.assertNotIn("/tmp/", source)
        self.assertNotIn("/run/lock/", COMMON.read_text())

    def test_rollback_cannot_be_stopped_halfway(self) -> None:
        self.assertTrue(function(UPGRADE, "rollback").startswith("rollback() {\n  trap '' INT TERM HUP\n"))

    def test_the_stages_come_in_order(self) -> None:
        source = UPGRADE.read_text()
        order = [
            "set_stage 1", "stop_holt\n", "backup) ||", "set_stage 2", "set_stage 3",
            'run_provision "$NEW_DIR/deploy"', "set_stage 4", 'mv "$APP_DIR" "$OLD_DIR"',
            "migrate ||", 'start_holt "$bring_socket" ||', "check 2>&1)", 'rm -f "$UPGRADE_STATE"',
        ]
        positions = [source.index(item) for item in order[:-1]] + [source.rindex(order[-1])]
        self.assertEqual(positions, sorted(positions))

    def test_state_file_persists_local_socket_flag(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            script = (
                common(f"OPT_DIR={folder}; UPGRADE_STATE={folder}/state")
                + "STAGE=3; BACKUP=/b/1.db; OLD_VERSION=0.1.0; NEW_VERSION=0.2.0; LOCAL_SOCKET_ACTIVE=1\n"
                + function(UPGRADE, "save_state")
                + function(UPGRADE, "load_state")
                + "save_state\n"
                + "STAGE=0; BACKUP=''; OLD_VERSION=''; NEW_VERSION=''; LOCAL_SOCKET_ACTIVE=0\n"
                + "load_state\n"
                + 'printf "%s|%s|%s|%s|%s\\n" "$STAGE" "$BACKUP" "$OLD_VERSION" "$NEW_VERSION" "$LOCAL_SOCKET_ACTIVE"\n'
            )
            result = bash(script)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "3|/b/1.db|0.1.0|0.2.0|1\n")


class PurgeTest(unittest.TestCase):
    def ask(self, answer: str) -> subprocess.CompletedProcess[str]:
        return bash(common() + function(UNINSTALL, "confirm_purge") + "confirm_purge; echo went-on", stdin=answer)

    def test_goes_on_only_after_purge_is_typed(self) -> None:
        self.assertIn("went-on", self.ask("purge\n").stdout)
        for answer in ["", "y\n", "yes\n", "Purge\n", " purge\n"]:
            with self.subTest(answer=answer):
                result = self.ask(answer)
                self.assertEqual(result.returncode, 1)
                self.assertNotIn("went-on", result.stdout)
                self.assertIn("nothing was changed", result.stderr)

    def test_asks_before_it_changes_anything(self) -> None:
        source = UNINSTALL.read_text()
        main = source[source.index("require_root_on_ubuntu\n"):]
        self.assertLess(main.index("confirm_purge"), main.index("step_services"))

    def test_a_machine_with_no_holt_is_left_alone_without_an_error(self) -> None:
        source = UNINSTALL.read_text()
        main = source[source.index("require_root_on_ubuntu\n"):]
        self.assertLess(main.index("there is no Holt here"), main.index("require_managed_holt"))
        self.assertLess(main.index("there is no Holt here"), main.index("confirm_purge"))

    def test_keeps_data_unless_purged(self) -> None:
        files = re.search(r"^FILES=\((.*?)\)$", UNINSTALL.read_text(), re.MULTILINE | re.DOTALL)
        assert files is not None
        for kept in ("/var/lib/holt", "/etc/holt\"", "/etc/holt/credentials", "/etc/holt/local-browser", "/srv/agent", "/home/agent"):
            self.assertNotIn(kept, files.group(1))
        data = re.search(r"^DATA=\((.*?)\)$", UNINSTALL.read_text(), re.MULTILINE | re.DOTALL)
        assert data is not None
        # /etc/holt holds /etc/holt/local-browser certificates as well as config and credentials.
        self.assertIn("/etc/holt", data.group(1))

    def test_removes_every_program_that_provision_puts_in_usr_local_bin(self) -> None:
        files = re.search(r"^FILES=\((.*?)\)$", UNINSTALL.read_text(), re.MULTILINE | re.DOTALL)
        assert files is not None
        installed = set(re.findall(r"/usr/local/bin/holt[a-z-]*", PROVISION.read_text()))
        self.assertIn("/usr/local/bin/holt", installed)
        self.assertLessEqual(installed, set(files.group(1).split()))

    def test_step_files_removes_the_holt_command_and_is_safe_to_repeat(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            command, other = Path(folder, "holt"), Path(folder, "holt-of-somebody-else")
            command.write_text("")
            other.write_text("")
            script = (common() + function(UNINSTALL, "remove") + function(UNINSTALL, "step_files")
                      + f"rmdir() {{ return 1; }}\nFILES=({command})\nstep_files\nstep_files\n")
            result = bash(script)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([line.split()[1] for line in result.stdout.splitlines()], ["changed", "unchanged"])
            self.assertFalse(command.exists())
            self.assertTrue(other.exists())

    def test_every_systemd_unit_is_uninstalled_and_sockets_stop_before_their_services(self) -> None:
        match = re.search(r"^UNITS=\((.*?)\)$", UNINSTALL.read_text(), re.MULTILINE | re.DOTALL)
        assert match is not None
        units = match.group(1).split()
        disk_units = sorted(p.name for p in (DEPLOY / "systemd").iterdir() if p.is_file())
        self.assertEqual(sorted(units), disk_units)
        self.assertLess(units.index("holt-local.socket"), units.index("holt.service"))
        self.assertLess(units.index("holt-latex.socket"), units.index("holt-latex@.service"))
        self.assertLess(units.index("holt-backup.timer"), units.index("holt-backup.service"))
        self.assertLess(units.index("holt-oss-scout-update.timer"), units.index("holt-oss-scout-update.service"))

    def test_removes_only_holts_hosts_lines_and_preserves_everything_else(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            hosts = Path(folder, "hosts")
            original = (
                "127.0.0.1 localhost\n"
                "::1 localhost ip6-localhost\n"
                "127.0.0.1 holt.internal # added by Holt's provision.sh\n"
                "10.0.0.5 custom.local\n"
                "::1 holt.internal # added by Holt's provision.sh\n"
                "127.0.0.1 holt.internal # owner's own line\n\n"
            )
            hosts.write_text(original)
            hosts.chmod(0o644)
            inode_before = hosts.stat().st_ino
            setup = (
                f'HOSTS_FILE={hosts}\n'
                'LOCAL_BROWSER_HOSTS=(\n'
                '  "127.0.0.1 holt.internal # added by Holt\'s provision.sh"\n'
                '  "::1 holt.internal # added by Holt\'s provision.sh"\n'
                ')\n'
            )
            first = bash(common(setup) + function(UNINSTALL, "step_hosts") + "step_hosts")
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn("hosts                  changed", first.stdout)
            self.assertEqual(
                hosts.read_text(),
                "127.0.0.1 localhost\n"
                "::1 localhost ip6-localhost\n"
                "10.0.0.5 custom.local\n"
                "127.0.0.1 holt.internal # owner's own line\n\n",
            )
            self.assertEqual(hosts.stat().st_ino, inode_before)
            self.assertEqual(stat.S_IMODE(hosts.stat().st_mode), 0o644)

            second = bash(common(setup) + function(UNINSTALL, "step_hosts") + "step_hosts")
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIn("hosts                  unchanged", second.stdout)

    def test_step_hosts_refuses_a_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder, "real-hosts")
            target.write_text("127.0.0.1 holt.internal # added by Holt's provision.sh\n")
            link = Path(folder, "hosts")
            link.symlink_to(target)
            setup = (
                f'HOSTS_FILE={link}\n'
                'LOCAL_BROWSER_HOSTS=(\n'
                '  "127.0.0.1 holt.internal # added by Holt\'s provision.sh"\n'
                '  "::1 holt.internal # added by Holt\'s provision.sh"\n'
                ')\n'
            )
            result = bash(common(setup) + function(UNINSTALL, "step_hosts") + "step_hosts")
            self.assertEqual(result.returncode, 1)
            self.assertIn("refusing to modify symlink", result.stderr)
            self.assertIn("holt.internal", target.read_text())


class ProvisionHoltCommandTest(unittest.TestCase):
    def test_the_service_step_installs_the_holt_command_as_roots_own(self) -> None:
        body = (
            "set -euo pipefail\nCHAT_BROKER_CHANGED=0 ARENA_BROKER_CHANGED=0 WARNINGS=()\n"
            "CHAT_UNIT=/dev/null ARENA_UNIT=/dev/null FILES_DIR=files SYSTEMD_FILES_DIR=systemd SCRIPT_DIR=.\n"
            "changed() { :; }\nensure_dir() { :; }\nrefuse_symlink() { :; }\nsystemctl() { :; }\ncmp() { :; }\n"
            'ensure_file() { echo "$*"; }\n'
        )
        result = bash(body + function(PROVISION, "step_holt_service") + "step_holt_service\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("files/holt /usr/local/bin/holt root root 0755", result.stdout.splitlines())
        self.assertIn("files/holt-admin /usr/local/bin/holt-admin root root 0755", result.stdout.splitlines())


class ProvisionLocalBrowserDeferTest(unittest.TestCase):
    def test_defer_flag_enables_local_socket_without_starting_it(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            cfg = tmp / "config.toml"
            cfg.write_text("[local_browser]\nenabled = true\n")
            hosts = tmp / "hosts"
            hosts.write_text("127.0.0.1 localhost\n")
            port_start = tmp / "port_start"
            port_start.write_text("1024\n")
            unit = tmp / "holt-local.socket"
            local_dir = tmp / "local-browser"
            script = (
                "set -euo pipefail\nSTATUS=unchanged\nWARNINGS=()\n"
                f"SYSTEMD_FILES_DIR={DEPLOY / 'systemd'}\nLOCAL_SOCKET_UNIT={unit}\n"
                f"HOLT_CONFIG={cfg}\nHOSTS_FILE={hosts}\nLOCAL_BROWSER_DIR={local_dir}\n"
                f"UNPRIVILEGED_PORT_START={port_start}\n"
                'LOCAL_BROWSER_HOSTS=("127.0.0.1 holt.internal # added by Holt\'s provision.sh" "::1 holt.internal # added by Holt\'s provision.sh")\n'
                'die() { echo "die: $*" >&2; exit 1; }\n'
                'changed() { [[ $STATUS == skipped ]] || STATUS=changed; }\n'
                'refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }\n'
                'ensure_file() { cmp -s "$1" "$2" || { cp "$1" "$2"; changed; }; }\n'
                'ensure_dir() { :; }\nensure_mode() { :; }\napt_install() { :; }\n'
                'mint_local_browser_certificate() { mkdir "$LOCAL_BROWSER_DIR"; }\n'
                'exec 3>&1\n'
                'systemctl() {\n'
                '  case $1 in\n'
                '    is-enabled|is-active) return 1 ;;\n'
                '    *) echo "systemctl $*" >&3 ;;\n'
                '  esac\n'
                '}\n'
                + function(PROVISION, "foreign_local_browser_hosts")
                + function(PROVISION, "ensure_local_browser_hosts")
                + function(PROVISION, "remove_local_browser_hosts")
                + function(PROVISION, "step_local_browser")
                + "HOLT_LOCAL_SOCKET_START=no step_local_browser\n"
            )
            result = bash(script)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = result.stdout.splitlines()
            self.assertIn("systemctl enable holt-local.socket", lines)
            self.assertNotIn("systemctl start holt-local.socket", lines)
            self.assertTrue(local_dir.is_dir())
            self.assertIn("127.0.0.1 holt.internal # added by Holt's provision.sh", hosts.read_text())


def tailscale_status(**changes: object) -> dict[str, object]:
    status: dict[str, object] = {
        "BackendState": "Running",
        "Self": {"UserID": 9007199254740993, "Tags": None, "DNSName": "holt.example.ts.net."},
        # Rounded by jq, this id would name the other user.
        "User": {
            "9007199254740992": {"LoginName": "other@example.com"},
            "9007199254740993": {"LoginName": "sam@example.com"},
        },
        "CertDomains": ["holt.example.ts.net"],
    }
    status.update(changes)
    return status


TAGGED = {"UserID": 9007199254740993, "Tags": ["tag:server"], "DNSName": "holt.example.ts.net."}


class OwnerLoginTest(unittest.TestCase):
    """install.sh finds out who may sign in from this machine's own Tailscale login."""

    def ask(
        self, status: dict[str, object] | None, given: str = "", config: bool = False
    ) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "status").write_text(json.dumps(status))
            if config:
                Path(folder, "config.toml").write_text("")
            stubs = f"CONFIG={folder}/config.toml; LOGIN='{given}'\n" + (
                "tailscale() { return 1; }\n" if status is None else f"tailscale() {{ cat {folder}/status; }}\n"
            )
            names = ("valid_login", "tailscale_owner_login", "ask_login")
            functions = "".join(function(INSTALL, name) for name in names)
            return bash(common(stubs) + functions + 'ask_login; echo "LOGIN=$LOGIN"')

    def test_uses_the_login_of_this_machine_and_says_so(self) -> None:
        result = self.ask(tailscale_status())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("LOGIN=sam@example.com", result.stdout)
        self.assertIn("only sam@example.com may sign in to Holt", result.stdout)

    def test_the_option_and_an_existing_config_come_first(self) -> None:
        self.assertEqual(self.ask(tailscale_status(), given="kim@github").stdout, "LOGIN=kim@github\n")
        self.assertEqual(self.ask(tailscale_status(), config=True).stdout, "LOGIN=\n")

    def test_refuses_a_tagged_machine_and_says_why(self) -> None:
        result = self.ask(tailscale_status(Self=TAGGED))
        self.assertEqual(result.returncode, 1)
        self.assertIn("this machine is tagged in Tailscale", result.stderr)
        self.assertIn("add --tailscale-login", result.stderr)
        self.assertNotIn("LOGIN=", result.stdout)

    def test_asks_for_the_option_when_there_is_no_login_to_find(self) -> None:
        for status in (
            None,
            {},
            tailscale_status(BackendState="NeedsLogin"),
            tailscale_status(User={}),
            tailscale_status(User={"9007199254740993": {"LoginName": "tagged-devices"}}),
        ):
            with self.subTest(status=status):
                result = self.ask(status)
                self.assertEqual(result.returncode, 1)
                self.assertIn("add --tailscale-login", result.stderr)


class TailscaleServeTest(unittest.TestCase):
    """install.sh puts Holt on port 443 of the tailnet, and never replaces what is there."""

    HOLT = "unix:/run/holt/web.sock"

    def web(self, proxy: str, path: str = "/", host: str = "holt.example.ts.net") -> dict[str, object]:
        return {
            "TCP": {"443": {"HTTPS": True}},
            "Web": {f"{host}:443": {"Handlers": {path: {"Proxy": proxy}}}},
        }

    def step(
        self,
        serve: object,
        *,
        status: dict[str, object] | None = None,
        help_text: str = "unix:/var/run/myservice.sock",
        active: bool = True,
        serve_fails: bool = False,
    ) -> tuple[str, str, list[str]]:
        """What the step printed, what is left for the owner, and the commands that change something."""
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "status").write_text(json.dumps(status or tailscale_status()))
            Path(folder, "serve").write_text(serve if isinstance(serve, str) else json.dumps(serve))
            web = socket.socket(socket.AF_UNIX)
            web.bind(f"{folder}/web.sock")
            self.addCleanup(web.close)
            todo = re.search(r"^SERVE_TODO=.*\n", INSTALL.read_text(), re.MULTILINE)
            assert todo is not None
            stubs = f"""
CREDENTIALS_MISSING=0
systemctl() {{ {"true" if active else "false"}; }}
timeout() {{ shift; "$@"; }}
tailscale() {{
  case "$*" in
    "status --json") cat {folder}/status ;;
    "serve status --json") cat {folder}/serve ;;
    "serve --help") echo "{help_text}" >&2 ;;
    *) echo "tailscale $*" >>{folder}/log; {'echo "boom" >&2; return 1' if serve_fails else "true"} ;;
  esac
}}
"""
            script = (
                common(stubs)
                + todo.group(0)
                + function(INSTALL, "serve_needs_you")
                + function(INSTALL, "step_tailscale_serve")
                # The real path is what Tailscale knows; the stand-in is only looked at here.
                .replace("! -S $WEB_SOCKET", f"! -S {folder}/web.sock")
                + 'step_tailscale_serve; echo "TODO=$SERVE_TODO"'
            )
            result = bash(script)
            self.assertEqual(result.returncode, 0, result.stderr)
            printed, _, todo_text = result.stdout.partition("TODO=")
            log = Path(folder, "log")
            return printed, todo_text.strip(), log.read_text().splitlines() if log.exists() else []

    def test_serves_a_free_port_and_leaves_nothing_to_do(self) -> None:
        ntfy = {"TCP": {"8443": {"HTTPS": True}}, "Web": {"holt.example.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:2586"}}}}}
        for serve in ({}, "null", ntfy):
            with self.subTest(serve=serve):
                printed, todo, calls = self.step(serve)
                self.assertRegex(printed, r"^tailscale-serve +changed\n$")
                self.assertEqual(todo, "")
                self.assertEqual(calls, [f"tailscale serve --bg --https=443 {self.HOLT}"])

    def test_is_unchanged_when_holt_is_already_there(self) -> None:
        printed, todo, calls = self.step(self.web(self.HOLT))
        self.assertRegex(printed, r"^tailscale-serve +unchanged\n$")
        self.assertEqual((todo, calls), ("", []))

    def state(self, serve: object) -> str:
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "serve").write_text(json.dumps(serve))
            result = bash(common(f"tailscale() {{ cat {folder}/serve; }}") + "serve_state holt.example.ts.net")
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout.strip()

    def test_holt_has_port_443_only_when_it_is_alone_there(self) -> None:
        """Every path of one origin gets Holt's session cookie, which has Path=/."""
        host = "holt.example.ts.net:443"
        app = {"Proxy": "http://127.0.0.1:3000"}
        self.assertEqual(self.state(self.web(self.HOLT)), "holt")
        for path, handler, shown in [
            ("/other/", app, "http://127.0.0.1:3000"),
            ("/files/", {"Path": "/srv/files"}, "/srv/files"),
            ("/again", {"Proxy": self.HOLT}, self.HOLT),
            ("/text", {"Text": "hello"}, "a fixed text"),
        ]:
            for holt_first in (True, False):
                with self.subTest(path=path, holt_first=holt_first):
                    entries = [("/", {"Proxy": self.HOLT}), (path, handler)]
                    handlers = dict(entries if holt_first else entries[::-1])
                    serve = {"TCP": {"443": {"HTTPS": True}}, "Web": {host: {"Handlers": handlers}}}
                    self.assertEqual(self.state(serve), f"other https://holt.example.ts.net{path} -> {shown}")
                    printed, todo, calls = self.step(serve)
                    self.assertRegex(printed, r"^tailscale-serve +needs you\n")
                    self.assertIn("session cookie", printed)
                    self.assertIn("--https=443 off", todo)
                    self.assertEqual(calls, [])
        foreground = {**self.web(self.HOLT), "Foreground": {"x": self.web("http://127.0.0.1:4000", path="/dev")}}
        self.assertEqual(self.state(foreground), "other https://holt.example.ts.net/dev -> http://127.0.0.1:4000")
        # Another port is another origin only in name, but it is not what Holt is opened at.
        ntfy = self.web(self.HOLT)
        ntfy["Web"]["holt.example.ts.net:8443"] = {"Handlers": {"/": app}}  # type: ignore[index]
        self.assertEqual(self.state(ntfy), "holt")

    def test_a_former_name_of_the_machine_has_to_be_cleared(self) -> None:
        old = self.web(self.HOLT, host="old-name.example.ts.net")
        both = self.web(self.HOLT)
        both["Web"].update(old["Web"])  # type: ignore[attr-defined]
        for serve in (old, both):
            self.assertEqual(self.state(serve), f"other https://old-name.example.ts.net/ -> {self.HOLT}")
            printed, todo, calls = self.step(serve)
            self.assertIn("needs you", printed)
            self.assertIn("sudo tailscale serve reset", todo)
            self.assertEqual(calls, [])

    def test_never_replaces_another_handler(self) -> None:
        for serve, shown in [
            (self.web("http://127.0.0.1:3000"), "http://127.0.0.1:3000"),
            (self.web("http://127.0.0.1:3000", path="/app"), "holt.example.ts.net/app"),
            ({"TCP": {"443": {"TCPForward": "127.0.0.1:22"}}}, "127.0.0.1:22"),
            ({"Foreground": {"x": self.web("http://127.0.0.1:4000")}}, "http://127.0.0.1:4000"),
        ]:
            with self.subTest(serve=serve):
                printed, todo, calls = self.step(serve)
                self.assertRegex(printed, r"^tailscale-serve +needs you\n")
                self.assertIn(shown, printed)
                self.assertIn("--https=443 off", todo)
                self.assertEqual(calls, [])

    def test_never_accepts_funnel_also_for_holt_itself(self) -> None:
        for proxy in (self.HOLT, "http://127.0.0.1:3000"):
            serve = {**self.web(proxy), "AllowFunnel": {"holt.example.ts.net:443": True}}
            printed, todo, calls = self.step(serve)
            self.assertIn("needs you", printed)
            self.assertIn("Tailscale Funnel", printed)
            self.assertIn("Turn Funnel off", todo)
            self.assertEqual(calls, [])

    def test_says_what_is_missing_and_changes_nothing(self) -> None:
        for given, expected in [
            ({"serve": {}, "status": tailscale_status(CertDomains=None)}, "https://login.tailscale.com/admin/dns"),
            ({"serve": {}, "help_text": "serve <port>"}, "Upgrade Tailscale"),
            ({"serve": "garbage"}, "tailscale serve status"),
        ]:
            with self.subTest(expected=expected):
                printed, todo, calls = self.step(**given)
                self.assertIn("needs you", printed)
                self.assertIn(expected, todo)
                self.assertEqual(calls, [])
        printed, todo, calls = self.step({}, status=tailscale_status(BackendState="NeedsLogin"))
        self.assertIn("needs you", printed)
        self.assertEqual((todo, calls), ("", []))
        printed, _, calls = self.step({}, active=False)
        self.assertIn("skipped", printed)
        self.assertEqual(calls, [])

    def test_a_failed_serve_is_left_to_the_owner(self) -> None:
        printed, todo, _ = self.step({}, serve_fails=True)
        self.assertIn("needs you", printed)
        self.assertIn("boom", printed)
        self.assertIn("https://login.tailscale.com/admin/dns", todo)

    def test_runs_right_after_the_service(self) -> None:
        self.assertIn("\nstep_service\nstep_tailscale_serve\nstep_check\n", INSTALL.read_text())


class ProvisionNtfyServeTest(unittest.TestCase):
    """step_ntfy_serve of provision.sh never replaces or accepts what is not ntfy alone."""

    HOST = "holt.example.ts.net:8443"
    NTFY = {"Proxy": "http://127.0.0.1:2586"}
    APP = {"Proxy": "http://127.0.0.1:3000"}

    def web(self, handlers: dict[str, object], host: str = HOST, **more: object) -> dict[str, object]:
        return {"TCP": {"8443": {"HTTPS": True}}, "Web": {host: {"Handlers": handlers}}, **more}

    def step(self, serve: object, fails: bool = False) -> tuple[str, str, list[str]]:
        """The status, the warnings and the calls that change something."""
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "serve").write_text(serve if isinstance(serve, str) else json.dumps(serve))
            result = bash(
                "set -euo pipefail\nSTATUS=unchanged WARNINGS=() NTFY_PORT=2586 NTFY_SERVE_PORT=8443\n"
                "timeout() { shift; \"$@\"; }\ntailscale_running() { :; }\ntailscale_has_certs() { :; }\n"
                "tailscale_dns_name() { echo holt.example.ts.net; }\n"
                f"tailscale() {{ if [[ $* == 'serve status --json' ]]; then {'return 1' if fails else f'cat {folder}/serve'}; "
                f"else echo \"$*\" >>{folder}/log; fi; }}\n"
                + "".join(function(PROVISION, name) for name in ("changed", "skipped", "ntfy_serve_state", "step_ntfy_serve"))
                + 'step_ntfy_serve; echo "$STATUS"; printf "%s\\n" "${WARNINGS[@]}"'
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            status, _, warnings = result.stdout.partition("\n")
            log = Path(folder, "log")
            return status, warnings.strip(), log.read_text().splitlines() if log.exists() else []

    def test_takes_the_port_only_when_it_is_free(self) -> None:
        holt = {"TCP": {"443": {"HTTPS": True}, "18443": {"HTTPS": True}},
                "Web": {"holt.example.ts.net:443": {"Handlers": {"/": self.APP}},
                        "holt.example.ts.net:18443": {"Handlers": {"/": self.APP}}},
                "AllowFunnel": {"holt.example.ts.net:443": True}}
        for serve in ({}, "null", holt):
            with self.subTest(serve=serve):
                self.assertEqual(self.step(serve), ("changed", "", ["serve --bg --https=8443 http://127.0.0.1:2586"]))

    def test_is_unchanged_when_ntfy_is_there_alone(self) -> None:
        for more in ({}, {"AllowFunnel": {"holt.example.ts.net:443": True, self.HOST: False}}, {"Foreground": None}):
            self.assertEqual(self.step(self.web({"/": self.NTFY}, **more)), ("unchanged", "", []))

    def test_never_accepts_funnel(self) -> None:
        funnel = {"AllowFunnel": {self.HOST: True}}
        for serve in (self.web({"/": self.NTFY}, **funnel), self.web({"/": self.APP}, **funnel), funnel,
                      {**self.web({"/": self.NTFY}), "Foreground": {"x": funnel}}):
            with self.subTest(serve=serve):
                status, warnings, calls = self.step(serve)
                self.assertEqual((status, calls), ("skipped", []))
                self.assertIn("Tailscale Funnel", warnings)

    def test_never_replaces_or_accepts_anything_else(self) -> None:
        ntfy = self.web({"/": self.NTFY})
        old = "old-name.example.ts.net:8443"
        both = json.loads(json.dumps(ntfy))
        both["Web"][old] = {"Handlers": {"/": self.NTFY}}
        for serve, shown in [
            (self.web({"/": self.APP}), "http://127.0.0.1:3000"),
            (self.web({"/": self.NTFY, "/app": self.APP}), "/app -> http://127.0.0.1:3000"),
            (self.web({"/app": self.APP, "/": self.NTFY}), "/app -> http://127.0.0.1:3000"),
            (self.web({"/": {"Path": "/srv/files"}}), "/srv/files"),
            (self.web({"/": {**self.NTFY, "Text": "x"}}), "with more settings"),
            (self.web({}), "-> nothing"),
            (self.web({"/": self.NTFY}, host=old), "sudo tailscale serve reset"),
            (both, "sudo tailscale serve reset"),
            ({"TCP": {"8443": {"TCPForward": "127.0.0.1:22"}}}, "127.0.0.1:22"),
            ({**ntfy, "TCP": {"8443": {"HTTPS": True, "TCPForward": "127.0.0.1:22"}}}, "127.0.0.1:22"),
            ({**ntfy, "TCP": {"8443": {"HTTP": True}}}, "TCP port 8443 -> HTTP"),
            ({"TCP": {"8443": {"HTTPS": True}}}, "incomplete"),
            ({"Web": ntfy["Web"]}, "incomplete"),
            ({"Foreground": {"x": ntfy}}, "runs in a terminal"),
            ({**ntfy, "Foreground": {"x": self.web({"/dev": self.APP})}}, "/dev -> http://127.0.0.1:3000"),
        ]:
            with self.subTest(serve=serve):
                status, warnings, calls = self.step(serve)
                self.assertEqual((status, calls), ("skipped", []))
                self.assertIn("already in use by Tailscale", warnings)
                self.assertIn(shown, warnings)

    def test_what_cannot_be_read_is_left_alone(self) -> None:
        for serve in ("", "garbage", "[1]", '{"Web": 1}', '{"TCP": {"8443": 1}}', '{"Web": {"a:8443": {"Handlers": [1]}}}'):
            with self.subTest(serve=serve):
                status, warnings, calls = self.step(serve)
                self.assertEqual((status, calls), ("skipped", []))
                self.assertIn("could not be read", warnings)
        self.assertEqual(self.step({}, fails=True)[::2], ("skipped", []))


class NextStepsTest(unittest.TestCase):
    def steps(self, todo: str = "", latex: str = "no", mode: int = 0o700, ufw: str = "active", guided: str = "") -> str:
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder, "home")
            home.mkdir()
            home.chmod(mode)
            stubs = f"""
CREDENTIALS_MISSING=0; OWNER_USER=sam; LATEX={latex}; SERVE_TODO='{todo}'
config_values() {{ echo top.public_origin=https://holt.example.ts.net; }}
release_version() {{ echo 0.1.0; }}
tailscale_origin() {{ echo https://holt.example.ts.net; }}
getent() {{ echo "sam:x:1000:1000::{home}:/bin/bash"; }}
ufw() {{ echo "Status: {ufw}"; }}
"""
            result = bash(common(stubs) + function(INSTALL, "open_owner_home") + function(INSTALL, "next_steps") + f"HOLT_GUIDED={guided} next_steps")
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout

    def test_leaves_the_list_to_the_guided_setup(self) -> None:
        self.assertIn("holt providers login claude", self.steps())
        self.assertEqual(self.steps(guided="yes"), "\nHolt 0.1.0 is installed and running.\n")

    def test_lists_serve_only_while_it_is_still_to_do(self) -> None:
        self.assertNotIn("tailscale serve", self.steps())
        self.assertIn("1. Put Holt on your tailnet: sudo tailscale serve", self.steps("Put Holt on your tailnet: sudo tailscale serve"))

    def test_asks_to_close_a_home_folder_others_may_enter(self) -> None:
        for mode, listed in [(0o700, False), (0o750, True), (0o755, True), (0o711, True)]:
            with self.subTest(mode=oct(mode)):
                self.assertIs("chmod 700 " in self.steps(mode=mode), listed)

    def test_says_how_to_add_latex_when_it_was_left_out(self) -> None:
        self.assertIn("with --latex at any time", self.steps())
        self.assertNotIn("--latex", self.steps(latex="yes"))

    def test_says_so_when_the_firewall_is_off(self) -> None:
        self.assertIn("--only firewall", self.steps(ufw="inactive"))
        self.assertNotIn("firewall", self.steps())


class LatexChoiceTest(unittest.TestCase):
    """LaTeX is added when asked for, and kept where it already is."""

    def choice(self, given: str = "", marker: str | None = None, installed: bool = False) -> str:
        with tempfile.TemporaryDirectory() as folder:
            if marker is not None:
                Path(folder, "install.conf").write_text(marker)
            if installed:
                Path(folder, "holt-latex.socket").write_text("")
            stubs = (
                f"MARKER={folder}/install.conf; UNIT_DIR={folder}\n"
                f"LATEX='{given}' LOGIN='' ORIGIN='' SCOUT_DATA='' OWNER_USER='' OWNER_SHELL=0\nunset SUDO_USER\n"
            )
            result = bash(common(stubs) + function(INSTALL, "valid_login") + function(INSTALL, "check_arguments") + "check_arguments; echo $LATEX")
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout.strip()

    def test_a_fresh_install_leaves_it_out(self) -> None:
        self.assertEqual(self.choice(), "no")
        self.assertEqual(self.choice(given="yes"), "yes")

    def test_a_holt_that_has_it_keeps_it(self) -> None:
        self.assertEqual(self.choice(installed=True), "yes")
        self.assertEqual(self.choice(marker="login = sam@example.com\n", installed=True), "yes")
        self.assertEqual(self.choice(given="no", installed=True), "no")

    def test_the_recorded_choice_stands(self) -> None:
        self.assertEqual(self.choice(marker="latex = yes\n"), "yes")
        self.assertEqual(self.choice(marker="latex = no\n", installed=True), "no")


class RunProvisionTest(unittest.TestCase):
    def test_runs_every_step_whatever_the_caller_has_in_its_environment(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder, "provision.sh")
            script.write_text('#!/bin/sh\necho "$HOLT_LATEX $HOLT_OWNER [$HOLT_ONLY] $HOLT_FIREWALL_CONFIRMED $HOLT_GUIDED"\n')
            script.chmod(0o755)
            result = bash(common("export HOLT_ONLY=packages HOLT_FIREWALL_CONFIRMED=yes") + f"run_provision {folder} no sam")
            self.assertEqual(result.stdout, "no sam [] yes yes\n")


class ProvisionLatexTest(unittest.TestCase):
    def test_no_latex_skips_the_step_and_installs_nothing(self) -> None:
        script = (
            "STATUS=unchanged\nLATEX_PACKAGES=(x)\n"
            "is_installed() { echo called; }\nensure_dir() { echo called; }\n"
            + function(PROVISION, "step_latex")
            + "HOLT_LATEX=no step_latex; echo $STATUS"
        )
        self.assertEqual(bash(script).stdout, "skipped\n")


class BackupUnitTest(unittest.TestCase):
    def test_runs_the_installed_holt_admin_as_holt_with_no_network_and_one_writable_folder(self) -> None:
        unit = BACKUP_UNIT.read_text()
        for line in [
            "User=holt", "Group=holt", "UMask=0077", "Type=oneshot",
            "ExecStart=/usr/bin/node /opt/holt/app/server/dist/cli.js backup",
            "ProtectSystem=strict", "ReadWritePaths=/var/lib/holt", "PrivateNetwork=yes",
            "NoNewPrivileges=yes", "ProtectHome=yes", "Environment=HOLT_CONFIG=/etc/holt/config.toml",
        ]:
            self.assertIn(f"\n{line}\n", unit)
        self.assertIn("/opt/holt/app/server/dist/cli.js", HOLT_ADMIN.read_text())
        self.assertNotIn("LoadCredential", unit)

    def test_the_timer_runs_daily_and_catches_up(self) -> None:
        timer = BACKUP_TIMER.read_text()
        self.assertIn("\nOnCalendar=daily\n", timer)
        self.assertIn("\nPersistent=true\n", timer)


class ReleaseWorkflowTest(unittest.TestCase):
    def test_only_the_publish_job_may_write_and_only_for_a_tag(self) -> None:
        text = WORKFLOW.read_text()
        self.assertIn("\npermissions:\n  contents: read\n", text)
        self.assertEqual(text.count("contents: write"), 1)
        publish = text[text.index("  publish:"):]
        self.assertIn("contents: write", publish)
        self.assertIn("if: github.event_name == 'push' && github.ref_type == 'tag'", publish)
        self.assertNotIn("actions/checkout", publish)
        build = text[text.index("  build:"):text.index("  publish:")]
        self.assertNotIn("contents: write", build)
        self.assertIn("persist-credentials: false", build)

    def test_the_tag_reaches_the_build_through_the_environment(self) -> None:
        text = WORKFLOW.read_text()
        run_lines = [line for line in text.splitlines() if "${{" in line and "run:" in line]
        self.assertEqual(run_lines, [])
        for block in re.findall(r"run: \|\n((?:          .*\n|\n)*)", text):
            self.assertNotIn("${{", block)

    def test_the_build_script_refuses_a_version_that_is_not_one(self) -> None:
        for version in ["1.0", "v0.1.0", "0.1.0;id", "$(id)", "0.2.0"]:
            with self.subTest(version=version):
                result = subprocess.run([str(BUILD_RELEASE), version], capture_output=True, text=True, check=False)
                self.assertEqual(result.returncode, 1)
                self.assertIn("build-release:", result.stderr)
                self.assertFalse((ROOT / "release").exists() and any((ROOT / "release").glob(f"holt-{version}*")))


class VerifyBoundaryBackupsTest(unittest.TestCase):
    """check_backups of verify-boundary.sh, on temporary folders as the current user."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.backups = Path(self.folder, "backups")
        self.credentials = Path(self.folder, "credentials")
        self.backups.mkdir(mode=0o700)
        self.credentials.mkdir(mode=0o700)
        self.owner = f"{pwd.getpwuid(os.getuid()).pw_name}:{grp.getgrgid(os.getgid()).gr_name}"
        (self.credentials / "ntfy-token").write_text("tk_" + "madeup" * 5 + "\n\n")
        (self.credentials / "github-read").write_text("plain-value-without-a-shape\n")

    def backup(self, name: str, text: str) -> Path:
        path = self.backups / name
        db = sqlite3.connect(path)
        db.execute("CREATE TABLE t (x)")
        db.execute("INSERT INTO t VALUES (?)", (text,))
        db.commit()
        db.close()
        path.chmod(0o600)
        return path

    def check(self) -> list[str]:
        text = VERIFY_BOUNDARY.read_text()
        block = text[text.index("# begin check_backups"):text.index("# end check_backups")]
        block = block.replace("/var/lib/holt/backups", str(self.backups))
        block = block.replace("/etc/holt/credentials", str(self.credentials))
        block = block.replace("holt:holt", self.owner)
        script = (
            "set -uo pipefail\n"
            "pass() { printf 'PASS  %s\\n' \"$1\"; }\nfail() { printf 'FAIL  %s\\n' \"$1\"; }\n"
            "expect_fail() { local n=$1; shift; if \"$@\" >/dev/null 2>&1; then fail \"$n\"; else pass \"$n\"; fi; }\n"
            "as_agent() { return 1; }\nsudo() { \"$@\"; }\n" + block + "check_backups\n"
        )
        result = bash(script)
        self.assertEqual(result.stderr, "")
        return result.stdout.splitlines()

    def failures(self) -> list[str]:
        return [line for line in self.check() if not line.startswith(("PASS", "SKIP"))]

    def test_clean_backups_pass(self) -> None:
        self.backup("holt-20261224T030000Z.db", "an ordinary chat message")
        self.backup("holt-20261225T030000Z.db", "another")
        lines = self.check()
        self.assertEqual(self.failures(), [])
        self.assertEqual(sum("holds no credential" in line for line in lines), 2)

    def test_a_backup_with_a_credential_value_fails(self) -> None:
        self.backup("holt-20261224T030000Z.db", "pasted plain-value-without-a-shape here")
        self.assertEqual(self.failures(), ["FAIL  holt-20261224T030000Z.db holds no credential (found: github-read)"])

    def test_a_backup_with_a_token_shaped_string_fails(self) -> None:
        self.backup("holt-20261224T030000Z.db", "ghp_" + "a" * 36)
        self.assertEqual(
            self.failures(), ["FAIL  holt-20261224T030000Z.db holds no credential (found: a token-shaped string)"]
        )

    def test_a_backup_others_can_read_fails(self) -> None:
        self.backup("holt-20261224T030000Z.db", "x").chmod(0o644)
        self.assertEqual(len(self.failures()), 1)
        self.backups.chmod(0o755)
        self.assertEqual(len(self.failures()), 2)

    def test_no_backups_yet_is_a_skip(self) -> None:
        self.assertEqual([line[:4] for line in self.check()], ["PASS", "PASS", "SKIP"])
        self.backups.rmdir()
        self.assertEqual([line[:4] for line in self.check()], ["SKIP"])

    def test_runs_after_the_credential_checks(self) -> None:
        text = VERIFY_BOUNDARY.read_text()
        self.assertIn("\n# end check_backups\ncheck_backups\n", text)
        self.assertLess(text.index("\ncheck_credentials\n"), text.index("\ncheck_backups\n"))


class BwrapApparmorProfileTest(unittest.TestCase):
    """The narrow AppArmor profile for /usr/bin/bwrap and its invariants."""

    PROFILE = DEPLOY / "files" / "holt-bwrap.apparmor"

    def test_profile_allows_bwrap_userns_and_strips_child_capabilities(self) -> None:
        text = self.PROFILE.read_text()
        self.assertIn("abi <abi/4.0>,", text)
        self.assertIn("profile bwrap /usr/bin/bwrap flags=(attach_disconnected,mediate_deleted) {", text)
        self.assertIn("allow userns,", text)
        self.assertIn("allow pix /** -> &bwrap//&unpriv_bwrap,", text)
        self.assertIn("profile unpriv_bwrap flags=(attach_disconnected,mediate_deleted) {", text)
        self.assertIn("audit deny capability,", text)
        self.assertNotIn("unconfined", text)

    def test_profile_parses_with_apparmor_parser_when_installed(self) -> None:
        parser = shutil.which("apparmor_parser") or ("/sbin/apparmor_parser" if os.path.exists("/sbin/apparmor_parser") else None)
        if not parser or not Path("/etc/apparmor.d/abi/4.0").exists():
            self.skipTest("apparmor_parser or abi/4.0 not available on this host")
        result = subprocess.run([parser, "-Q", "-K", str(self.PROFILE)], capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_scripts_never_lower_the_userns_sysctl_and_wire_the_steps_in_order(self) -> None:
        provision = PROVISION.read_text()
        uninstall = UNINSTALL.read_text()
        verify = VERIFY_BOUNDARY.read_text()
        for text in (provision, uninstall):
            self.assertNotIn("sysctl -w", text)
            self.assertNotIn("sysctl.d", text)
            self.assertNotRegex(text, r">.*apparmor_restrict_unprivileged_userns")
        self.assertLess(
            provision.index("step bwrap-apparmor step_bwrap_apparmor\n"),
            provision.index("step codex-chat step_codex_chat\n"),
        )
        self.assertLess(uninstall.index("\nstep_apparmor\n"), uninstall.index("\nstep_files\n"))
        self.assertIn("apparmor_restrict_unprivileged_userns", verify)
        self.assertIn("as_agent /usr/bin/unshare -Ur /bin/true", verify)
        self.assertIn("as_agent /usr/bin/bwrap --unshare-all --ro-bind / / --proc /proc /usr/bin/unshare -Ur /bin/true", verify)


class ProvisionBwrapApparmorTest(unittest.TestCase):
    """step_bwrap_apparmor of provision.sh against temporary AppArmor directories."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.tmp = Path(self.folder)
        self.aa_dir = self.tmp / "apparmor.d"
        self.aa_dir.mkdir()
        self.secfs = self.tmp / "securityfs"
        self.secfs.mkdir()
        (self.secfs / "profiles").write_text("snap-confine (enforce)\n")
        (self.secfs / ".load").write_text("")
        self.sysctl = self.tmp / "userns_sysctl"
        self.sysctl.write_text("1\n")
        self.log = self.tmp / "calls.log"
        self.profile = self.aa_dir / "holt-bwrap"

    def run_step(self, *, bwrap_ok: bool = False) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        self.log.unlink(missing_ok=True)
        bwrap_rc = "0" if bwrap_ok else "1"
        script = (
            "set -euo pipefail\nSTATUS=unchanged\nWARNINGS=()\n"
            f"FILES_DIR={DEPLOY / 'files'}\n"
            f"BWRAP_APPARMOR_DIR={self.aa_dir}\n"
            f"BWRAP_APPARMOR_PROFILE={self.profile}\n"
            f"BWRAP_USERNS_SYSCTL={self.sysctl}\n"
            f"APPARMOR_SECURITYFS={self.secfs}\n"
            'die() { echo "provision: $*" >&2; exit 1; }\n'
            'changed() { [[ $STATUS == skipped ]] || STATUS=changed; }\n'
            'refuse_symlink() { [[ ! -L $1 ]] || die "refusing to modify symlink: $1"; }\n'
            'ensure_file() { refuse_symlink "$2"; if ! cmp -s "$1" "$2"; then cp "$1" "$2"; changed; fi; }\n'
            f'runuser() {{ echo "runuser $*" >>{self.log}; return {bwrap_rc}; }}\n'
            f'apparmor_parser() {{ echo "apparmor_parser $*" >>{self.log}; }}\n'
            + function(PROVISION, "other_bwrap_apparmor_profiles")
            + function(PROVISION, "step_bwrap_apparmor")
            + "step_bwrap_apparmor\necho \"STATUS=$STATUS\"\n"
        )
        result = bash(script)
        calls = self.log.read_text().splitlines() if self.log.exists() else []
        return result, calls

    def test_installs_and_loads_on_24_04_and_second_run_is_unchanged(self) -> None:
        res1, calls1 = self.run_step(bwrap_ok=False)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(res1.stdout.strip(), "STATUS=changed")
        self.assertTrue(self.profile.is_file())
        self.assertEqual(self.profile.read_text(), (DEPLOY / "files" / "holt-bwrap.apparmor").read_text())
        self.assertIn(f"apparmor_parser -r -W {self.profile}", calls1)

        # Kernel now reports both profiles loaded: second run must change nothing.
        (self.secfs / "profiles").write_text("bwrap (enforce)\nunpriv_bwrap (enforce)\n")
        res2, calls2 = self.run_step(bwrap_ok=True)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(res2.stdout.strip(), "STATUS=unchanged")
        self.assertEqual(calls2, [])

        # If the profile was unloaded from the kernel while the file remained, reload it.
        (self.secfs / "profiles").write_text("snap-confine (enforce)\n")
        res3, calls3 = self.run_step(bwrap_ok=False)
        self.assertEqual(res3.returncode, 0, res3.stderr)
        self.assertEqual(res3.stdout.strip(), "STATUS=changed")
        self.assertEqual(calls3, [f"apparmor_parser -r -W {self.profile}"])

    def test_leaves_machine_unchanged_when_another_bwrap_profile_exists(self) -> None:
        cases = [
            ("bwrap-userns-restrict", "profile bwrap /usr/bin/bwrap flags=(attach_disconnected) {\n  allow userns,\n}\n"),
            ("bwrap", "profile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n"),
            ("usr.bin.bwrap", "/usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n"),
            ("custom-bwrap", "profile custom_bwrap /{usr/,}bin/bwrap {\n  userns,\n}\n"),
        ]
        for filename, content in cases:
            with self.subTest(filename=filename):
                other = self.aa_dir / filename
                other.write_text(content)
                try:
                    res, calls = self.run_step(bwrap_ok=False)
                    self.assertEqual(res.returncode, 0, res.stderr)
                    self.assertEqual(res.stdout.strip(), "STATUS=unchanged")
                    self.assertFalse(self.profile.exists())
                    self.assertEqual(other.read_text(), content)
                    self.assertEqual(calls, [])
                finally:
                    other.unlink()

    def test_ignores_glycin_disabled_backup_and_comment_only_files(self) -> None:
        (self.aa_dir / "glycin.bwrap").write_text(
            "profile :glycin:bwrap flags=(attach_disconnected) {\n  /{,usr/}bin/bwrap mr,\n}\n"
        )
        (self.aa_dir / "bwrap-userns-restrict.dpkg-old").write_text("profile bwrap /usr/bin/bwrap {\n}\n")
        (self.aa_dir / "notes").write_text("# profile bwrap /usr/bin/bwrap {\n")
        (self.aa_dir / "disable").mkdir()
        (self.aa_dir / "disabled-bwrap").write_text("profile bwrap /usr/bin/bwrap {\n}\n")
        (self.aa_dir / "disable" / "disabled-bwrap").symlink_to("../disabled-bwrap")

        res, calls = self.run_step(bwrap_ok=False)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), "STATUS=changed")
        self.assertTrue(self.profile.is_file())
        self.assertIn(f"apparmor_parser -r -W {self.profile}", calls)

    def test_retires_holt_profile_when_ubuntu_upgrade_brings_system_profile(self) -> None:
        self.profile.write_text((DEPLOY / "files" / "holt-bwrap.apparmor").read_text())
        ubuntu_profile = self.aa_dir / "bwrap-userns-restrict"
        ubuntu_profile.write_text("profile bwrap /usr/bin/bwrap flags=(attach_disconnected) {\n}\n")

        res, calls = self.run_step(bwrap_ok=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), "STATUS=changed")
        self.assertFalse(self.profile.exists())
        self.assertTrue(ubuntu_profile.exists())
        self.assertEqual(calls, [f"apparmor_parser -r {ubuntu_profile}"])

    def test_leaves_machine_unchanged_when_sysctl_is_off_or_bwrap_already_works(self) -> None:
        self.sysctl.write_text("0\n")
        res1, calls1 = self.run_step(bwrap_ok=False)
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertEqual(res1.stdout.strip(), "STATUS=unchanged")
        self.assertFalse(self.profile.exists())
        self.assertEqual(calls1, [])

        self.sysctl.write_text("1\n")
        res2, calls2 = self.run_step(bwrap_ok=True)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(res2.stdout.strip(), "STATUS=unchanged")
        self.assertFalse(self.profile.exists())
        self.assertEqual(len(calls2), 1)
        self.assertTrue(calls2[0].startswith("runuser "))

    def test_refuses_symlink_at_holt_bwrap_path(self) -> None:
        target = self.tmp / "victim"
        target.write_text("keep")
        self.profile.symlink_to(target)
        res, calls = self.run_step(bwrap_ok=False)
        self.assertEqual(res.returncode, 1)
        self.assertIn("refusing to modify symlink", res.stderr)
        self.assertEqual(target.read_text(), "keep")
        self.assertEqual(calls, [])


class UninstallBwrapApparmorTest(unittest.TestCase):
    """step_apparmor of uninstall.sh."""

    def setUp(self) -> None:
        self.folder = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder)
        self.tmp = Path(self.folder)
        self.aa_dir = self.tmp / "apparmor.d"
        self.aa_dir.mkdir()
        self.secfs = self.tmp / "securityfs"
        self.secfs.mkdir()
        (self.secfs / ".load").write_text("")
        (self.secfs / ".remove").write_text("")
        self.log = self.tmp / "calls.log"
        self.profile = self.aa_dir / "holt-bwrap"

    def run_step(self) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        self.log.unlink(missing_ok=True)
        setup = (
            f"BWRAP_APPARMOR_DIR={self.aa_dir}\n"
            f"BWRAP_APPARMOR_PROFILE={self.profile}\n"
            f"APPARMOR_SECURITYFS={self.secfs}\n"
            f'apparmor_parser() {{ echo "apparmor_parser $*" >>{self.log}; }}\n'
        )
        result = bash(
            common(setup)
            + function(UNINSTALL, "other_bwrap_apparmor_profiles")
            + function(UNINSTALL, "step_apparmor")
            + "step_apparmor\n"
        )
        calls = self.log.read_text().splitlines() if self.log.exists() else []
        return result, calls

    def test_unloads_and_removes_holt_profile_then_second_run_is_unchanged(self) -> None:
        self.profile.write_text("profile bwrap /usr/bin/bwrap {\n}\n")
        res1, calls1 = self.run_step()
        self.assertEqual(res1.returncode, 0, res1.stderr)
        self.assertIn("apparmor               changed", res1.stdout)
        self.assertFalse(self.profile.exists())
        self.assertEqual(calls1, [f"apparmor_parser -R {self.profile}"])

        res2, calls2 = self.run_step()
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertIn("apparmor               unchanged", res2.stdout)
        self.assertEqual(calls2, [])

    def test_leaves_system_profile_alone_when_holt_added_none(self) -> None:
        system_profile = self.aa_dir / "bwrap-userns-restrict"
        system_profile.write_text("profile bwrap /usr/bin/bwrap flags=(attach_disconnected) {\n}\n")
        res, calls = self.run_step()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("apparmor               unchanged", res.stdout)
        self.assertTrue(system_profile.exists())
        self.assertEqual(calls, [])

    def test_removes_only_holt_file_and_reloads_system_profile_after_ubuntu_upgrade(self) -> None:
        self.profile.write_text("profile bwrap /usr/bin/bwrap {\n}\n")
        system_profile = self.aa_dir / "bwrap-userns-restrict"
        system_profile.write_text("profile bwrap /usr/bin/bwrap flags=(attach_disconnected) {\n}\n")
        res, calls = self.run_step()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("apparmor               changed", res.stdout)
        self.assertFalse(self.profile.exists())
        self.assertTrue(system_profile.exists())
        self.assertEqual(calls, [f"apparmor_parser -r {system_profile}"])

    def test_refuses_symlink_at_holt_bwrap_path(self) -> None:
        target = self.tmp / "victim"
        target.write_text("keep")
        self.profile.symlink_to(target)
        res, calls = self.run_step()
        self.assertEqual(res.returncode, 1)
        self.assertIn("refusing to modify symlink", res.stderr)
        self.assertEqual(target.read_text(), "keep")
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
