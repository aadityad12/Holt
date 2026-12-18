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
FAKE_PROVIDER = """#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys
import time

cwd = Path.cwd()
files = [cwd / 'posting.md', cwd / 'context/glass orchard.md']
assert sys.argv[1:3] == ['--print', '--output-format']
assert '--no-session-persistence' in sys.argv
assert sys.argv[sys.argv.index('--tools') + 1] == ''
assert '--strict-mcp-config' in sys.argv
assert sys.argv[sys.argv.index('--debug-file') + 1] == '/dev/null'
assert os.environ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] == '1'
assert all(path.stat().st_mode & 0o777 == 0o600 for path in files)
assert (cwd / 'context').stat().st_mode & 0o777 == 0o700
prompt = sys.stdin.read()
assert all(path.read_text() in prompt for path in files)
assert all(path.read_text() not in str(sys.argv) for path in files)
(cwd / 'provider-ready').touch()
while not (cwd / 'release-provider').exists():
    time.sleep(0.02)
print('Fixture diagnostics must stay private', file=sys.stderr)
print(json.dumps({
    'type': 'result',
    'is_error': False,
    'result': 'Fictional document output',
    'session_id': '12345678-1234-4000-8000-123456789abc',
    'usage': {
        'service_tier': 'standard', 'input_tokens': 3000, 'debug_text': prompt,
        'cache_creation': {
            'ephemeral_5m_input_tokens': 200, 'ephemeral_1h_input_tokens': 100,
            'debug_text': prompt,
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


@unittest.skipUnless(shutil.which("node"), "Node is required for the document runner")
class DocumentWorkspaceTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.workspaces = root / "workspaces"
        self.workspaces.mkdir(mode=0o700)
        runner = root / "agent-document-runner"
        shutil.copyfile(ROOT / "agent-runner/private-document.mjs", runner)
        runner.chmod(0o755)
        self.provider = root / "claude"
        self.provider.write_text(FAKE_PROVIDER)
        self.provider.chmod(0o700)
        self.enterContext(patch.multiple(
            broker,
            NODE=shutil.which("node"),
            DOCUMENT_RUNNER=str(runner),
            WORKSPACES=str(self.workspaces),
            TRUSTED_UID=os.getuid(),
        ))

    def launch(self):
        server, client = socket.socketpair()
        self.addCleanup(client.close)
        client.settimeout(8)
        self.thread = threading.Thread(target=broker.handle, args=(server,), daemon=True)
        self.thread.start()
        self.client = client
        self.lines = client.makefile("rb")
        self.addCleanup(self.lines.close)
        self.send({"dir": None, "session_id": "holt-0a1b2c3d"})
        self.send({"mode": "document", "command": str(self.provider), "args": [], "env": {}})
        self.assertEqual(json.loads(self.lines.readline()), {"type": "status", "state": "idle"})
        return next(self.workspaces.iterdir())

    def send(self, message):
        self.client.sendall((json.dumps(message) + "\n").encode())

    def stage(self):
        workspace = self.launch()
        self.send({
            "type": "document_request",
            "instruction": "Draft using these fictional records.",
            "files": [
                {"name": "posting.md", "text": POSTING},
                {"name": "context/" + DOCUMENT, "text": CONTEXT},
            ],
        })
        deadline = time.monotonic() + 5
        while not (workspace / "provider-ready").exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue((workspace / "provider-ready").exists())
        self.assertEqual((workspace / "posting.md").read_text(), POSTING)
        self.assertEqual((workspace / "context" / DOCUMENT).read_text(), CONTEXT)
        self.assertEqual(workspace.stat().st_mode & 0o777, 0o700)
        return workspace

    def test_context_is_present_during_the_turn_and_removed_before_cleanup_acknowledgement(self):
        workspace = self.stage()
        (workspace / "release-provider").touch()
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
        result = json.loads(self.lines.readline())
        self.assertEqual(result, {"type": "document_result", "text": "Fictional document output"})
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.assertFalse(workspace.exists())
        self.assertEqual(self.lines.read(), b"")
        self.thread.join(timeout=3)
        self.assertFalse(self.thread.is_alive())

    def test_disconnect_ends_the_process_group_and_removes_staged_context(self):
        workspace = self.stage()
        self.client.shutdown(socket.SHUT_WR)
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.assertFalse(workspace.exists())
        self.thread.join(timeout=3)
        self.assertFalse(self.thread.is_alive())

    def test_file_paths_cannot_escape_the_workspace(self):
        workspace = self.launch()
        self.send({
            "type": "document_request",
            "instruction": "Fictional records.",
            "files": [{"name": "../escape.md", "text": CONTEXT}],
        })
        self.assertEqual(json.loads(self.lines.readline())["type"], "error")
        self.assertEqual(json.loads(self.lines.readline()), {"type": "document_cleaned"})
        self.assertFalse(workspace.exists())
        self.assertEqual(list(self.workspaces.iterdir()), [])
        self.thread.join(timeout=3)
