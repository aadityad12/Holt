import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
EXTRACT_PATH = REPO_ROOT / "deploy" / "agentctl" / "usage_extract.py"
AGENTCTL_PATH = REPO_ROOT / "deploy" / "files" / "agentctl"
BROKER_PATH = REPO_ROOT / "deploy" / "files" / "agent-usage-broker"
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

    def test_limit_records_share_caps_with_usage_and_resume_a_whole_event(self):
        log = REPO_ROOT / "server" / "tests" / "fixtures" / "codex-limits.jsonl"
        first = usage_extract.extract_file(str(log))
        self.assertEqual(len(first["records"]), 1)
        self.assertEqual(len(first["limits"]), 6)
        self.assertEqual(first["skipped_unknown_shape"], 1)
        self.assertNotIn("CANARY", json.dumps(first))
        fd = os.open(log, os.O_RDONLY)
        try:
            first = usage_extract.extract_from_fd(fd, max_records=3)
            self.assertEqual(len(first["records"]), 1)
            self.assertEqual(len(first["limits"]), 2)
            self.assertTrue(first["truncated"])
            second = usage_extract.extract_from_fd(
                fd, offset=first["offset"], state=first["state"], max_records=3,
            )
            self.assertEqual(len(second["records"]), 0)
            self.assertEqual([r["used_percent"] for r in second["limits"]], [81.25, 45, 46.5])
            self.assertTrue(second["truncated"])
            third = usage_extract.extract_from_fd(
                fd, offset=second["offset"], state=second["state"], max_records=3,
            )
            self.assertEqual([r["used_percent"] for r in third["limits"]], [101])
            self.assertEqual(third["skipped_unknown_shape"], 1)
            self.assertFalse(third["truncated"])

            byte_cap = sum(len(json.dumps(record)) + 2 for record in first["records"] + first["limits"])
            limited = usage_extract.extract_from_fd(fd, max_bytes=byte_cap)
            self.assertEqual(limited["records"], first["records"])
            self.assertEqual(limited["limits"], first["limits"])
            self.assertEqual(limited["offset"], first["offset"])
        finally:
            os.close(fd)

    def test_counts_codex_limit_readings_over_105_percent_as_skipped(self):
        limits = {
            "primary": {"used_percent": 105.1, "window_minutes": 300, "resets_at": 1797518100},
            "secondary": {"used_percent": 105, "window_minutes": 10080, "resets_at": 1797840000},
        }
        event = {
            "type": "event_msg",
            "timestamp": "2026-12-17T10:03:00Z",
            "payload": {"type": "token_count", "rate_limits": limits},
        }
        log = self._write_lines("codex-over-cap.jsonl", [json.dumps(event)])
        result = usage_extract.extract_file(str(log))
        self.assertEqual(result["skipped_unknown_shape"], 1)
        self.assertEqual([record["used_percent"] for record in result["limits"]], [105])

    def test_skips_other_codex_limit_buckets_without_dropping_token_usage(self):
        reading = {"used_percent": 82, "window_minutes": 300, "resets_at": 1797518100}
        buckets = [{"limit_id": "fictional-bucket"}, {"limit_id": None}, {"limit_id": "codex"}, {}]
        lines = []
        for index, bucket in enumerate(buckets, start=1):
            lines.append(json.dumps({
                "type": "event_msg",
                "timestamp": f"2026-12-17T10:00:0{index}Z",
                "payload": {
                    "type": "token_count",
                    "info": {"total_token_usage": {
                        "input_tokens": index * 10, "output_tokens": 0, "total_tokens": index * 10,
                    }},
                    "rate_limits": {**bucket, "primary": {**reading, "used_percent": index}},
                },
            }))
        log = self._write_lines("codex-limit-buckets.jsonl", lines)
        result = usage_extract.extract_file(str(log))
        self.assertEqual(result["skipped_unknown_shape"], 1)
        # A null limit_id is the main Codex bucket, the same as a missing one.
        self.assertEqual([record["used_percent"] for record in result["limits"]], [2, 3, 4])
        self.assertEqual([record["input_tokens"] for record in result["records"]], [10] * 4)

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
                    "payload": {"id": "rollout-abc", "cwd": "/srv/agent/oss-contrib/o__r"},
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

    def test_corrupt_constants_recursion_huge_timestamps_and_fast_mode(self) -> None:
        nested = "[" * 1500 + "1" + "]" * 1500
        huge_int = "9" * 5000
        lines = [
            '{"usage": {"input_tokens": NaN}}',
            '{"usage": {"input_tokens": Infinity}}',
            '{"usage": {"input_tokens": -Infinity}}',
            f'{{"usage": {{"input_tokens": {huge_int}}}}}',
            f'{{"usage": {nested}}}',
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "10000-01-01T00:00:00Z",
                    "message": {"id": "m_future", "model": "test-claude-1", "usage": {"input_tokens": 1, "output_tokens": 1}},
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": 10**18,
                    "message": {"id": "m_huge_ts", "model": "test-claude-1", "usage": {"input_tokens": 1, "output_tokens": 1}},
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:00Z",
                    "message": {
                        "id": "m_fast",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10, "output_tokens": 5, "service_tier": "standard", "speed": "fast"},
                    },
                }
            ),
        ]
        path = self._write_lines("resilience.jsonl", lines)
        res = usage_extract.extract_file(str(path))
        self.assertEqual(res["skipped_unparsed"], 4)
        self.assertEqual(res["skipped_unknown_shape"], 3)
        self.assertEqual(len(res["records"]), 1)
        self.assertEqual(res["records"][0]["dedupe_id"], "m_fast")
        self.assertEqual(res["records"][0]["service_tier"], "fast")

        # Also verify RecursionError during per-line processing is isolated
        rec_path = self._write_lines(
            "recursion.jsonl",
            [
                json.dumps({"type": "assistant", "timestamp": "2026-12-17T12:00:00Z", "message": {"id": "m_boom", "model": "test-claude-1", "usage": {"input_tokens": 1, "output_tokens": 1}}}),
                json.dumps({"type": "assistant", "timestamp": "2026-12-17T12:00:01Z", "message": {"id": "m_after", "model": "test-claude-1", "usage": {"input_tokens": 2, "output_tokens": 3}}}),
            ],
        )
        orig_extract = usage_extract._extract_claude_line
        def boom_first(obj, fallback):
            if obj.get("message", {}).get("id") == "m_boom":
                raise RecursionError("max depth exceeded")
            return orig_extract(obj, fallback)
        with mock.patch.object(usage_extract, "_extract_claude_line", side_effect=boom_first):
            rec_res = usage_extract.extract_file(str(rec_path))
        self.assertEqual(rec_res["skipped_unknown_shape"], 1)
        self.assertEqual([r["dedupe_id"] for r in rec_res["records"]], ["m_after"])

    def test_claude_thinking_growth_and_codex_last_usage_includes_reasoning(self) -> None:
        lines = [
            # Visible output stays 0 while thinking tokens grow
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:00Z",
                    "message": {
                        "id": "msg_think",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10, "output_tokens": 10, "output_tokens_details": {"thinking_tokens": 10}},
                    },
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:01Z",
                    "message": {
                        "id": "msg_think",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10, "output_tokens": 50, "output_tokens_details": {"thinking_tokens": 50}},
                    },
                }
            ),
            # Earlier chunk omitted thinking_tokens (so visible looked like 10), later chunk reveals thinking=15 and raw=20 (visible=5, reasoning=15, total=20 > 10)
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:02Z",
                    "message": {
                        "id": "msg_reveal",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10, "output_tokens": 10},
                    },
                }
            ),
            json.dumps(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-17T12:00:03Z",
                    "message": {
                        "id": "msg_reveal",
                        "model": "test-claude-1",
                        "usage": {"input_tokens": 10, "output_tokens": 20, "output_tokens_details": {"thinking_tokens": 15}},
                    },
                }
            ),
        ]
        path = self._write_lines("thinking.jsonl", lines)
        res = usage_extract.extract_file(str(path))
        by_id = {r["dedupe_id"]: r for r in res["records"]}
        self.assertEqual(by_id["msg_think"]["output_tokens"], 0)
        self.assertEqual(by_id["msg_think"]["reasoning_tokens"], 50)
        self.assertEqual(by_id["msg_reveal"]["output_tokens"], 5)
        self.assertEqual(by_id["msg_reveal"]["reasoning_tokens"], 15)

        codex_path = self._write_lines(
            "codex-last-inc.jsonl",
            [
                json.dumps({"timestamp": "2026-12-17T12:00:00Z", "type": "session_meta", "payload": {"id": "r1"}}),
                json.dumps(
                    {
                        "timestamp": "2026-12-17T12:00:01Z",
                        "type": "event_msg",
                        "payload": {
                            "type": "token_count",
                            "info": {
                                "last_usage_includes_reasoning": False,
                                "total_token_usage": {
                                    "input_tokens": 100,
                                    "output_tokens": 40,
                                    "reasoning_output_tokens": 25,
                                    "total_tokens": 140,
                                },
                            },
                        },
                    }
                ),
            ],
        )
        cres = usage_extract.extract_file(str(codex_path))
        self.assertEqual(cres["records"][0]["output_tokens"], 40)
        self.assertEqual(cres["records"][0]["reasoning_tokens"], 25)


class AgentctlUsageReadTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.tmux_dir = self.base / "tmux"
        self.tmux_dir.mkdir(mode=0o700)
        self.usage_state_dir = self.base / "usage_state"
        self.usage_state_dir.mkdir(mode=0o700)
        self.claude_dir = self.base / "claude_projects"
        self.claude_dir.mkdir()
        self.hook_dir = self.base / "hook_sessions"
        self.hook_dir.mkdir()
        self.codex_dir = self.base / "codex_sessions"
        self.codex_dir.mkdir()

        for attr, val in [
            ("TMUX_SOCKET_DIR", str(self.tmux_dir)),
            ("USAGE_STATE_DIR", str(self.usage_state_dir)),
            ("USAGE_SOCKET", str(self.base / "missing-usage.sock")),
            ("USAGE_UNIT", str(self.base / "missing-holt-usage.service")),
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
        session_dir = "/srv/agent/oss-contrib/owner__repo"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
        encoded = "-srv-agent-oss-contrib-owner--repo"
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
        self.assertIn("usage_extract.py", prov)
        self.assertIn("agent-usage-broker", prov)
        self.assertIn("holt-usage.service", prov)
        verify = VERIFY_PATH.read_text()
        self.assertIn("/home/agent/.claude/projects/*/*.jsonl", verify)
        self.assertIn("/home/agent/.codex/sessions/*/*/*/*.jsonl", verify)
        self.assertIn("usage_extract.py", verify)
        self.assertIn("agent-usage-broker", verify)

    def test_arena_usage_includes_helpers_only_from_the_requested_run(self) -> None:
        agentctl.write_session_meta("holt-0a1b2c3d", "/workspace", "arena")
        arena = self.base / "arena-logs"
        timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
        native = "11111111-1111-1111-1111-111111111111"
        for project, messages in (
            (arena / "holt-0a1b2c3d/projects/-workspace", ("primary", "helper")),
            (arena / "holt-deadbeef/projects/-workspace", ("another", "another-helper")),
            (self.claude_dir / "-workspace", ("normal", "normal-helper")),
        ):
            (project / native / "subagents").mkdir(parents=True)
            for path, message in (
                (project / f"{native}.jsonl", messages[0]),
                (project / native / "subagents/agent-one.jsonl", messages[1]),
            ):
                path.write_text(json.dumps({
                    "type": "assistant", "timestamp": timestamp, "sessionId": native,
                    "message": {"id": message, "model": "test-claude",
                                "usage": {"input_tokens": 3, "output_tokens": 4}},
                }) + "\n")
        with mock.patch.object(usage_extract, "ARENA_LOGS", str(arena)):
            result = usage_extract.read_session_usage(
                "0a1b2c3d", "", tmux_dir=str(self.tmux_dir), usage_state_dir=str(self.usage_state_dir),
                claude_dir=str(self.claude_dir), hook_dir=str(self.hook_dir), codex_dir=str(self.codex_dir),
            )
        self.assertEqual({record["dedupe_id"] for record in result["records"]}, {"primary", "helper"})

    def test_multi_codex_concurrent_rollouts_long_model_and_25_claude_subagents(self) -> None:
        session_dir = "/srv/agent/oss-contrib/owner__multi"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "codex")
        now = time.time()
        dt_now = datetime.datetime.fromtimestamp(now, tz=datetime.timezone.utc)
        day_dir = self.codex_dir / f"{dt_now.year:04d}" / f"{dt_now.month:02d}" / f"{dt_now.day:02d}"
        day_dir.mkdir(parents=True)
        now_iso = dt_now.strftime("%Y-%m-%dT%H:%M:%SZ")

        long_model_a = "gpt-6.3-astra-" + ("a" * 76)  # 90 chars (> 48 chars)
        long_model_b = "gpt-6.2-sol-" + ("b" * 78)  # 90 chars (> 48 chars)
        rollout_a = day_dir / "rollout-parent.jsonl"
        rollout_b = day_dir / "rollout-subagent.jsonl"
        pad_instructions = "x" * 200_000  # > 64 KB session_meta first line

        rollout_a.write_text(
            "\n".join([
                json.dumps({"timestamp": now_iso, "type": "session_meta", "payload": {"id": "rollout-parent-long-" + "p" * 40, "cwd": session_dir, "base_instructions": pad_instructions}}),
                json.dumps({"timestamp": now_iso, "type": "turn_context", "payload": {"model": long_model_a}}),
                json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}}}}),
            ]) + "\n",
            encoding="utf-8",
        )
        rollout_b.write_text(
            "\n".join([
                json.dumps({"timestamp": now_iso, "type": "session_meta", "payload": {"id": "rollout-subagent-long-" + "s" * 40, "cwd": session_dir}}),
                json.dumps({"timestamp": now_iso, "type": "turn_context", "payload": {"model": long_model_b}}),
                json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 300, "output_tokens": 50, "total_tokens": 350}}}}),
            ]) + "\n",
            encoding="utf-8",
        )

        # Also create 25 Claude subagent logs + an old pruned Codex dir + non-dir UUID + bad '..' hint
        encoded = "-srv-agent-oss-contrib-owner--multi"
        proj = self.claude_dir / encoded
        sub_dir = proj / "11111111-1111-1111-1111-111111111111" / "subagents"
        sub_dir.mkdir(parents=True)
        (proj / "22222222-2222-2222-2222-222222222222").write_text("not a dir", encoding="utf-8")
        (self.hook_dir / "0a1b2c3d").write_text("/home/agent/.claude/projects/../secret.jsonl", encoding="utf-8")
        old_day = dt_now.date() - datetime.timedelta(days=3)
        old_codex_dir = self.codex_dir / f"{old_day.year:04d}" / f"{old_day.month:02d}" / f"{old_day.day:02d}"
        old_codex_dir.mkdir(parents=True)
        (old_codex_dir / "rollout-old.jsonl").write_text(
            json.dumps({"timestamp": now_iso, "type": "session_meta", "payload": {"id": "old", "cwd": session_dir}}) + "\n",
            encoding="utf-8",
        )

        for i in range(25):
            (sub_dir / f"agent-{i:02d}.jsonl").write_text(
                json.dumps({
                    "type": "assistant",
                    "timestamp": now_iso,
                    "message": {"id": f"submsg_{i}", "model": "test-claude-1", "usage": {"input_tokens": 10, "output_tokens": 2}},
                }) + "\n",
                encoding="utf-8",
            )

        code, out1, _ = self._run(["usage-read", "0a1b2c3d", ""])
        self.assertEqual(code, 0)
        res1 = json.loads(out1)
        self.assertLessEqual(len(res1["cursor"].encode("utf-8")), 64)
        self.assertEqual(len(res1["records"]), 27)  # 25 Claude + 2 Codex

        # Append to BOTH Codex files without repeating turn_context/session_meta
        with rollout_a.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 250, "output_tokens": 60, "total_tokens": 310}}}}) + "\n")
        with rollout_b.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"timestamp": now_iso, "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 500, "output_tokens": 90, "total_tokens": 590}}}}) + "\n")

        code2, out2, _ = self._run(["usage-read", "0a1b2c3d", res1["cursor"]])
        self.assertEqual(code2, 0)
        res2 = json.loads(out2)
        self.assertEqual(len(res2["records"]), 2)
        by_nsid = {r["native_session_id"]: r for r in res2["records"]}
        rec_a = by_nsid["rollout-parent-long-" + "p" * 40]
        rec_b = by_nsid["rollout-subagent-long-" + "s" * 40]
        self.assertEqual(rec_a["model"], long_model_a)
        self.assertEqual(rec_a["input_tokens"], 150)
        self.assertEqual(rec_a["output_tokens"], 40)
        self.assertEqual(rec_b["model"], long_model_b)
        self.assertEqual(rec_b["input_tokens"], 200)
        self.assertEqual(rec_b["output_tokens"], 40)

    def test_sweep_throttle_applies_only_to_the_same_state_directory(self) -> None:
        def poll(directory: Path, now: float) -> None:
            usage_extract.read_session_usage(
                "0a1b2c3d", "", tmux_dir=str(self.tmux_dir),
                usage_state_dir=str(directory), now=now,
            )

        now = time.time()
        poll(self.usage_state_dir, now)
        stale = self.usage_state_dir / ".cursor-deadbeef.json"
        stale.write_text("{}", encoding="utf-8")
        os.utime(stale, (0, 0))
        poll(self.usage_state_dir, now + 1)
        self.assertTrue(stale.exists())

        # A rename gives us the same device and inode at another path without
        # depending on the filesystem to recycle a deleted directory's inode.
        moved = self.base / "other-state"
        self.usage_state_dir.rename(moved)
        poll(moved, now + 2)
        self.assertFalse((moved / stale.name).exists())

    def test_stale_cursor_token_does_not_double_count_skipped_lines_and_sweeps_old_state(self) -> None:
        session_dir = "/srv/agent/oss-contrib/owner__skip"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
        encoded = "-srv-agent-oss-contrib-owner--skip"
        proj = self.claude_dir / encoded
        proj.mkdir()
        log = proj / "11111111-1111-1111-1111-111111111111.jsonl"
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time()))
        log.write_text('{bad "usage"\n', encoding="utf-8")

        # Create stale .meta- and .cursor- files older than META_FILE_MAX_AGE_SECONDS
        stale_meta = self.tmux_dir / ".meta-deadbeef.json"
        stale_meta.write_text('{"dir":"/tmp"}', encoding="utf-8")
        stale_cursor = self.usage_state_dir / ".cursor-deadbeef.json"
        stale_cursor.write_text('{"version":1}', encoding="utf-8")
        old_time = time.time() - agentctl.META_FILE_MAX_AGE_SECONDS - 60
        os.utime(stale_meta, (old_time, old_time))
        os.utime(stale_cursor, (old_time, old_time))
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
        self.assertFalse(stale_meta.exists())

        # An active session may still be running after the sweep's retention period.
        active_meta = self.tmux_dir / ".meta-0a1b2c3d.json"
        os.utime(active_meta, (old_time, old_time))

        code1, out1, _ = self._run(["usage-read", "0a1b2c3d", ""])
        self.assertEqual(code1, 0)
        res1 = json.loads(out1)
        self.assertEqual(res1["skipped_unparsed"], 1)
        self.assertFalse(stale_cursor.exists())
        self.assertGreater(active_meta.stat().st_mtime, old_time)
        agentctl.write_session_meta("holt-12345678", session_dir, "claude")
        self.assertTrue(active_meta.exists())

        # Re-read with stale/empty cursor and one more bad line: only delta (1) is reported!
        with log.open("a", encoding="utf-8") as fh:
            fh.write('{bad2 "usage"\n')
            fh.write(json.dumps({"type": "assistant", "timestamp": now_iso, "message": {"id": "m1", "model": "test-claude-1", "usage": {"input_tokens": 2, "output_tokens": 3}}}) + "\n")
        code2, out2, _ = self._run(["usage-read", "0a1b2c3d", "u1:0a1b2c3d:99:stale00000000000"])
        self.assertEqual(code2, 0)
        res2 = json.loads(out2)
        self.assertEqual(res2["skipped_unparsed"], 1)
        self.assertEqual(len(res2["records"]), 1)

    def test_usage_broker_socket_proxy_and_request_validation(self) -> None:
        broker_loader = importlib.machinery.SourceFileLoader("agent_usage_broker_mod", str(BROKER_PATH))
        broker_spec = importlib.util.spec_from_loader("agent_usage_broker_mod", broker_loader)
        assert broker_spec is not None
        broker = importlib.util.module_from_spec(broker_spec)
        broker_loader.exec_module(broker)

        usage_dir = self.base / "usage_sock_dir"
        usage_dir.mkdir(mode=0o700)
        sock_path = usage_dir / "sock"
        fake_broker = self.base / "fake_broker"
        fake_broker.write_text("#!/bin/sh\n", encoding="utf-8")
        fake_broker.chmod(0o755)

        session_dir = "/srv/agent/oss-contrib/owner__broker"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
        encoded = "-srv-agent-oss-contrib-owner--broker"
        proj = self.claude_dir / encoded
        proj.mkdir()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time()))
        (proj / "11111111-1111-1111-1111-111111111111.jsonl").write_text(
            json.dumps({
                "type": "assistant",
                "timestamp": now_iso,
                "message": {"id": "mb_1", "model": "test-claude-1", "usage": {"input_tokens": 5, "output_tokens": 7}},
            }) + "\n",
            encoding="utf-8",
        )

        # Wrap read_session_usage so tests inject claude_dir/codex_dir/hook_dir
        orig_read = usage_extract.read_session_usage
        wrapped = type("Extractor", (), {
            "read_session_usage": staticmethod(
                lambda id8, cursor, **kw: orig_read(
                    id8, cursor,
                    tmux_dir=kw["tmux_dir"],
                    usage_state_dir=kw["usage_state_dir"],
                    claude_dir=str(self.claude_dir),
                    hook_dir=str(self.hook_dir),
                    codex_dir=str(self.codex_dir),
                )
            )
        })()

        actual_lstat = os.lstat
        def trusted_lstat(path):
            info = actual_lstat(path)
            if str(path) == str(fake_broker):
                return type("Info", (), {"st_mode": info.st_mode, "st_uid": 0})()
            return info

        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as srv:
            srv.settimeout(5.0)
            srv.bind(str(sock_path))
            os.chmod(sock_path, 0o600)
            srv.listen(4)

            def serve_one(ext=wrapped):
                conn, _ = srv.accept()
                broker.handle(conn, extractor=ext)

            with (
                mock.patch.object(broker, "TMUX_SOCKET_DIR", str(self.tmux_dir)),
                mock.patch.object(broker, "SOCKET_DIR", str(usage_dir)),
                mock.patch.object(agentctl, "USAGE_SOCKET_DIR", str(usage_dir)),
                mock.patch.object(agentctl, "USAGE_SOCKET", str(sock_path)),
                mock.patch.object(agentctl, "USAGE_BROKER", str(fake_broker)),
                mock.patch.object(agentctl.os, "lstat", side_effect=trusted_lstat),
            ):
                # 1. Valid request proxied via agentctl
                t1 = threading.Thread(target=serve_one, daemon=True)
                t1.start()
                code, out, err = self._run(["usage-read", "0a1b2c3d", ""])
                t1.join(5)
                self.assertEqual(code, 0, err)
                res = json.loads(out)
                self.assertEqual(len(res["records"]), 1)
                self.assertEqual(res["records"][0]["dedupe_id"], "mb_1")

                def request(payload, extractor=wrapped):
                    thread = threading.Thread(target=serve_one, args=(extractor,), daemon=True)
                    thread.start()
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                        client.settimeout(5.0)
                        client.connect(str(sock_path))
                        client.sendall(payload)
                        client.shutdown(socket.SHUT_WR)
                        with client.makefile("rb") as stream:
                            reply = stream.readline()
                    thread.join(5.0)
                    self.assertFalse(thread.is_alive())
                    return reply

                bad_payloads = [
                    (b'{"session_id":"0a1b2c3d","cursor":"","extra":true}\n', "bad request"),
                    (b'{"session_id":"0a1b2c3d","cursor":NaN}\n', "usage read failed"),
                    (b'{"session_id":"invalid","cursor":""}\n', "bad session"),
                    (b"x" * (broker.MAX_REQUEST_BYTES + 1), "request too large"),
                ]
                for payload, error in bad_payloads:
                    with self.subTest(error=error):
                        self.assertEqual(json.loads(request(payload)), {"error": error})
                nested = b"[" * (broker.MAX_REQUEST_BYTES - 1) + b"\n"
                self.assertIn("error", json.loads(request(nested)))
                self.assertEqual(request(b'{"session_id":"0a1b2c3d",'), b"")

                broken = mock.Mock()
                broken.read_session_usage.side_effect = RuntimeError("unexpected extractor failure")
                reply = request(b'{"session_id":"0a1b2c3d","cursor":""}\n', broken)
                self.assertEqual(json.loads(reply), {"error": "internal error"})
                self.assertTrue(reply.endswith(b"\n"))

    def test_fails_closed_when_usage_unit_exists_and_socket_missing(self) -> None:
        unit_file = self.base / "holt-usage.service"
        unit_file.write_text("[Unit]\n", encoding="utf-8")
        with mock.patch.object(agentctl, "USAGE_UNIT", str(unit_file)):
            code, _, err = self._run(["usage-read", "0a1b2c3d", ""])
        self.assertEqual(code, 1)
        self.assertIn("usage broker is not running (systemctl status holt-usage)", err)

    def test_paginates_across_polls_when_record_or_byte_cap_is_hit(self) -> None:
        session_dir = "/srv/agent/oss-contrib/owner__paginate"
        agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "codex")
        now = datetime.datetime.now(datetime.timezone.utc)
        day_dir = self.codex_dir / now.strftime("%Y/%m/%d")
        day_dir.mkdir(parents=True)
        timestamp = now.isoformat()

        def write_rollout(rollout_id, count, bad_line):
            rollout = day_dir / f"rollout-{rollout_id}.jsonl"
            events = [
                ("session_meta", {"id": rollout_id, "cwd": session_dir}),
                ("turn_context", {"model": "test-codex-1"}),
            ]
            for i in range(1, count + 1):
                events.append(("event_msg", {
                    "type": "token_count",
                    "info": {"total_token_usage": {
                        "input_tokens": i * 100,
                        "output_tokens": i * 10,
                        "total_tokens": i * 110,
                    }},
                }))
            lines = [
                json.dumps({"timestamp": timestamp, "type": kind, "payload": payload})
                for kind, payload in events
            ]
            rollout.write_text("\n".join([*lines, bad_line, ""]), encoding="utf-8")
            return rollout

        bad_json = '{bad "usage"'
        bad_shape = '{"usage": []}'
        first_rollout = write_rollout("page-a", 4, bad_json)
        second_rollout = write_rollout("page-b", 1, bad_shape)

        def poll(cursor):
            return usage_extract.read_session_usage(
                "0a1b2c3d", cursor,
                tmux_dir=str(self.tmux_dir),
                usage_state_dir=str(self.usage_state_dir),
                claude_dir=str(self.claude_dir),
                hook_dir=str(self.hook_dir),
                codex_dir=str(self.codex_dir),
            )

        baseline = poll("")
        records = baseline["records"]
        self.assertEqual([r["dedupe_id"] for r in records], [
            "page-a:110", "page-a:220", "page-a:330", "page-a:440", "page-b:110",
        ])
        self.assertEqual([r["input_tokens"] for r in records], [100] * 5)
        self.assertEqual(baseline["skipped_unparsed"], 1)
        self.assertEqual(baseline["skipped_unknown_shape"], 1)
        byte_cap = usage_extract.RESPONSE_OVERHEAD_BYTES + sum(
            len(json.dumps(record)) + 2 for record in records[:3]
        )
        for cap, value in (("MAX_RECORDS_PER_POLL", 3), ("MAX_RESPONSE_BYTES", byte_cap)):
            with self.subTest(cap=cap), mock.patch.object(usage_extract, cap, value):
                for rollout, line in ((first_rollout, bad_json), (second_rollout, bad_shape)):
                    with rollout.open("a", encoding="utf-8") as fh:
                        fh.write(line + "\n")

                first = poll("stale")
                second = poll(first["cursor"])
                self.assertEqual(first["records"], records[:3])
                self.assertEqual(second["records"], records[3:])
                self.assertEqual(first["skipped_unparsed"], 0)
                self.assertEqual(first["skipped_unknown_shape"], 0)
                self.assertEqual(second["skipped_unparsed"], 1)
                self.assertEqual(second["skipped_unknown_shape"], 1)
                if cap == "MAX_RESPONSE_BYTES":
                    for reply in (first, second):
                        self.assertLessEqual(len(json.dumps(reply).encode("utf-8")) + 1, byte_cap)
                final = poll(second["cursor"])
                self.assertEqual(final["records"], [])
                self.assertEqual(final["skipped_unparsed"], 0)
                self.assertEqual(final["skipped_unknown_shape"], 0)
