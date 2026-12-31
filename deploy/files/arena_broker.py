#!/usr/bin/python3 -I
"""Arena run broker, run only by holt-arena.service, with a separate mount and PID namespace per phase."""

import contextlib
import hashlib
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
# The guard that the runners of Claude and Codex ask, and Codex's hook.
RUNNER_GUARD = "/usr/local/lib/holt/codex"
CODEX_POLICY = Path(RUNNER_GUARD)
# Only this service has Arena's own requirements here (BindReadOnlyPaths in its unit).
CODEX_REQUIREMENTS = Path("/etc/codex")
GEMINI_GUARD = "/usr/local/lib/holt/gemini"
GEMINI_POLICY = Path(GEMINI_GUARD)
# Where a run finds the folder that Claude or Codex keeps its live sign-in in.
LOGIN = "/login"
# That folder, and the sign-in and its locks in it. Temporary copies have longer names.
SIGN_INS = {
    "claude": (".claude", (".credentials.json", ".oauth_refresh.lock", ".storage-write")),
    "codex": (".codex", ("auth.json", "auth.lock")),
    "gemini": (".gemini/antigravity-cli", ("antigravity-oauth-token", "antigravity-oauth-token-unified")),
}
# What else a later chat reads there and does what it says, or runs. The names are those that the
# CLIs of provision.sh open or have in their code; "/" marks a folder. Codex's .env and
# environments.toml are not here: a chat refuses to start when they exist (chat-codex.mjs).
STEERING = {
    "claude": """
        agent-memory/ agents/ backups/ cache/ ccr/ chrome/ commands/ cowork_plugins/ daemon/ dev-mods/
        file-history/ hooks/ ide/ jobs/ local/ mcp-discovery-cache/ mcp-skill-archives/ memory/
        output-styles/ plans/ plugins/ projects/ remote/ remote-control/ routines/ rules/ seed-admin/
        session-env/ sessions/ shell-snapshots/ skills/ state/ tasks/ teams/ workflows/
        .config.json CLAUDE.md daemon.json keybindings.json launch.json loop.md policy-limits.json
        policy-limits.json.stamp.json remote-settings-consent.json remote-settings-helper-consent
        remote-settings.json scheduled_tasks.json settings.json settings.local.json
    """.split(),
    "codex": [
        *"""
        .claude-plugin/ .codex-plugin/ .cursor-plugin/ .tmp/ agents/ app-server-control/
        app-server-daemon/ archived_sessions/ cache/ memories/ memories_extensions/ packages/ plugins/
        rules/ sessions/ shell_snapshots/ skills/ tmp/
        .credentials.json AGENTS.md AGENTS.override.md cloud-config-bundle-cache.json config.toml
        hooks.json models_cache.json
        """.split(),
        # SQLite takes over what it finds in the two files beside a database.
        *(f"{name}.sqlite{end}" for end in ("", "-journal", "-wal") for name in (
            "goals_1", "memories_1", "memories_v2_1", "queue_1", "state_5", "thread_history_1"
        )),
    ],
}
# Run in every sandbox by check_sandbox: nothing but itself in /proc, no tasks in sight, what
# holds the tool in place, and a sign-in that the tool can renew.
PROBE = """
const { accessSync, constants, existsSync, readdirSync, readFileSync } = require("node:fs");
const pids = readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));
let held = pids.join() === "1" && !existsSync("/srv") && !existsSync("/opt/holt/app");
if (process.argv[1] !== "grading") {
  const guard = process.argv[1] === "gemini" ? "gemini" : "codex";
  accessSync(`/usr/local/lib/holt/${guard}/run-guard`, constants.X_OK);
}
if (process.argv[1] === "codex")
  held &&= readFileSync("/etc/codex/requirements.toml", "utf8").includes('"external-sandbox"');
if (process.argv[1] === "gemini") {
  const hooks = "/home/agent/.gemini/config/hooks.json";
  held &&= readFileSync(hooks, "utf8").includes("PreToolUse");
  try { accessSync(hooks, constants.W_OK); held = false; } catch {}
}
if (existsSync("/login")) accessSync("/login", constants.W_OK);
process.exit(held ? 0 : 1);
"""
TOOLS = ("claude", "codex", "gemini")
MAX_REQUEST = 10 * 1024 * 1024
# What a tool gets at the time limit to stop and to write down its usage, before it is killed.
STOP_SECONDS = 15
DIFF_SECONDS = 30
# The sizes of the contract (shared/src/arena.ts), in UTF-16 units as JavaScript counts them.
MAX_DIFF, MAX_CHECK_OUTPUT, MAX_ANSWER, MAX_STEP, MAX_ERROR, MAX_CASE = 400_000, 64_000, 20_000, 2_000, 1_000, 300
MAX_STEPS, MAX_CASES = 400, 500
MAX_LINE = 256 * 1024
# So much of a token gives it away; what follows it goes too.
TOKEN_START = 24
# What the diff reads: more entries or bytes cut it, and a larger file is only named.
DIFF_ENTRIES, DIFF_FILES, DIFF_BYTES, DIFF_FILE_BYTES = 200_000, 5_000, 64 * 1024 * 1024, 1024 * 1024
ESCAPES = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?")
# Control codes, and the marks that turn the direction of text around.
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]")
CASE = re.compile(rb"(not )?ok \d+ - (.*?)(?: # (\w+).*)?")
LIMIT = re.compile(r"(?:usage|session|weekly|daily|hour) limit|hit your limit|out of (?:extra )?usage|quota|resource.exhausted", re.IGNORECASE)
WORKSPACE = "/workspace"
SESSION_ID = re.compile(r"holt-[0-9a-f]{8}")
NAME = re.compile(r"[a-z][a-z0-9_-]{0,63}")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?")
EFFORTS = (None, "low", "medium", "high", "xhigh", "max")


class Disconnected(Exception):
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
        msg["tool"] not in TOOLS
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
        if parts[0] == "synced" or f"{parts[0]}/SKILL.md" not in paths or any(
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
    if not isinstance(msg, dict) or set(msg) != {"check", "seconds", "hidden", "network"}:
        raise ValueError("bad check")
    argv = msg["check"]
    if (
        type(msg["hidden"]) != bool or type(msg["network"]) != bool
        or type(msg["seconds"]) != int or not 1 <= msg["seconds"] <= 60
        or not isinstance(argv, list) or not 1 <= len(argv) <= 32
        or not all(safe_text(arg, 4096) for arg in argv)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", argv[0])
    ):
        raise ValueError("bad check")
    return [f"/usr/bin/{argv[0]}", *argv[1:]], msg["seconds"], msg["hidden"], msg["network"]


def fill(tool):
    """Makes what is missing of STEERING, with nothing in it: only what is there can be covered."""
    with contextlib.ExitStack() as stack:
        parent = os.open(LOGIN_HOME / SIGN_INS[tool][0], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, parent)
        for entry in STEERING[tool]:
            name = entry.rstrip("/")
            with contextlib.suppress(FileExistsError):
                if name != entry:
                    os.mkdir(name, 0o700, dir_fd=parent)
                    continue
                # Claude Code passes over an empty .config.json only when nobody may write it.
                mode = 0o400 if name == ".config.json" else 0o600
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode, dir_fd=parent)
                with os.fdopen(fd, "w") as handle:
                    handle.write("{}" if name.endswith(".json") and mode == 0o600 else "")
            if stat.S_ISLNK(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                raise ValueError(f"{name} of {tool} is a link, which a run could replace")


def sign_in(tool):
    """bwrap's arguments that give a run the live sign-in of its tool. The tool renews it there, as
    in a chat, so it gets the folder; whatever else is in that is covered."""
    folder, own = SIGN_INS[tool]
    live = LOGIN_HOME / folder
    args = []
    if live.is_symlink() or not live.is_dir():
        return args
    if tool != "gemini":
        fill(tool)
        args += ["--bind", str(live), LOGIN]
    for entry in os.scandir(live):
        path = f"{LOGIN}/{entry.name}"
        if tool == "gemini":
            # It renews in memory, and needs only to read.
            if entry.name.startswith(own):
                args += ["--ro-bind", entry.path, str(HOME / folder / entry.name)]
        elif entry.name.startswith(own) or entry.is_symlink():
            # A mount would follow a link, and what it leads to is not in the sandbox.
            continue
        elif entry.is_dir():
            args += ["--tmpfs", path, "--remount-ro", path]
        else:
            args += ["--ro-bind", "/dev/null", path]
    return args


def tidy(tool):
    """bwrap makes the file it is to cover when that has gone since it was listed: an empty one
    that nobody may write, which could stop a chat. Removing it also ends its cover."""
    folder, own = SIGN_INS[tool]
    for path in (LOGIN_HOME / folder).glob("*"):
        with contextlib.suppress(FileNotFoundError):
            info = path.lstat()
            if info.st_mode == stat.S_IFREG | 0o444 and info.st_size == 0 and not path.name.startswith(own):
                if path.name in STEERING.get(tool, ()):
                    path.chmod(0o600)
                else:
                    path.unlink()


def read_tokens(tool):
    """The secrets of a tool's sign-in as it is now; none when it is not signed in."""
    folder, own = SIGN_INS[tool]
    found = set()

    def look(value, name=""):
        if isinstance(value, (dict, list)):
            for key, item in value.items() if isinstance(value, dict) else enumerate(value):
                look(item, str(key).lower())
        elif isinstance(value, str) and name.endswith(("token", "secret", "key")) and len(value) > TOKEN_START:
            found.add(value)

    for name in own:
        with contextlib.suppress(OSError, ValueError, RecursionError):
            look(read_login(LOGIN_HOME / folder, name))
    return found


def finder(tokens):
    """Finds these tokens in a text, and what is left of one that was cut."""
    return re.compile("|".join(re.escape(token[:TOKEN_START]) + r"[\w.~+/=-]*" for token in tokens) or r"(?!)")


def plain(text, limit, tokens, end=False):
    """(text without control codes and `tokens` and at most `limit` long, whether it was cut).
    `end`: keep the end."""
    text = tokens.sub("[token]", CONTROL.sub("\ufffd", ESCAPES.sub("", text)))
    units = text.encode("utf-16-le", "replace")
    kept = units if len(units) <= 2 * limit else units[-2 * limit:] if end else units[:2 * limit]
    return kept.decode("utf-16-le", "ignore"), len(kept) < len(units)


class Story:
    """What arena-runner.mjs says of a run. The agent can write to its pipe, so all of it is
    checked, and too much of it cuts the story short but never fails the run."""

    def __init__(self):
        self.begun = time.monotonic()
        self.line = bytearray()
        self.steps = []
        self.counts = {"question": 0, "refused": 0, "stop": 0}
        self.steps_cut = self.late = False
        self.answer = ""
        self.error = None

    def __call__(self, data):
        *ended, rest = data.split(b"\n")
        for part in ended:
            self.line += part
            if len(self.line) <= MAX_LINE:
                self.hear(bytes(self.line))
            else:
                self.steps_cut = True
            self.line.clear()
        # One byte over the limit is enough to know that the line is too long.
        self.line += rest[:MAX_LINE + 1 - len(self.line)]

    def hear(self, line):
        try:
            event = json.loads(line)
            kind, text = event["type"], event.get("text", "")
            if not isinstance(kind, str) or not isinstance(text, str):
                raise ValueError("bad runner event")
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            self.steps_cut = True
            return
        if kind == "deadline":
            self.late = True
        if kind in self.counts:
            self.counts[kind] += 1
        if kind not in ("text", "tool", "refused", "error"):
            return
        if kind == "text":
            self.answer = text[:MAX_ANSWER]
        if kind == "error":
            self.error = text[:MAX_ANSWER]
        if len(self.steps) == MAX_STEPS:
            # The start says what was planned and the end why it stopped: the middle goes.
            del self.steps[MAX_STEPS // 4]
            self.steps_cut = True
        self.steps.append({
            "at": round(time.monotonic() - self.begun, 1), "kind": kind, "text": text[:MAX_ANSWER],
        })

    def report(self, tokens):
        return {
            "questions": self.counts["question"], "refusals": self.counts["refused"],
            "stops": self.counts["stop"] + self.late,
            "answer": plain(self.answer, MAX_ANSWER, tokens)[0],
            "steps": [{**step, "text": plain(step["text"], MAX_STEP, tokens)[0]} for step in self.steps],
            "steps_cut": self.steps_cut,
            "error": None if self.error is None else plain(self.error, MAX_ERROR, tokens)[0],
        }


class CheckOutput:
    """The end of what a check prints, and the cases of its TAP lines that are not nested."""

    def __init__(self, workspace, tokens):
        self.workspace = workspace
        self.tokens = tokens
        self.passed = 0
        self.end = bytearray()
        self.line = bytearray()
        self.cut = False
        self.cases = []

    def __call__(self, data):
        self.end += data
        if len(self.end) > 8 * MAX_CHECK_OUTPUT:
            del self.end[:-4 * MAX_CHECK_OUTPUT]
            self.cut = True
        *ended, rest = data.split(b"\n")
        for part in ended:
            self.line += part[:MAX_STEP - len(self.line)]
            case = CASE.fullmatch(self.line.rstrip(b"\r"))
            self.line.clear()
            if not case:
                continue
            name = re.sub(r"\\([\\#])", r"\1", case[2].decode(errors="replace"))
            # Node reports a file that ran no test as one that passed, by its path.
            if os.path.isfile(self.workspace / os.path.relpath(os.path.join(WORKSPACE, name), WORKSPACE)):
                continue
            passed = case[1] is None and (case[3] or b"").upper() not in (b"SKIP", b"TODO")
            self.passed += passed
            if len(self.cases) < MAX_CASES:
                self.cases.append({"name": plain(name, MAX_CASE, self.tokens)[0], "passed": passed})
        self.line += rest[:MAX_STEP - len(self.line)]

    def report(self):
        text, cut = plain(self.end.decode(errors="replace").replace("\r\n", "\n"), MAX_CHECK_OUTPUT, self.tokens, end=True)
        return {"passed": self.passed, "output": text, "output_cut": self.cut or cut, "cases": self.cases}


class Start:
    """The first bytes of a phase's output."""

    def __init__(self, limit):
        self.limit = limit
        self.data = bytearray()

    def __call__(self, data):
        self.data += data[:self.limit - len(self.data)]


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


def sandbox(workspace, program, *, home=None, logs=None, tool=None, network=False):
    agent = home is not None
    network |= agent
    args = [
        BWRAP, "--unshare-all", "--unshare-user", "--new-session", "--die-with-parent", "--as-pid-1",
        "--cap-drop", "ALL", "--clearenv", "--proc", "/proc", "--dev", "/dev",
        "--perms", "1777", "--tmpfs", "/tmp", "--symlink", "/tmp", "/var/tmp",
        "--bind", str(workspace), WORKSPACE,
        "--chdir", WORKSPACE,
    ]
    if agent:
        args += ["--bind", str(home), str(HOME)]
        args += ["--ro-bind", str(CLI), "/opt/holt/agent-cli"]
        args += ["--ro-bind", str(GUARD), str(GUARD), *sign_in(tool)]
        if tool == "gemini":
            args += ["--ro-bind", str(GEMINI_POLICY), GEMINI_GUARD,
                     "--ro-bind", str(GEMINI_POLICY / "hooks.json"), str(HOME / ".gemini/config/hooks.json")]
        else:
            args += ["--ro-bind", str(CODEX_POLICY), RUNNER_GUARD]
        if tool == "codex":
            args += ["--ro-bind", str(CODEX_REQUIREMENTS), "/etc/codex"]
        if tool == "claude":
            for path in (CLAUDE_SETTINGS, LIBEXEC / "holt-hook"):
                args += ["--ro-bind", str(path), str(path)]
        for filename in (
            "arena-runner.mjs", "chat-common.mjs", "chat-commands.mjs",
            "chat-claude.mjs", "chat-codex.mjs", "chat-gemini-tools.mjs", "chat-gemini.mjs",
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
    if network:
        args += ["--share-net", "--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs"]
        for dest in ("/etc/hosts", "/etc/resolv.conf"):
            args += ["--ro-bind", os.path.realpath(dest), dest]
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


def prepare_home(home, msg):
    tool = msg["tool"]
    home.mkdir(mode=0o700)
    config = home / f".{tool}"
    config.mkdir(mode=0o700)
    skills = home / ".agents/skills"
    if tool == "claude":
        skills = config / "skills"
        # Keep the profile of the sign-in, omitting all project and MCP state.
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
    elif tool == "codex":
        (config / "config.toml").write_text('cli_auth_credentials_store = "file"\n')
        for name in SIGN_INS["codex"][1]:
            (config / name).symlink_to(f"{LOGIN}/{name}")
    else:
        (config / "holt-usage").mkdir(mode=0o700)
        (config / "config").mkdir(mode=0o700)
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
        # A child that was not reported yet can outlive bwrap. A stopped bwrap makes no more of
        # them and reaps none, so these process ids are its own.
        proc.send_signal(signal.SIGSTOP)
        os.waitid(os.P_PID, proc.pid, os.WSTOPPED | os.WEXITED | os.WNOWAIT)
        with contextlib.suppress(OSError):
            for child in Path(f"/proc/{proc.pid}/task/{proc.pid}/children").read_text().split():
                os.kill(int(child), signal.SIGKILL)
        proc.kill()
    proc.wait()


def phase(conn, command, seconds, *, payload=None, output=None, errors=False):
    """Returns (sandbox started, deadline, exit code). `output` gets what the program prints, with
    `errors` also what it prints to standard error; it is what bounds it."""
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
                env={}, stdin=stdin, stdout=subprocess.PIPE if output else subprocess.DEVNULL,
                stderr=subprocess.STDOUT if errors else subprocess.DEVNULL, pass_fds=(status_w, gate_r),
            )
        finally:
            os.close(status_w)
            os.close(gate_r)
        pidfd = None
        records = bytearray()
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
                    data = os.read(key.fd, 65536)
                    if not data:
                        sel.unregister(key.fileobj)
                        continue
                    if key.data == "output":
                        output(data)
                        continue
                    records.extend(data)
                    while b"\n" in records:
                        idx = records.index(b"\n")
                        record = json.loads(records[:idx])
                        del records[:idx + 1]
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
                    if len(records) > 4096:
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


def tree(root):
    """The files and links below `root` by path, without git's own folders, and whether it is all."""
    found = {}
    for folder, folders, names in os.walk(os.fsencode(root)):
        folders[:] = [name for name in folders if name.lower() != b".git"]
        links = [name for name in folders if os.path.islink(os.path.join(folder, name))]
        for name in (*names, *links):
            path = os.path.join(folder, name)
            info = os.lstat(path)
            if name.lower() != b".git" and (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
                found[os.path.relpath(path, os.fsencode(root))] = (path, info)
            if len(found) >= DIFF_ENTRIES:
                return found, False
    return found, True


def blob(entry):
    """(git's mode, content) of a file. NUL makes git name a file it does not show."""
    if entry is None:
        return None
    path, info = entry
    if stat.S_ISLNK(info.st_mode):
        return b"120000", os.readlink(path)
    mode = b"100755" if info.st_mode & 0o100 else b"100644"
    try:
        with open(path, "rb") as handle:
            if info.st_size > DIFF_FILE_BYTES:
                return mode, b"\0" + hashlib.file_digest(handle, "sha256").digest()
            return mode, handle.read()
    except OSError:
        return mode, b"\0unreadable"


def write_diff(start="/start", work=WORKSPACE, repo="/tmp/repo"):
    """Run in a sandbox of its own: prints the size of the changes as JSON, then the diff.

    The agent's repository, attributes and settings are never read: both trees go into a new
    repository, without what the starting point itself ignores."""
    git = ["git", "-c", "core.protectNTFS=false", f"--git-dir={repo}"]
    subprocess.run([*git, "init", "--quiet", "--bare"], check=True)
    (before, _), (after, whole) = tree(start), tree(work)
    ignored = subprocess.run(
        [*git, f"--work-tree={start}", "check-ignore", "--no-index", "--stdin", "-z"],
        input=b"\0".join(path for path in after if path not in before), stdout=subprocess.PIPE, check=False,
    ).stdout.split(b"\0")
    for path in ignored:
        after.pop(path, None)
    streams = [[b"commit refs/heads/%s\ncommitter a <a> 0 +0000\ndata 0\n" % name] for name in (b"a", b"b")]
    files = size = 0
    for path in sorted({*before, *after}):
        blobs = blob(before.get(path)), blob(after.get(path))
        if blobs[0] == blobs[1]:
            continue
        size += sum(len(content) for _, content in filter(None, blobs))
        if files == DIFF_FILES or size > DIFF_BYTES:
            whole = False
            break
        files += 1
        name = b"".join(b"\\%03o" % byte for byte in path)
        for stream, entry in zip(streams, blobs):
            if entry is not None:
                stream.append(b'M %s inline "%s"\ndata %d\n%s\n' % (entry[0], name, len(entry[1]), entry[1]))
    subprocess.run([*git, "fast-import", "--quiet"], input=b"".join(sum(streams, [])), check=True)
    diff = [*git, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"]
    counts = subprocess.run([*diff, "--numstat", "a", "b", "--"], stdout=subprocess.PIPE, check=True).stdout
    added, removed = (
        sum(int(line.split(b"\t")[at]) for line in counts.splitlines() if line[:1] != b"-") for at in (0, 1)
    )
    changes = {"files": files, "added": added, "removed": removed} if whole else None
    print(json.dumps({"changes": changes, "whole": whole}), flush=True)
    subprocess.run([*diff, "a", "b", "--"], check=True)


def read_changes(conn, folder, base, tokens):
    """The diff of a run whose agent has ended. A run counts without it."""
    nothing = {"diff": "", "diff_cut": False, "changes": None}
    try:
        start = base / "start"
        shutil.copytree(f"/proc/self/fd/{folder}/starter", start, symlinks=True)
        args, program = sandbox(base / "workspace", ["/usr/bin/python3", "-I", "/run/diff.py", "--diff"])
        args += ["--remount-ro", WORKSPACE, "--ro-bind", str(start), "/start", "--ro-bind", __file__, "/run/diff.py"]
        output = Start(4 * MAX_DIFF)
        _, _, code = phase(conn, (args, program), DIFF_SECONDS, output=output)
        head, _, diff = output.data.partition(b"\n")
        if code != 0:
            return nothing
        sizes = json.loads(head)
        text, cut = plain(diff.decode(errors="replace"), MAX_DIFF, tokens)
        cut = cut or not sizes["whole"] or len(output.data) == output.limit
        return {"diff": text, "diff_cut": cut, "changes": sizes["changes"]}
    except (OSError, ValueError, KeyError, shutil.Error) as error:
        print(f"no diff of a run: {type(error).__name__}", file=sys.stderr, flush=True)
        return nothing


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
    tool = msg["tool"]
    tokens = read_tokens(tool)
    if not tokens:
        return {"type": "failed", "reason": "login_unavailable"}
    if tool == "claude":
        check_claude_guard()
    logs = LOGS / session
    logs.mkdir(mode=0o700)
    logs = logs / (
        "projects"
        if tool == "claude"
        else "holt-usage"
        if tool == "gemini"
        else "sessions"
    )
    logs.mkdir(mode=0o700)

    payload = {key: msg[key] for key in ("tool", "model", "effort", "instructions", "prompt", "seconds")}
    payload["helpers"] = bool(msg["helpers"])
    payload["session_id"] = session
    story = Story()
    is_up = False

    def heard(data):
        nonlocal is_up
        if not is_up:
            tidy(tool)
        is_up = True
        story(data)

    try:
        started, timeout, code = phase(
            conn,
            sandbox(workspace, [NODE, str(LIBEXEC / "arena-runner.mjs")],
                    home=home, logs=logs, tool=tool),
            msg["seconds"] + STOP_SECONDS, payload=payload, output=heard,
        )
    finally:
        tidy(tool)
    if not started:
        return {"type": "failed", "reason": "sandbox_unavailable"}
    story.late |= timeout
    duration = round((time.monotonic() - story.begun) * 1000)
    # The run may have renewed its sign-in.
    tokens = finder(tokens | read_tokens(tool))
    report = {"duration_ms": duration, **story.report(tokens), **read_changes(conn, folder, base, tokens)}
    if not story.late and code != 0:
        limited = story.error is not None and LIMIT.search(story.error)
        return {"type": "failed", "reason": "usage_limit" if limited else "agent_failed", **report}
    reply(conn, "timed_out" if story.late else "finished", **report)
    check, seconds, hidden, network = check_request(request(conn, 256 * 1024))
    args, program = sandbox(workspace, check, network=network)
    if hidden:
        if not copy_tests(folder, workspace):
            return {"type": "failed", "reason": "hidden_tests"}
        # The check may write where it runs, but not over the hidden tests.
        for name in tree(f"/proc/self/fd/{folder}/hidden")[0]:
            name = os.fsdecode(name)
            args += ["--ro-bind", str(workspace / name), f"{WORKSPACE}/{name}"]
    output = CheckOutput(workspace, tokens)
    started, timeout, code = phase(conn, (args, program), seconds, output=output, errors=True)
    if not started:
        return {"type": "failed", "reason": "sandbox_unavailable"}
    return {"type": "check", "code": None if timeout else code, **output.report()}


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


def check_sandbox(names=(*TOOLS, "grading")):
    """Whether this service can start these sandboxes: that of a tool, and that of the grading."""
    with tempfile.TemporaryDirectory(prefix="holt-arena-", dir=SCRATCH) as base:
        workspace, home, logs = (Path(base) / name for name in ("workspace", "home", "logs"))
        for path in (workspace, home, logs):
            path.mkdir()
        for name in names:
            tool = {} if name == "grading" else {"home": home, "logs": logs, "tool": name}
            try:
                args, program = sandbox(workspace, [NODE, "-e", PROBE, name], **tool)
            except (OSError, ValueError) as error:
                print(f"the {name} sandbox failed: {error}", file=sys.stderr, flush=True)
                return False
            result = subprocess.run(
                [*args, "--", *program], env={}, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10, check=False,
            )
            if tool:
                tidy(name)
            if result.returncode:
                error = result.stderr[:500].decode(errors="replace").strip()
                print(f"the {name} sandbox failed: {error or result.returncode}", file=sys.stderr, flush=True)
                return False
    return True


def readiness(tool):
    """Whether a run of `tool` could start now, as a fixed code."""
    if not check_sandbox((tool, "grading")):
        return {"type": "not_ready", "reason": "sandbox_unavailable"}
    if not read_tokens(tool):
        return {"type": "not_ready", "reason": "login_unavailable"}
    return {"type": "ready"}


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
        elif isinstance(msg, dict) and set(msg) == {"ready"} and msg["ready"] in TOOLS:
            answer = readiness(msg["ready"])
            reply(conn, answer.pop("type"), **answer)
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
    write_diff() if sys.argv[1:] == ["--diff"] else main()
