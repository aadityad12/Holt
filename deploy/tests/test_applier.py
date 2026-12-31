"""Exercise a private document session through the installed runner and broker."""

import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
LOADER = importlib.machinery.SourceFileLoader(
    "document_test_broker", str(ROOT / "deploy/files/agent-chat-broker")
)
SPEC = importlib.util.spec_from_loader(LOADER.name, LOADER)
broker = importlib.util.module_from_spec(SPEC)
LOADER.exec_module(broker)

POSTING = "Maintain a floating orchard."
CONTEXT = "Built a wind-powered cloud seed sorter."
DOCUMENT = "glass orchard.md"
SCHEMA = {"type": "object", "required": ["resume"], "properties": {"resume": {"type": "string"}}}
# The fake CLI checks where the documents are, signals through a folder outside the
# broker's /tmp, and fails the run (exit 3) when a check does not hold.
FAKE_PROVIDER = """#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys
import time

CONTROL = Path(CONTROL_DIR)
POSTING = 'POSTING_TEXT'
CONTEXT = 'CONTEXT_TEXT'

def check(condition, what):
    if not condition:
        (CONTROL / 'failure').write_text(what)
        sys.exit(3)

def proc_text(pid, name):
    return Path(f'/proc/{pid}/{name}').read_bytes().decode('utf-8', 'replace')

check(sys.argv[1:3] == ['--print', '--output-format'], 'print mode')
check('--no-session-persistence' in sys.argv, 'no session persistence')
check(sys.argv[sys.argv.index('--tools') + 1] == '', 'no tools')
check('--strict-mcp-config' in sys.argv, 'strict mcp')
check(sys.argv[sys.argv.index('--debug-file') + 1] == '/dev/null', 'debug file')
check(os.environ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] == '1', 'no traffic')
check(os.environ['CLAUDE_CODE_SKIP_PROMPT_HISTORY'] == '1', 'no prompt history')
check(os.listdir('.') == [], 'the working folder is empty')
prompt = sys.stdin.read()
check(POSTING in prompt and CONTEXT in prompt, 'the documents arrive on standard input')
(CONTROL / 'files.json').write_text(prompt.split('Input files (JSON):\\n', 1)[1])
for pid in ('self', str(os.getppid())):
    for name in ('cmdline', 'environ'):
        text = proc_text(pid, name)
        check(POSTING not in text and CONTEXT not in text, f'{name} of {pid} holds no document')
structured = None
if '--json-schema' in sys.argv:
    schema = json.loads(sys.argv[sys.argv.index('--json-schema') + 1])
    check(schema['type'] == 'object', 'schema')
    structured = {'resume': 'Fictional structured output'}
(CONTROL / 'args.json').write_text(json.dumps(sys.argv[-4:]))
(CONTROL / 'provider-ready').touch()
while not (CONTROL / 'release-provider').exists():
    time.sleep(0.02)
check(os.listdir('.') == [], 'the working folder is still empty')
print('Fixture diagnostics must stay private', file=sys.stderr)
print(json.dumps({
    'type': 'result',
    'is_error': False,
    'result': 'Fictional document output',
    **({} if structured is None else {'structured_output': structured}),
    'session_id': '12345678-1234-4000-8000-123456789abc',
    'usage': {
        'service_tier': 'standard', 'input_tokens': 3000, 'debug_text': prompt[:4000],
        'cache_creation': {
            'ephemeral_5m_input_tokens': 200, 'ephemeral_1h_input_tokens': 100,
            'debug_text': prompt[:4000],
        },
    },
    'modelUsage': {'fictional-model': {
        'inputTokens': 3000, 'outputTokens': 600, 'thinkingTokens': 100,
        'cacheReadInputTokens': 500, 'cacheCreationInputTokens': 300,
        'cacheCreationEphemeral5mInputTokens': 200,
        'cacheCreationEphemeral1hInputTokens': 100,
        'webSearchRequests': 0,
        'costUSD': 999,
        'document': 'glass orchard.md',
    }},
}))
"""


class ReadOnlyWorkspace(tempfile.TemporaryDirectory):
    """The broker's folder, made unwritable with its parent while the run lasts: a document
    written anywhere under the broker's /tmp would fail the run instead of passing unseen."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        os.chmod(self.name, 0o500)
        os.chmod(os.path.dirname(self.name), 0o500)

    def cleanup(self):
        os.chmod(os.path.dirname(self.name), 0o700)
        os.chmod(self.name, 0o700)
        super().cleanup()


@unittest.skipUnless(shutil.which("node"), "Node is required for the document runner")
class DocumentWorkspaceTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.workspaces = root / "workspaces"
        self.workspaces.mkdir(mode=0o700)
        self.control = root / "control"
        self.control.mkdir(mode=0o700)
        runner = root / "agent-document-runner"
        shutil.copyfile(ROOT / "agent-runner/private-document.mjs", runner)
        runner.chmod(0o755)
        self.provider = root / "claude"
        self.provider.write_text(
            FAKE_PROVIDER.replace("CONTROL_DIR", repr(str(self.control)))
            .replace("POSTING_TEXT", POSTING)
            .replace("CONTEXT_TEXT", CONTEXT)
        )
        self.provider.chmod(0o700)
        self.enterContext(patch.multiple(
            broker,
            NODE=shutil.which("node"),
            DOCUMENT_RUNNER=str(runner),
            WORKSPACES=str(self.workspaces),
            TRUSTED_UID=os.getuid(),
            tempfile=types.SimpleNamespace(TemporaryDirectory=ReadOnlyWorkspace),
        ))
        # Everything seen under the broker's /tmp while the session lives.
        self.seen = set()
        self.scanning = threading.Event()
        self.launch_args = []

    def scan(self):
        while not self.scanning.is_set():
            for folder, _, names in os.walk(self.workspaces):
                self.seen.update(os.path.join(folder, name) for name in names)
            time.sleep(0.002)

    def launch(self):
        scanner = threading.Thread(target=self.scan, daemon=True)
        scanner.start()
        self.addCleanup(scanner.join, 3)
        self.addCleanup(self.scanning.set)
        server, client = socket.socketpair()
        self.addCleanup(client.close)
        client.settimeout(8)
        self.thread = threading.Thread(target=broker.handle, args=(server,), daemon=True)
        self.thread.start()
        self.client = client
        self.lines = client.makefile("rb")
        self.addCleanup(self.lines.close)
        self.send({"dir": None, "session_id": "holt-0a1b2c3d"})
        self.send({"mode": "document", "command": str(self.provider), "args": self.launch_args, "env": {}})
        self.assertEqual(json.loads(self.lines.readline()), {"type": "status", "state": "idle"})
        return next(self.workspaces.iterdir())

    def send(self, message):
        self.client.sendall((json.dumps(message) + "\n").encode())

    def start_turn(self, **extra):
        workspace = self.launch()
        self.send({
            "type": "document_request",
            "instruction": "Draft using these fictional records.",
            "files": [
                {"name": "posting.md", "text": POSTING},
                {"name": "context/" + DOCUMENT, "text": CONTEXT},
            ],
            **extra,
        })
        deadline = time.monotonic() + 5
        while not (self.control / "provider-ready").exists() and time.monotonic() < deadline:
            if (self.control / "failure").exists():
                self.fail((self.control / "failure").read_text())
            time.sleep(0.01)
        self.assertTrue((self.control / "provider-ready").exists())
        self.assertEqual(workspace.stat().st_mode & 0o777, 0o500)
        self.assertEqual(list(workspace.iterdir()), [])
        return workspace

    def assert_nothing_written(self):
        self.scanning.set()
        self.assertFalse((self.control / "failure").exists())
        self.assertEqual(self.seen, set())
        self.assertEqual(list(self.workspaces.iterdir()), [])

    def test_documents_reach_the_cli_on_stdin_and_never_touch_the_broker_tmp(self):
        workspace = self.start_turn(output_schema=SCHEMA)
        (self.control / "release-provider").touch()
        usage = json.loads(self.lines.readline())
        self.assertEqual(usage, {
            "type": "document_usage",
            "session_id": "12345678-1234-4000-8000-123456789abc",
            "usage": {
                "service_tier": "standard",
                "cache_creation": {
                    "ephemeral_5m_input_tokens": 200, "ephemeral_1h_input_tokens": 100,
                },
            },
            "modelUsage": {"fictional-model": {
                "inputTokens": 3000, "outputTokens": 600, "thinkingTokens": 100,
                "cacheReadInputTokens": 500, "cacheCreationInputTokens": 300,
                "cacheCreationEphemeral5mInputTokens": 200,
                "cacheCreationEphemeral1hInputTokens": 100,
                "webSearchRequests": 0,
            }},
        })
        # With --json-schema the runner returns the structured output.
        result = json.loads(self.lines.readline())
        self.assertEqual(result, {
            "type": "document_result", "text": '{"resume":"Fictional structured output"}',
        })
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.assertFalse(workspace.exists())
        self.assertEqual(self.lines.read(), b"")
        self.thread.join(timeout=3)
        self.assertFalse(self.thread.is_alive())
        self.assert_nothing_written()

    def test_without_a_schema_the_text_result_is_returned(self):
        self.start_turn()
        (self.control / "release-provider").touch()
        json.loads(self.lines.readline())
        self.assertEqual(
            json.loads(self.lines.readline()),
            {"type": "document_result", "text": "Fictional document output"},
        )
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.thread.join(timeout=3)
        self.assert_nothing_written()

    def test_a_large_profile_and_a_long_posting_arrive_whole(self):
        files = [
            {"name": "posting.md", "text": POSTING + "\n" + "Fictional duty, \"quoted\".\n" * 2_300},
            {"name": "about/owner.md", "text": CONTEXT + "\n" + "Made-up history é.\n" * 700},
            {"name": "about/projects.md", "text": "Made-up project log line.\n" * 7_800 + "The end."},
            {"name": "instructions/tone.md", "text": "Be brief."},
        ]
        self.assertGreater(sum(len(file["text"]) for file in files), 270_000)
        self.start_turn(files=files, output_schema=SCHEMA)
        self.assertEqual(json.loads((self.control / "files.json").read_text()), files)
        (self.control / "release-provider").touch()
        self.assertEqual(json.loads(self.lines.readline())["type"], "document_usage")
        self.assertEqual(json.loads(self.lines.readline())["type"], "document_result")
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.thread.join(timeout=3)
        self.assert_nothing_written()

    def test_the_run_names_its_model_and_effort(self):
        self.launch_args = ["--model", "opus[1m]", "--effort", "high"]
        self.start_turn()
        self.assertEqual((self.control / "args.json").read_text(), json.dumps(self.launch_args))
        (self.control / "release-provider").touch()
        self.thread.join(timeout=3)

    def test_disconnect_ends_the_process_group_and_removes_the_folder(self):
        workspace = self.start_turn()
        self.client.shutdown(socket.SHUT_WR)
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.assertFalse(workspace.exists())
        self.thread.join(timeout=3)
        self.assertFalse(self.thread.is_alive())
        self.assert_nothing_written()

    def test_bad_names_and_schemas_are_refused(self):
        for request in [
            {"files": [{"name": "../escape.md", "text": CONTEXT}]},
            {"files": [{"name": "posting.md", "text": POSTING}] * 2},
            {"files": [{"name": "posting.md", "text": POSTING}], "output_schema": ["array"]},
        ]:
            with self.subTest(request=request):
                self.scanning = threading.Event()
                workspace = self.launch()
                self.send({"type": "document_request", "instruction": "Fictional records.", **request})
                self.assertEqual(json.loads(self.lines.readline())["type"], "error")
                self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
                self.assertFalse(workspace.exists())
                self.thread.join(timeout=3)
                self.assert_nothing_written()

    def renew(self, script, **config):
        codex = self.control.parent / "codex"
        codex.write_text(script)
        codex.chmod(0o700)
        self.provider = codex
        server, client = socket.socketpair()
        self.addCleanup(client.close)
        client.settimeout(8)
        threading.Thread(target=broker.handle, args=(server,), daemon=True).start()
        lines = client.makefile("rb")
        self.addCleanup(lines.close)
        self.client = client
        self.send({"dir": None, "session_id": "holt-0a1b2c3d"})
        self.send({"mode": "renew", "command": str(codex), "args": [], "env": {}, **config})
        return [json.loads(line)["type"] for line in lines]

    def test_codex_renews_its_sign_in_without_a_model_and_says_nothing_of_it(self):
        fake = f"""#!/usr/bin/python3
import json, sys
assert sys.argv[1:] == ["app-server"]
with open({str(self.control / "asked")!r}, "w") as log:
    for line in sys.stdin:
        message = json.loads(line)
        log.write(message["method"] + json.dumps(message.get("params", {{}}).get("refreshToken")) + " ")
        log.flush()
        if "id" in message:
            print(json.dumps({{"method":"account/updated","params":{{}}}}), flush=True)
            print(json.dumps({{"id":message["id"],"result":{{"account":{{"email":"owner@example.com"}}}}}}), flush=True)
"""
        self.assertEqual(self.renew(fake), ["status", "document_cleaned"])
        self.assertEqual(
            (self.control / "asked").read_text().split(), ["initializenull", "initializednull", "account/readtrue"]
        )

    def test_a_renewal_that_fails_or_names_another_program_is_an_error(self):
        refuses = """#!/usr/bin/python3
import json, sys
print(json.dumps({"id":json.loads(sys.stdin.readline())["id"],"error":{"message":"secret"}}), flush=True)
sys.stdin.read()
"""
        self.assertEqual(self.renew(refuses), ["status", "error", "document_cleaned"])
        self.assertEqual(self.renew("#!/bin/sh\nexit 0\n"), ["status", "error", "document_cleaned"])
        self.assertEqual(self.renew(refuses, command="/bin/sh"), ["error", "document_cleaned"])
        self.assertEqual(self.renew(refuses, args=["exec"]), ["error", "document_cleaned"])

    def test_a_cleanup_failure_is_logged_without_a_path_and_is_not_acknowledged(self):
        class Stuck(ReadOnlyWorkspace):
            def cleanup(self):
                super().cleanup()
                raise PermissionError(13, "fictional", self.name)

        with patch.object(broker, "tempfile", types.SimpleNamespace(TemporaryDirectory=Stuck)), \
                patch("sys.stderr") as stderr:
            self.start_turn()
            self.client.shutdown(socket.SHUT_WR)
            self.assertEqual(self.lines.read(), b"")
            self.thread.join(timeout=3)
        logged = "".join(str(call.args[0]) for call in stderr.write.call_args_list)
        self.assertIn("document workspace cleanup failed: errno 13", logged)
        self.assertNotIn(str(self.workspaces), logged)
