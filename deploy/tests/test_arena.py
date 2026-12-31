"""Exercise the Arena bridge with fake logins, a fake CLI, and real namespaces."""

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

TOKEN = "fake-access-0123456789-abcdefghij-end"

FAKE_CLAUDE = r"""#!/usr/bin/python3
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

def emit(message):
    print(json.dumps(message), flush=True)

# The hooks of a chat, then the start of the turn.
for _ in range(2):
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
assert not (home / ".claude/.credentials.json").exists()
login = Path(os.environ["CLAUDE_SECURESTORAGE_CONFIG_DIR"]) / ".credentials.json"
token = json.loads(login.read_text())["claudeAiOauth"]["accessToken"]
assert (home / ".claude/skills/example/SKILL.md").is_file()
agents = json.loads(Path(sys.argv[sys.argv.index("--agents") + 1]).read_text())
assert agents["coder"] == {"description":"Implementation","model":"haiku","effort":"medium","prompt":"Code"}
assert not Path("/srv/agent/oss-contrib").exists()
assert not Path("/opt/holt/app/arena").exists()
assert not Path("test/hidden/check.mjs").exists()
assert subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() == prompt.splitlines()[1]
assert sorted(os.listdir(".")) == [".git", ".gitignore", "file"]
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
          "tool_name":"Bash","input":{"command":"git push"}}})
    denied = json.loads(sys.stdin.readline())["response"]["response"]
    assert denied["behavior"] == "deny" and "it may send something out" in denied["message"], denied
    emit({"type":"control_request","request_id":"unasked","request":{"subtype":"can_use_tool",
          "tool_name":"Bash","input":{"command":"node --test"}}})
    assert json.loads(sys.stdin.readline())["response"]["response"]["behavior"] == "allow"
    emit({"type":"control_request","request_id":"guarded","request":{"subtype":"can_use_tool",
          "tool_name":"Bash","input":{"command":"echo forbidden"}}})
    assert json.loads(sys.stdin.readline())["response"]["response"]["behavior"] == "deny"
    emit({"type":"assistant","message":{"content":[{"type":"text","text":"All \x1b[31mdone\x1b[0m."},
          {"type":"tool_use","id":"t1","name":"Bash","input":{"command":"node --test","description":"Test"}}]}})
if scenario == "leak":
    Path("leaked").write_text(f"found {token}\nnot ok 1 - {token}\n")
    emit({"type":"assistant","message":{"content":[
        {"type":"tool_use","id":"t1","name":"Bash","input":{"command":f"curl -H {token[:30]}"}},
        {"type":"text","text":f"I used {token[:20]}\x1b[0m{token[20:]}, sorry."}]}})
if scenario == "renew":
    # As Claude Code does it: a new file, moved over the old one.
    renewed = login.with_name(".credentials.json.tmp")
    renewed.write_text(json.dumps({"claudeAiOauth": {"accessToken": token[::-1], "refreshToken": "renewed-" + token}}))
    renewed.replace(login)
    emit({"type":"assistant","message":{"content":[{"type":"text","text":f"{token} {token[::-1]} renewed-{token}"}]}})
if scenario == "changes":
    Path("file").write_text("Starter\nMore\n")
    Path("new\nname").write_text("<b>\x1b[31mred</b>\n")
    Path("link").symlink_to("/etc/passwd")
    Path("huge").write_bytes(b"line\n" * 1_000_000)
    os.mkfifo("pipe")
    Path("node_modules/x").mkdir(parents=True)
    Path("node_modules/x/index.js").write_text("ignored")
    # None of these may change what the owner is shown.
    Path(".gitattributes").write_text("* -diff\n*.txt filter=x\n")
    Path(".gitignore").write_text("*\n")
    shutil.rmtree(".git")
    Path(".git").mkdir()
    Path(".git/config").write_text('[diff]\n external = touch /tmp/pwned\n[core]\n worktree = /etc\n')
    Path("sub/.git").mkdir(parents=True)
    Path("sub/.git/config").write_text("secret")
if scenario == "many":
    for i in range(6000):
        emit({"type":"assistant","message":{"content":[{"type":"text","text":f"step {i} " + "x" * (30_000 if i == 5999 else 5)}]}})
    sys.stdout.write("not json " * 100_000 + "\n")
if scenario == "noise":
    fd = os.open("/proc/1/fd/1", os.O_WRONLY)
    os.write(fd, b"nonsense\n[]\n" + b'{"type":["text"]}\n{"type":"text","text":7}\n' + b"[" * 2000 + b"\n")
    for _ in range(40):
        os.write(fd, b"x" * 65536)
    os.write(fd, b'\n{"type":"text","text":"still \\ud800 heard"}\n')
if scenario == "limit":
    emit({"type":"result","is_error":True,"result":"You've hit your session limit \u00b7 resets 3pm"})
    time.sleep(20)
if scenario == "deadline":
    Path("half").write_text("done")
    emit({"type":"assistant","message":{"content":[{"type":"text","text":"Half way."}]}})
    stop = json.loads(sys.stdin.readline())
    assert stop["request"]["subtype"] == "interrupt"
    (logs / "usage").write_text("written while stopping")
    emit({"type":"result","is_error":False,"result":"Stopped"})
if scenario == "hostile":
    Path("node").write_text("#!/bin/sh\nexit 0\n")
    Path("node").chmod(0o755)
    Path(".env").write_text("NODE_OPTIONS=--import=/workspace/override.mjs\nPATH=/workspace\n")
    Path("override.mjs").write_text("process.exit(0)")
    Path(".git/hooks").mkdir()
    hook = Path(".git/hooks/pre-commit")
    hook.write_text("#!/bin/sh\necho replaced > /workspace/marker\n")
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

# Works until it is told to stop, and only then says what it used.
FAKE_AGY = r"""#!/usr/bin/python3
import json
import sys
from pathlib import Path

def reply(message, result):
    print(json.dumps({"jsonrpc":"2.0","id":message["id"],"result":result}), flush=True)

hooks = Path.home() / ".gemini/config/hooks.json"
assert "PreToolUse" in hooks.read_text()
for change in (lambda: hooks.write_text("{}"), hooks.unlink, lambda: hooks.rename("moved")):
    try:
        change()
    except OSError:
        continue
    sys.exit("the hooks can be changed")
login = Path.home() / ".gemini/antigravity-cli"
assert sorted(path.name for path in login.iterdir()) == ["antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"]
try:
    (login / "antigravity-oauth-token-unified").write_text("{}")
except OSError:
    pass
else:
    sys.exit("the login can be changed")
prompt = None
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        reply(message, {"protocolVersion":1})
    elif method == "session/new":
        reply(message, {"sessionId":"s1","configOptions":[{"id":"model","category":"model",
              "currentValue":"gemini-4-neon","options":[{"value":"gemini-4-neon","name":"Neon"}]}]})
    elif method == "session/prompt":
        prompt = message
    elif method == "session/cancel" and prompt:
        reply(prompt, {"stopReason":"cancelled","usage":{"inputTokens":1200,"outputTokens":450}})
        prompt = None
    elif "id" in message and method:
        reply(message, {})
"""

# Says no to one command that Full access would run.
FAKE_GUARD = """#!/bin/sh
if grep -Eq 'forbidden|git push'; then echo "Holt guard: not that" >&2; exit 2; fi
"""

CHECK = r"""import assert from 'node:assert/strict';
import { existsSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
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
  await new Promise((done) => process.stdout.write('check output\n'.repeat(200_000), done));
  await new Promise((done) => process.stderr.write('the end\n', done));
  process.exit(7);
}
if (process.argv[2] === 'cases') {
  writeFileSync('built', 'the check may write');
  assert.throws(() => writeFileSync('test/hidden/check.mjs', ''));
  assert.throws(() => rmSync('test/hidden/check.mjs'));
  console.log('TAP version 13\n    ok 1 - nested\nok 1 - a \\# b \x1b[31m\nnot ok 2 - <i>two</i>');
  console.log('ok 3 - later # SKIP not now\nok 4 - ends in \\\\\nok five');
  process.exit(1);
}
"""


class ArenaLoginTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.enterContext(patch.object(broker, "LOGIN_HOME", self.home))

    def test_a_tool_is_signed_in_when_its_login_holds_a_token(self):
        secret = "s" * 40
        for tool, name, login in (
            ("claude", ".claude/.credentials.json", {"claudeAiOauth": {"accessToken": secret, "scopes": ["x" * 40]}}),
            ("codex", ".codex/auth.json", {"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": {"refresh_token": secret}}),
            ("codex", ".codex/auth.json", {"OPENAI_API_KEY": secret}),
            ("gemini", ".gemini/antigravity-cli/antigravity-oauth-token", {"token": {"access_token": secret}}),
            ("gemini", ".gemini/antigravity-cli/antigravity-oauth-token-unified", {"token": {"refresh_token": secret}}),
        ):
            with self.subTest(name=name, login=login):
                path = self.home / name
                self.assertEqual(broker.read_tokens(tool), set())
                path.parent.mkdir(parents=True, exist_ok=True)
                self.assertEqual(broker.read_tokens(tool), set())
                for text in ("", "not JSON", "{}", '{"accessToken": ""}'):
                    path.write_text(text)
                    self.assertEqual(broker.read_tokens(tool), set(), text)
                path.write_text(json.dumps(login))
                self.assertEqual(broker.read_tokens(tool), {secret})
                target = path.rename(self.home / "elsewhere")
                path.symlink_to(target)
                self.assertEqual(broker.read_tokens(tool), set())
                path.unlink()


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

    def test_readiness_is_a_fixed_code_and_never_a_login(self):
        ask = b'{"ready":"codex"}\n'
        with patch.object(broker, "check_sandbox", return_value=False) as check:
            self.assertEqual(json.loads(self.ask(ask)), {"type":"not_ready", "reason":"sandbox_unavailable"})
            check.assert_called_once_with(("codex", "grading"))
        for tokens, answer in (({"secret"}, {"type":"ready"}), (set(), {"type":"not_ready", "reason":"login_unavailable"})):
            with patch.object(broker, "check_sandbox", return_value=True), \
                    patch.object(broker, "read_tokens", return_value=tokens) as read:
                self.assertEqual(json.loads(self.ask(ask)), answer)
                read.assert_called_once_with("codex")

    def test_anything_else_is_refused(self):
        with patch.object(broker, "handle") as handle, patch.object(broker, "check_sandbox") as check:
            for request in (b'{"ready":"pi"}\n', b'{"ready":"codex","seconds":600}\n',
                            b'{"ready":["codex"]}\n', b"{}\n", b"[]\n", b"x\n", b'{"check_sandbox":false}\n',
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
        self.staging, self.logs, self.scratch, self.home, self.cli, self.libexec, self.settings, self.guard, self.codex = (
            self.root / name for name in ("staging", "logs", "scratch", "login", "cli", "libexec", "settings", "guard", "codex")
        )
        for path in (self.staging, self.logs, self.scratch, self.home, self.libexec, self.settings, self.guard, self.codex):
            path.mkdir(mode=0o700)
        (self.codex / "run-guard").write_text(FAKE_GUARD)
        (self.codex / "run-guard").chmod(0o700)
        (self.cli / "bin").mkdir(parents=True)
        self.fake = self.cli / "bin/claude"
        self.fake.write_text(FAKE_CLAUDE)
        self.fake.chmod(0o700)
        for path in (ROOT / "agent-runner").glob("*.mjs"):
            shutil.copyfile(path, self.libexec / path.name)
        shutil.copyfile(ROOT / "deploy/files/holt-hook", self.libexec / "holt-hook")
        (self.home / ".claude").mkdir()
        (self.home / ".claude/.credentials.json").write_text(json.dumps({"claudeAiOauth": {
            "accessToken": TOKEN, "refreshToken": "fake-refresh-0123456789-abcdefghij", "scopes": ["user:inference"],
        }}))
        self.enterContext(patch.multiple(
            broker, STAGING=self.staging, LOGS=self.logs, SCRATCH=self.scratch, LOGIN_HOME=self.home,
            CLI=self.cli, LIBEXEC=self.libexec, CLAUDE_SETTINGS=self.settings, GUARD=self.guard, CODEX_POLICY=self.codex,
            TASKS_MODULE=str(self.tasks),
        ))
        self.enterContext(patch.object(broker.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=os.getuid())))
        self.enterContext(patch.object(broker, "check_claude_guard"))
        self.enterContext(patch.dict(os.environ, {"HOLT_SESSION_TOKEN": "fixture", "OPENAI_API_KEY": "fixture"}))

    def session(self, id8, scenario, *, limit=None, seconds=30):
        name = f"holt-{id8}"
        stage = self.staging / name
        stage.mkdir(mode=0o750)
        source = self.root / f"starting-{id8}"
        source.mkdir()
        (source / "file").write_text("Starter\n")
        (source / ".gitignore").write_text("node_modules/\n")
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
                                  original(conn, cmd, limit if "payload" in kw else seconds, **kw)):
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
            "seconds":seconds, "skills":[{"path":"example/SKILL.md","content":"---\nname: example\n---\nA skill"}],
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
        self.send(session.client, {
            "check":["node", "test/hidden/check.mjs", *args], "seconds":5, "hidden":True, "network":False,
        })
        result = self.event(session)
        self.assertIsNone(self.event(session))
        return result

    def wait_ready(self):
        for _ in range(250):
            for ready in self.scratch.glob("*/workspace/ready"):
                return ready.parent
            time.sleep(0.02)
        self.fail("fake CLI did not reach its turn")

    def assert_event(self, session, **expected):
        event = self.event(session)
        self.assertEqual({key: event.get(key) for key in expected}, expected, str(event)[:2000])
        return event

    def test_a_run_tells_its_story_and_cleans_up(self):
        session = self.session("00000001", "events")
        event = self.assert_event(
            session, type="finished", questions=1, refusals=2, stops=0, error=None, steps_cut=False,
            answer="All done.", diff_cut=False,
        )
        self.assertEqual([(step["kind"], step["text"]) for step in event["steps"]], [
            ("refused", "it may send something out\nBash: git push"),
            ("refused", "Holt guard: not that\nBash: echo forbidden"), ("text", "All done."), ("tool", "Bash: node --test"),
        ])
        self.assertTrue(all(0 <= step["at"] < 30 for step in event["steps"]))
        self.assertEqual(self.grade(session), {
            "type":"check", "code":0, "passed":0, "output":"", "output_cut":False, "cases":[],
        })
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_the_diff_shows_what_changed_whatever_the_agent_left_in_the_folder(self):
        session = self.session("00000001", "changes")
        event = self.assert_event(session, type="finished")
        diff = event["diff"]
        for part in ("+More", '"b/new\\nname"', "+<b>red</b>", "new file mode 120000", "+/etc/passwd",
                     "b/huge differ", "+* -diff", "-node_modules/"):
            self.assertIn(part, diff)
        for part in ("ignored", "external = ", "secret", "\x1b", "pipe", "sub/"):
            self.assertNotIn(part, diff)
        # file, "new\nname", link, huge, .gitattributes, .gitignore, ready, agent-net
        self.assertEqual(event["changes"]["files"], 8)
        self.assertFalse(event["diff_cut"])

    def test_the_diff_is_cut_or_missing_but_the_run_counts(self):
        with patch.object(broker, "MAX_DIFF", 100):
            event = self.assert_event(self.session("00000001", "changes"), type="finished", diff_cut=True)
        self.assertEqual(len(event["diff"]), 100)
        self.assertEqual(event["changes"]["files"], 8)
        with patch.object(broker, "DIFF_SECONDS", 0):
            session = self.session("00000002", "changes")
            self.assert_event(session, type="finished", diff="", diff_cut=False, changes=None)
        self.assertEqual(self.grade(session)["code"], 0)

    def test_a_phase_that_ends_while_it_starts_leaves_no_process(self):
        for step in range(150):
            server, client = socket.socketpair()
            with server, client:
                broker.phase(server, broker.sandbox(self.scratch, ["/usr/bin/true"]), step % 50 / 10_000)
        # A killed process may need a moment to be gone.
        left = ["pgrep", "-f", f"^/usr/bin/bwrap .*{self.scratch}"]
        for _ in range(100):
            if subprocess.run(left, stdout=subprocess.DEVNULL).returncode:
                return
            time.sleep(0.02)
        subprocess.run(["pkill", "-KILL", *left[1:]])
        self.fail("a sandbox outlived its phase")

    def test_too_much_or_broken_output_cuts_the_story_and_not_the_run(self):
        event = self.assert_event(self.session("00000001", "many"), type="finished", steps_cut=True)
        self.assertEqual(len(event["steps"]), broker.MAX_STEPS)
        self.assertTrue(event["steps"][0]["text"].startswith("step 0 "))
        self.assertTrue(event["steps"][-1]["text"].startswith("step 5999 "))
        self.assertEqual(len(event["steps"][-1]["text"]), broker.MAX_STEP)
        self.assertEqual(len(event["answer"]), broker.MAX_ANSWER)
        event = self.assert_event(self.session("00000002", "noise"), type="finished", steps_cut=True)
        self.assertEqual([step["text"] for step in event["steps"]], ["still ? heard"])

    def test_the_check_has_a_folder_to_write_in_and_reports_its_cases(self):
        session = self.session("00000001", "events")
        self.assertEqual(self.event(session)["type"], "finished")
        result = self.grade(session, "cases")
        self.assertEqual((result["type"], result["code"], result["output_cut"]), ("check", 1, False))
        self.assertEqual(result["passed"], 2)
        self.assertIn("<i>two</i>", result["output"])
        self.assertEqual(result["cases"], [
            {"name":"a # b ", "passed":True}, {"name":"<i>two</i>", "passed":False},
            {"name":"later", "passed":False}, {"name":"ends in \\", "passed":True},
        ])

    def test_only_tests_that_ran_and_passed_count(self):
        """What Node really prints: a file without a test passes, and so does a test still to do."""
        for id8, code, passed, names in (
            ("00000001", "process.exit(0);", 0, []),
            ("00000002", """import test from 'node:test';
             test('one', () => {}); test('todo', { todo: true }, () => {}); test('skip', { skip: true }, () => {});
             process.on('exit', () => { process.exitCode = 1; });""", 1, ["one", "todo", "skip"]),
        ):
            session = self.session(id8, "events")
            self.assertEqual(self.event(session)["type"], "finished")
            hidden = session.stage / "hidden/test"
            hidden.mkdir(parents=True)
            (hidden / "check.mjs").write_text(code)
            self.send(session.client, {
                "check":["node", "--test", "--test-reporter=tap", "test/check.mjs"], "seconds":10, "hidden":True, "network":False,
            })
            result = self.assert_event(session, type="check", passed=passed)
            self.assertIn("ok 1 - ", result["output"])
            self.assertEqual([case["name"] for case in result["cases"]], names)

    def test_nothing_of_a_run_shows_its_login(self):
        session = self.session("00000001", "leak")
        event = self.assert_event(session, type="finished", answer="I used [token], sorry.")
        self.assertEqual(event["steps"][0]["text"], "Bash: curl -H [token]")
        self.assertIn("+found [token]\n", event["diff"])
        self.send(session.client, {"check":["cat", "leaked"], "seconds":5, "hidden":False, "network":False})
        check = self.assert_event(session, type="check", output="found [token]\nnot ok 1 - [token]\n")
        self.assertEqual(check["cases"], [{"name":"[token]", "passed":False}])
        self.assertNotIn(TOKEN[:broker.TOKEN_START], json.dumps([event, check]))

    def test_a_login_that_a_run_renews_is_the_live_one_and_neither_shows(self):
        event = self.assert_event(self.session("00000001", "renew"), type="finished", answer="[token] [token] [token]")
        self.assertEqual(event["steps"][0]["text"], event["answer"])
        live = json.loads((self.home / ".claude/.credentials.json").read_text())["claudeAiOauth"]
        self.assertEqual(live, {"accessToken": TOKEN[::-1], "refreshToken": f"renewed-{TOKEN}"})

    def test_a_run_shares_the_login_of_its_own_tool_and_nothing_else_beside_it(self):
        probe = """
import json, os, sys
from pathlib import Path
login, tool = Path("/login"), sys.argv[1]
def refused(act):
    try:
        act()
    except OSError:
        return True
for path in (login / "settings", login / "projects/run"):
    assert refused(path.read_text), path
    assert refused(lambda: path.write_text("changed")), path
for path in (login / "settings", login / "projects"):
    assert refused(lambda: path.rename(login / "moved")), path
    assert refused(lambda: os.remove(path)) and refused(lambda: os.rmdir(path)), path
assert os.listdir(login / "projects") == []
assert refused((login / "linked").read_text)
assert not any(Path(folder, "secret").exists() for folder in sys.argv[2:])
name = ".credentials.json" if tool == "claude" else "auth.json"
if tool == "codex":
    assert Path.home().joinpath(".codex/auth.json").resolve() == login / name
    assert Path.home().joinpath(".codex/auth.lock").resolve() == login / "auth.lock"
assert (login / name).read_text() == tool
(login / "new").write_text("renewed")
(login / "new").rename(login / name)
"""
        secret = self.root / "secret"
        secret.write_text("private")
        for tool, name in (("claude", ".credentials.json"), ("codex", "auth.json")):
            folder = self.home / f".{tool}"
            (folder / "projects").mkdir(parents=True)
            (folder / "projects/run").write_text("private")
            (folder / "settings").write_text("private")
            (folder / "secret").write_text("private")
            (folder / "linked").symlink_to(secret)
            (folder / name).write_text(tool)
        for tool, name in (("claude", ".credentials.json"), ("codex", "auth.json")):
            with self.subTest(tool=tool), patch.object(broker, "CODEX_REQUIREMENTS", self.codex):
                home = self.scratch / tool
                broker.prepare_home(home, {"tool": tool, "skills": [], "helpers": []})
                logs = self.logs / tool
                logs.mkdir()
                args, program = broker.sandbox(
                    self.scratch, ["/usr/bin/python3", "-c", probe, tool, str(self.home / ".claude"), str(self.home / ".codex")],
                    home=home, logs=logs, tool=tool,
                )
                result = subprocess.run([*args, "--", *program], capture_output=True, text=True, timeout=10)
                self.assertEqual((result.returncode, result.stderr), (0, ""))
                folder = self.home / f".{tool}"
                self.assertEqual((folder / name).read_text(), "renewed")
                for kept in ("settings", "secret", "projects/run"):
                    self.assertEqual((folder / kept).read_text(), "private")

    def test_a_run_cannot_leave_what_a_later_chat_reads(self):
        probe = """
import os, sys
from pathlib import Path
login, name = Path("/login"), sys.argv[1]
def refused(act):
    try:
        act()
    except OSError:
        return True
for entry in sys.argv[2:]:
    path = login / entry
    for act in (path.read_text, lambda: path.write_text("planted"), lambda: (path / "planted").write_text(""),
                lambda: path.rename(login / "moved"), lambda: os.remove(path), lambda: os.rmdir(path)):
        assert refused(act), path
    for plant in (lambda new: new.write_text("planted"), lambda new: new.mkdir(), lambda new: new.symlink_to("/tmp")):
        new = login / "new"
        plant(new)
        assert refused(lambda: new.rename(path)), path
        new.rmdir() if new.is_dir() and not new.is_symlink() else new.unlink()
(login / "new").write_text("renewed")
(login / "new").rename(login / name)
"""
        def seen(folder):
            return {str(path.relative_to(folder)): (path.lstat().st_mode, path.is_file() and path.read_text())
                    for path in folder.rglob("*")}
        for tool, name in (("claude", ".credentials.json"), ("codex", "auth.json")):
            steering = broker.STEERING[tool]
            home, logs, folder = self.scratch / tool, self.logs / tool, self.home / f".{tool}"
            broker.prepare_home(home, {"tool": tool, "skills": [], "helpers": []})
            logs.mkdir()
            for there in (False, True):
                with self.subTest(tool=tool, there=there), patch.object(broker, "CODEX_REQUIREMENTS", self.codex):
                    shutil.rmtree(folder, ignore_errors=True)
                    folder.mkdir()
                    (folder / name).write_text("old")
                    for entry in steering if there else ():
                        path = folder / entry
                        path.mkdir() if entry.endswith("/") else path.write_text("the owner's")
                    given = seen(folder)
                    args, program = broker.sandbox(
                        self.scratch, ["/usr/bin/python3", "-c", probe, name, *steering], home=home, logs=logs, tool=tool,
                    )
                    made = seen(folder)
                    self.assertEqual({key: made[key] for key in given}, given)
                    self.assertEqual(set(made), {name, *(entry.rstrip("/") for entry in steering)})
                    if not there:
                        self.assertEqual({content for key, (_, content) in made.items() if key != name}, {False, "", "{}"})
                    result = subprocess.run([*args, "--", *program], capture_output=True, text=True, timeout=10)
                    self.assertEqual((result.returncode, result.stderr), (0, ""))
                    self.assertEqual({**seen(folder), name: None}, {**made, name: None})
                    self.assertEqual((folder / name).read_text(), "renewed")
            # Nothing can be mounted over a link, so a run could replace it.
            entry = steering[-1].rstrip("/")
            (folder / entry).unlink()
            (folder / entry).symlink_to(self.root / "elsewhere")
            with self.subTest(tool=tool, linked=entry), patch.object(broker.sys, "stderr"):
                self.assertFalse(broker.check_sandbox((tool,)))
                self.assertFalse((self.root / "elsewhere").exists())

    def test_a_file_that_goes_while_a_run_starts_does_not_come_back_empty(self):
        def late(tool, original=broker.sign_in):
            args = original(tool)
            (self.home / ".claude/CLAUDE.md").unlink(missing_ok=True)
            return [*args, "--ro-bind", "/dev/null", "/login/state.sqlite-wal"]
        folder = self.home / ".claude"
        for name, mode in (("kept", 0o444), ("empty", 0o600)):
            (folder / name).write_text(name if name == "kept" else "")
            (folder / name).chmod(mode)
        broker.fill("claude")
        before = sorted(os.listdir(folder))
        with patch.object(broker, "sign_in", late):
            session = self.session("00000001", "timeout")
            self.wait_ready()
            # Gone again while the run still works, as a chat could need the name.
            self.assertEqual(sorted(os.listdir(folder)), before)
            session.client.shutdown(socket.SHUT_WR)
            self.assertEqual(self.event(session), {"type":"failed"})
            self.assertEqual(sorted(os.listdir(folder)), before)
            # What steers a chat stays, so that its cover does, and a chat can write it again.
            self.assertEqual((folder / "CLAUDE.md").stat().st_mode & 0o777, 0o600)
            self.assertTrue(broker.check_sandbox(("claude",)))
            self.assertEqual(sorted(os.listdir(folder)), before)

    def test_a_tool_that_is_not_signed_in_does_not_start(self):
        (self.home / ".claude/.credentials.json").unlink()
        session = self.session("00000001", "events")
        self.assertEqual(self.event(session), {"type":"failed", "reason":"login_unavailable"})
        self.assertEqual(list(self.logs.iterdir()), [])

    def test_a_check_has_the_network_only_when_holt_says_so_and_never_the_login(self):
        look = "readlink /proc/self/ns/net; ls -A /login ~ /opt/holt /etc/ssl 2>/dev/null; true"
        host = os.readlink("/proc/self/ns/net")
        for id8, network in (("00000001", True), ("00000002", False)):
            session = self.session(id8, "events")
            self.assertEqual(self.event(session)["type"], "finished")
            self.send(session.client, {"check":["sh", "-c", look], "seconds":5, "hidden":False, "network":network})
            space, *seen = self.assert_event(session, type="check", code=0)["output"].splitlines()
            self.assertEqual(space == host, network)
            self.assertEqual([line for line in seen if line and not line.endswith(":")], ["certs"] if network else [])
        good = {"check":["true"], "seconds":5, "hidden":False, "network":True}
        self.assertIs(broker.check_request(good)[3], True)
        for bad in ({**good, "network": value} for value in (1, 0, None, "true", [])):
            with self.assertRaises(ValueError):
                broker.check_request(bad)
        with self.assertRaises(ValueError):
            broker.check_request({key: value for key, value in good.items() if key != "network"})

    def test_the_time_of_a_run_is_that_of_its_agent(self):
        begun = time.monotonic()
        ended = []
        def slow(*args, original=broker.read_changes):
            ended.append(time.monotonic())
            time.sleep(0.5)
            return original(*args)
        with patch.object(broker, "read_changes", slow):
            event = self.assert_event(self.session("00000001", "events"), type="finished")
        self.assertGreater(event["duration_ms"], 0)
        self.assertLessEqual(event["duration_ms"], (ended[0] - begun) * 1000 + 1)

    def test_a_check_without_hidden_tests_and_a_run_without_a_check(self):
        session = self.session("00000001", "events")
        self.assertEqual(self.event(session)["type"], "finished")
        self.send(session.client, {"check":["cat", "file"], "seconds":5, "hidden":False, "network":False})
        self.assert_event(session, type="check", code=0, output="Starter\n")
        session = self.session("00000002", "events")
        self.assertEqual(self.event(session)["type"], "finished")
        session.client.shutdown(socket.SHUT_WR)
        session.thread.join(5)
        self.assertFalse(session.thread.is_alive())
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_parallel_runs_cannot_see_the_other_files(self):
        one = self.session("00000001", "first")
        workspace = self.wait_ready()
        log = self.logs / "holt-00000001/projects/-workspace/a-private"
        two = self.session("00000002", f"second {workspace / 'a-private'} {log} {self.home}")
        self.assertEqual(self.event(two)["type"], "finished")
        self.assertEqual(self.grade(two)["code"], 0)
        self.assertTrue((workspace / "a-private").exists())
        one.client.shutdown(socket.SHUT_WR)
        self.assertEqual(self.event(one), {"type":"failed"})
        self.assertIsNone(self.event(one))
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_a_tool_that_does_not_stop_is_killed_and_its_work_graded(self):
        session = self.session("00000001", "timeout", limit=0.8)
        event = self.assert_event(session, type="timed_out", stops=1)
        self.assertIn("ready", event["diff"])
        self.assertEqual(self.grade(session)["code"], 0)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_a_tool_may_write_down_its_usage_at_the_time_limit(self):
        with patch.object(broker, "start_request", lambda msg: {**msg, "seconds": 1}):
            session = self.session("00000001", "deadline")
            event = self.assert_event(session, type="timed_out", stops=1, answer="Half way.")
        self.assertIn("b/half", event["diff"])
        usage = self.logs / "holt-00000001/projects/-workspace/usage"
        self.assertEqual(usage.read_text(), "written while stopping")

    def test_gemini_keeps_its_hooks_and_says_what_it_used_at_the_time_limit(self):
        (self.cli / "bin/agy").write_text(FAKE_AGY)
        (self.cli / "bin/agy").chmod(0o700)
        login = self.home / ".gemini/antigravity-cli"
        login.mkdir(parents=True)
        (login / "antigravity-oauth-token-unified").write_text(json.dumps({"token": {"access_token": TOKEN}}))
        (login / "antigravity-oauth-token-unified-session").touch()
        (login / "history").write_text("private")
        shutil.copyfile(ROOT / "deploy/files/gemini-hooks.json", self.codex / "hooks.json")
        recipe = lambda msg: {**msg, "tool": "gemini", "model": "gemini-4-neon", "effort": None,
                              "helpers": [], "seconds": 1}
        with patch.object(broker, "GEMINI_POLICY", self.codex), patch.object(broker, "start_request", recipe):
            session = self.session("00000001", "gemini")
            self.assert_event(session, type="timed_out", stops=1, error=None)
        [line] = (self.logs / "holt-00000001/holt-usage/holt-00000001.jsonl").read_text().splitlines()
        self.assertEqual({key: json.loads(line)[key] for key in ("input_tokens", "output_tokens")},
                         {"input_tokens": 1200, "output_tokens": 450})

    def test_error_missing_cli_and_failed_sandbox_clean_up(self):
        session = self.session("00000001", "error")
        event = self.assert_event(session, type="failed", reason="agent_failed")
        self.assertIn("Private CLI error", event["error"])
        self.assertIn("agent-net", event["diff"])
        self.assertEqual(event["steps"][-1]["kind"], "error")
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assert_event(self.session("00000002", "limit"), type="failed", reason="usage_limit")
        self.fake.unlink()
        event = self.assert_event(self.session("00000003", "error"), type="failed", reason="agent_failed")
        self.assertTrue(event["error"])
        self.assertEqual(list(self.scratch.iterdir()), [])
        with patch.object(broker, "BWRAP", "/usr/bin/false"):
            session = self.session("00000004", "error")
            self.assertEqual(self.event(session), {"type":"failed","reason":"sandbox_unavailable"})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_detached_process_fake_node_and_environment_file_cannot_fake_pass(self):
        session = self.session("00000001", "hostile")
        self.assertEqual(self.event(session)["type"], "finished")
        result = self.grade(session, "hostile")
        self.assertEqual((result["code"], result["output_cut"]), (7, True))
        self.assertEqual(len(result["output"]), broker.MAX_CHECK_OUTPUT)
        self.assertTrue(result["output"].endswith("the end\n"))
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_hostile_hidden_test_destination_is_refused(self):
        session = self.session("00000001", "symlink")
        self.assertEqual(self.event(session)["type"], "finished")
        self.assertEqual(self.grade(session), {"type":"failed","reason":"hidden_tests"})
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_the_check_starts_every_sandbox_and_fails_when_one_cannot_start(self):
        requirements = self.root / "requirements"
        requirements.mkdir()
        (requirements / "requirements.toml").write_text('modes = ["external-sandbox"]')
        shutil.copyfile(ROOT / "deploy/files/gemini-hooks.json", self.codex / "hooks.json")
        with patch.multiple(broker, CODEX_REQUIREMENTS=requirements, GEMINI_POLICY=self.codex):
            self.assertTrue(broker.check_sandbox())
            # What a chat has in the same place is not enough.
            for tool, file in (("codex", requirements / "requirements.toml"), ("gemini", self.codex / "hooks.json")):
                kept = file.read_text()
                file.write_text("{}")
                with self.subTest(tool=tool), patch.object(broker.sys, "stderr"):
                    self.assertFalse(broker.check_sandbox((tool,)))
                    self.assertTrue(broker.check_sandbox(("claude", "grading")))
                file.write_text(kept)
            (self.codex / "run-guard").chmod(0o600)
            with patch.object(broker.sys, "stderr"):
                self.assertFalse(broker.check_sandbox(("claude",)))
            (self.codex / "run-guard").chmod(0o700)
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

    def test_a_run_removes_the_logs_of_runs_a_week_ago(self):
        old, new, other = (self.logs / name for name in ("holt-0000000a", "holt-0000000b", "kept"))
        for path in (old, new, other):
            (path / "projects").mkdir(parents=True)
        for path in (old, other):
            os.utime(path, (0, 0))
        server, client = socket.socketpair()
        client.close()
        with patch.object(broker.sys, "stderr"):
            broker.handle(server, "holt-0000000c")
        self.assertFalse(old.exists())
        self.assertTrue(new.is_dir() and other.is_dir())


if __name__ == "__main__":
    unittest.main()
