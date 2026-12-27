"""Exercise the Arena bridge with fake logins, a fake CLI, and real namespaces."""

import base64
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("arena_broker", ROOT / "deploy/files/arena_broker.py")
broker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(broker)
TASKS = ROOT / "server/src/arena/tasks.ts"

FAKE_CLAUDE = """#!/usr/bin/python3
import json
import os
from pathlib import Path
import subprocess
import sys
import time

def emit(message):
    print(json.dumps(message), flush=True)

init = json.loads(sys.stdin.readline())
emit({"type":"control_response","response":{"subtype":"success","request_id":init["request_id"],
      "response":{"models":[]}}})
prompt = json.loads(sys.stdin.readline())["message"]["content"]
scenario = prompt.split()[0]
assert prompt.endswith("Recipe prompt")
assert sys.argv[sys.argv.index("--model") + 1] == "opus"
assert sys.argv[sys.argv.index("--effort") + 1] == "high"
assert "--strict-mcp-config" in sys.argv
assert sys.argv[sys.argv.index("--permission-mode") + 1] == "acceptEdits"
for key in ("HOLT_SESSION_TOKEN", "NODE_OPTIONS", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"):
    assert key not in os.environ
home = Path.home()
assert json.loads((home / ".claude/.credentials.json").read_text())["claudeAiOauth"]["refreshToken"] is None
assert (home / ".claude/skills/example/SKILL.md").is_file()
agents = json.loads(Path(sys.argv[sys.argv.index("--agents") + 1]).read_text())
assert agents["coder"] == {"description":"Implementation","model":"haiku","effort":"medium","prompt":"Code"}
assert not Path("/srv/agent/oss-contrib").exists()
assert not Path("/opt/holt/app/arena").exists()
assert not Path("test/hidden/check.mjs").exists()
assert subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() == prompt.splitlines()[1]
assert sorted(os.listdir(".")) == [".git", "file"]
Path("agent-net").write_text(os.readlink("/proc/self/ns/net"))
Path("/tmp/run-private").write_text("a")
logs = home / ".claude/projects/-workspace"
logs.mkdir(parents=True)
if scenario == "first":
    Path("a-private").write_text("a")
    (logs / "a-private").write_text("a")
elif scenario == "second":
    assert not Path("a-private").exists()
    assert not (logs / "a-private").exists()
    assert not Path(prompt.split()[1]).exists()
    assert not Path(prompt.split()[2]).exists()
    assert not Path(prompt.split()[3]).exists()
if scenario == "events":
    emit({"type":"control_request","request_id":"question","request":{"subtype":"can_use_tool",
          "tool_name":"AskUserQuestion","input":{"questions":[{"question":"Which?"}]}}})
    answer = json.loads(sys.stdin.readline())["response"]["response"]
    assert answer["updatedInput"]["answers"] == {"Which?":"Use your best judgment and continue with the task as written."}
    emit({"type":"control_request","request_id":"permission","request":{"subtype":"can_use_tool",
          "tool_name":"Bash","input":{"command":"echo hello"}}})
    denied = json.loads(sys.stdin.readline())["response"]["response"]
    assert denied == {"behavior":"deny","message":"Arena does not approve permission requests."}
if scenario == "hostile":
    Path("node").write_text("#!/bin/sh\\nexit 0\\n")
    Path("node").chmod(0o755)
    Path(".env").write_text("NODE_OPTIONS=--import=/workspace/override.mjs\\nPATH=/workspace\\n")
    Path("override.mjs").write_text("process.exit(0)")
    Path(".git/hooks").mkdir()
    hook = Path(".git/hooks/pre-commit")
    hook.write_text("#!/bin/sh\\necho replaced > /workspace/marker\\n")
    hook.chmod(0o755)
    Path("locked").mkdir()
    Path("locked").chmod(0)
    subprocess.Popen([sys.executable, "-c",
                      "import time; from pathlib import Path; time.sleep(1.5); Path('marker').touch()"],
                     start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, env={})
if scenario == "symlink":
    Path("test").symlink_to("/tmp", target_is_directory=True)
if scenario == "error":
    emit({"type":"result","is_error":True, "result":"Private CLI error"})
    time.sleep(20)
Path("ready").touch()
if scenario in ("first", "timeout", "abort"):
    time.sleep(20)
emit({"type":"result","is_error":False,"result":"Private CLI result"})
"""

CHECK = """import assert from 'node:assert/strict';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
assert.equal(process.env.NODE_OPTIONS, undefined);
assert.equal(process.env.HOLT_SESSION_TOKEN, undefined);
assert.equal(process.env.PATH, '/usr/bin:/bin');
assert.equal(existsSync('/home/agent/.claude'), false);
assert.equal(existsSync('/tmp/run-private'), false);
assert.equal(existsSync('/opt/holt/agent-cli'), false);
assert.notEqual(readlinkSync('/proc/self/ns/net'), readFileSync('agent-net', 'utf8'));
if (process.argv[2] === 'hostile') {
  await new Promise((done) => setTimeout(done, 1800));
  if (existsSync('marker')) process.exit(0);
  const child = spawnSync('node', ['-e', 'process.exit(7)']);
  if (child.status === 0) process.exit(0);
  assert.equal(child.status, 7);
  assert.notEqual(spawnSync('git', ['hook', 'run', 'pre-commit']).status, 0);
  process.stdout.write('private check output\\n'.repeat(200_000));
  process.stderr.write('private check error\\n'.repeat(200_000));
  process.exit(7);
}
"""


def jwt(exp):
    claims = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).rstrip(b"=").decode()
    return f"fake.{claims}.signature"


class ArenaLoginTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.enterContext(patch.object(broker, "LOGIN_HOME", self.home))
        self.now = int(time.time())
        (self.home / ".claude").mkdir()
        (self.home / ".codex").mkdir()

    def write_login(self, tool, expiry):
        if tool == "claude":
            path = self.home / ".claude/.credentials.json"
            value = {"claudeAiOauth": {
                "accessToken": "fake-access", "refreshToken": "owner-refresh",
                "expiresAt": expiry * 1000, "scopes": ["user:inference"],
            }}
        else:
            path = self.home / ".codex/auth.json"
            value = {"auth_mode": "chatgpt", "tokens": {
                "id_token": jwt(expiry), "access_token": jwt(expiry), "account_id": "fake-account",
                "refresh_token": "owner-refresh",
            }}
        path.write_text(json.dumps(value))
        return path

    def test_access_snapshot_never_receives_the_refresh_grant(self):
        for tool in ("claude", "codex"):
            with self.subTest(tool=tool):
                path = self.write_login(tool, self.now + 3600)
                snapshot = broker.access_login(tool, 120)
                self.assertNotIn("owner-refresh", json.dumps(snapshot))
                self.assertIn("owner-refresh", path.read_text())
                scratch = self.home / f"scratch-{tool}"
                broker.prepare_home(scratch, {"tool": tool, "seconds": 120, "skills": [], "helpers": []})
                copied = scratch / f".{tool}" / path.name
                self.assertEqual(copied.stat().st_mode & 0o777, 0o600)
                replacement = copied.with_suffix(".tmp")
                replacement.write_text('{"fake":"rewritten login"}')
                replacement.replace(copied)
                self.assertIn("owner-refresh", path.read_text())

    def test_gemini_credentials_strip_refresh_tokens_and_check_expiry(self):
        gem_dir = self.home / ".gemini" / "antigravity"
        gem_dir.mkdir(parents=True)
        auth_path = gem_dir / "auth.json"
        auth_path.write_text(json.dumps({
            "access_token": "gem-access",
            "refresh_token": "owner-gem-refresh",
            "expires_at": (self.now + 3600) * 1000,
        }))
        scratch = self.home / "scratch-gemini"
        broker.prepare_home(scratch, {"tool": "gemini", "seconds": 120, "skills": [], "helpers": []})
        copied = json.loads((scratch / ".gemini/antigravity/auth.json").read_text())
        self.assertIsNone(copied["refresh_token"])
        self.assertEqual(copied["access_token"], "gem-access")
        self.assertIn("owner-gem-refresh", auth_path.read_text())

        # Token too close to expiry is rejected.
        auth_path.write_text(json.dumps({
            "access_token": "gem-access",
            "refresh_token": "owner-gem-refresh",
            "expires_at": (self.now + broker.LOGIN_MARGIN + 30) * 1000,
        }))
        with self.assertRaisesRegex(broker.LoginUnavailable, "^login_too_close_to_expiry$"):
            broker.prepare_home(self.home / "scratch-gemini-exp", {"tool": "gemini", "seconds": 120, "skills": [], "helpers": []})

    def test_login_with_insufficient_lifetime_or_unsafe_path_is_refused(self):
        for tool in ("claude", "codex"):
            with self.subTest(tool=tool):
                path = self.write_login(tool, self.now + broker.LOGIN_MARGIN + 60)
                with self.assertRaisesRegex(broker.LoginUnavailable, "^login_too_close_to_expiry$"):
                    broker.access_login(tool, 120)
                target = path.rename(path.with_suffix(".tmp"))
                path.symlink_to(target)
                with self.assertRaisesRegex(broker.LoginUnavailable, "^login_unavailable$"):
                    broker.access_login(tool, 30)


class ArenaServiceTest(unittest.TestCase):
    """The socket of holt-arena.service, without a sandbox."""

    def ask(self, data):
        server, client = socket.socketpair()
        with client, patch.object(broker.sys, "stderr"):
            client.settimeout(5)
            client.sendall(data)
            client.shutdown(socket.SHUT_WR)
            broker.serve(server)
            self.assertEqual(server.fileno(), -1)
            return client.makefile("rb").read()

    def test_a_run_is_handed_over_with_what_follows_its_header(self):
        heard = []
        def handle(conn, session):
            heard.append((session, conn.recv(64)))
        with patch.object(broker, "handle", handle):
            self.assertEqual(self.ask(b'{"session_id":"holt-0123abcd"}\n{"tool":"claude"}\n'), b"")
        self.assertEqual(heard, [("holt-0123abcd", b'{"tool":"claude"}\n')])

    def test_the_check_answers_what_it_found(self):
        for works, answer in ((True, "ready"), (False, "failed")):
            with patch.object(broker, "check_sandbox", return_value=works):
                self.assertEqual(json.loads(self.ask(b'{"check_sandbox":true}\n')), {"type": answer})
        with patch.object(broker, "check_sandbox", side_effect=subprocess.TimeoutExpired("bwrap", 10)):
            self.assertEqual(json.loads(self.ask(b'{"check_sandbox":true}\n')), {"type": "failed"})

    def test_anything_else_is_refused(self):
        with patch.object(broker, "handle") as handle, patch.object(broker, "check_sandbox") as check:
            for request in (b"{}\n", b"[]\n", b"x\n", b'{"check_sandbox":false}\n',
                            b'{"session_id":1}\n', b'{"session_id":"holt-0123abcd","dir":"/"}\n', b" " * 4096):
                self.assertEqual(json.loads(self.ask(request)), {"type": "failed"}, request)
            self.assertEqual(self.ask(b""), b"")
            handle.assert_not_called()
            check.assert_not_called()

    def test_the_socket_is_private_and_an_unsafe_folder_is_refused(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            folder = Path(root) / "arena"
            folder.mkdir(mode=0o755)
            with patch.multiple(broker, SOCKET_DIR=folder, LOGS=folder, SCRATCH=folder):
                with self.assertRaises(RuntimeError):
                    broker.main()
                folder.chmod(0o700)
                (folder / "sock").write_text("left over")
                threading.Thread(target=broker.main, daemon=True).start()
                with patch.object(broker, "check_sandbox", return_value=True), \
                        socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(5)
                    for _ in range(250):
                        try:
                            client.connect(str(folder / "sock"))
                            break
                        except OSError:
                            time.sleep(0.02)
                    client.sendall(b'{"check_sandbox":true}\n')
                    self.assertEqual(json.loads(client.makefile("rb").readline()), {"type": "ready"})
                self.assertEqual((folder / "sock").stat().st_mode & 0o777, 0o600)


class ArenaSandboxTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not Path(broker.BWRAP).is_file() or not Path(broker.NODE).is_file():
            raise unittest.SkipTest("the deployed bubblewrap and Node paths are required for Arena namespaces")
        result = subprocess.run(
            [broker.BWRAP, "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "/usr/bin/true"],
            capture_output=True, text=True, timeout=5,
        )
        if result.returncode:
            error = result.stderr.strip()
            if "Operation not permitted" in error or "namespace" in error and "permission" in error.lower():
                raise unittest.SkipTest(f"bubblewrap user namespaces unavailable: {error}")
            raise RuntimeError(error)
        if not (ROOT / "server/node_modules/zod").exists():
            raise unittest.SkipTest("pnpm install is required to load the Arena task helper")

        build = Path(cls.enterClassContext(tempfile.TemporaryDirectory(dir="/tmp")))
        cls.tasks = build / "tasks.mjs"
        # Deploy tests also run before pnpm build in CI, where Node on PATH
        # may be newer than the distro binary the broker uses.
        subprocess.run([
            shutil.which("node"), "--disable-warning=ExperimentalWarning", "--input-type=module", "-e",
            'import {readFileSync,writeFileSync} from "node:fs";'
            'import {stripTypeScriptTypes} from "node:module";'
            'const [source,out,zod]=process.argv.slice(1);'
            'writeFileSync(out,stripTypeScriptTypes(readFileSync(source,"utf8"))'
            '.replace(\'from "zod"\',\'from \'+JSON.stringify(zod)));',
            str(TASKS), str(cls.tasks), (ROOT / "server/node_modules/zod/index.js").as_uri(),
        ], check=True)

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.staging, self.logs, self.scratch, self.home, self.cli, self.libexec, self.settings, self.guard = (
            self.root / name for name in ("staging", "logs", "scratch", "login", "cli", "libexec", "settings", "guard")
        )
        for path in (self.staging, self.logs, self.scratch, self.home, self.libexec, self.settings, self.guard):
            path.mkdir(mode=0o700)
        (self.cli / "bin").mkdir(parents=True)
        self.fake = self.cli / "bin/claude"
        self.fake.write_text(FAKE_CLAUDE)
        self.fake.chmod(0o700)
        for path in (ROOT / "agent-runner").glob("*.mjs"):
            shutil.copyfile(path, self.libexec / path.name)
        shutil.copyfile(ROOT / "deploy/files/holt-hook", self.libexec / "holt-hook")
        (self.home / ".claude").mkdir()
        (self.home / ".claude/.credentials.json").write_text(json.dumps({"claudeAiOauth": {
            "accessToken": "fake-access", "refreshToken": "owner-refresh",
            "expiresAt": int((time.time() + 3600) * 1000), "scopes": ["user:inference"],
        }}))
        self.enterContext(patch.multiple(
            broker, STAGING=self.staging, LOGS=self.logs, SCRATCH=self.scratch, LOGIN_HOME=self.home,
            CLI=self.cli, LIBEXEC=self.libexec, CLAUDE_SETTINGS=self.settings, GUARD=self.guard,
            TASKS_MODULE=str(self.tasks),
        ))
        self.enterContext(patch.object(broker.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=os.getuid())))
        self.enterContext(patch.object(broker, "check_claude_guard"))
        self.enterContext(patch.dict(os.environ, {"HOLT_SESSION_TOKEN": "fixture", "OPENAI_API_KEY": "fixture"}))

    def session(self, id8, scenario, *, limit=None):
        name = f"holt-{id8}"
        stage = self.staging / name
        stage.mkdir(mode=0o750)
        source = self.root / f"starting-{id8}"
        source.mkdir()
        (source / "file").write_text("Starter")
        commit = subprocess.check_output([
            shutil.which("node"), "--input-type=module", "-e",
            f'import {{createTaskWorkspace}} from {json.dumps(self.tasks.as_uri())};'
            'console.log((await createTaskWorkspace({startingPointDir:process.argv[1],dir:process.argv[1]},'
            'process.argv[2])).initialCommit);', str(source), str(stage / "starter"),
        ], text=True).strip()
        server, client = socket.socketpair()
        client.settimeout(8)

        def serve():
            if limit is None:
                broker.handle(server, name)
            else:
                original = broker.phase
                with patch.object(broker, "phase", side_effect=lambda conn, cmd, seconds, **kw:
                                  original(conn, cmd, limit if kw else seconds, **kw)):
                    broker.handle(server, name)

        def cleanup():
            client.shutdown(socket.SHUT_WR)
            client.close()
            thread.join(5)
            self.assertFalse(thread.is_alive())

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(cleanup)
        stream = client.makefile("rb")
        self.addCleanup(stream.close)
        self.send(client, {
            "tool":"claude", "model":"opus", "effort":"high", "instructions":f"{scenario}\n{commit}", "prompt":"Recipe prompt",
            "seconds":30, "skills":[{"path":"example/SKILL.md","content":"---\nname: example\n---\nA skill"}],
            "helpers":[{"name":"coder","model":"haiku","effort":"medium","description":"Implementation","prompt":"Code"}],
        })
        return SimpleNamespace(client=client, stream=stream, stage=stage, thread=thread)

    def send(self, client, message):
        client.sendall((json.dumps(message) + "\n").encode())

    def event(self, session):
        line = session.stream.readline()
        return json.loads(line) if line else None

    def grade(self, session, *args):
        hidden = session.stage / "hidden/test/hidden"
        hidden.mkdir(parents=True)
        (hidden / "check.mjs").write_text(CHECK)
        self.send(session.client, {"check":["node", "test/hidden/check.mjs", *args], "seconds":5})
        result = self.event(session)
        self.assertIsNone(self.event(session))
        return result

    def wait_ready(self):
        for _ in range(250):
            for ready in self.scratch.glob("*/workspace/ready"):
                return ready.parent
            time.sleep(0.02)
        self.fail("fake CLI did not reach its turn")

    def test_finish_questions_permission_refusal_and_cleanup(self):
        session = self.session("00000001", "events")
        self.assertEqual(self.event(session), {"type":"question"})
        self.assertEqual(self.event(session), {"type":"stop"})
        self.assertEqual(self.event(session), {"type":"finished"})
        self.assertEqual(self.grade(session), {"type":"check","code":0})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_parallel_runs_cannot_see_the_other_files(self):
        one = self.session("00000001", "first")
        workspace = self.wait_ready()
        log = self.logs / "holt-00000001/projects/-workspace/a-private"
        copied_login = workspace.parent / "home/.claude/.credentials.json"
        two = self.session("00000002", f"second {workspace / 'a-private'} {log} {copied_login}")
        self.assertEqual(self.event(two), {"type":"finished"})
        self.assertEqual(self.grade(two), {"type":"check","code":0})
        self.assertTrue((workspace / "a-private").exists())
        one.client.shutdown(socket.SHUT_WR)
        self.assertEqual(self.event(one), {"type":"failed"})
        self.assertIsNone(self.event(one))
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_timeout_kills_process_and_grades(self):
        session = self.session("00000001", "timeout", limit=0.8)
        self.assertEqual(self.event(session), {"type":"stop"})
        self.assertEqual(self.event(session), {"type":"timed_out"})
        self.assertEqual(self.grade(session), {"type":"check","code":0})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_error_missing_cli_and_failed_sandbox_clean_up(self):
        session = self.session("00000001", "error")
        self.assertEqual(self.event(session), {"type":"failed","reason":"agent_failed"})
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.fake.unlink()
        session = self.session("00000002", "error")
        self.assertEqual(self.event(session), {"type":"failed","reason":"agent_failed"})
        self.assertEqual(list(self.scratch.iterdir()), [])
        with patch.object(broker, "BWRAP", "/usr/bin/false"):
            session = self.session("00000003", "error")
            self.assertEqual(self.event(session), {"type":"failed","reason":"sandbox_unavailable"})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_detached_process_fake_node_and_environment_file_cannot_fake_pass(self):
        session = self.session("00000001", "hostile")
        self.assertEqual(self.event(session), {"type":"finished"})
        self.assertEqual(self.grade(session, "hostile"), {"type":"check","code":7})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_hostile_hidden_test_destination_is_refused(self):
        session = self.session("00000001", "symlink")
        self.assertEqual(self.event(session), {"type":"finished"})
        self.assertEqual(self.grade(session), {"type":"failed","reason":"hidden_tests"})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_the_check_starts_every_sandbox_and_fails_when_one_cannot_start(self):
        with patch.multiple(broker, CODEX_POLICY=self.guard, GEMINI_POLICY=self.guard):
            self.assertTrue(broker.check_sandbox())
            # Started, but with a /proc that shows the processes of the host.
            real = broker.sandbox
            def host_proc(*args, **kwargs):
                command, program = real(*args, **kwargs)
                at = command.index("--proc")
                return [*command[:at], "--ro-bind", "/proc", "/proc", *command[at + 2:]], program
            with patch.object(broker, "sandbox", host_proc), patch.object(broker.sys, "stderr"):
                self.assertFalse(broker.check_sandbox())
            for broken in ("claude", "codex", "gemini", None):
                def refuse(*args, broken=broken, **kwargs):
                    command, program = real(*args, **kwargs)
                    return (["/usr/bin/false"] if kwargs.get("tool") == broken else command), program
                with self.subTest(broken=broken), patch.object(broker, "sandbox", refuse), \
                        patch.object(broker.sys, "stderr"):
                    self.assertFalse(broker.check_sandbox())
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_restart_removes_abandoned_scratch(self):
        folder = self.scratch / "holt-arena-abcdefgh"
        locked = folder / "locked"
        locked.mkdir(parents=True)
        fd = os.open(locked, os.O_RDONLY | os.O_DIRECTORY)
        try:
            for _ in range(65):
                name = "d" * 100
                os.mkdir(name, dir_fd=fd)
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
                os.close(fd)
                fd = child
            os.fchmod(fd, 0)
        finally:
            os.close(fd)
        (folder / "link").symlink_to(self.home, target_is_directory=True)
        broker.sweep()
        self.assertTrue(self.home.is_dir())
        self.assertEqual(list(self.scratch.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
