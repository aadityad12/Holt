import importlib.machinery
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
EXTRACT_PATH = REPO_ROOT / "deploy" / "agentctl" / "usage_extract.py"
AGENTCTL_PATH = REPO_ROOT / "deploy" / "files" / "agentctl"
PROVISION_PATH = REPO_ROOT / "deploy" / "provision.sh"
VERIFY_PATH = REPO_ROOT / "deploy" / "verify-boundary.sh"

extract_spec = importlib.util.spec_from_file_location("usage_extract", EXTRACT_PATH)
assert extract_spec is not None and extract_spec.loader is not None
usage_extract = importlib.util.module_from_spec(extract_spec)
extract_spec.loader.exec_module(usage_extract)

sys.dont_write_bytecode = True
agentctl_loader = importlib.machinery.SourceFileLoader("agentctl_mod", str(AGENTCTL_PATH))
agentctl_spec = importlib.util.spec_from_loader("agentctl_mod", agentctl_loader)
assert agentctl_spec is not None
agentctl = importlib.util.module_from_spec(agentctl_spec)
agentctl_loader.exec_module(agentctl)


class UsageExtractTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def _write_lines(self, name: str, lines: list[str], trailing_newline: bool = True) -> Path:
        path = Path(self.tmp.name) / name
        body = "\n".join(lines) + ("\n" if trailing_newline and lines else "")
        path.write_text(body, encoding="utf-8")
        return path

    def test_claude_normalization_allowlist_dedupe_and_conventions(self) -> None:
        lines = [
            json.dumps(
                {
                    "type": "user",
                    "timestamp": "2026-12-17T10:00:00.000Z",
                    "message": {"role": "user", "content": "SECRET_PROMPT usage token"},
                }
            ),
            # Streaming duplicate 1 (smaller output_tokens, explicit 5m/1h split)
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T10:00:01.000Z",
                    "sessionId": "sess-1",
                    "message": {
                        "id": "msg_01",
                        "model": "test-claude-1",
                        "content": [{"type": "text", "text": "PRIVATE_ANSWER"}],
                        "usage": {
                            "input_tokens": 10,
                            "cache_creation_input_tokens": 100,
                            "cache_read_input_tokens": 200,
                            "output_tokens": 30,
                            "output_tokens_details": {"thinking_tokens": 10},
                            "cache_creation": {
                                "ephemeral_5m_input_tokens": 40,
                                "ephemeral_1h_input_tokens": 60,
                            },
                            "service_tier": "standard",
                            "server_tool_use": {"web_search_requests": 2},
                        },
                    },
                }
            ),
            # Streaming duplicate 2 (larger output_tokens wins)
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T10:00:02.000Z",
                    "sessionId": "sess-1",
                    "message": {
                        "id": "msg_01",
                        "model": "test-claude-1",
                        "content": [{"type": "text", "text": "PRIVATE_ANSWER_FINAL"}],
                        "usage": {
                            "input_tokens": 10,
                            "cache_creation_input_tokens": 100,
                            "cache_read_input_tokens": 200,
                            "output_tokens": 55,
                            "output_tokens_details": {"thinking_tokens": 10},
                            "cache_creation": {
                                "ephemeral_5m_input_tokens": 40,
                                "ephemeral_1h_input_tokens": 60,
                            },
                            "service_tier": "standard",
                            "server_tool_use": {"web_search_requests": 2},
                        },
                    },
                }
            ),
            # Fallback cache split + reasoning-separate convention + bad model/tier sanitization
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T10:00:03.000Z",
                    "sessionId": "sess-1",
                    "message": {
                        "id": "msg_02",
                        "model": "bad model with spaces!",
                        "usage": {
                            "input_tokens": 5,
                            "cache_creation_input_tokens": 50,
                            "cache_read_input_tokens": 0,
                            "output_tokens": 20,
                            "output_tokens_details": {"thinking_tokens": 45},
                            "service_tier": "custom-unlisted",
                        },
                    },
                }
            ),
            # Synthetic entry ignored
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T10:00:04.000Z",
                    "message": {
                        "id": "syn-1",
                        "model": "<synthetic>",
                        "usage": {"input_tokens": 0, "output_tokens": 0},
                    },
                }
            ),
        ]
        path = self._write_lines("claude.jsonl", lines)
        res = usage_extract.extract_file(str(path))
        self.assertEqual(res["skipped_unparsed"], 0)
        self.assertEqual(res["skipped_unknown_shape"], 0)
        self.assertEqual(len(res["records"]), 2)

        r1, r2 = res["records"]
        self.assertEqual(r1["dedupe_id"], "msg_01")
        self.assertEqual(r1["model"], "test-claude-1")
        self.assertEqual(r1["input_tokens"], 10)
        self.assertEqual(r1["cache_read_tokens"], 200)
        self.assertEqual(r1["cache_write_5m_tokens"], 40)
        self.assertEqual(r1["cache_write_1h_tokens"], 60)
        self.assertEqual(r1["output_tokens"], 45)  # 55 - 10
        self.assertEqual(r1["reasoning_tokens"], 10)
        self.assertEqual(r1["web_search_requests"], 2)
        self.assertFalse(r1["cache_split_assumed"])
        self.assertEqual(r1["service_tier"], "standard")

        self.assertEqual(r2["dedupe_id"], "msg_02")
        self.assertEqual(r2["model"], "unknown")
        self.assertEqual(r2["service_tier"], "unknown")
        self.assertEqual(r2["cache_write_5m_tokens"], 50)
        self.assertEqual(r2["cache_write_1h_tokens"], 0)
        self.assertTrue(r2["cache_split_assumed"])
        self.assertEqual(r2["output_tokens"], 20)
        self.assertEqual(r2["reasoning_tokens"], 45)

        serialized = json.dumps(res)
        self.assertNotIn("SECRET_PROMPT", serialized)
        self.assertNotIn("PRIVATE_ANSWER", serialized)

    def test_codex_deltas_repeated_events_and_both_reasoning_conventions(self) -> None:
        # Case 1: Reasoning included in output_tokens (matches Codex CLI 0.166.0)
        lines = [
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:00.000Z",
                    "type": "session_meta",
                    "payload": {"id": "rollout-abc", "cwd": "/srv/holt/oss-contrib/o__r"},
                }
            ),
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:01.000Z",
                    "type": "turn_context",
                    "payload": {"model": "example-codex-1"},
                }
            ),
            # Null info ignored cleanly
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:01.500Z",
                    "type": "event_msg",
                    "payload": {"type": "token_count", "info": None, "rate_limits": None},
                }
            ),
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:02.000Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "total_token_usage": {
                                "input_tokens": 1000,
                                "cached_input_tokens": 400,
                                "cache_write_input_tokens": 50,
                                "output_tokens": 200,
                                "reasoning_output_tokens": 80,
                                "total_tokens": 1200,
                            }
                        },
                        "rate_limits": {},
                    },
                }
            ),
            # Repeated event with rate_limits: null and same total_tokens -> ignored
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:02.100Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "total_token_usage": {
                                "input_tokens": 1000,
                                "cached_input_tokens": 400,
                                "cache_write_input_tokens": 50,
                                "output_tokens": 200,
                                "reasoning_output_tokens": 80,
                                "total_tokens": 1200,
                            }
                        },
                        "rate_limits": None,
                    },
                }
            ),
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:03.000Z",
                    "type": "turn_context",
                    "payload": {"model": "example-codex-2"},
                }
            ),
            json.dumps(
                {
                    "timestamp": "2026-12-17T11:00:04.000Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "total_token_usage": {
                                "input_tokens": 2500,
                                "cached_input_tokens": 1200,
                                "cache_write_input_tokens": 50,
                                "output_tokens": 500,
                                "reasoning_output_tokens": 180,
                                "total_tokens": 3000,
                            }
                        },
                        "rate_limits": None,
                    },
                }
            ),
        ]
        path = self._write_lines("codex.jsonl", lines)
        res = usage_extract.extract_file(str(path))
        self.assertEqual(res["skipped_unparsed"], 0)
        self.assertEqual(res["skipped_unknown_shape"], 0)
        self.assertEqual(len(res["records"]), 2)
        r1, r2 = res["records"]
        self.assertEqual(r1["model"], "example-codex-1")
        self.assertEqual(r1["dedupe_id"], "rollout-abc:1200")
        self.assertEqual(r1["input_tokens"], 600)
        self.assertEqual(r1["cache_read_tokens"], 400)
        self.assertEqual(r1["cache_write_5m_tokens"], 50)
        self.assertEqual(r1["output_tokens"], 120)
        self.assertEqual(r1["reasoning_tokens"], 80)

        self.assertEqual(r2["model"], "example-codex-2")
        self.assertEqual(r2["dedupe_id"], "rollout-abc:3000")
        self.assertEqual(r2["input_tokens"], 700)  # (2500-1200) - 600
        self.assertEqual(r2["cache_read_tokens"], 800)  # 1200 - 400
        self.assertEqual(r2["cache_write_5m_tokens"], 0)
        self.assertEqual(r2["output_tokens"], 200)  # (500-180) - 120
        self.assertEqual(r2["reasoning_tokens"], 100)  # 180 - 80

        # Sum of deltas matches final normalized totals:
        self.assertEqual(sum(r["input_tokens"] for r in res["records"]), 2500 - 1200)
        self.assertEqual(sum(r["cache_read_tokens"] for r in res["records"]), 1200)
        self.assertEqual(sum(r["output_tokens"] for r in res["records"]), 500 - 180)
        self.assertEqual(sum(r["reasoning_tokens"] for r in res["records"]), 180)

        # Case 2: Reasoning-separate convention (total_tokens == input + output + reasoning)
        sep_path = self._write_lines(
            "codex-sep.jsonl",
            [
                json.dumps(
                    {
                        "timestamp": "2026-12-17T11:05:00.000Z",
                        "type": "session_meta",
                        "payload": {"id": "rollout-sep", "cwd": "/tmp"},
                    }
                ),
                json.dumps(
                    {
                        "timestamp": "2026-12-17T11:05:01.000Z",
                        "type": "event_msg",
                        "payload": {
                            "type": "token_count",
                            "info": {
                                "total_token_usage": {
                                    "input_tokens": 500,
                                    "cached_input_tokens": 100,
                                    "output_tokens": 200,
                                    "reasoning_output_tokens": 150,
                                    "total_tokens": 850,
                                }
                            },
                        },
                    }
                ),
            ],
        )
        sep_res = usage_extract.extract_file(str(sep_path))
        self.assertEqual(len(sep_res["records"]), 1)
        self.assertEqual(sep_res["records"][0]["output_tokens"], 200)
        self.assertEqual(sep_res["records"][0]["reasoning_tokens"], 150)

    def test_malformed_types_booleans_oversized_and_partial_lines(self) -> None:
        bad_lines = [
            '{bad json with "usage" inside',
            json.dumps({"usage": {"input_tokens": 10}}),  # unknown top-level usage shape
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:00Z",
                    "message": {
                        "id": "m_bool",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": True, "output_tokens": 5},
                    },
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:00Z",
                    "message": {
                        "id": "m_neg",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": -1, "output_tokens": 5},
                    },
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:00Z",
                    "message": {
                        "id": "m_big",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10**9, "output_tokens": 5},
                    },
                }
            ),
        ]
        partial = json.dumps(
            {
                "type": "assistant",
                "timestamp": "2026-12-17T12:00:05Z",
                "message": {
                    "id": "m_ok",
                    "model": "test-claude-1",
                    "usage": {"input_tokens": 7, "output_tokens": 3},
                },
            }
        )
        path = Path(self.tmp.name) / "partial.jsonl"
        path.write_text("\n".join(bad_lines) + "\n" + partial, encoding="utf-8")

        r1 = usage_extract.extract_file(str(path), offset=0)
        self.assertEqual(r1["records"], [])
        self.assertEqual(r1["skipped_unparsed"], 1)
        self.assertEqual(r1["skipped_unknown_shape"], 4)

        # Finish writing the trailing newline, resume from offset
        with path.open("a", encoding="utf-8") as fh:
            fh.write("\n")
        r2 = usage_extract.extract_file(str(path), offset=r1["offset"], state=r1["state"])
        self.assertEqual(len(r2["records"]), 1)
        self.assertEqual(r2["records"][0]["dedupe_id"], "m_ok")

        # Truncate file: offset resets to 0
        path.write_text(partial + "\n", encoding="utf-8")
        r3 = usage_extract.extract_file(str(path), offset=r2["offset"] + 100)
        self.assertEqual(len(r3["records"]), 1)


class AgentctlUsageReadTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.tmux_dir = self.base / "tmux"
        self.tmux_dir.mkdir(mode=0o700)
        self.claude_dir = self.base / "claude_projects"
        self.claude_dir.mkdir()
        self.hook_dir = self.base / "hook_sessions"
        self.hook_dir.mkdir()
        self.codex_dir = self.base / "codex_sessions"
        self.codex_dir.mkdir()

        for attr, val in [
            ("TMUX_SOCKET_DIR", str(self.tmux_dir)),
            ("CLAUDE_PROJECTS_DIR", str(self.claude_dir)),
            ("CLAUDE_HOOK_SESSIONS_DIR", str(self.hook_dir)),
            ("CODEX_SESSIONS_DIR", str(self.codex_dir)),
        ]:
            p = mock.patch.object(agentctl, attr, val)
            p.start()
            self.addCleanup(p.stop)

    def _run(self, argv: list[str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = agentctl.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_rejects_bad_session_id_paths_and_oversized_cursor(self) -> None:
        for bad_id in ["holt-0a1b2c3d", "../etc", "/tmp/x", "0a1b2c3", "0a1b2c3g", "0A1B2C3D"]:
            code, _, _ = self._run(["usage-read", bad_id, ""])
            self.assertEqual(code, 2, bad_id)

        code, _, _ = self._run(["usage-read", "0a1b2c3d", "x" * 257])
        self.assertEqual(code, 2)

        code, _, _ = self._run(["usage-read", "0a1b2c3d"])
        self.assertEqual(code, 2)

    def test_reads_incrementally_and_handles_truncation_and_symlinks(self) -> None:
        session_dir = "/srv/holt/oss-contrib/owner__repo"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
        encoded = "-srv-holt-oss-contrib-owner--repo"
        proj = self.claude_dir / encoded
        proj.mkdir()
        log = proj / "11111111-1111-1111-1111-111111111111.jsonl"
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time()))
        line1 = json.dumps(
            {
                "type": "assistant",
                "timestamp": now_iso,
                "sessionId": "11111111-1111-1111-1111-111111111111",
                "message": {
                    "id": "msg_1",
                    "model": "test-claude-1",
                    "usage": {"input_tokens": 11, "output_tokens": 22},
                },
            }
        )
        log.write_text(line1 + "\n", encoding="utf-8")

        code, out, _ = self._run(["usage-read", "0a1b2c3d", ""])
        self.assertEqual(code, 0)
        res1 = json.loads(out)
        self.assertEqual(len(res1["records"]), 1)
        self.assertLessEqual(len(res1["cursor"].encode("utf-8")), 256)

        # Second poll with no new lines returns 0 records
        code, out2, _ = self._run(["usage-read", "0a1b2c3d", res1["cursor"]])
        self.assertEqual(code, 0)
        res2 = json.loads(out2)
        self.assertEqual(res2["records"], [])

        # Symlink file is ignored / never followed
        sym = proj / "22222222-2222-2222-2222-222222222222.jsonl"
        sym.symlink_to("/etc/passwd")
        code, out3, _ = self._run(["usage-read", "0a1b2c3d", res2["cursor"]])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out3)["records"], [])

        # Truncate and rewrite triggers offset 0 re-read
        line2 = json.dumps(
            {
                "type": "assistant",
                "timestamp": now_iso,
                "message": {
                    "id": "msg_2",
                    "model": "test-claude-1",
                    "usage": {"input_tokens": 3, "output_tokens": 4},
                },
            }
        )
        log.write_text(line2 + "\n", encoding="utf-8")
        code, out4, _ = self._run(["usage-read", "0a1b2c3d", res2["cursor"]])
        self.assertEqual(code, 0)
        res4 = json.loads(out4)
        self.assertEqual([r["dedupe_id"] for r in res4["records"]], ["msg_2"])

    def test_provision_and_verify_boundary_wire_usage_extract(self) -> None:
        prov = PROVISION_PATH.read_text()
        self.assertIn(
            'ensure_file "$REPO_ROOT/deploy/agentctl/usage_extract.py" /usr/local/libexec/holt/usage_extract.py root root 0644',
            prov,
        )
        verify = VERIFY_PATH.read_text()
        self.assertIn("/home/agent/.claude/projects/*/*.jsonl", verify)
        self.assertIn("/home/agent/.codex/sessions/*/*/*/*.jsonl", verify)
        self.assertIn("usage_extract.py", verify)
