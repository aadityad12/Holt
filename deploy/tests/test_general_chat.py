"""Exercise the chat broker's scratch directory commands in temporary folders."""
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
LOADER = importlib.machinery.SourceFileLoader(
    "general_chat_broker", str(ROOT / "deploy/files/agent-chat-broker")
)
SPEC = importlib.util.spec_from_loader(LOADER.name, LOADER)
broker = importlib.util.module_from_spec(SPEC)
LOADER.exec_module(broker)
CHAT = "holt-abcdef12"
OTHER = "holt-abcdef13"


class ScratchWorkspaceTest(unittest.TestCase):
    def request(self, header, read_line=True):
        owner, conn = socket.socketpair()
        owner.settimeout(5)
        self.addCleanup(owner.close)
        thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
        thread.start()
        owner.sendall(json.dumps(header).encode() + b"\n")
        if not read_line:
            return owner, thread
        with owner.makefile("rb") as response:
            return response.readline()

    def test_starts_with_private_persistent_cwd_and_refuses_cleanup_while_running(self):
        with tempfile.TemporaryDirectory() as root:
            scratch = Path(root) / "scratch"
            scratch.mkdir(mode=0o700)
            runner = Path(root) / "runner"
            runner.write_text(
                "import os, sys\n"
                "assert os.environ['HOLT_GENERAL_CHAT'] == '1'\n"
                "assert not any(k.startswith('OSS_') for k in os.environ)\n"
                "with open('note', 'w') as out: out.write('a chat file')\n"
                "print('ready', flush=True)\n"
                "sys.stdin.read()\n"
            )
            original_popen = broker.subprocess.Popen
            def launch(_argv, **kwargs):
                return original_popen(["/usr/bin/python3", "-I", str(runner)], **kwargs)

            with patch.object(broker, "SCRATCH_ROOT", str(scratch)), \
                    patch.object(broker, "RUNNER", str(runner)), \
                    patch.object(broker, "RUNNER_MODULES", ()), \
                    patch.object(broker, "TRUSTED_UID", os.getuid()), \
                    patch.object(broker.subprocess, "Popen", side_effect=launch):
                owner, thread = self.request({"session_id": CHAT, "scratch": True}, read_line=False)
                with owner.makefile("rb") as response:
                    self.assertEqual(response.readline(), b"ready\n")
                folder = scratch / CHAT
                self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
                self.assertEqual((folder / "note").read_text(), "a chat file")
                (scratch / OTHER).mkdir(mode=0o700)
                self.assertEqual(self.request({"session_id": CHAT, "delete_scratch": True}), b"busy\n")
                owner.close()
                thread.join(5)
                self.assertFalse(thread.is_alive())
                self.assertEqual(self.request({"session_id": CHAT, "delete_scratch": False}), b"has_files\n")
                self.assertTrue((folder / "note").is_file())
                (folder / "neighbor").symlink_to(scratch / OTHER, target_is_directory=True)
                self.assertEqual(self.request({"session_id": CHAT, "delete_scratch": True}), b"deleted\n")
                self.assertFalse(folder.exists())
                self.assertTrue((scratch / OTHER).is_dir())
                self.assertEqual(self.request({"session_id": OTHER, "delete_scratch": False}), b"deleted\n")

    def test_a_helper_works_in_the_folder_of_the_chat_that_started_it(self):
        with tempfile.TemporaryDirectory() as root:
            scratch = Path(root) / "scratch"
            scratch.mkdir(mode=0o700)
            runner = Path(root) / "runner"
            runner.write_text(
                "import os, sys\n"
                "assert os.environ['HOLT_GENERAL_CHAT'] == '1'\n"
                "open(os.environ['HOLT_SESSION_ID'], 'w').close()\n"
                "print('ready', flush=True)\n"
                "sys.stdin.read()\n"
            )
            original_popen = broker.subprocess.Popen
            def launch(_argv, **kwargs):
                return original_popen(["/usr/bin/python3", "-I", str(runner)], **kwargs)

            def start(header):
                owner, thread = self.request(header, read_line=False)
                with owner.makefile("rb") as response:
                    self.assertEqual(response.readline(), b"ready\n")
                return owner, thread

            def end(owner, thread):
                owner.close()
                thread.join(5)
                self.assertFalse(thread.is_alive())

            with patch.object(broker, "SCRATCH_ROOT", str(scratch)), \
                    patch.object(broker, "RUNNER", str(runner)), \
                    patch.object(broker, "RUNNER_MODULES", ()), \
                    patch.object(broker, "TRUSTED_UID", os.getuid()), \
                    patch.object(broker.subprocess, "Popen", side_effect=launch):
                # A helper never makes the folder, and names a chat other than itself.
                for bad in (CHAT, OTHER, "../scratch", None, 1):
                    self.assertEqual(self.request({"session_id": OTHER, "scratch_of": bad}), b"")
                self.assertEqual(list(scratch.iterdir()), [])
                parent = start({"session_id": CHAT, "scratch": True})
                helpers = [start({"session_id": name, "scratch_of": CHAT}) for name in (OTHER, "holt-abcdef14")]
                self.assertEqual(
                    sorted(path.name for path in (scratch / CHAT).iterdir()),
                    [CHAT, OTHER, "holt-abcdef14"],
                )
                self.assertEqual([path.name for path in scratch.iterdir()], [CHAT])
                end(*parent)
                for helper in helpers:
                    self.assertEqual(self.request({"session_id": CHAT, "delete_scratch": True}), b"busy\n")
                    end(*helper)
                self.assertEqual(broker.scratch_helpers, {})
                self.assertEqual(self.request({"session_id": CHAT, "delete_scratch": True}), b"deleted\n")

    def test_refuses_symlink_and_wrong_mode(self):
        with tempfile.TemporaryDirectory() as root:
            scratch = Path(root) / "scratch"
            scratch.mkdir(mode=0o700)
            (scratch / CHAT).symlink_to(root, target_is_directory=True)
            (scratch / OTHER).mkdir(mode=0o755)
            with patch.object(broker, "SCRATCH_ROOT", str(scratch)):
                for bad in (CHAT, OTHER, "../scratch"):
                    self.assertEqual(self.request({"session_id": bad, "delete_scratch": True}), b"")
            self.assertTrue((scratch / CHAT).is_symlink())
            self.assertTrue((scratch / OTHER).is_dir())
