"""`agentctl provider-status` against the chat broker, with fake CLIs in temporary folders."""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(ROOT / path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


broker = load("provider_broker", "deploy/files/agent-chat-broker")
agentctl = load("provider_agentctl", "deploy/files/agentctl")

PROGRAMS = {"claude": "claude", "codex": "codex", "gemini": "agy"}
ARGS = {kind: args for kind, (_, args) in broker.PROVIDER_BINARIES.items()}
EMAIL = "secret@example.com"
TOKEN = "sk-ant-oat01-" + "A" * 40


class ProviderStatusTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(temporary.name)
        self.bin = self.tmp / "bin"
        self.bin.mkdir(mode=0o755)
        self.bin.chmod(0o755)
        self.other = self.tmp / "other"
        self.other.mkdir()
        binaries = {
            kind: (str(self.bin / PROGRAMS[kind]), args) for kind, args in ARGS.items()
        }
        self.enterContext(patch.object(broker, "PROVIDER_BINARIES", binaries))
        self.enterContext(patch.object(broker, "PROVIDER_OTHER_DIRS", (str(self.other),)))
        self.enterContext(patch.object(broker, "TRUSTED_UID", os.getuid()))

    def cli(self, kind, body, folder=None, mode=0o755):
        path = (folder or self.bin) / PROGRAMS[kind]
        path.write_text("#!/usr/bin/python3 -I\nimport os, sys, time\n" + body)
        path.chmod(mode)
        return path

    def says(self, header):
        """The broker's whole answer to one request line."""
        owner, conn = socket.socketpair()
        owner.settimeout(20)
        thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
        thread.start()
        with owner:
            owner.sendall(json.dumps(header).encode() + b"\n")
            answer = b""
            while True:
                part = owner.recv(65536)
                if not part:
                    break
                answer += part
        thread.join(20)
        self.assertFalse(thread.is_alive())
        return answer

    def state(self, kind):
        answer = self.says({"op": "provider_status", "kind": kind})
        parsed = json.loads(answer)
        self.assertEqual(set(parsed), {"ok", "state"})
        self.assertIs(parsed["ok"], True)
        return parsed["state"]

    def ctl(self, *args, broker_answers=True):
        """(exit status, stdout, stderr) of agentctl, joined to the broker by a socket pair."""

        @contextlib.contextmanager
        def chat_socket():
            owner, conn = socket.socketpair()
            if broker_answers:
                target = lambda: broker.handle(conn)
            else:
                # A broker from before this command: it closes without a word.
                def target():
                    conn.recv(4096)
                    conn.close()
            thread = threading.Thread(target=target, daemon=True)
            thread.start()
            with owner:
                yield owner
            thread.join(20)

        out, err = io.StringIO(), io.StringIO()
        with patch.object(agentctl, "chat_socket", chat_socket), \
                patch.object(agentctl, "set_no_new_privs", lambda: None), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = agentctl.main(["provider-status", *args])
        return status, out.getvalue(), err.getvalue()

    def test_the_commands_are_fixed(self):
        production = load("provider_broker_unpatched", "deploy/files/agent-chat-broker")
        self.assertEqual(production.PROVIDER_BINARIES, {
            "claude": ("/opt/holt/agent-cli/bin/claude", ["auth", "status", "--json"]),
            "codex": ("/opt/holt/agent-cli/bin/codex", ["login", "status"]),
            "gemini": ("/opt/holt/agent-cli/bin/agy", ["login", "--status"]),
        })

    def test_a_signed_in_claude_is_ready_and_says_nothing_of_the_account(self):
        answer = {"loggedIn": True, "email": EMAIL, "orgName": "Example Org"}
        self.cli("claude", (
            "assert sys.argv[1:] == ['auth', 'status', '--json']\n"
            f"print({json.dumps(json.dumps(answer))})\n"
            f"print({EMAIL!r}, file=sys.stderr)\n"
        ))
        raw = self.says({"op": "provider_status", "kind": "claude"})
        self.assertEqual(raw, b'{"ok": true, "state": "ready"}\n')
        status, out, err = self.ctl("claude")
        self.assertEqual((status, err), (0, ""))
        self.assertEqual(json.loads(out), {"ok": True, "state": "ready"})

    def test_claude_is_what_its_answer_says(self):
        for code in (0, 1):
            for answer, state in (
                ('{"loggedIn": true}', "ready"),
                ('{"loggedIn": false}', "signed_out"),
                # No clear answer must not take a provider away that may well work.
                ('{"loggedIn": "true"}', "unknown"),
                ('{"loggedIn": "false"}', "unknown"),
                ('{"loggedIn": 0}', "unknown"),
                ('{"loggedIn": null}', "unknown"),
                ('{"email": "' + EMAIL + '"}', "unknown"),
                ("[true]", "unknown"),
                ("null", "unknown"),
                ('{"loggedIn": fal', "unknown"),
                ("Logged in", "unknown"),
                ("", "unknown"),
            ):
                with self.subTest(code=code, answer=answer):
                    self.cli("claude", f"print({answer!r})\nsys.exit({code})\n")
                    self.assertEqual(self.state("claude"), state)

    def test_an_exit_status_that_is_no_answer_is_unknown(self):
        for kind in PROGRAMS:
            for code in (2, 127):
                with self.subTest(kind=kind, code=code):
                    self.cli(kind, f"print('{{\"loggedIn\": false}}')\nsys.exit({code})\n")
                    self.assertEqual(self.state(kind), "unknown")

    def test_codex_with_an_api_key_is_an_unsupported_account(self):
        for said, state in (
            (f"Logged in using an API key - {TOKEN}", "unsupported_account"),
            ("Logged in using ChatGPT", "ready"),
            ("Logged in using ChatGPT (an API key is also set)", "ready"),
            ("", "ready"),
        ):
            # Codex answers on standard error.
            for stream in ("stderr", "stdout"):
                with self.subTest(said=said, stream=stream):
                    self.cli("codex", f"print({said!r}, file=sys.{stream})\n")
                    raw = self.says({"op": "provider_status", "kind": "codex"})
                    self.assertEqual(raw, b'{"ok": true, "state": "' + state.encode() + b'"}\n')
        self.cli("codex", "print('Not logged in: no API key', file=sys.stderr)\nsys.exit(1)\n")
        self.assertEqual(self.state("codex"), "signed_out")

    def test_codex_and_gemini_answer_with_their_exit_status(self):
        for kind in ("codex", "gemini"):
            with self.subTest(kind=kind):
                self.cli(kind, f"assert sys.argv[1:] == {ARGS[kind]!r}\nprint({EMAIL!r}, file=sys.stderr)\n")
                self.assertEqual(self.state(kind), "ready")
                self.cli(kind, "sys.exit(1)\n")
                self.assertEqual(self.state(kind), "signed_out")

    def test_the_cli_gets_a_small_fixed_environment_and_no_input(self):
        self.enterContext(patch.dict(os.environ, {"ANTHROPIC_API_KEY": TOKEN, "HOLT_SESSION_ID": "holt-abcdef12"}))
        expected = sorted(broker.PROVIDER_ENV)
        self.cli("codex", (
            # Python itself may add LC_CTYPE when the locale is C.
            f"assert sorted(set(os.environ) - {{'LC_CTYPE'}}) == {expected!r}, sorted(os.environ)\n"
            "assert os.environ['HOME'] == '/home/agent'\n"
            "assert sys.stdin.read() == ''\n"
            "assert os.getcwd() == '/'\n"
        ))
        self.assertEqual(self.state("codex"), "ready")

    def test_a_missing_program_is_not_installed(self):
        for kind in PROGRAMS:
            with self.subTest(kind=kind):
                self.assertEqual(self.state(kind), "not_installed")

    def test_a_program_elsewhere_on_the_path_is_unknown_and_never_run(self):
        ran = self.tmp / "ran"
        self.cli("gemini", f"open({str(ran)!r}, 'w').close()\n", folder=self.other)
        self.assertEqual(self.state("gemini"), "unknown")
        self.assertFalse(ran.exists())

    def test_a_cli_that_hangs_is_unknown_and_is_killed_with_its_children(self):
        pids = self.tmp / "pids"
        self.cli("codex", (
            "import subprocess\n"
            "child = subprocess.Popen(['/usr/bin/sleep', '60'])\n"
            f"open({str(pids)!r}, 'w').write(f'{{os.getpid()}} {{child.pid}}')\n"
            "time.sleep(60)\n"
        ))
        self.enterContext(patch.object(broker, "PROVIDER_TIMEOUT_SECONDS", 2))
        started = time.monotonic()
        self.assertEqual(self.state("codex"), "unknown")
        self.assertLess(time.monotonic() - started, 15)
        for pid in pids.read_text().split():
            self.assert_ended(int(pid))

    def assert_ended(self, pid):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                if Path(f"/proc/{pid}/stat").read_bytes().rsplit(b")", 1)[1].split()[0] == b"Z":
                    return
            except FileNotFoundError:
                return
            time.sleep(0.05)
        self.fail(f"process {pid} is still running")

    def test_a_child_that_holds_the_pipe_does_not_hold_the_answer(self):
        self.cli("claude", (
            "import subprocess\n"
            "print('{\"loggedIn\": true}', flush=True)\n"
            "subprocess.Popen(['/usr/bin/sleep', '60'])\n"
        ))
        started = time.monotonic()
        self.assertEqual(self.state("claude"), "ready")
        self.assertLess(time.monotonic() - started, 8)

    def test_a_flood_of_output_is_capped_and_none_of_it_is_passed_on(self):
        flood = (
            f"line = ({TOKEN!r} + ' ' + {EMAIL!r} + '\\n') * 1000\n"
            "for _ in range(200):\n"
            "    sys.stdout.write(line)\n"
            "    sys.stderr.write(line)\n"
        )
        self.cli("claude", "print('{\"loggedIn\": true}')\n" + flood)
        raw = self.says({"op": "provider_status", "kind": "claude"})
        self.assertEqual(raw, b'{"ok": true, "state": "unknown"}\n')
        self.cli("codex", flood)
        self.assertEqual(self.state("codex"), "unknown")
        self.cli("codex", flood + "sys.exit(1)\n")
        raw = self.says({"op": "provider_status", "kind": "codex"})
        self.assertEqual(raw, b'{"ok": true, "state": "signed_out"}\n')

    def test_a_cli_ended_by_a_signal_is_unknown(self):
        self.cli("codex", "os.kill(os.getpid(), 9)\n")
        self.assertEqual(self.state("codex"), "unknown")

    def test_a_program_the_agent_could_write_is_not_run(self):
        ran = self.tmp / "ran"
        body = f"open({str(ran)!r}, 'w').close()\n"
        for mode in (0o775, 0o757):
            with self.subTest(mode=oct(mode)):
                self.cli("codex", body, mode=mode)
                self.assertEqual(self.state("codex"), "unknown")
        path = self.cli("codex", body)
        self.bin.chmod(0o775)
        self.assertEqual(self.state("codex"), "unknown")
        self.bin.chmod(0o755)
        with patch.object(broker, "TRUSTED_UID", os.getuid() + 1):
            self.assertEqual(self.state("codex"), "unknown")
        # A link in a safe folder to a file the agent can write.
        loose = self.tmp / "loose"
        loose.mkdir()
        target = self.cli("codex", body, folder=loose, mode=0o777)
        path.unlink()
        path.symlink_to(target)
        self.assertEqual(self.state("codex"), "unknown")
        self.assertFalse(ran.exists())

    def test_a_link_to_an_installed_file_is_followed(self):
        # How npm installs the CLIs.
        library = self.tmp / "lib"
        library.mkdir(mode=0o755)
        library.chmod(0o755)
        target = self.cli("codex", "", folder=library)
        (self.bin / "codex").symlink_to(target)
        self.assertEqual(self.state("codex"), "ready")

    def test_the_broker_takes_only_a_known_kind_and_nothing_more(self):
        ran = self.tmp / "ran"
        for kind in PROGRAMS:
            self.cli(kind, f"open({str(ran)!r}, 'w').close()\n")
        for header in (
            {"op": "provider_status", "kind": "; rm -rf /"},
            {"op": "provider_status", "kind": "bash"},
            {"op": "provider_status", "kind": "../foo"},
            {"op": "provider_status", "kind": ["claude"]},
            {"op": "provider_status"},
            {"op": "provider_status", "kind": "claude", "path": "/bin/sh"},
            {"op": "provider_status", "kind": "claude", "args": ["-c", "true"]},
            {"op": "provider_status", "kind": "claude", "env": {"PATH": "/tmp"}},
            {"op": "other", "kind": "claude"},
        ):
            with self.subTest(header=header):
                self.assertEqual(self.says(header), b"")
        self.assertFalse(ran.exists())

    def test_agentctl_takes_only_a_known_kind(self):
        def no_socket():
            raise AssertionError("the broker must not be asked")

        for args in (["; rm -rf /"], ["bash"], ["../foo"], [], ["claude", "codex"], ["claude", "--json"]):
            with self.subTest(args=args), \
                    patch.object(agentctl, "chat_socket", no_socket), \
                    contextlib.redirect_stderr(io.StringIO()):
                self.assertNotEqual(agentctl.main(["provider-status", *args]), 0)

    def test_agentctl_fails_cleanly_with_a_broker_from_before_this_command(self):
        status, out, err = self.ctl("claude", broker_answers=False)
        self.assertEqual((status, out), (1, ""))
        self.assertIn("the provider status could not be read", err)

    def test_agentctl_passes_on_no_state_it_does_not_know(self):
        for answer in (b'{"ok": true, "state": "' + EMAIL.encode() + b'"}\n', b'{"ok": false, "state": "ready"}\n', b"[]\n", b"ready\n"):
            with self.subTest(answer=answer):
                @contextlib.contextmanager
                def chat_socket():
                    owner, conn = socket.socketpair()
                    with owner, conn:
                        conn.sendall(answer)
                        conn.shutdown(socket.SHUT_WR)
                        yield owner

                out, err = io.StringIO(), io.StringIO()
                with patch.object(agentctl, "chat_socket", chat_socket), \
                        patch.object(agentctl, "set_no_new_privs", lambda: None), \
                        contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    self.assertEqual(agentctl.main(["provider-status", "claude"]), 1)
                self.assertEqual(out.getvalue(), "")
                self.assertNotIn(EMAIL, err.getvalue())


if __name__ == "__main__":
    unittest.main()
