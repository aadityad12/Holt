#!/usr/bin/python3 -I
"""Arena run broker, run only by holt-arena.service, with a separate mount and PID namespace per phase."""

import base64
import contextlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import pwd
import re
import selectors
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time

SOCKET_DIR = Path("/srv/holt/arena")
STAGING = Path("/srv/holt/arena-input")
LOGS = Path("/srv/holt/arena-logs")
SCRATCH = Path("/tmp")
HOME = Path("/home/agent")
LOGIN_HOME = HOME
LIBEXEC = Path("/usr/local/libexec/holt")
CLI = Path("/opt/holt/agent-cli")
NODE = "/usr/bin/node"
BWRAP = "/usr/bin/bwrap"
TASKS_MODULE = "/opt/holt/app/server/dist/arena/tasks.js"
CLAUDE_SETTINGS = Path("/etc/claude-code")
GUARD = Path("/usr/local/lib/holt/guard")
CODEX_POLICY = Path("/usr/local/lib/holt/codex")
GEMINI_POLICY = Path("/usr/local/lib/holt/gemini")
# Run in both sandboxes by check_sandbox: nothing but itself in /proc, and no tasks in sight.
PROBE = (
    'const { existsSync, readdirSync } = require("node:fs");'
    'const pids = readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));'
    'process.exit(pids.join() === "1" && !existsSync("/srv") && !existsSync("/opt/holt/app") ? 0 : 1);'
)
MAX_REQUEST = 10 * 1024 * 1024
LOGIN_MARGIN = 600
WORKSPACE = "/workspace"
SESSION_ID = re.compile(r"holt-[0-9a-f]{8}")
NAME = re.compile(r"[a-z][a-z0-9_-]{0,63}")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?")
EFFORTS = (None, "low", "medium", "high", "xhigh", "max")


class Disconnected(Exception):
    pass


class LoginUnavailable(Exception):
    pass


def reply(conn, kind, **fields):
    conn.sendall((json.dumps({"type": kind, **fields}) + "\n").encode())


def request(conn, limit):
    data = bytearray()
    while len(data) < limit:
        part = conn.recv(min(65536, limit - len(data)))
        if not part:
            raise Disconnected
        data.extend(part)
        if b"\n" in part:
            if not data.endswith(b"\n") or data.count(b"\n") != 1:
                raise ValueError("expected one request line")
            return json.loads(data)
    raise ValueError("request too large")


def safe_text(value, maximum):
    return isinstance(value, str) and "\0" not in value and len(value.encode()) <= maximum


def start_request(msg):
    if not isinstance(msg, dict) or set(msg) != {
        "tool", "model", "effort", "instructions", "prompt", "skills", "helpers", "seconds"
    }:
        raise ValueError("bad recipe")
    if (
        msg["tool"] not in ("claude", "codex", "gemini")
        or not isinstance(msg["model"], str) or not MODEL.fullmatch(msg["model"])
        or msg["model"] == "default"
        or msg["effort"] not in EFFORTS
        or not safe_text(msg["instructions"], 1024 * 1024)
        or not safe_text(msg["prompt"], 65536)
        or type(msg["seconds"]) != int or not 30 <= msg["seconds"] <= 7200
    ):
        raise ValueError("bad recipe")
    skills = msg["skills"]
    if not isinstance(skills, list) or len(skills) > 32:
        raise ValueError("bad skills")
    paths = set()
    total = 0
    for file in skills:
        if not isinstance(file, dict) or set(file) != {"path", "content"}:
            raise ValueError("bad skill")
        path, content = file["path"], file["content"]
        if not safe_text(path, 960) or not safe_text(content, 256 * 1024):
            raise ValueError("bad skill")
        parts = path.split("/")
        if (
            len(parts) < 2 or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", parts[0])
            or any(part in ("", ".", "..", ".git") for part in parts)
            or any(len(part.encode()) > 255 for part in parts)
            or re.search(r"[\x00-\x1f\x7f-\x9f\\]", path) or path in paths
        ):
            raise ValueError("bad skill path")
        paths.add(path)
        total += len(content.encode())
    if total > 1024 * 1024:
        raise ValueError("skills too large")
    for path in paths:
        parts = path.split("/")
        if parts[0].lower() == "synced" or f"{parts[0]}/SKILL.md" not in paths or any(
            "/".join(parts[:i]) in paths for i in range(1, len(parts))
        ):
            raise ValueError("bad skill directory")
    helpers = msg["helpers"]
    if not isinstance(helpers, list) or len(helpers) > 16 or (helpers and msg["tool"] != "claude"):
        raise ValueError("bad helpers")
    names = set()
    for helper in helpers:
        if not isinstance(helper, dict) or set(helper) != {"name", "description", "model", "effort", "prompt"}:
            raise ValueError("bad helper")
        if (
            not isinstance(helper["name"], str) or not NAME.fullmatch(helper["name"])
            or helper["name"] in names
            or not isinstance(helper["model"], str) or not MODEL.fullmatch(helper["model"])
            or helper["model"] in ("inherit", "default")
            or helper["effort"] not in EFFORTS
            or not safe_text(helper["description"], 800)
            or not safe_text(helper["prompt"], 65536)
        ):
            raise ValueError("bad helper")
        names.add(helper["name"])
    return msg


def check_request(msg):
    if not isinstance(msg, dict) or set(msg) != {"check", "seconds"}:
        raise ValueError("bad check")
    argv = msg["check"]
    if (
        type(msg["seconds"]) != int or not 1 <= msg["seconds"] <= 60
        or not isinstance(argv, list) or not 1 <= len(argv) <= 32
        or not all(safe_text(arg, 4096) for arg in argv)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", argv[0])
    ):
        raise ValueError("bad check")
    return [f"/usr/bin/{argv[0]}", *argv[1:]], msg["seconds"]


def env(agent):
    return {
        "PATH": "/opt/holt/agent-cli/bin:/usr/bin:/bin" if agent else "/usr/bin:/bin",
        "HOME": str(HOME), "TMPDIR": "/tmp", "USER": "agent", "LOGNAME": "agent",
        "LANG": "C.UTF-8", "SHELL": "/bin/bash", "DISABLE_AUTOUPDATER": "1",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_COUNT": "2",
        "GIT_CONFIG_KEY_0": "core.hooksPath", "GIT_CONFIG_VALUE_0": "/dev/null",
        "GIT_CONFIG_KEY_1": "core.fsmonitor", "GIT_CONFIG_VALUE_1": "false",
    }


def sandbox(workspace, program, *, home=None, logs=None, tool=None):
    agent = home is not None
    args = [
        BWRAP, "--unshare-all", "--unshare-user", "--new-session", "--die-with-parent", "--as-pid-1",
        "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev",
        "--perms", "1777", "--tmpfs", "/tmp", "--symlink", "/tmp", "/var/tmp",
        "--bind" if agent else "--ro-bind", str(workspace), WORKSPACE,
        "--chdir", WORKSPACE,
    ]
    if agent:
        args += ["--share-net", "--bind", str(home), str(HOME)]
        args += ["--ro-bind", str(CLI), "/opt/holt/agent-cli"]
        for path in ("/etc/ssl/certs", GUARD):
            args += ["--ro-bind", str(path), str(path)]
        if tool == "codex":
            args += ["--ro-bind", str(CODEX_POLICY), str(CODEX_POLICY),
                     "--ro-bind", str(CODEX_POLICY), "/etc/codex"]
        elif tool == "gemini":
            args += ["--ro-bind", str(GEMINI_POLICY), str(GEMINI_POLICY)]
        else:
            for path in (CLAUDE_SETTINGS, LIBEXEC / "holt-hook"):
                args += ["--ro-bind", str(path), str(path)]
        for name in ("hosts", "resolv.conf"):
            dest = f"/etc/{name}"
            args += ["--ro-bind", os.path.realpath(dest), dest]
        for filename in (
            "arena-runner.mjs", "chat-common.mjs", "chat-commands.mjs",
            "chat-claude.mjs", "chat-codex.mjs", "chat-gemini.mjs", "chat-gemini-tools.mjs",
        ):
            path = str(LIBEXEC / filename)
            args += ["--ro-bind", path, path]
        logdir = (
            ".claude/projects"
            if tool == "claude"
            else ".gemini/holt-usage"
            if tool == "gemini"
            else ".codex/sessions"
        )
        args += ["--bind", str(logs), str(HOME / logdir)]
    else:
        args += ["--disable-userns", "--tmpfs", str(HOME)]
    for path in ("/usr/bin", "/usr/lib", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf"):
        args += ["--ro-bind", path, path]
    for path in ("/bin", "/sbin", "/lib", "/lib64"):
        if os.path.islink(path):
            args += ["--symlink", os.readlink(path), path]
        elif os.path.isdir(path):
            args += ["--ro-bind", path, path]
    if os.path.isdir("/usr/lib64"):
        args += ["--ro-bind", "/usr/lib64", "/usr/lib64"]
    for key, value in env(agent).items():
        args += ["--setenv", key, value]
    return args, program


def read_login(directory, name):
    with contextlib.ExitStack() as stack:
        parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, parent)
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError("unsafe login file")
        data = handle.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("login file too large")
    return json.loads(data)


def jwt_expiry(token):
    # The provider verifies the token. We read exp only to bound its local lifetime.
    header, claims, sig = token.split(".")
    if not header or not sig or not re.fullmatch(r"[A-Za-z0-9_-]+", claims):
        raise ValueError("invalid access token")
    return json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))["exp"]


def access_login(tool, seconds):
    """Keep the real rotating grant outside the sandbox, including on an early 401."""
    try:
        if tool == "claude":
            data = read_login(LOGIN_HOME / ".claude", ".credentials.json")["claudeAiOauth"]
            access = {key: data[key] for key in ("accessToken", "expiresAt", "scopes")}
            if (
                not isinstance(access["scopes"], list)
                or "user:inference" not in access["scopes"]
                or type(access["expiresAt"]) not in (float, int)
            ):
                raise ValueError("not an OAuth login")
            token = access["accessToken"]
            expires = access["expiresAt"] / 1000
            login = {"claudeAiOauth": {
                **access, "refreshToken": None,
                **{key: data[key] for key in ("subscriptionType", "rateLimitTier") if key in data},
            }}
        else:
            data = read_login(LOGIN_HOME / ".codex", "auth.json")
            if data.get("auth_mode") not in (None, "chatgpt") or data.get("OPENAI_API_KEY"):
                raise ValueError("not a ChatGPT OAuth login")
            tokens = {key: data["tokens"][key] for key in ("access_token", "id_token", "account_id")}
            token = tokens["access_token"]
            expires = jwt_expiry(token)
            login = {"auth_mode": "chatgpt", "tokens": {**tokens, "refresh_token": ""},
                     "last_refresh": datetime.now(timezone.utc).isoformat()}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError):
        raise LoginUnavailable("login_unavailable") from None
    if not safe_text(token, 64 * 1024) or not token or type(expires) not in (float, int):
        raise LoginUnavailable("login_unavailable")
    if not time.time() + seconds + LOGIN_MARGIN < expires < float("inf"):
        raise LoginUnavailable("login_too_close_to_expiry")
    return login


GEMINI_REFRESH_KEYS = frozenset({"refresh_token", "refreshToken", "refresh-token"})
GEMINI_EXPIRY_KEYS = ("expiry_date", "expires_at", "expiresAt", "exp")


def _sanitize_gemini_value(value, seconds, found_expiry):
    """Strip refresh tokens recursively from JSON auth payloads and record earliest expiry."""
    if isinstance(value, list):
        return [_sanitize_gemini_value(item, seconds, found_expiry) for item in value]
    if not isinstance(value, dict):
        return value
    cleaned = {}
    for key, val in value.items():
        if key in GEMINI_REFRESH_KEYS:
            cleaned[key] = None
            continue
        if key in GEMINI_EXPIRY_KEYS and type(val) in (int, float):
            exp = val / 1000 if val > 10_000_000_000 else val
            if exp > 0:
                found_expiry.append(exp)
        cleaned[key] = _sanitize_gemini_value(val, seconds, found_expiry)
    return cleaned


def _copy_gemini_tree(src_root, dst_root, seconds):
    """Copy a Gemini config subtree safely, stripping refresh tokens from JSON files."""
    copied_any = False
    found_expiry = []
    for dirpath, dirnames, filenames in os.walk(src_root, followlinks=False):
        rel_dir = Path(dirpath).relative_to(src_root)
        # Never traverse symlinked directories.
        dirnames[:] = [d for d in dirnames if not (Path(dirpath) / d).is_symlink()]
        out_dir = dst_root / rel_dir
        out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        for name in filenames:
            src_path = Path(dirpath) / name
            try:
                fd = os.open(src_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError:
                continue
            with os.fdopen(fd, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                    raise LoginUnavailable("login_unavailable")
                raw = handle.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise LoginUnavailable("login_unavailable")
            out_path = out_dir / name
            if name.endswith(".json") or raw.lstrip().startswith((b"{", b"[")):
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    data = raw
                else:
                    sanitized = _sanitize_gemini_value(parsed, seconds, found_expiry)
                    data = json.dumps(sanitized).encode()
            else:
                data = raw
            with os.fdopen(os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as out:
                out.write(data)
            copied_any = True
    if found_expiry and not all(time.time() + seconds + LOGIN_MARGIN < exp < float("inf") for exp in found_expiry):
        raise LoginUnavailable("login_too_close_to_expiry")
    return copied_any


def prepare_home(home, msg):
    tool = msg["tool"]
    home.mkdir(mode=0o700)
    config = home / f".{tool}"
    config.mkdir(mode=0o700)
    if tool == "gemini":
        source_dir = LOGIN_HOME / ".gemini"
        if not source_dir.is_dir():
            raise LoginUnavailable("login_unavailable")
        copied = False
        for sub in ("antigravity", "antigravity-cli", "config"):
            src = source_dir / sub
            if src.is_dir() and not src.is_symlink():
                if _copy_gemini_tree(src, config / sub, msg["seconds"]):
                    copied = True
        oauth_file = source_dir / "oauth_creds.json"
        if oauth_file.exists() and not oauth_file.is_symlink():
            data = read_login(source_dir, "oauth_creds.json")
            found_expiry = []
            sanitized = _sanitize_gemini_value(data, msg["seconds"], found_expiry)
            if found_expiry and not all(
                time.time() + msg["seconds"] + LOGIN_MARGIN < exp < float("inf")
                for exp in found_expiry
            ):
                raise LoginUnavailable("login_too_close_to_expiry")
            with os.fdopen(
                os.open(config / "oauth_creds.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
                "w",
            ) as out:
                json.dump(sanitized, out)
            copied = True
        if not copied:
            raise LoginUnavailable("login_unavailable")
        (config / "holt-usage").mkdir(mode=0o700, exist_ok=True)
        skills = home / ".agents/skills"
        for file in msg["skills"]:
            path = skills / file["path"]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(file["content"])
        return
    login = access_login(tool, msg["seconds"])
    if tool == "claude":
        login_file = config / ".credentials.json"
        # Keep the OAuth profile metadata, omitting all project and MCP state.
        with contextlib.suppress(FileNotFoundError):
            original = read_login(LOGIN_HOME, ".claude.json")
            profile = {key: original[key] for key in ("oauthAccount", "hasCompletedOnboarding")
                       if key in original}
            (home / ".claude.json").write_text(json.dumps(profile))
        agents = {
            helper["name"]: {key: value for key, value in helper.items() if key != "name" and value is not None}
            for helper in msg["helpers"]
        }
        if agents:
            (config / "arena-agents.json").write_text(json.dumps(agents))
        skills = config / "skills"
    else:
        login_file = config / "auth.json"
        (config / "config.toml").write_text('cli_auth_credentials_store = "file"\n')
        skills = home / ".agents/skills"
    with os.fdopen(os.open(login_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
        json.dump(login, out)
    for file in msg["skills"]:
        path = skills / file["path"]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(file["content"])


def terminate(proc, pidfd):
    if pidfd is not None:
        # Wait for bwrap to reap PID 1. The kernel kills its namespace's other
        # processes before this wait can finish, including detached processes.
        with contextlib.suppress(ProcessLookupError):
            signal.pidfd_send_signal(pidfd, signal.SIGKILL)
    elif proc.poll() is None:
        proc.kill()
    proc.wait()


def phase(conn, command, seconds, *, payload=None, notify=None):
    """Returns (sandbox started, deadline, exit code). No command output escapes."""
    args, program = command
    with contextlib.ExitStack() as stack, selectors.DefaultSelector() as sel:
        sel.register(conn, selectors.EVENT_READ, "client")
        if sel.select(0):
            raise Disconnected
        status_r, status_w = os.pipe()
        gate_r, gate_w = os.pipe()
        status = stack.enter_context(os.fdopen(status_r, "rb", buffering=0))
        gate = stack.enter_context(os.fdopen(gate_w, "wb", buffering=0))
        stdin = subprocess.DEVNULL
        if payload is not None:
            stdin = stack.enter_context(os.fdopen(os.memfd_create("arena-request"), "w+b"))
            stdin.write(json.dumps(payload).encode())
            stdin.seek(0)
        try:
            proc = subprocess.Popen(
                [*args, "--json-status-fd", str(status_w), "--block-fd", str(gate_r), "--", *program],
                env={}, stdin=stdin, stdout=subprocess.PIPE if notify else subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, pass_fds=(status_w, gate_r),
            )
        finally:
            os.close(status_w)
            os.close(gate_r)
        pidfd = None
        records = bytearray()
        output = bytearray()
        events = 0
        code = None
        end = time.monotonic() + seconds
        try:
            sel.register(status, selectors.EVENT_READ, "status")
            if proc.stdout is not None:
                sel.register(proc.stdout, selectors.EVENT_READ, "output")
            while len(sel.get_map()) > 1:
                left = end - time.monotonic()
                if left <= 0:
                    return pidfd is not None, True, None
                for key, _ in sel.select(left):
                    if key.data == "client":
                        raise Disconnected
                    data = os.read(key.fd, 4096)
                    if not data:
                        sel.unregister(key.fileobj)
                        continue
                    buffer = records if key.data == "status" else output
                    buffer.extend(data)
                    while b"\n" in buffer:
                        idx = buffer.index(b"\n")
                        line = bytes(buffer[:idx])
                        del buffer[:idx + 1]
                        if key.data == "output":
                            events += 1
                            if events > 4096:
                                raise ValueError("too many run events")
                            remaining = end - time.monotonic()
                            if remaining <= 0:
                                return pidfd is not None, True, None
                            previous = conn.gettimeout()
                            try:
                                conn.settimeout(min(previous or remaining, remaining))
                                notify(line)
                            finally:
                                conn.settimeout(previous)
                            continue
                        record = json.loads(line)
                        if "child-pid" in record:
                            pid = record["child-pid"]
                            child = os.pidfd_open(pid)
                            with contextlib.ExitStack() as verification:
                                verification.callback(os.close, child)
                                # A setup failure can exit before the gate. Never
                                # signal a PID that was reused after that exit.
                                status_text = Path(f"/proc/{pid}/status").read_text()
                                if not re.search(rf"^PPid:\s+{proc.pid}$", status_text, re.MULTILINE):
                                    raise ValueError("sandbox child already exited")
                                verification.pop_all()
                            pidfd = child
                            # Keep the child at the exec gate until its PID is pinned.
                            gate.write(b"1")
                            gate.close()
                        elif "exit-code" in record:
                            code = record["exit-code"]
                    if len(buffer) > 4096:
                        raise ValueError("phase output exceeded limit")
            proc.wait()
            return code is not None, False, code
        finally:
            terminate(proc, pidfd)
            if pidfd is not None:
                os.close(pidfd)
            if proc.stdout is not None:
                proc.stdout.close()


def pinned_stage(session):
    if not SESSION_ID.fullmatch(session):
        raise ValueError("bad session")
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    with contextlib.ExitStack() as stack:
        uid = pwd.getpwnam("holt").pw_uid
        parent = os.open(STAGING, flags)
        stack.callback(os.close, parent)
        folder = os.open(session, flags, dir_fd=parent)
        try:
            for fd in (parent, folder):
                info = os.fstat(fd)
                if info.st_uid != uid or info.st_mode & 0o027:
                    raise ValueError("unsafe staging directory")
        except BaseException:
            os.close(folder)
            raise
        return folder


def copy_tests(folder, workspace):
    # The helper reads only from the pinned, Holt-owned staging area. Its cwd
    # and environment are independent of the agent's workspace.
    source = f"/proc/self/fd/{folder}/hidden"
    code = (
        f'import {{ copyHiddenTests }} from {json.dumps(TASKS_MODULE)}; '
        "await copyHiddenTests({hiddenTestsDir: process.argv[1], dir: process.argv[1]}, process.argv[2]);"
    )
    return subprocess.run(
        [NODE, "--input-type=module", "-e", code, source, str(workspace)],
        env={}, cwd="/", pass_fds=(folder,), stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False,
    ).returncode == 0


def remove_tree(path):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
    # The run has ended. Restore directory permissions and walk by fd so even
    # paths created via chdir or mkdirat beyond PATH_MAX can be removed.
    os.chmod(path, 0o700, follow_symlinks=False)
    fd = os.open(path, flags)
    try:
        stack = [(None, iter(os.listdir(fd)))]
        while stack:
            name, entries = stack[-1]
            entry = next(entries, None)
            if entry is None:
                stack.pop()
                if name is None:
                    break
                parent = os.open("..", flags, dir_fd=fd)
                os.close(fd)
                fd = parent
                os.rmdir(name, dir_fd=fd)
            elif stat.S_ISDIR(os.stat(entry, dir_fd=fd, follow_symlinks=False).st_mode):
                os.chmod(f"/proc/self/fd/{fd}/{entry}", 0o700, follow_symlinks=False)
                child = os.open(entry, flags, dir_fd=fd)
                os.close(fd)
                fd = child
                stack.append((entry, iter(os.listdir(fd))))
            else:
                os.unlink(entry, dir_fd=fd)
    finally:
        os.close(fd)
    os.rmdir(path)


def scratch_name(path):
    return re.fullmatch(r"holt-arena-[a-z0-9_]{8}", path.name)


def sweep():
    for path in SCRATCH.glob("holt-arena-*"):
        if scratch_name(path) and path.is_dir() and not path.is_symlink():
            remove_tree(path)
    now = time.time()
    for path in LOGS.glob("holt-*"):
        if SESSION_ID.fullmatch(path.name) and path.is_dir() and not path.is_symlink() and now - path.stat().st_mtime > 7 * 86400:
            remove_tree(path)


def check_claude_guard():
    path = CLAUDE_SETTINGS / "managed-settings.d/50-holt-guard.json"
    for file in (path, GUARD / "run-guard", GUARD / "guard.py"):
        info = file.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("untrusted Claude guard")
    settings = json.loads(path.read_bytes())
    if (
        settings.get("permissions", {}).get("disableBypassPermissionsMode") != "disable"
        or settings.get("permissions", {}).get("disableAutoMode") != "disable"
        or not any(
            hook.get("command") == str(GUARD / "run-guard") and hook.get("onFailure") == "block"
            for matcher in settings.get("hooks", {}).get("PreToolUse", [])
            for hook in matcher.get("hooks", [])
        )
    ):
        raise ValueError("Claude guard is unavailable")


def run_workspace(conn, session, folder, base, msg):
    workspace = base / "workspace"
    source = Path(f"/proc/self/fd/{folder}/starter")
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ValueError("bad starter directory")
    shutil.copytree(source, workspace, symlinks=True)
    home = base / "home"
    prepare_home(home, msg)
    if msg["tool"] == "claude":
        check_claude_guard()
    logs = LOGS / session
    logs.mkdir(mode=0o700)
    logs = logs / (
        "projects"
        if msg["tool"] == "claude"
        else "holt-usage"
        if msg["tool"] == "gemini"
        else "sessions"
    )
    logs.mkdir(mode=0o700)

    def notify(line):
        if line not in (b"question", b"stop"):
            raise ValueError("bad runner event")
        reply(conn, line.decode())

    payload = {key: msg[key] for key in ("tool", "model", "effort", "instructions", "prompt")}
    payload["helpers"] = bool(msg["helpers"])
    payload["session_id"] = session
    started, timeout, code = phase(
        conn,
        sandbox(workspace, [NODE, str(LIBEXEC / "arena-runner.mjs")],
                home=home, logs=logs, tool=msg["tool"]),
        msg["seconds"], payload=payload, notify=notify,
    )
    if not started:
        return {"type": "failed", "reason": "sandbox_unavailable"}
    if not timeout and code != 0:
        return {"type": "failed", "reason": "agent_failed"}
    if timeout:
        notify(b"stop")
    reply(conn, "timed_out" if timeout else "finished")
    check, seconds = check_request(request(conn, 256 * 1024))
    if not copy_tests(folder, workspace):
        return {"type": "failed", "reason": "hidden_tests"}
    started, timeout, code = phase(conn, sandbox(workspace, check), seconds)
    if not started:
        return {"type": "failed", "reason": "sandbox_unavailable"}
    return {"type": "check", "code": None if timeout else code}


def handle(conn, session):
    try:
        conn.settimeout(40)
        msg = start_request(request(conn, MAX_REQUEST))
        with contextlib.ExitStack() as stack:
            folder = pinned_stage(session)
            stack.callback(os.close, folder)
            base = Path(tempfile.mkdtemp(prefix="holt-arena-", dir=SCRATCH))
            stack.callback(remove_tree, base)
            result = run_workspace(conn, session, folder, base, msg)
        reply(conn, result.pop("type"), **result)
    except LoginUnavailable as error:
        with contextlib.suppress(OSError):
            reply(conn, "failed", reason=str(error))
    except Disconnected:
        with contextlib.suppress(OSError):
            reply(conn, "failed")
    except (OSError, ValueError, TypeError, AttributeError, RecursionError, subprocess.SubprocessError) as error:
        # The kind only: a message could name what is in the workspace.
        print(f"a run failed: {type(error).__name__}", file=sys.stderr, flush=True)
        with contextlib.suppress(OSError):
            reply(conn, "failed")
    finally:
        conn.close()


def check_sandbox():
    """Whether this service can start the sandboxes of a run and of its grading."""
    with tempfile.TemporaryDirectory(prefix="holt-arena-", dir=SCRATCH) as base:
        workspace, home, logs = (Path(base) / name for name in ("workspace", "home", "logs"))
        for path in (workspace, home, logs):
            path.mkdir()
        program = [NODE, "-e", PROBE]
        for name, command in (
            ("claude", sandbox(workspace, program, home=home, logs=logs, tool="claude")),
            ("codex", sandbox(workspace, program, home=home, logs=logs, tool="codex")),
            ("gemini", sandbox(workspace, program, home=home, logs=logs, tool="gemini")),
            ("grading", sandbox(workspace, program)),
        ):
            result = subprocess.run(
                [*command[0], "--", *command[1]], env={}, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10, check=False,
            )
            if result.returncode:
                error = result.stderr[:500].decode(errors="replace").strip()
                print(f"the {name} sandbox failed: {error or result.returncode}", file=sys.stderr, flush=True)
                return False
    return True


def serve(conn):
    try:
        conn.settimeout(40)
        header = b""
        # One byte at a time: the run's request can follow right behind.
        while not header.endswith(b"\n") and len(header) < 4096:
            part = conn.recv(1)
            if not part:
                return
            header += part
        msg = json.loads(header)
        if msg == {"check_sandbox": True}:
            reply(conn, "ready" if check_sandbox() else "failed")
        elif isinstance(msg, dict) and set(msg) == {"session_id"} and safe_text(msg["session_id"], 64):
            handle(conn, msg["session_id"])
        else:
            raise ValueError("bad request")
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError) as error:
        print(f"request failed: {type(error).__name__}", file=sys.stderr, flush=True)
        with contextlib.suppress(OSError):
            reply(conn, "failed")
    finally:
        conn.close()


def main():
    sweep()
    info = SOCKET_DIR.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise RuntimeError("unsafe socket directory")
    path = SOCKET_DIR / "sock"
    path.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        path.chmod(0o600)
        server.listen(32)
        while True:
            conn, _ = server.accept()
            threading.Thread(target=serve, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
