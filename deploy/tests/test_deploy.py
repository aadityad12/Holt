"""Tests for the files that deploy/provision.sh installs.

Run with: python3 -m unittest discover -s deploy/tests
"""

import getpass
import importlib.machinery
import importlib.util
import os
import shutil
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
VERIFY_BOUNDARY = DEPLOY / "verify-boundary.sh"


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


if __name__ == "__main__":
    unittest.main()
