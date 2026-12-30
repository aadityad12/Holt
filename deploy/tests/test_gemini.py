"""Tests for Gemini (Antigravity) guard hook and usage extractor."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent.parent
GEMINI_GUARD = DEPLOY / "files" / "holt-gemini-guard"
sys.path.insert(0, str(DEPLOY / "agentctl"))
import usage_extract  # noqa: E402

FAKE_GUARD = """
import json, sys, time
event = json.load(sys.stdin)
text = json.dumps(event["tool_input"])
if "crash" in text:
    raise RuntimeError("boom")
if "git push" in text or "/secret" in text:
    print("pushes are done by the owner", file=sys.stderr)
    sys.exit(2)
"""


class GeminiGuardTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        fake = root / "guard.py"
        fake.write_text(FAKE_GUARD)
        self.wrapper = root / "run-guard"
        self.wrapper.write_text(
            GEMINI_GUARD.read_text().replace(
                'GUARD = "/usr/local/lib/holt/guard/guard.py"',
                f'GUARD = {str(fake)!r}',
            )
        )
        self.wrapper.chmod(0o755)

    def run_guard(self, payload: bytes | str, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
        data = payload.encode() if isinstance(payload, str) else payload
        env = dict(os.environ)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, "-I", str(self.wrapper)],
            input=data,
            capture_output=True,
            timeout=10,
            check=False,
            env=env,
        )

    def test_runner_shape_allows_safe_and_blocks_push(self) -> None:
        ok = self.run_guard(
            json.dumps({
                "hook_event_name": "PreToolUse",
                "tool_name": "Bash",
                "tool_input": {"command": "git status"},
                "cwd": "/tmp",
            })
        )
        self.assertEqual(ok.returncode, 0)

        blocked = self.run_guard(
            json.dumps({
                "hook_event_name": "PreToolUse",
                "tool_name": "Bash",
                "tool_input": {"command": "git push origin main"},
                "cwd": "/tmp",
            })
        )
        self.assertEqual(blocked.returncode, 2)
        self.assertIn(b"pushes are done by the owner", blocked.stderr)

    def test_agy_hook_shape_emits_strict_protojson_decisions(self) -> None:
        ok = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "run_command", "args": {"CommandLine": "ls -la"}},
                "workspacePaths": ["/tmp"],
            })
        )
        self.assertEqual(ok.returncode, 0)
        self.assertEqual(json.loads(ok.stdout), {"decision": "allow"})

        # With HOLT_GEMINI_FORCE_ASK=1, all tools (including read/search tools) return
        # force_ask so agy sends session/request_permission to chat-gemini.mjs, which
        # enforces secret-path checks before auto-allowing safe reads.
        forced = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "write_file", "args": {"Path": "/tmp/a.txt"}},
                "workspacePaths": ["/tmp"],
            }),
            extra_env={"HOLT_GEMINI_FORCE_ASK": "1"},
        )
        self.assertEqual(forced.returncode, 0)
        self.assertEqual(json.loads(forced.stdout)["decision"], "force_ask")

        read_forced = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "read_file", "args": {"Path": "/tmp/a.txt"}},
                "workspacePaths": ["/tmp"],
            }),
            extra_env={"HOLT_GEMINI_FORCE_ASK": "1"},
        )
        self.assertEqual(read_forced.returncode, 0)
        self.assertEqual(json.loads(read_forced.stdout)["decision"], "force_ask")

        # DirectoryPath and SearchPath are extracted and checked by guard.py.
        blocked_dir = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "list_dir", "args": {"DirectoryPath": "/secret"}},
                "workspacePaths": ["/tmp"],
            }),
            extra_env={"HOLT_GEMINI_FORCE_ASK": "1"},
        )
        self.assertEqual(blocked_dir.returncode, 0)
        self.assertEqual(json.loads(blocked_dir.stdout)["decision"], "deny")

        blocked_search = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "grep_search", "args": {"SearchPath": "/secret"}},
                "workspacePaths": ["/tmp"],
            }),
            extra_env={"HOLT_GEMINI_FORCE_ASK": "1"},
        )
        self.assertEqual(blocked_search.returncode, 0)
        self.assertEqual(json.loads(blocked_search.stdout)["decision"], "deny")

        # Antigravity user PreToolUse hooks must exit 0 with decision=deny (non-zero fails open).
        blocked = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "run_command", "args": {"CommandLine": "git push"}},
                "workspacePaths": ["/tmp"],
            }),
            extra_env={"HOLT_GEMINI_FORCE_ASK": "1"},
        )
        self.assertEqual(blocked.returncode, 0)
        body = json.loads(blocked.stdout)
        self.assertEqual(body["decision"], "deny")
        self.assertIn("pushes are done by the owner", body["reason"])
        self.assertEqual(set(body.keys()), {"decision", "reason"})

    def test_fails_closed_on_malformed_or_crash(self) -> None:
        bad = self.run_guard(b"{not json")
        self.assertEqual(bad.returncode, 2)

        crashed = self.run_guard(
            json.dumps({
                "hookEventName": "PreToolUse",
                "toolCall": {"name": "write_to_file", "args": {"TargetFile": "/tmp/crash.txt"}},
                "workspacePaths": ["/tmp"],
            })
        )
        self.assertEqual(crashed.returncode, 0)
        self.assertEqual(json.loads(crashed.stdout)["decision"], "deny")


class GeminiUsageExtractTest(unittest.TestCase):
    def test_reads_gemini_session_jsonl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tmux_dir = root / "tmux"
            state_dir = root / "state"
            gemini_dir = root / "gemini"
            for d in (tmux_dir, state_dir, gemini_dir):
                d.mkdir(mode=0o700)
            meta = tmux_dir / f"{usage_extract.META_FILE_PREFIX}1234abcd.json"
            meta.write_text(
                json.dumps({"dir": str(root), "provider": "gemini", "started_at": 1700000000.0})
            )
            os.chmod(meta, 0o600)
            (gemini_dir / "holt-1234abcd.jsonl").write_text(
                json.dumps({
                    "ts": 1700000010000,
                    "provider": "gemini",
                    "model": "gemini-4-neon",
                    "native_session_id": "agy-sess-1",
                    "dedupe_id": "agy-sess-1:turn:1",
                    "service_tier": "standard",
                    "input_tokens": 2000,
                    "cache_read_tokens": 500,
                    "output_tokens": 800,
                    "reasoning_tokens": 200,
                    "web_search_requests": 0,
                }) + "\n"
            )
            os.chmod(state_dir, 0o700)
            out = usage_extract.read_session_usage(
                "1234abcd",
                "",
                tmux_dir=str(tmux_dir),
                usage_state_dir=str(state_dir),
                claude_dir=str(root / "no-claude"),
                hook_dir=str(root / "no-hook"),
                codex_dir=str(root / "no-codex"),
                gemini_dir=str(gemini_dir),
                now=1700000020.0,
            )
            self.assertEqual(len(out["records"]), 1)
            self.assertEqual(out["records"][0]["provider"], "gemini")
            self.assertEqual(out["records"][0]["model"], "gemini-4-neon")
            self.assertEqual(out["records"][0]["input_tokens"], 2000)
            self.assertEqual(out["records"][0]["reasoning_tokens"], 200)


if __name__ == "__main__":
    unittest.main()
