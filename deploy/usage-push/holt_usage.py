#!/usr/bin/env python3
"""holt usage: send this device's Claude Code and Codex usage counts to Holt.

Runs on the owner's laptop (macOS or Linux), never on the mini PC's service
accounts. See docs/usage-import.md.

    holt usage pair <pairing-url> [<code>]
    holt usage push [--since 14d] [--dry-run] [--once]
    holt usage push --show-schema

Records are built by deploy/agentctl/usage_extract.py, the same file the mini
PC's usage broker runs, imported from disk (not copied). Each record and each
Codex limit reading is then rebuilt from the fixed field lists below, so a
field the parser might gain later is never sent without a change here and on
the server, which rejects unknown fields.

Python 3.9 or newer, standard library only.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime
import fnmatch
import getpass
import importlib.util
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

if sys.version_info < (3, 9):  # pragma: no cover - checked by hand on old Pythons
    sys.stderr.write("holt usage needs Python 3.9 or newer\n")
    sys.exit(1)

# What is sent, and only this (docs/usage-import.md).
RECORD_FIELDS = (
    "ts",
    "provider",
    "model",
    "native_session_id",
    "dedupe_id",
    "service_tier",
    "input_tokens",
    "cache_read_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "output_tokens",
    "reasoning_tokens",
    "web_search_requests",
    "cache_split_assumed",
    "parser_version",
)
LIMIT_FIELDS = ("observed_at", "window", "window_minutes", "used_percent", "resets_at", "plan_type")
NOT_SENT = (
    "prompt and answer text",
    "tool input and output",
    "file paths and the working directory",
    "project, repository and branch names",
    "git data",
    "session titles and summaries",
    "Codex credits",
    "this machine's name (Holt uses the label chosen at pairing)",
)

MAX_RECORDS = 500
MAX_LIMITS = 100
MAX_BODY_BYTES = 256 * 1024
# Room for the envelope and rounding; the extractor's byte count is an upper bound per record.
BODY_BUDGET_BYTES = MAX_BODY_BYTES - 1024
FIRST_RUN_DAYS = 35
HTTP_TIMEOUT_SECONDS = 30
SESSION_COOKIE = "__Host-holt_session"
SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
KEYCHAIN_SERVICE = "holt-usage"
SECURITY = "/usr/bin/security"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
ROLLOUT_RE = re.compile(r"^rollout-[0-9T:.-]+-[0-9a-f-]{36}$")
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

EXIT_USAGE = 64
REVOKED = "device revoked, pair again"


class Failure(Exception):
    """A problem to report in one line, with the exit status to use."""

    def __init__(self, message: str, code: int = 1) -> None:
        super().__init__(message)
        self.code = code


# --- Paths ---------------------------------------------------------------


def holt_dir() -> str:
    return os.path.join(os.path.expanduser("~"), ".holt")


def state_path() -> str:
    return os.path.join(holt_dir(), "usage-state.json")


def pairing_path() -> str:
    return os.path.join(holt_dir(), "usage-pair.json")


def config_path() -> str:
    return os.path.join(holt_dir(), "usage.toml")


def claude_root() -> str:
    return os.path.join(os.path.expanduser("~"), ".claude", "projects")


def codex_root() -> str:
    return os.path.join(os.path.expanduser("~"), ".codex", "sessions")


def ensure_private_dir() -> str:
    """~/.holt, mode 0700, owned by this user, not a symlink."""
    path = holt_dir()
    with contextlib.suppress(FileExistsError):
        os.mkdir(path, 0o700)
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise Failure(f"{path} must be a directory owned by you")
    if info.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path


def write_private_file(path: str, data: bytes) -> None:
    """Writes `data` to `path` with mode 0600 from the start, through a temp file and rename."""
    directory = os.path.dirname(path)
    tmp = os.path.join(directory, f".tmp-{secrets.token_hex(6)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        view = memoryview(data)
        while view:
            view = view[os.write(fd, view) :]
        os.fsync(fd)
    except BaseException:
        os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    os.close(fd)
    os.replace(tmp, path)


def read_private_file(path: str, limit: int = 4 * 1024 * 1024) -> bytes | None:
    """The file's bytes, or None when it is missing. Refuses one others can read or write."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise Failure(f"{path} must be a regular file owned by you")
        if info.st_mode & 0o077:
            raise Failure(f"{path} is readable by others; run: chmod 600 {path}")
        chunks = []
        remaining = limit
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def read_json(path: str) -> dict[str, Any] | None:
    data = read_private_file(path)
    if data is None:
        return None
    try:
        value = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as error:
        raise Failure(f"{path} is not valid JSON") from error
    if not isinstance(value, dict):
        raise Failure(f"{path} is not a JSON object")
    return value


def write_json(path: str, value: dict[str, Any]) -> None:
    ensure_private_dir()
    write_private_file(path, (json.dumps(value, indent=1, sort_keys=True) + "\n").encode("utf-8"))


# --- The parser ----------------------------------------------------------


def extractor_candidates() -> list[str]:
    here = os.path.dirname(os.path.realpath(__file__))
    return [
        # Installed next to this file (docs/usage-import.md, "Install").
        os.path.join(here, "usage_extract.py"),
        # Run from a checkout of the Holt repository.
        os.path.join(os.path.dirname(here), "agentctl", "usage_extract.py"),
    ]


def load_extractor():
    """Imports usage_extract.py from disk. Refuses one that anybody may write or another user owns."""
    for candidate in extractor_candidates():
        try:
            info = os.stat(candidate)
        except OSError:
            continue
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_mode & 0o002
            or info.st_uid not in (os.geteuid(), 0)
        ):
            raise Failure(f"{candidate} must be a regular file owned by you or root, not world-writable")
        spec = importlib.util.spec_from_file_location("usage_extract", candidate)
        if spec is None or spec.loader is None:
            break
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    raise Failure("usage_extract.py was not found next to holt_usage.py (see docs/usage-import.md)")


def project_record(record: dict[str, Any]) -> dict[str, Any]:
    """The record with exactly RECORD_FIELDS. A missing or extra field is a bug, not data."""
    if set(record) != set(RECORD_FIELDS):
        raise Failure("usage_extract.py returned unexpected record fields; nothing was sent")
    return {key: record[key] for key in RECORD_FIELDS}


def project_limit(reading: dict[str, Any]) -> dict[str, Any]:
    """The Codex reading with exactly LIMIT_FIELDS (credits are dropped)."""
    if not set(LIMIT_FIELDS) <= set(reading):
        raise Failure("usage_extract.py returned unexpected limit fields; nothing was sent")
    return {key: reading[key] for key in LIMIT_FIELDS}


# --- Settings ------------------------------------------------------------

_STRING_RE = re.compile(r'"((?:[^"\\\n]|\\.)*)"|\'([^\'\n]*)\'')


def _strip_comment(line: str) -> str:
    """The line without a trailing # comment that is outside a string."""
    quote = ""
    escaped = False
    for index, char in enumerate(line):
        if quote:
            if escaped:
                escaped = False
            elif char == "\\" and quote == '"':
                escaped = True
            elif char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char == "#":
            return line[:index]
    return line


def parse_settings(text: str) -> dict[str, Any]:
    """
    The settings in usage.toml. Only `exclude_path_globs = ["...", ...]` is
    known. Uses tomllib when this Python has it (3.11+), and a small parser for
    that one key otherwise.
    """
    try:
        import tomllib  # type: ignore[import-not-found]
    except ImportError:
        tomllib = None
    if tomllib is not None:
        try:
            parsed = tomllib.loads(text)
        except tomllib.TOMLDecodeError as error:
            raise Failure(f"usage.toml: {error}") from error
    else:
        parsed = _parse_settings_fallback(text)
    unknown = sorted(set(parsed) - {"exclude_path_globs"})
    if unknown:
        raise Failure(f"usage.toml: unknown setting {unknown[0]}")
    globs = parsed.get("exclude_path_globs", [])
    if not isinstance(globs, list) or not all(isinstance(item, str) and item for item in globs):
        raise Failure("usage.toml: exclude_path_globs must be a list of non-empty strings")
    return {"exclude_path_globs": globs}


def _parse_settings_fallback(text: str) -> dict[str, Any]:
    body = "\n".join(_strip_comment(line) for line in text.splitlines()).strip()
    if not body:
        return {}
    match = re.fullmatch(r"([A-Za-z0-9_-]+)\s*=\s*\[(.*)\]", body, re.DOTALL)
    if match is None:
        raise Failure("usage.toml: expected exclude_path_globs = [\"...\", ...]")
    items: list[str] = []
    rest = match.group(2)
    position = 0
    for found in _STRING_RE.finditer(rest):
        if rest[position : found.start()].strip(" \t\r\n,"):
            raise Failure("usage.toml: exclude_path_globs must be a list of strings")
        if found.group(1) is not None:
            try:
                items.append(json.loads(f'"{found.group(1)}"'))
            except ValueError as error:
                raise Failure("usage.toml: bad escape in a string") from error
        else:
            items.append(found.group(2))
        position = found.end()
    if rest[position:].strip(" \t\r\n,"):
        raise Failure("usage.toml: exclude_path_globs must be a list of strings")
    return {match.group(1): items}


def load_settings() -> dict[str, Any]:
    try:
        with open(config_path(), encoding="utf-8") as handle:
            text = handle.read(1024 * 1024)
    except FileNotFoundError:
        return {"exclude_path_globs": []}
    return parse_settings(text)


def is_excluded(path: str, globs: list[str]) -> bool:
    """True when the log file or a folder above it matches one of the globs."""
    patterns = [os.path.expanduser(glob) for glob in globs]
    candidates = [path]
    parent = os.path.dirname(path)
    while parent and parent != os.path.dirname(parent):
        candidates.append(parent)
        parent = os.path.dirname(parent)
    return any(fnmatch.fnmatchcase(c, p) for c in candidates for p in patterns)


# --- The session secret --------------------------------------------------


class FileStore:
    """~/.holt/usage-session, mode 0600 from the moment it exists (Linux)."""

    def path(self) -> str:
        return os.path.join(holt_dir(), "usage-session")

    def save(self, origin: str, secret: str) -> None:
        ensure_private_dir()
        write_private_file(self.path(), secret.encode("ascii"))

    def load(self, origin: str) -> str | None:
        data = read_private_file(self.path(), 256)
        return None if data is None else data.decode("ascii", "replace").strip()

    def delete(self, origin: str) -> None:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(self.path())


class KeychainStore:
    """
    The macOS login keychain. The secret goes to `security` on its standard
    input (`security -i` reads commands from it), never on a command line,
    where any process could read it.
    """

    def _run(self, args: list[str], stdin: str | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [SECURITY, *args],
            input=stdin,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

    def save(self, origin: str, secret: str) -> None:
        command = (
            f"add-generic-password -U -a {_keychain_word(origin)} -s {KEYCHAIN_SERVICE} "
            f"-l {KEYCHAIN_SERVICE} -w {secret}\n"
        )
        result = self._run(["-i"], command)
        if result.returncode != 0:
            raise Failure("could not store the session in the login keychain")

    def load(self, origin: str) -> str | None:
        result = self._run(
            ["find-generic-password", "-a", origin, "-s", KEYCHAIN_SERVICE, "-w"]
        )
        if result.returncode != 0:
            return None
        return result.stdout.strip()

    def delete(self, origin: str) -> None:
        self._run(["delete-generic-password", "-a", origin, "-s", KEYCHAIN_SERVICE])


def _keychain_word(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9:/._\[\]-]+", value):
        raise Failure("the pairing URL has characters the keychain command cannot take")
    return value


def secret_store():
    return KeychainStore() if sys.platform == "darwin" else FileStore()


# --- HTTP ----------------------------------------------------------------


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an answer, never followed: the session must not go anywhere else."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        return None


def _opener() -> urllib.request.OpenerDirector:
    # No proxies from the environment: the session goes to the owner's Holt only.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def origin_of(url: str) -> str:
    """The origin of a pairing URL. HTTPS, or HTTP on a loopback address only."""
    parsed = urllib.parse.urlsplit(url.strip())
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password or parsed.query or parsed.fragment or not host:
        raise Failure("the pairing URL must look like https://holt.example.ts.net/pair", EXIT_USAGE)
    if parsed.path not in ("", "/", "/pair"):
        raise Failure("the pairing URL must look like https://holt.example.ts.net/pair", EXIT_USAGE)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and host in LOOPBACK_HOSTS):
        raise Failure("the pairing URL must use https", EXIT_USAGE)
    try:
        port = parsed.port
    except ValueError as error:
        raise Failure("the pairing URL has a bad port", EXIT_USAGE) from error
    shown = f"[{host}]" if ":" in host else host
    return f"{parsed.scheme}://{shown}" + ("" if port is None else f":{port}")


def post_json(
    origin: str, path: str, body: bytes, secret: str | None = None
) -> tuple[int, dict[str, Any] | None, Any]:
    """POSTs `body` and returns (status, JSON body or None, headers). Raises OSError when unreachable."""
    headers = {
        "Origin": origin,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "holt-usage/1",
    }
    if secret is not None:
        headers["Cookie"] = f"{SESSION_COOKIE}={secret}"
    request = urllib.request.Request(origin + path, data=body, headers=headers, method="POST")
    try:
        response = _opener().open(request, timeout=HTTP_TIMEOUT_SECONDS)
    except urllib.error.HTTPError as error:
        status, raw, response_headers = error.code, error.read(65536), error.headers
        error.close()
    else:
        with response:
            status, raw, response_headers = response.status, response.read(65536), response.headers
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except (UnicodeDecodeError, ValueError):
        parsed = None
    return status, parsed if isinstance(parsed, dict) else None, response_headers


def secret_from_headers(headers: Any) -> str | None:
    for value in headers.get_all("Set-Cookie") or []:
        name, _, rest = value.partition("=")
        if name.strip() == SESSION_COOKIE:
            secret = rest.split(";", 1)[0].strip()
            return secret if SECRET_RE.fullmatch(secret) else None
    return None


# --- Commands ------------------------------------------------------------


def cmd_pair(url: str, code: str | None) -> int:
    origin = origin_of(url)
    if code is None:
        code = getpass.getpass("Pairing code: ")
    code = code.strip()
    if not code or len(code) > 64:
        raise Failure("enter the code holt-admin printed", EXIT_USAGE)
    body = json.dumps({"code": code, "scope": "usage:push"}).encode("utf-8")
    try:
        status, answer, headers = post_json(origin, "/api/pair", body)
    except OSError as error:
        raise Failure(f"Holt is not reachable at {origin} (is Tailscale on?)") from error
    if status == 429:
        raise Failure("too many failed attempts; wait 10 minutes, then try again")
    if status == 403:
        raise Failure("Holt refused this device: sign it in to Tailscale as the owner")
    if status != 200:
        raise Failure(
            "that code did not work. On the mini PC run: "
            "sudo -u holt holt-admin pair --scope usage:push --label <name>"
        )
    secret = secret_from_headers(headers)
    if secret is None or answer is None or answer.get("scope") != "usage:push":
        raise Failure("Holt did not grant a usage:push session; nothing was stored")
    secret_store().save(origin, secret)
    write_json(pairing_path(), {"origin": origin})
    print(f"Paired with {origin}. Check what would be sent: holt usage push --dry-run")
    return 0


def parse_since(value: str, now_ms: int) -> int:
    match = re.fullmatch(r"(\d{1,4})([dh])", value)
    if match is not None:
        unit = 86_400_000 if match.group(2) == "d" else 3_600_000
        return now_ms - int(match.group(1)) * unit
    try:
        day = datetime.date.fromisoformat(value)
    except ValueError as error:
        raise Failure("--since takes 14d, 12h or a date like 2026-12-01", EXIT_USAGE) from error
    return int(datetime.datetime(day.year, day.month, day.day, tzinfo=datetime.timezone.utc).timestamp() * 1000)


def _list_dir(path: str) -> list[str]:
    try:
        return sorted(os.listdir(path))
    except OSError:
        return []


def _is_dir(path: str) -> bool:
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def discover_logs() -> list[tuple[str, str]]:
    """(state key, path) of every Claude Code and Codex log, oldest folders first."""
    found: list[tuple[str, str]] = []
    claude = claude_root()
    for project in _list_dir(claude):
        project_dir = os.path.join(claude, project)
        if not _is_dir(project_dir):
            continue
        for name in _list_dir(project_dir):
            path = os.path.join(project_dir, name)
            if name.endswith(".jsonl"):
                found.append((f"claude:{project}/{name}", path))
            elif UUID_RE.fullmatch(name) and _is_dir(path):
                subagents = os.path.join(path, "subagents")
                if not _is_dir(subagents):
                    continue
                for sub in _list_dir(subagents):
                    if sub.endswith(".jsonl"):
                        found.append(
                            (f"claude:{project}/{name}/subagents/{sub}", os.path.join(subagents, sub))
                        )
    codex = codex_root()

    def walk(directory: str, relative: str, depth: int) -> None:
        for name in _list_dir(directory):
            path = os.path.join(directory, name)
            rel = f"{relative}/{name}" if relative else name
            if depth < 3 and re.fullmatch(r"\d{2,4}", name) and _is_dir(path):
                walk(path, rel, depth + 1)
            elif depth == 3 and name.startswith("rollout-") and name.endswith(".jsonl"):
                found.append((f"codex:{rel}", path))

    walk(codex, "", 0)
    return found


def _fallback_session_id(path: str) -> str:
    stem = os.path.basename(path)[: -len(".jsonl")]
    return stem if UUID_RE.fullmatch(stem) or ROLLOUT_RE.fullmatch(stem) else "unknown"


class Pusher:
    """Reads the logs into batches and sends each, advancing offsets only on Holt's 200."""

    def __init__(self, extractor, *, dry_run: bool, once: bool, min_ts_ms: int, origin: str | None,
                 secret: str | None, state: dict[str, Any]) -> None:
        self.extractor = extractor
        self.dry_run = dry_run
        self.once = once
        self.min_ts_ms = min_ts_ms
        self.origin = origin
        self.secret = secret
        self.state = state
        # Progress read but not yet confirmed: the state used to read the next chunk of each file.
        self.work: dict[str, dict[str, Any]] = {}
        self.pending: dict[str, dict[str, Any]] = {}
        self.records: list[dict[str, Any]] = []
        self.limits: list[dict[str, Any]] = []
        self.batch_bytes = 0
        self.sent_batches = 0
        self.totals = {"inserted": 0, "updated": 0, "duplicate": 0, "rejected": 0}
        self.stopped = False

    def entry_for(self, key: str, info: os.stat_result) -> dict[str, Any]:
        previous = self.work.get(key) or self.state["files"].get(key)
        if (
            isinstance(previous, dict)
            and previous.get("dev") == info.st_dev
            and previous.get("ino") == info.st_ino
            and isinstance(previous.get("offset"), int)
            and 0 <= previous["offset"] <= info.st_size
        ):
            return previous
        return {"dev": info.st_dev, "ino": info.st_ino, "offset": 0, "parser": None}

    def read_file(self, key: str, path: str) -> None:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            return
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
                return
            entry = self.entry_for(key, info)
            if entry["offset"] == info.st_size:
                return
            if entry["offset"] == 0 and info.st_mtime * 1000 < self.min_ts_ms:
                return
            while not self.stopped:
                room_records = MAX_RECORDS - len(self.records)
                room_limits = MAX_LIMITS - len(self.limits)
                budget = BODY_BUDGET_BYTES - self.batch_bytes
                if room_records <= 0 or room_limits <= 0 or budget <= 0:
                    self.flush()
                    continue
                out = self.extract_fitting(fd, entry, path, room_records, room_limits, budget)
                records = [project_record(r) for r in out["records"]]
                limits = [project_limit(r) for r in out["limits"]]
                if out["truncated"] and not records and not limits and out["offset"] == entry["offset"]:
                    if not self.records and not self.limits:
                        raise Failure("a log line yields more than one request can hold")
                    self.flush()
                    continue
                self.records.extend(records)
                self.limits.extend(limits)
                self.batch_bytes += int(out["response_bytes"])
                entry = {
                    "dev": info.st_dev,
                    "ino": info.st_ino,
                    "offset": int(out["offset"]),
                    "parser": out["state"],
                }
                self.work[key] = entry
                self.pending[key] = entry
                if not out["truncated"]:
                    return
                self.flush()
        finally:
            os.close(fd)

    def extract_fitting(self, fd: int, entry: dict[str, Any], path: str, room_records: int,
                        room_limits: int, budget: int) -> dict[str, Any]:
        """
        The longest run of lines whose records fit `room_records` and whose limit
        readings fit `room_limits`. The parser caps both together, so a run that
        has too many readings is cut by searching for the largest cap that fits.
        """

        def run(cap: int) -> dict[str, Any]:
            return self.extractor.extract_from_fd(
                fd,
                offset=entry["offset"],
                state=entry["parser"],
                min_ts_ms=self.min_ts_ms,
                fallback_session_id=_fallback_session_id(path),
                max_records=cap,
                max_bytes=budget,
            )

        out = run(room_records)
        if len(out["limits"]) <= room_limits:
            return out
        # A cap of min(room_records, room_limits) always fits; find the largest that does.
        low, high = min(room_records, room_limits), room_records - 1
        best = run(low)
        while low < high:
            middle = (low + high + 1) // 2
            candidate = run(middle)
            if len(candidate["limits"]) <= room_limits:
                low, best = middle, candidate
            else:
                high = middle - 1
        return best

    def body(self) -> bytes:
        return json.dumps({"records": self.records, "limits": self.limits}).encode("utf-8")

    def flush(self) -> None:
        """Sends the batch (or prints it, for --dry-run) and starts the next one."""
        if self.stopped:
            return
        if self.records or self.limits:
            payload = self.body()
            if self.dry_run:
                sys.stdout.write(payload.decode("utf-8") + "\n")
            else:
                self.send(payload)
                self.sent_batches += 1
                if self.once:
                    self.stopped = True
        if not self.dry_run and self.pending:
            self.state["files"].update(self.pending)
            write_json(state_path(), self.state)
        self.pending = {}
        self.records = []
        self.limits = []
        self.batch_bytes = 0

    def send(self, payload: bytes) -> None:
        assert self.origin is not None and self.secret is not None
        if len(payload) > MAX_BODY_BYTES:
            raise Failure("a batch came out larger than 256 KiB; nothing was sent")
        sent_before = "" if self.sent_batches == 0 else " The batches before it were saved."
        try:
            status, answer, _ = post_json(self.origin, "/api/usage/ingest", payload, self.secret)
        except OSError as error:
            raise Failure(
                f"Holt is not reachable at {self.origin} (is Tailscale on?). "
                f"The rest is sent on the next run.{sent_before}",
                0,
            ) from error
        if status == 401:
            mark_revoked(self.origin)
            raise Failure(REVOKED)
        if status == 403:
            raise Failure("Holt refused this device: sign it in to Tailscale as the owner")
        if status == 429:
            raise Failure(f"Holt asks this device to wait; the rest is sent on the next run.{sent_before}", 0)
        if status in (400, 413):
            raise Failure(f"Holt refused the batch ({status}); update holt usage. Nothing was lost.")
        if status != 200 or answer is None:
            raise Failure(f"Holt answered {status}; nothing was lost, the next run repeats it.{sent_before}")
        for key in self.totals:
            value = answer.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                self.totals[key] += value


def mark_revoked(origin: str) -> None:
    """Forgets the session and remembers why, so later runs send nothing until paired again."""
    secret_store().delete(origin)
    write_json(pairing_path(), {"origin": origin, "revoked": True})


def load_state() -> dict[str, Any]:
    state = read_json(state_path()) or {}
    files = state.get("files")
    floor = state.get("floor_ms")
    return {
        "version": 1,
        "files": files if isinstance(files, dict) else {},
        **({"floor_ms": floor} if isinstance(floor, int) and not isinstance(floor, bool) else {}),
    }


def cmd_push(since: str | None, dry_run: bool, once: bool) -> int:
    extractor = load_extractor()
    settings = load_settings()
    state = load_state()
    now_ms = int(time.time() * 1000)
    floor = state.get("floor_ms")
    if floor is None:
        floor = now_ms - FIRST_RUN_DAYS * 86_400_000
        state["floor_ms"] = floor
    min_ts_ms = floor if since is None else max(floor, parse_since(since, now_ms))
    origin: str | None = None
    secret: str | None = None
    if not dry_run:
        pairing = read_json(pairing_path())
        if pairing is None or not isinstance(pairing.get("origin"), str):
            raise Failure("this device is not paired. Run: holt usage pair <pairing-url> <code>")
        origin = pairing["origin"]
        if pairing.get("revoked") is True:
            raise Failure(REVOKED)
        secret = secret_store().load(origin)
        if secret is None or not SECRET_RE.fullmatch(secret):
            raise Failure(f"no session is stored for {origin}. Run: holt usage pair <pairing-url> <code>")
    pusher = Pusher(
        extractor,
        dry_run=dry_run,
        once=once,
        min_ts_ms=min_ts_ms,
        origin=origin,
        secret=secret,
        state=state,
    )
    globs = settings["exclude_path_globs"]
    for key, path in discover_logs():
        if pusher.stopped:
            break
        if is_excluded(path, globs):
            continue
        pusher.read_file(key, path)
    pusher.flush()
    if not dry_run:
        if pusher.sent_batches == 0:
            print("nothing new to send")
        else:
            t = pusher.totals
            print(
                f"sent {pusher.sent_batches} batch(es): {t['inserted']} inserted, {t['updated']} "
                f"updated, {t['duplicate']} duplicate, {t['rejected']} rejected"
            )
    return 0


def cmd_show_schema() -> int:
    print(
        json.dumps(
            {"records": list(RECORD_FIELDS), "limits": list(LIMIT_FIELDS), "not_sent": list(NOT_SENT)},
            indent=2,
        )
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="holt usage", description="Send usage counts to Holt.")
    commands = parser.add_subparsers(dest="command", required=True)
    pair = commands.add_parser("pair", help="pair this device with a code from holt-admin")
    pair.add_argument("url", help="the pairing URL, such as https://holt.example.ts.net/pair")
    pair.add_argument("code", nargs="?", help="the code (asked for when left out)")
    push = commands.add_parser("push", help="send new usage records and exit")
    push.add_argument("--since", help="only records newer than this (14d, 12h or a date)")
    push.add_argument("--dry-run", action="store_true", help="print what would be sent; send nothing")
    push.add_argument("--once", action="store_true", help="send at most one batch")
    push.add_argument("--show-schema", action="store_true", help="print the fields that are sent")
    return parser


def main(argv: list[str]) -> int:
    if not argv or argv[0] != "usage":
        sys.stderr.write("usage: holt usage {pair,push} ...\n")
        return EXIT_USAGE
    try:
        args = build_parser().parse_args(argv[1:])
    except SystemExit as exit_:
        return int(exit_.code or 0) and EXIT_USAGE
    try:
        if args.command == "pair":
            return cmd_pair(args.url, args.code)
        if args.show_schema:
            return cmd_show_schema()
        return cmd_push(args.since, args.dry_run, args.once)
    except Failure as failure:
        stream = sys.stdout if failure.code == 0 else sys.stderr
        stream.write(f"holt usage: {failure}\n")
        return failure.code
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
