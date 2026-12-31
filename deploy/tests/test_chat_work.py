"""What a chat leaves running: found by the chat broker with real processes in temporary folders."""
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
LOADER = importlib.machinery.SourceFileLoader("work_broker", str(ROOT / "deploy/files/agent-chat-broker"))
SPEC = importlib.util.spec_from_loader(LOADER.name, LOADER)
broker = importlib.util.module_from_spec(SPEC)
LOADER.exec_module(broker)
CHAT = "holt-abcdef12"
OTHER = "holt-abcdef13"

# A build's output as ninja writes it with colours: redrawn lines and escapes.
BUILD = (
    "i=0; while [ ! -e \"$STOP\" ]; do i=$((i+1)); "
    "printf '\\r\\033[1;32m[%d/289]\\033[0m Building CXX x.o\\033[K' $i; sleep 0.1; done; "
    "printf '\\ndone\\n'"
)


def alive(pid):
    # A zombie is gone too.
    try:
        with open(f"/proc/{pid}/stat", "rb") as f:
            return f.read().rsplit(b")", 1)[1].split()[0] != b"Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


def wait_until(check, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError("timed out")


class WorkTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="chat-work-"))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)])
        self.enterContext(patch.object(broker, "WORK_POLL_SECONDS", 0.1))
        self.enterContext(patch.object(broker, "WORK_STOP_GRACE", 1))
        self.tracker = broker.WorkTracker()
        self.enterContext(patch.object(broker, "work", self.tracker))
        self.groups = []
        self.children = []
        self.addCleanup(self.kill_all)

    def kill_all(self):
        (self.tmp / "stop").touch()
        for group in self.groups:
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass
        for proc in self.children:
            for stream in (proc.stdin, proc.stdout):
                if stream is not None:
                    stream.close()
            proc.wait()
        for group in self.groups:
            wait_until(lambda: not any(
                info[1] == group and alive(pid) for pid, info in broker.scan_processes().items()
            ))

    def env(self, chat=CHAT, **extra):
        env = {"PATH": "/usr/bin:/bin", "STOP": str(self.tmp / "stop"), **extra}
        if chat is not None:
            env["HOLT_SESSION_ID"] = chat
        return env

    def runner(self, chat=CHAT):
        """A stand-in for the chat runner, leading a group of its own as the broker starts it."""
        proc = subprocess.Popen(
            ["/bin/sh", "-c", "read line; sh -c \"$line; true\" </dev/null; sleep 60"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env(chat), start_new_session=True,
        )
        self.groups.append(proc.pid)
        self.children.append(proc)
        return proc

    def run_in(self, proc, script):
        proc.stdin.write(script.encode() + b"\n")
        proc.stdin.flush()

    def detached(self, script, log, env=None, chat=CHAT):
        """Started as an agent would leave it: a new session, its parent gone, output to a file."""
        line = f"setsid sh -c {shlex.quote(script)} > {shlex.quote(str(log))} 2>&1 < /dev/null & echo $!"
        starter = subprocess.run(
            ["/bin/sh", "-c", line], stdout=subprocess.PIPE, env=env or self.env(chat), check=True
        )
        pid = int(starter.stdout)
        self.groups.append(pid)
        return pid

    def look(self):
        return self.tracker.look()

    def entry(self, chat, pid):
        found = [item for item in self.look().get(chat, []) if item["id"].startswith(f"{pid}-")]
        return found[0] if found else None

    def test_a_detached_build_shows_in_its_chat_only_with_its_latest_line(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        pid = self.detached(BUILD, self.tmp / "build.log")
        # Its parent is gone: it hangs off PID 1 or a subreaper, outside the runner's tree.
        parent = wait_until(lambda: broker.read_stat(pid)[0] != proc.pid and broker.read_stat(pid)[0])
        self.assertNotEqual(broker.chat_of(parent), CHAT)
        item = wait_until(lambda: (e := self.entry(CHAT, pid)) and e["line"] and e)
        self.assertRegex(item["line"], r"^\[[0-9]+/289\] Building CXX x\.o$")
        self.assertIn("Building CXX", item["command"])
        start = broker.read_stat(pid)[2]
        self.assertEqual(item["id"], f"{pid}-{start}")
        self.assertLessEqual(abs(item["started"] - time.time()), 5)
        self.assertNotIn(OTHER, self.look())

    def test_plumbing_is_not_listed(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        # A tool server of the CLI: in the runner's group, talking over pipes.
        self.run_in(proc, "sleep 30 | cat")
        wait_until(lambda: len([p for p, i in broker.scan_processes().items() if i[1] == proc.pid]) >= 3)
        self.assertEqual(self.look(), {})

    def test_wrapped_cli_is_plumbing_and_its_detached_child_is_still_found(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        # Runner -> wrapper -> CLI (all in runner's group, pipes) -> detached child in its own group.
        started = self.tmp / "detached.pid"
        log = self.tmp / "wrapped.log"
        self.run_in(
            proc,
            f"sh -c 'setsid sh -c \"echo [2/9] ok; sleep 30\" > {shlex.quote(str(log))} 2>&1 & "
            f"echo $! > {shlex.quote(str(started))}; sleep 30'",
        )
        pid = int(wait_until(lambda: started.exists() and started.read_text().strip()))
        self.groups.append(pid)
        item = wait_until(lambda: (e := self.entry(CHAT, pid)) and e["line"] and e)
        self.assertEqual(item["line"], "[2/9] ok")
        # Only the detached build appears, never the runner, wrapper or CLI.
        self.assertEqual([entry["id"] for entry in self.look()[CHAT]], [item["id"]])

    def test_a_background_task_in_the_runner_group_counts_when_it_writes_to_a_file(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        log = self.tmp / "task.log"
        self.run_in(proc, f"sh -c 'echo step 3 of 9; sleep 30; true' > {log}")
        found = wait_until(lambda: (f := self.look().get(CHAT)) and f[0]["line"] and f)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["line"], "step 3 of 9")
        self.assertEqual(found[0]["command"], "echo step 3 of 9; sleep 30; true")

    def test_missing_bad_and_forged_session_ids(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        missing = self.detached("sleep 30", self.tmp / "a.log", env=self.env(None))
        bad = self.detached("sleep 30", self.tmp / "b.log", env=self.env("holt-ABCDEF12"))
        forged = self.detached("sleep 30", self.tmp / "c.log", chat=OTHER)
        found = wait_until(lambda: self.look().get(OTHER))
        self.assertEqual([item["id"].split("-")[0] for item in found], [str(forged)])
        everything = json.dumps(self.look())
        self.assertNotIn(f'"{missing}-', everything)
        self.assertNotIn(f'"{bad}-', everything)
        self.assertNotIn(CHAT, self.look())

    def test_a_fifo_as_output_is_never_opened(self):
        fifo = self.tmp / "out"
        os.mkfifo(fifo)
        # Held open for writing by the test only, so the work can open it and nobody reads.
        holder = os.open(fifo, os.O_RDWR)
        self.addCleanup(os.close, holder)
        proc = subprocess.Popen(["sleep", "30"], stdout=holder, env=self.env(), start_new_session=True)
        self.groups.append(proc.pid)
        self.children.append(proc)
        started = time.monotonic()
        self.assertIsNone(broker.latest_line(proc.pid))
        self.assertLess(time.monotonic() - started, 1)
        item = wait_until(lambda: self.entry(CHAT, proc.pid))
        self.assertIsNone(item["line"])
        self.assertEqual(item["command"], "sleep 30")

    def test_hostile_output_is_cleaned_and_cut(self):
        log = self.tmp / "hostile.log"
        log.write_bytes(
            b"x" * 5000 + b"\nfirst\n" + b"\x1b]0;title\x07\x1b[31mred\x1b[0m \x07bell\x00 \tok\r\n\r\n"
        )
        with open(log, "rb+") as out:
            proc = subprocess.Popen(["sleep", "30"], stdout=out, env=self.env(), start_new_session=True)
        self.groups.append(proc.pid)
        self.children.append(proc)
        self.assertEqual(broker.latest_line(proc.pid), "red bell  ok")
        log.write_bytes(b"\xff\xfe" + b"y" * 9000)
        self.assertIsNone(broker.latest_line(proc.pid))
        log.write_bytes(b"z" * 900 + b"\n")
        self.assertEqual(broker.latest_line(proc.pid), "z" * broker.WORK_LINE_MAX)
        # Long carriage-return redraws with no newline at all still keep the last drawn line.
        redraws = b"".join(f"\r\x1b[32m[{i}/289]\x1b[0m step {i}".encode() for i in range(1, 300))
        self.assertGreater(len(redraws), broker.WORK_TAIL_BYTES)
        log.write_bytes(redraws)
        self.assertEqual(broker.latest_line(proc.pid), "[299/289] step 299")

    def test_stop_ends_the_entry_and_what_it_started_only(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        # It ignores SIGTERM, so the end needs the SIGKILL after the grace.
        pid = self.detached("trap \"\" TERM; sleep 60 & sleep 60; wait", self.tmp / "s.log")
        other = self.detached("sleep 60", self.tmp / "o.log", chat=OTHER)
        wait_until(lambda: self.entry(CHAT, pid))
        children = wait_until(lambda: [p for p, i in broker.scan_processes().items() if i[0] == pid])
        start = broker.read_stat(pid)[2]
        self.assertEqual(self.tracker.stop(OTHER, f"{pid}-{start}"), "gone")
        self.assertEqual(self.tracker.stop(CHAT, f"{proc.pid}-{broker.read_stat(proc.pid)[2]}"), "gone")
        self.assertEqual(self.tracker.stop(CHAT, f"{pid}-{start}"), "stopped")
        wait_until(lambda: not alive(pid) and not any(alive(child) for child in children))
        self.assertTrue(alive(other))
        self.assertTrue(alive(proc.pid))
        self.assertEqual(self.tracker.stop(CHAT, f"{pid}-{start}"), "gone")

    def test_stop_ends_the_process_group_of_the_entry_only(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        # The build starts something that leaves its group, as a daemon would: no Stop reaches it.
        escaped = self.tmp / "escaped"
        pid = self.detached(f"setsid sh -c 'echo $$ > {escaped}; sleep 60' & sleep 60", self.tmp / "g.log")
        away = int(wait_until(lambda: escaped.exists() and escaped.read_text().strip()))
        self.groups.append(away)
        wait_until(lambda: self.entry(CHAT, pid))
        in_group = wait_until(lambda: [p for p, i in broker.scan_processes().items() if i[1] == pid and p != pid])
        self.assertEqual(self.tracker.stop(CHAT, f"{pid}-{broker.read_stat(pid)[2]}"), "stopped")
        wait_until(lambda: not alive(pid) and not any(alive(member) for member in in_group))
        self.assertTrue(alive(away))
        self.assertTrue(alive(proc.pid))

    def test_stop_of_a_task_in_the_runner_group_spares_the_runner(self):
        proc = self.runner()
        self.tracker.runners.add(proc.pid)
        self.run_in(proc, f"sh -c 'sleep 60 & echo started; wait' > {self.tmp / 'task.log'}")
        found = wait_until(lambda: (f := self.look().get(CHAT)) and f[0]["line"] and f)
        task = int(found[0]["id"].split("-")[0])
        child = wait_until(lambda: [p for p, i in broker.scan_processes().items() if i[0] == task])
        self.assertEqual(broker.read_stat(task)[1], proc.pid)
        self.assertEqual(self.tracker.stop(CHAT, found[0]["id"]), "stopped")
        wait_until(lambda: not alive(task) and not any(alive(member) for member in child))
        self.assertTrue(alive(proc.pid))
        # The runner goes on: once the task has ended it starts its next command, in its group.
        wait_until(lambda: any(i[1] == proc.pid and p != proc.pid for p, i in broker.scan_processes().items()))

    def test_stop_refuses_a_reused_pid(self):
        pid = self.detached("sleep 60", self.tmp / "r.log")
        wait_until(lambda: self.entry(CHAT, pid))
        start = broker.read_stat(pid)[2]
        # The same number with another start time is another process.
        self.assertEqual(self.tracker.stop(CHAT, f"{pid}-{start + 1}"), "gone")
        self.assertTrue(alive(pid))
        # A pid reused between the look and the pidfd: the start time read through it differs.
        seen = broker.scan_processes()
        later = {pid: (seen[pid][0], seen[pid][1], start + 1)}
        with patch.object(self.tracker, "scan", return_value=seen), \
                patch.object(broker, "read_stat", side_effect=lambda target: later.get(target)):
            self.assertEqual(self.tracker.stop(CHAT, f"{pid}-{start}"), "gone")
        self.assertTrue(alive(pid))
        with self.assertRaises(ValueError):
            self.tracker.stop(CHAT, "0-1")
        with self.assertRaises(ValueError):
            self.tracker.stop(CHAT, f"{pid}-{start}; kill")

    def test_a_look_at_a_few_hundred_processes_is_cheap(self):
        procs = [
            subprocess.Popen(["sleep", "60"], env=self.env(CHAT if n % 3 else None), start_new_session=True)
            for n in range(300)
        ]
        for proc in procs:
            self.groups.append(proc.pid)
            self.children.append(proc)
        self.look()
        started = time.process_time()
        for _ in range(5):
            found = self.look()
        spent = (time.process_time() - started) / 5
        print(f"\none look at {len(broker.scan_processes())} processes: {spent * 1000:.1f} ms of CPU")
        self.assertEqual(len(found[CHAT]), broker.WORK_MAX_PER_CHAT)
        self.assertLess(spent, 0.25)


class BrokerWorkTest(unittest.TestCase):
    """Through the broker's own socket handling, with a runner that leaves a build running."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="chat-work-broker-"))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)])
        self.enterContext(patch.object(broker, "WORK_POLL_SECONDS", 0.1))
        self.tracker = broker.WorkTracker()
        self.enterContext(patch.object(broker, "work", self.tracker))
        scratch = self.tmp / "scratch"
        scratch.mkdir(mode=0o700)
        runner = self.tmp / "runner"
        log = self.tmp / "build.log"
        script = BUILD.replace('"$STOP"', str(self.tmp / "stop"))
        runner.write_text(
            "import os, subprocess, sys\n"
            "print('ready', flush=True)\n"
            "sys.stdin.readline()\n"
            f"out = open({str(log)!r}, 'wb')\n"
            f"work = subprocess.Popen(['setsid', 'sh', '-c', {script!r}], stdout=out, stderr=out, stdin=subprocess.DEVNULL)\n"
            "print(f'started {work.pid}', flush=True)\n"
            "sys.stdin.read()\n"
        )
        runner.chmod(0o755)
        self.work = []
        self.addCleanup(self.end_work)
        original = broker.subprocess.Popen
        self.enterContext(patch.object(broker, "SCRATCH_ROOT", str(scratch)))
        self.enterContext(patch.object(broker, "RUNNER", str(runner)))
        self.enterContext(patch.object(broker, "RUNNER_MODULES", ()))
        self.enterContext(patch.object(broker, "TRUSTED_UID", os.getuid()))
        self.enterContext(patch.object(
            broker.subprocess, "Popen",
            side_effect=lambda _argv, **kw: original(["/usr/bin/python3", "-I", str(runner)], **kw),
        ))

    def end_work(self):
        for pid in self.work:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            wait_until(lambda: not alive(pid))

    def start(self, said):
        line = said.readline()
        self.assertRegex(line, rb"^started [0-9]+\n$")
        self.work.append(int(line.split()[1]))

    def connect(self, header):
        mine, theirs = socket.socketpair()
        mine.settimeout(10)
        handler = threading.Thread(target=broker.handle, args=(theirs,), daemon=True)
        handler.start()
        # Close both references to the socket, then let the broker reap its runner
        # before the next test takes its first process snapshot.
        self.addCleanup(self.assert_handler_stopped, handler)
        self.addCleanup(mine.close)
        reader = mine.makefile("rb")
        self.addCleanup(reader.close)
        mine.sendall(json.dumps(header).encode() + b"\n")
        return mine, reader

    def assert_handler_stopped(self, handler):
        handler.join(timeout=10)
        self.assertFalse(handler.is_alive(), "broker handler did not exit")

    def test_work_outlives_the_chat_and_is_reported_until_it_ends(self):
        watcher, updates = self.connect({"work": "watch"})
        self.assertEqual(json.loads(updates.readline()), {"type": "work", "chats": {}})
        chat, said = self.connect({"session_id": CHAT, "scratch": True})
        self.assertEqual(said.readline(), b"ready\n")
        chat.sendall(b"go\n")
        self.start(said)
        def next_chats():
            return json.loads(updates.readline())["chats"]
        seen = wait_until(lambda: (c := next_chats()).get(CHAT) and c[CHAT][0]["line"] and c)
        self.assertEqual(list(seen), [CHAT])
        self.assertRegex(seen[CHAT][0]["line"], r"^\[[0-9]+/289\] Building CXX x\.o$")
        work_id = seen[CHAT][0]["id"]
        # The owner stops the chat (or Holt restarts): the runner's group ends, the build does not.
        said.close()
        chat.close()
        wait_until(lambda: not self.tracker.runners)
        still = next_chats()
        self.assertEqual([item["id"] for item in still[CHAT]], [work_id])
        # A second watcher (Holt after a restart) is told at once.
        _, again = self.connect({"work": "watch"})
        self.assertEqual([i["id"] for i in json.loads(again.readline())["chats"][CHAT]], [work_id])
        # A brand-new tracker with work already running also reports it on the very first line.
        fresh = broker.WorkTracker()
        with patch.object(broker, "work", fresh):
            _, initial = self.connect({"work": "watch"})
            self.assertEqual([i["id"] for i in json.loads(initial.readline())["chats"][CHAT]], [work_id])
        (self.tmp / "stop").touch()
        wait_until(lambda: next_chats() == {})
        # Nothing runs any more: the broker stops looking until a runner starts.
        time.sleep(0.3)
        with self.tracker.cond:
            self.assertFalse(self.tracker.runners or self.tracker.snapshot)

    def test_stop_over_the_socket(self):
        watcher, updates = self.connect({"work": "watch"})
        updates.readline()
        chat, said = self.connect({"session_id": CHAT, "scratch": True})
        said.readline()
        chat.sendall(b"go\n")
        self.start(said)
        seen = wait_until(lambda: json.loads(updates.readline())["chats"].get(CHAT))
        pid = int(seen[0]["id"].split("-")[0])
        _, answer = self.connect({"work": "stop", "session_id": OTHER, "id": seen[0]["id"]})
        self.assertEqual(json.loads(answer.readline()), {"result": "gone"})
        _, answer = self.connect({"work": "stop", "session_id": CHAT, "id": seen[0]["id"]})
        self.assertEqual(json.loads(answer.readline()), {"result": "stopped"})
        wait_until(lambda: not alive(pid))
        _, answer = self.connect({"work": "stop", "session_id": CHAT, "id": "1-x"})
        self.assertEqual(answer.readline(), b"")
        _, answer = self.connect({"work": "stop", "session_id": CHAT, "id": seen[0]["id"], "more": 1})
        self.assertEqual(answer.readline(), b"")


if __name__ == "__main__":
    unittest.main()
