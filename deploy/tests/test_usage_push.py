"""Tests for the laptop usage command, deploy/usage-push (#36).

Every test runs with HOME set to a temporary folder holding fixture logs, and
talks to a fake Holt on 127.0.0.1. Nothing reads the real ~/.claude or ~/.codex.
"""

from __future__ import annotations

import ast
import contextlib
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
PUSH_DIR = REPO_ROOT / "deploy" / "usage-push"
CLIENT_PATH = PUSH_DIR / "holt_usage.py"
WRAPPER_PATH = PUSH_DIR / "holt"
EXTRACT_PATH = REPO_ROOT / "deploy" / "agentctl" / "usage_extract.py"
AGENTCTL_PATH = REPO_ROOT / "deploy" / "files" / "agentctl"

sys.dont_write_bytecode = True


def _load(name: str, path: Path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    assert spec is not None
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


holt_usage = _load("holt_usage_mod", CLIENT_PATH)
usage_extract = _load("usage_extract_for_push", EXTRACT_PATH)

CANARY = "CANARY-DO-NOT-LEAK"
SECRET = "s" * 20 + "E" * 23  # 43 base64url characters, like a real session secret
assert holt_usage.SECRET_RE.fullmatch(SECRET)


def iso(ms: int) -> str:
    return datetime.datetime.fromtimestamp(ms / 1000, tz=datetime.timezone.utc).isoformat().replace(
        "+00:00", "Z"
    )


def write_logs(home: Path, *, cwd: str, base_ms: int, claude_messages: int = 2, codex_events: int = 2,
               project: str | None = None) -> dict:
    """
    A Claude Code session and a Codex rollout whose every field that is not on
    the allowed list holds the canary: prompt and answer text, tool input and
    output, the working directory, branches, titles, file paths.
    """
    session_id = str(uuid.UUID(int=0x1111))
    rollout_id = str(uuid.UUID(int=0x2222))
    project_dir = home / ".claude" / "projects" / (project or usage_extract._encode_claude_project_dir(cwd))
    project_dir.mkdir(parents=True, exist_ok=True)
    common = {"cwd": cwd, "gitBranch": CANARY, "sessionId": session_id, "version": "2.1.346"}
    lines = [
        {"type": "summary", "summary": CANARY, "leafUuid": CANARY},
        {**common, "type": "user", "timestamp": iso(base_ms), "message": {"role": "user", "content": CANARY}},
    ]
    for index in range(claude_messages):
        ts = iso(base_ms + 1000 + index * 1000)
        usage = {
            "input_tokens": 10 + index,
            "output_tokens": 20,
            "cache_read_input_tokens": 5,
            "cache_creation_input_tokens": 3,
            "cache_creation": {"ephemeral_5m_input_tokens": 2, "ephemeral_1h_input_tokens": 1},
            "service_tier": "standard",
            "server_tool_use": {"web_search_requests": 1},
        }
        message = {
            "id": f"msg_{index:04d}",
            "model": "claude-fictional-5",
            "role": "assistant",
            "content": [
                {"type": "text", "text": CANARY},
                {"type": "tool_use", "name": "Bash", "input": {"command": f"cat /{CANARY}/file"}},
            ],
            "usage": usage,
        }
        lines.append({**common, "type": "assistant", "timestamp": ts, "requestId": CANARY, "message": message})
        # The same message again, streamed further: a larger output wins.
        bigger = {**message, "usage": {**usage, "output_tokens": 30}}
        lines.append({**common, "type": "assistant", "timestamp": ts, "message": bigger})
        lines.append({
            **common,
            "type": "user",
            "timestamp": ts,
            "message": {"content": [{"type": "tool_result", "content": CANARY}]},
            "toolUseResult": {"stdout": CANARY, "filePath": f"/{CANARY}/x.py"},
        })
    claude_log = project_dir / f"{session_id}.jsonl"
    claude_log.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")

    day = datetime.datetime.fromtimestamp(base_ms / 1000, tz=datetime.timezone.utc)
    codex_dir = home / ".codex" / "sessions" / day.strftime("%Y/%m/%d")
    codex_dir.mkdir(parents=True, exist_ok=True)
    events = [
        {"timestamp": iso(base_ms), "type": "session_meta", "payload": {
            "id": rollout_id, "cwd": cwd, "instructions": CANARY, "timestamp": iso(base_ms),
            "git": {"branch": CANARY, "repository_url": f"https://example.invalid/{CANARY}"},
            "cli_version": "0.166.0",
        }},
        {"timestamp": iso(base_ms), "type": "turn_context", "payload": {
            "model": "gpt-fictional", "cwd": cwd, "summary": CANARY,
        }},
        {"timestamp": iso(base_ms), "type": "event_msg", "payload": {"type": "user_message", "message": CANARY}},
        {"timestamp": iso(base_ms), "type": "response_item", "payload": {
            "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": CANARY}],
        }},
    ]
    for index in range(1, codex_events + 1):
        events.append({"timestamp": iso(base_ms + index * 1000), "type": "event_msg", "payload": {
            "type": "token_count",
            "info": {"total_token_usage": {
                "input_tokens": 100 * index, "cached_input_tokens": 10 * index,
                "output_tokens": 50 * index, "reasoning_output_tokens": 5 * index,
                "total_tokens": 150 * index,
            }},
            "rate_limits": {
                "primary": {"used_percent": 10.0 + index, "window_minutes": 300,
                            "resets_at": base_ms // 1000 + 3600},
                "secondary": {"used_percent": 3.0, "window_minutes": 10080,
                              "resets_at": base_ms // 1000 + 86400},
                "plan_type": "pro",
                "credits": {"has_credits": True, "balance": 3},
            },
        }})
    codex_log = codex_dir / f"rollout-{day.strftime('%Y-%m-%dT%H-%M-%S')}-{rollout_id}.jsonl"
    codex_log.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return {"claude": claude_log, "codex": codex_log, "session_id": session_id, "rollout_id": rollout_id}


class FakeHolt:
    """A stand-in for Holt's /api/pair and /api/usage/ingest on 127.0.0.1."""

    def __init__(self) -> None:
        self.code = "7K3M-Q9XD-4HTA"
        self.secret = SECRET
        self.requests: list[dict] = []
        self.statuses: list[int] = []
        self.stored: dict[tuple, dict] = {}
        self.hold: threading.Event | None = None
        self.arrived = threading.Event()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                fake.requests.append({"path": self.path, "headers": dict(self.headers), "body": body})
                fake.arrived.set()
                if fake.hold is not None:
                    fake.hold.wait(10)
                if self.headers.get("Origin") != fake.origin or self.headers.get("Content-Type") != "application/json":
                    return self.answer(403, {"error": "forbidden"})
                if fake.statuses:
                    return self.answer(fake.statuses.pop(0), {"error": "x"})
                data = json.loads(body)
                if self.path == "/api/pair":
                    if data.get("code") != fake.code or data.get("scope") != "usage:push":
                        return self.answer(401, {"error": "pairing_failed"})
                    return self.answer(200, {"paired": True, "scope": "usage:push"}, {
                        "Set-Cookie": f"__Host-holt_session={fake.secret}; Path=/; HttpOnly; Secure",
                    })
                if self.path == "/api/usage/ingest":
                    if self.headers.get("Cookie") != f"__Host-holt_session={fake.secret}":
                        return self.answer(401, {"error": "unauthorized"})
                    counts = {"inserted": 0, "updated": 0, "duplicate": 0, "rejected": 0}
                    for record in data["records"]:
                        key = (record["provider"], record["dedupe_id"])
                        if key in fake.stored:
                            counts["duplicate"] += 1
                        else:
                            fake.stored[key] = record
                            counts["inserted"] += 1
                    counts["inserted"] += len(data["limits"])
                    return self.answer(200, counts)
                return self.answer(404, {"error": "not_found"})

            def answer(self, status: int, body: dict, headers: dict | None = None) -> None:
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def ingests(self) -> list[dict]:
        return [r for r in self.requests if r["path"] == "/api/usage/ingest"]

    def close(self) -> None:
        if self.hold is not None:
            self.hold.set()
        self.server.shutdown()
        self.server.server_close()


class PushTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir()
        env = mock.patch.dict(os.environ, {"HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)
        # Linux stores the secret in a file; the keychain is tested on its own.
        platform = mock.patch.object(sys, "platform", "linux")
        platform.start()
        self.addCleanup(platform.stop)
        self.fake = FakeHolt()
        self.addCleanup(self.fake.close)
        self.now_ms = int(time.time() * 1000)

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = holt_usage.main(["usage", *args])
        return code, out.getvalue(), err.getvalue()

    def pair(self) -> None:
        code, out, err = self.run_cli("pair", f"{self.fake.origin}/pair", self.fake.code)
        self.assertEqual(code, 0, err)
        self.assertNotIn(SECRET, out + err)

    def state_file(self) -> Path:
        return self.home / ".holt" / "usage-state.json"


class SchemaTest(PushTestBase):
    def test_field_lists_match_the_parser_and_the_schema_command(self) -> None:
        record = usage_extract._build_record(
            ts=0, provider="claude", model="m", native_session_id="s", dedupe_id="d",
            service_tier="standard", input_tokens=0, cache_read_tokens=0, cache_write_5m_tokens=0,
            cache_write_1h_tokens=0, output_tokens=0, reasoning_tokens=0, web_search_requests=0,
            cache_split_assumed=False,
        )
        self.assertEqual(tuple(record), holt_usage.RECORD_FIELDS)
        code, out, _ = self.run_cli("push", "--show-schema")
        self.assertEqual(code, 0)
        schema = json.loads(out)
        self.assertEqual(schema["records"], list(holt_usage.RECORD_FIELDS))
        self.assertEqual(schema["limits"], list(holt_usage.LIMIT_FIELDS))

    def test_the_client_and_the_parser_parse_as_python_3_9(self) -> None:
        for path in (CLIENT_PATH, EXTRACT_PATH):
            ast.parse(path.read_text(encoding="utf-8"), filename=str(path), feature_version=(3, 9))

    def test_it_imports_the_one_parser_file_and_has_no_copy(self) -> None:
        self.assertEqual(sorted(p.name for p in PUSH_DIR.iterdir()), ["holt", "holt_usage.py"])
        self.assertEqual(Path(holt_usage.load_extractor().__file__).resolve(), EXTRACT_PATH.resolve())

    def test_a_record_with_an_extra_field_is_refused(self) -> None:
        record = dict.fromkeys(holt_usage.RECORD_FIELDS, 0)
        with self.assertRaises(holt_usage.Failure):
            holt_usage.project_record({**record, "cwd": CANARY})
        self.assertNotIn("credits", holt_usage.project_limit(
            {**dict.fromkeys(holt_usage.LIMIT_FIELDS, 0), "credits": {"balance": 1}}
        ))


class CanaryTest(PushTestBase):
    def assert_clean(self, bodies: list[dict]) -> None:
        self.assertTrue(bodies)
        for body in bodies:
            self.assertEqual(set(body), {"records", "limits"})
            for record in body["records"]:
                self.assertEqual(set(record), set(holt_usage.RECORD_FIELDS))
            for limit in body["limits"]:
                self.assertEqual(set(limit), set(holt_usage.LIMIT_FIELDS))
            self.assertNotIn(CANARY, json.dumps(body))

    def test_no_canary_and_no_other_field_in_the_dry_run_or_the_request(self) -> None:
        write_logs(self.home, cwd=f"/Users/owner/{CANARY}/project", base_ms=self.now_ms - 3_600_000)
        code, out, err = self.run_cli("push", "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertNotIn(CANARY, out + err)
        dry = [json.loads(line) for line in out.splitlines()]
        self.assert_clean(dry)
        self.assertEqual(sum(len(b["records"]) for b in dry), 4)
        self.assertEqual(sum(len(b["limits"]) for b in dry), 4)
        claude = [r for b in dry for r in b["records"] if r["provider"] == "claude"]
        self.assertEqual({r["output_tokens"] for r in claude}, {30})

        self.pair()
        code, out, err = self.run_cli("push")
        self.assertEqual(code, 0, err)
        self.assertNotIn(CANARY, out + err)
        sent = [json.loads(r["body"]) for r in self.fake.ingests()]
        self.assert_clean(sent)
        # The request carries exactly what the dry run printed.
        self.assertEqual(sent, dry)
        for request in self.fake.ingests():
            self.assertNotIn(CANARY, json.dumps(request["headers"]))


class DryRunTest(PushTestBase):
    def test_makes_no_network_call_and_changes_no_state(self) -> None:
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)

        def blocked(*_args, **_kwargs):
            raise AssertionError("network used")

        with mock.patch.object(socket.socket, "connect", blocked), mock.patch.object(
            socket, "create_connection", blocked
        ), mock.patch.object(socket, "getaddrinfo", blocked):
            code, out, err = self.run_cli("push", "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertTrue(out)
        self.assertFalse(self.state_file().exists())

        # After a real push, a dry run leaves the state file as it was.
        self.pair()
        self.assertEqual(self.run_cli("push")[0], 0)
        before = self.state_file().read_bytes()
        write_logs(self.home, cwd="/work/b", base_ms=self.now_ms - 1_800_000)
        with mock.patch.object(socket.socket, "connect", blocked):
            self.assertEqual(self.run_cli("push", "--dry-run")[0], 0)
        self.assertEqual(self.state_file().read_bytes(), before)
        self.assertEqual(len(self.fake.ingests()), 1)


class OffsetsTest(PushTestBase):
    def test_offsets_advance_only_after_a_200(self) -> None:
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        self.pair()
        self.fake.statuses = [500]
        code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertIn("nothing was lost", err)
        self.assertFalse(self.state_file().exists())
        failed = self.fake.ingests()[0]["body"]

        code, out, err = self.run_cli("push")
        self.assertEqual(code, 0, err)
        self.assertIn("8 inserted", out)
        self.assertEqual(self.fake.ingests()[1]["body"], failed)

        # Nothing new: no request at all.
        code, out, _ = self.run_cli("push")
        self.assertEqual((code, out), (0, "nothing new to send\n"))
        self.assertEqual(len(self.fake.ingests()), 2)

        # New lines are sent once, from the saved offset.
        logs = write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000, claude_messages=3)
        self.assertTrue(logs["claude"].exists())
        self.assertEqual(self.run_cli("push")[0], 0)
        self.assertEqual(len(self.fake.stored), 4 + 1)

    def test_batches_hold_at_most_500_records_and_a_failure_repeats_only_its_batch(self) -> None:
        write_logs(self.home, cwd="/work/big", base_ms=self.now_ms - 3_600_000,
                   claude_messages=1200, codex_events=0)
        self.pair()
        self.fake.statuses = []
        original = self.fake.server.RequestHandlerClass.do_POST
        calls = {"n": 0}

        def fail_second(handler):
            if handler.path == "/api/usage/ingest":
                calls["n"] += 1
                if calls["n"] == 2:
                    self.fake.statuses.append(503)
            return original(handler)

        with mock.patch.object(self.fake.server.RequestHandlerClass, "do_POST", fail_second):
            code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertIn("batches before it were saved", err)
        first = json.loads(self.fake.ingests()[0]["body"])
        self.assertEqual(len(first["records"]), 500)
        self.assertEqual(len(self.fake.stored), 500)

        code, out, err = self.run_cli("push")
        self.assertEqual(code, 0, err)
        bodies = [json.loads(r["body"]) for r in self.fake.ingests()]
        for request in self.fake.ingests():
            self.assertLessEqual(len(request["body"]), holt_usage.MAX_BODY_BYTES)
        self.assertTrue(all(len(b["records"]) <= 500 for b in bodies))
        self.assertEqual(len(self.fake.stored), 1200)
        # The batch that failed was sent again, and no record was sent twice after a 200.
        accepted = [r["dedupe_id"] for b in bodies[:1] + bodies[2:] for r in b["records"]]
        self.assertEqual(len(accepted), len(set(accepted)))

    def test_once_sends_one_batch(self) -> None:
        write_logs(self.home, cwd="/work/big", base_ms=self.now_ms - 3_600_000,
                   claude_messages=700, codex_events=0)
        self.pair()
        self.assertEqual(self.run_cli("push", "--once")[0], 0)
        self.assertEqual(len(self.fake.ingests()), 1)
        self.assertEqual(self.run_cli("push")[0], 0)
        self.assertEqual(len(self.fake.stored), 700)

    def test_the_first_run_reads_35_days_and_since_narrows_it(self) -> None:
        write_logs(self.home, cwd="/work/old", base_ms=self.now_ms - 40 * 86_400_000)
        write_logs(self.home, cwd="/work/new", base_ms=self.now_ms - 10 * 86_400_000)
        code, out, _ = self.run_cli("push", "--dry-run")
        self.assertEqual(code, 0)
        records = [r for line in out.splitlines() for r in json.loads(line)["records"]]
        self.assertTrue(records)
        self.assertTrue(all(r["ts"] >= self.now_ms - 35 * 86_400_000 for r in records))
        code, out, _ = self.run_cli("push", "--dry-run", "--since", "5d")
        self.assertEqual(out, "")


class ExclusionTest(PushTestBase):
    def test_excluded_folders_are_not_read(self) -> None:
        write_logs(self.home, cwd="/work/client", base_ms=self.now_ms - 3_600_000, project="-work-client")
        (self.home / ".holt").mkdir(mode=0o700)
        (self.home / ".holt" / "usage.toml").write_text(
            '# another account\nexclude_path_globs = [\n  "~/.claude/projects/-work-client*",  # client\n'
            '  "~/.codex/sessions/*",\n]\n',
            encoding="utf-8",
        )
        code, out, err = self.run_cli("push", "--dry-run")
        self.assertEqual((code, out), (0, ""), err)

    def test_the_fallback_parser_reads_the_same_settings(self) -> None:
        text = 'exclude_path_globs = ["a/*", \'b # not a comment\', "c\\"d"]  # done\n'
        expected = {"exclude_path_globs": ["a/*", "b # not a comment", 'c"d']}
        self.assertEqual(holt_usage.parse_settings(text), expected)
        self.assertEqual(
            {"exclude_path_globs": holt_usage._parse_settings_fallback(text)["exclude_path_globs"]},
            expected,
        )
        for bad in ("send_paths = true\n", 'exclude_path_globs = ["a", 1]\n'):
            with self.subTest(bad=bad):
                with self.assertRaises(holt_usage.Failure):
                    holt_usage.parse_settings(bad)
                with self.assertRaises(holt_usage.Failure):
                    holt_usage._parse_settings_fallback(bad)


class PairingAndRevokeTest(PushTestBase):
    def test_pairing_stores_the_secret_privately_and_never_prints_it(self) -> None:
        self.pair()
        holt = self.home / ".holt"
        self.assertEqual(stat.S_IMODE(holt.stat().st_mode), 0o700)
        secret_file = holt / "usage-session"
        self.assertEqual(stat.S_IMODE(secret_file.stat().st_mode), 0o600)
        self.assertEqual(secret_file.stat().st_uid, os.geteuid())
        self.assertEqual(secret_file.read_text(), SECRET)
        pairing = json.loads((holt / "usage-pair.json").read_text())
        self.assertEqual(pairing, {"origin": self.fake.origin})
        pair_request = self.fake.requests[0]
        self.assertEqual(json.loads(pair_request["body"]), {"code": self.fake.code, "scope": "usage:push"})
        self.assertEqual(pair_request["headers"]["Origin"], self.fake.origin)
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        code, out, err = self.run_cli("push")
        self.assertEqual(code, 0, err)
        self.assertNotIn(SECRET, out + err)
        self.assertNotIn(SECRET, self.state_file().read_text())
        self.assertEqual(stat.S_IMODE(self.state_file().stat().st_mode), 0o600)

    def test_a_wrong_code_or_a_full_session_is_not_stored(self) -> None:
        code, _, err = self.run_cli("pair", f"{self.fake.origin}/pair", "WRONG-CODE-0000")
        self.assertEqual(code, 1)
        self.assertIn("did not work", err)
        self.assertFalse((self.home / ".holt" / "usage-session").exists())

    def test_pairing_urls_must_be_https_except_on_loopback(self) -> None:
        for url in ("http://holt.example.ts.net/pair", "https://user@holt.example/pair",
                    "https://holt.example/other", "ftp://holt.example/pair"):
            with self.subTest(url=url):
                self.assertEqual(self.run_cli("pair", url, "X")[0], holt_usage.EXIT_USAGE)
        self.assertEqual(holt_usage.origin_of("https://Holt.example.ts.net/pair"), "https://holt.example.ts.net")
        self.assertEqual(self.fake.requests, [])

    def test_after_revocation_the_push_says_so_and_sends_nothing_more(self) -> None:
        self.pair()
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        self.fake.secret = "r" * 43  # Holt no longer knows the old session.
        code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertIn("device revoked, pair again", err)
        self.assertFalse(self.state_file().exists())
        self.assertFalse((self.home / ".holt" / "usage-session").exists())
        sent = len(self.fake.requests)
        code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertIn("device revoked, pair again", err)
        self.assertEqual(len(self.fake.requests), sent)

    def test_an_unreachable_holt_exits_0_with_one_line(self) -> None:
        self.pair()
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        self.fake.close()
        code, out, err = self.run_cli("push")
        self.assertEqual(code, 0)
        self.assertEqual(err, "")
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertIn("not reachable", out)
        self.assertFalse(self.state_file().exists())

    def test_a_redirect_is_not_followed(self) -> None:
        self.pair()
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        self.fake.statuses = [303]
        code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertEqual(len(self.fake.ingests()), 1)

    def test_a_secret_file_others_can_read_is_refused(self) -> None:
        self.pair()
        os.chmod(self.home / ".holt" / "usage-session", 0o644)
        code, _, err = self.run_cli("push")
        self.assertEqual(code, 1)
        self.assertIn("chmod 600", err)
        self.assertNotIn(SECRET, err)


class KeychainTest(PushTestBase):
    def test_the_secret_reaches_security_on_stdin_only(self) -> None:
        calls: list[dict] = []

        def fake_run(argv, input=None, **_kwargs):
            calls.append({"argv": list(argv), "input": input})
            stdout = SECRET + "\n" if "find-generic-password" in argv else ""
            return subprocess.CompletedProcess(argv, 0, stdout, "")

        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        with mock.patch.object(sys, "platform", "darwin"), mock.patch.object(
            holt_usage.subprocess, "run", fake_run
        ):
            self.pair()
            code, out, err = self.run_cli("push")
        self.assertEqual(code, 0, err)
        self.assertFalse((self.home / ".holt" / "usage-session").exists())
        self.assertTrue(calls)
        for call in calls:
            self.assertEqual(call["argv"][0], "/usr/bin/security")
            self.assertNotIn(SECRET, " ".join(call["argv"]))
        add = [c for c in calls if c["argv"] == ["/usr/bin/security", "-i"]]
        self.assertEqual(len(add), 1)
        self.assertIn(f"-w {SECRET}\n", add[0]["input"])
        self.assertIn(f"-a {self.fake.origin} -s holt-usage", add[0]["input"])
        self.assertEqual(len(self.fake.ingests()), 1)


class ProcessTest(PushTestBase):
    def test_the_secret_is_in_no_command_line_or_environment_while_pushing(self) -> None:
        self.pair()
        write_logs(self.home, cwd="/work/a", base_ms=self.now_ms - 3_600_000)
        self.fake.hold = threading.Event()
        env = {"HOME": str(self.home), "PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        child = subprocess.Popen(
            [str(WRAPPER_PATH), "usage", "push"], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            self.assertTrue(self.fake.arrived.wait(30), "the push did not arrive")
            seen = []
            for pid in os.listdir("/proc"):
                if not pid.isdigit():
                    continue
                for name in ("cmdline", "environ"):
                    with contextlib.suppress(OSError):
                        data = Path("/proc", pid, name).read_bytes()
                        seen.append(pid)
                        self.assertNotIn(SECRET.encode(), data, f"/proc/{pid}/{name}")
            self.assertIn(str(child.pid), seen)
        finally:
            self.fake.hold.set()
            out, err = child.communicate(timeout=30)
        self.assertEqual(child.returncode, 0, err)
        self.assertNotIn(SECRET.encode(), out + err)


@unittest.skipUnless(sys.platform.startswith("linux"), "agentctl runs on the Linux box")
class ParityTest(unittest.TestCase):
    """The same log through `agentctl usage-read` and `holt usage push --dry-run` gives the same records."""

    def test_same_records_through_both_paths(self) -> None:
        agentctl = _load("agentctl_for_push", AGENTCTL_PATH)
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            home = base / "home"
            (base / "tmux").mkdir(mode=0o700)
            (base / "state").mkdir(mode=0o700)
            (home / ".claude" / "projects").mkdir(parents=True)
            (home / ".claude" / "holt-sessions").mkdir()
            (home / ".codex" / "sessions").mkdir(parents=True)
            session_dir = "/srv/agent/oss-contrib/owner__parity"
            patches = [
                mock.patch.object(agentctl, "TMUX_SOCKET_DIR", str(base / "tmux")),
                mock.patch.object(agentctl, "USAGE_STATE_DIR", str(base / "state")),
                mock.patch.object(agentctl, "USAGE_SOCKET", str(base / "missing.sock")),
                mock.patch.object(agentctl, "USAGE_UNIT", str(base / "missing.service")),
                mock.patch.object(agentctl, "CLAUDE_PROJECTS_DIR", str(home / ".claude" / "projects")),
                mock.patch.object(agentctl, "CLAUDE_HOOK_SESSIONS_DIR", str(home / ".claude" / "holt-sessions")),
                mock.patch.object(agentctl, "CODEX_SESSIONS_DIR", str(home / ".codex" / "sessions")),
                mock.patch.dict(os.environ, {"HOME": str(home)}),
                # The same file, loaded once: a checkout made with umask 002 is group-writable,
                # which agentctl's installed-file check refuses.
                mock.patch.object(agentctl, "_USAGE_EXTRACT_MOD", _load("usage_extract_agentctl", EXTRACT_PATH)),
            ]
            for patch in patches:
                patch.start()
                self.addCleanup(patch.stop)
            agentctl.write_session_meta("holt-0a1b2c3d", session_dir, "claude")
            write_logs(home, cwd=session_dir, base_ms=int(time.time() * 1000) + 2000)

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(agentctl.main(["usage-read", "0a1b2c3d", ""]), 0)
            box = json.loads(out.getvalue())

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(holt_usage.main(["usage", "push", "--dry-run"]), 0)
            pushed = [json.loads(line) for line in out.getvalue().splitlines()]
            key = lambda r: (r["provider"], r["dedupe_id"])  # noqa: E731
            records = sorted((r for b in pushed for r in b["records"]), key=key)
            self.assertEqual(records, sorted(box["records"], key=key))
            self.assertEqual(len(records), 4)
            limits = [r for b in pushed for r in b["limits"]]
            self.assertEqual(limits, [holt_usage.project_limit(r) for r in box["limits"]])


if __name__ == "__main__":
    unittest.main()
