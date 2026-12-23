"""Exercise chat attachment commands in agent-chat-broker and agentctl."""
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]

BROKER_LOADER = importlib.machinery.SourceFileLoader(
    "chat_attachments_broker", str(ROOT / "deploy/files/agent-chat-broker")
)
BROKER_SPEC = importlib.util.spec_from_loader(BROKER_LOADER.name, BROKER_LOADER)
broker = importlib.util.module_from_spec(BROKER_SPEC)
BROKER_LOADER.exec_module(broker)

AGENTCTL_LOADER = importlib.machinery.SourceFileLoader(
    "chat_attachments_agentctl", str(ROOT / "deploy/files/agentctl")
)
AGENTCTL_SPEC = importlib.util.spec_from_loader(AGENTCTL_LOADER.name, AGENTCTL_LOADER)
agentctl = importlib.util.module_from_spec(AGENTCTL_SPEC)
AGENTCTL_LOADER.exec_module(agentctl)

CHAT = "holt-abcdef12"
OTHER = "holt-abcdef13"
ATT_PDF = "att_0123456789abcdef01234567.pdf"
ATT_PNG = "att_fedcba9876543210fedcba98.png"


class BrokerAttachmentsTest(unittest.TestCase):
    def request(self, header, payload=b"", read_all=False):
        owner, conn = socket.socketpair()
        owner.settimeout(5)
        self.addCleanup(owner.close)
        thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
        thread.start()
        owner.sendall(json.dumps(header).encode() + b"\n" + payload)
        if read_all:
            chunks = []
            while True:
                data = owner.recv(65536)
                if not data:
                    break
                chunks.append(data)
            thread.join(5)
            return b"".join(chunks)
        try:
            with owner.makefile("rb") as response:
                line = response.readline()
        except (ConnectionResetError, BrokenPipeError):
            line = b""
        thread.join(5)
        return line

    def start_runner(self, header):
        owner, conn = socket.socketpair()
        owner.settimeout(5)
        self.addCleanup(owner.close)
        thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
        thread.start()
        owner.sendall(json.dumps(header).encode() + b"\n")
        return owner, thread

    def test_put_get_no_overwrite_and_cleanup_with_confirmation(self):
        with tempfile.TemporaryDirectory() as root:
            att_root = Path(root) / "chat-attachments"
            att_root.mkdir(mode=0o700)
            payload = b"%PDF-1.7\nhello paper\n"
            with patch.object(broker, "ATTACHMENTS_ROOT", str(att_root)):
                res = self.request(
                    {"session_id": CHAT, "put_attachment": ATT_PDF, "size": len(payload)},
                    payload,
                )
                self.assertEqual(res, b"stored\n")
                chat_dir = att_root / CHAT
                self.assertEqual(chat_dir.stat().st_mode & 0o777, 0o700)
                stored = chat_dir / ATT_PDF
                self.assertEqual(stored.stat().st_mode & 0o777, 0o400)
                self.assertEqual(stored.read_bytes(), payload)
                # No leftover .tmp files
                self.assertEqual(list(p.name for p in chat_dir.iterdir()), [ATT_PDF])

                # Never overwrites an existing attachment
                res2 = self.request(
                    {"session_id": CHAT, "put_attachment": ATT_PDF, "size": 9},
                    b"overwrite",
                )
                self.assertEqual(res2, b"exists\n")
                self.assertEqual(stored.read_bytes(), payload)

                # The whole file is taken first, so a sender that writes all of it still gets the answer
                big = b"x" * (2 * 1024 * 1024)
                res3 = self.request(
                    {"session_id": CHAT, "put_attachment": ATT_PDF, "size": len(big)}, big
                )
                self.assertEqual(res3, b"exists\n")
                self.assertEqual(stored.read_bytes(), payload)

                # Reads back exact header + bytes
                raw = self.request(
                    {"session_id": CHAT, "get_attachment": ATT_PDF},
                    read_all=True,
                )
                header_line, body = raw.split(b"\n", 1)
                self.assertEqual(json.loads(header_line), {"ok": True, "size": len(payload)})
                self.assertEqual(body, payload)

                # Missing file returns structured not_found
                missing = self.request({"session_id": CHAT, "get_attachment": ATT_PNG})
                self.assertEqual(json.loads(missing), {"ok": False, "error": "not_found"})

                # Cleanup requires confirmation when files exist and does not follow symlinks
                (att_root / OTHER).mkdir(mode=0o700)
                (att_root / OTHER / "keep.txt").write_text("safe")
                self.assertEqual(
                    self.request({"session_id": CHAT, "delete_attachments": False}),
                    b"has_files\n",
                )
                self.assertTrue(stored.is_file())
                (chat_dir / "neighbor").symlink_to(att_root / OTHER, target_is_directory=True)
                self.assertEqual(
                    self.request({"session_id": CHAT, "delete_attachments": True}),
                    b"deleted\n",
                )
                self.assertFalse(chat_dir.exists())
                self.assertTrue((att_root / OTHER / "keep.txt").is_file())

    def test_refuses_symlinks_bad_names_bad_sizes_and_wrong_modes(self):
        with tempfile.TemporaryDirectory() as root:
            att_root = Path(root) / "chat-attachments"
            att_root.mkdir(mode=0o700)
            outside = Path(root) / "outside.pdf"
            outside.write_bytes(b"%PDF-1.7\nsecret\n")

            (att_root / OTHER).mkdir(mode=0o755)
            with patch.object(broker, "ATTACHMENTS_ROOT", str(att_root)):
                # Bad filenames / path traversal / bad size
                for bad_name in ("../escape.pdf", "foo.html", "att_123.pdf", "ATT_" + "a" * 24 + ".pdf"):
                    self.assertEqual(
                        self.request({"session_id": CHAT, "put_attachment": bad_name, "size": 5}, b"hello"),
                        b"",
                    )
                    self.assertEqual(
                        self.request({"session_id": CHAT, "get_attachment": bad_name}),
                        b"",
                    )
                for bad_size in (0, -1, broker.MAX_ATTACHMENT_BYTES + 1, "5", True):
                    self.assertEqual(
                        self.request({"session_id": CHAT, "put_attachment": ATT_PDF, "size": bad_size}),
                        b"",
                    )

                # Wrong mode on chat dir
                self.assertEqual(
                    self.request({"session_id": OTHER, "put_attachment": ATT_PDF, "size": 4}, b"test"),
                    b"",
                )
                self.assertEqual(
                    self.request({"session_id": OTHER, "delete_attachments": True}),
                    b"",
                )

                # Symlinked attachment file is refused on get
                chat_dir = att_root / CHAT
                chat_dir.mkdir(mode=0o700)
                (chat_dir / ATT_PDF).symlink_to(outside)
                self.assertEqual(
                    self.request({"session_id": CHAT, "get_attachment": ATT_PDF}),
                    b"",
                )

                # Truncated upload cleans up temp file
                owner, conn = socket.socketpair()
                owner.settimeout(5)
                thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
                thread.start()
                owner.sendall(
                    json.dumps({"session_id": CHAT, "put_attachment": ATT_PNG, "size": 100}).encode()
                    + b"\nshort"
                )
                owner.shutdown(socket.SHUT_WR)
                thread.join(5)
                owner.close()
                self.assertEqual([p.name for p in chat_dir.iterdir()], [ATT_PDF])

    def test_passes_attachments_dir_env_and_refuses_cleanup_while_running(self):
        with tempfile.TemporaryDirectory() as root:
            scratch = Path(root) / "scratch"
            scratch.mkdir(mode=0o700)
            att_root = Path(root) / "chat-attachments"
            att_root.mkdir(mode=0o700)
            runner = Path(root) / "runner"
            runner.write_text(
                "import os, sys\n"
                "print(os.environ.get('HOLT_ATTACHMENTS_DIR', ''), flush=True)\n"
                "sys.stdin.read()\n"
            )
            doc_runner = Path(root) / "doc_runner"
            doc_runner.write_text(
                "import os, sys\n"
                "print('HAS=' + str('HOLT_ATTACHMENTS_DIR' in os.environ), flush=True)\n"
                "sys.stdin.read()\n"
            )
            original_popen = broker.subprocess.Popen

            def launch(argv, **kwargs):
                return original_popen(["/usr/bin/python3", "-I", argv[-1]], **kwargs)

            with patch.object(broker, "SCRATCH_ROOT", str(scratch)), \
                    patch.object(broker, "ATTACHMENTS_ROOT", str(att_root)), \
                    patch.object(broker, "RUNNER", str(runner)), \
                    patch.object(broker, "DOCUMENT_RUNNER", str(doc_runner)), \
                    patch.object(broker, "RUNNER_MODULES", ()), \
                    patch.object(broker, "TRUSTED_UID", os.getuid()), \
                    patch.object(broker, "WORKSPACES", root), \
                    patch.object(broker.subprocess, "Popen", side_effect=launch):
                # General chat gets HOLT_ATTACHMENTS_DIR and blocks delete_attachments while active
                owner, thread = self.start_runner({"session_id": CHAT, "scratch": True})
                with owner.makefile("rb") as response:
                    self.assertEqual(response.readline().decode().strip(), f"{att_root}/{CHAT}")
                self.assertEqual(
                    self.request({"session_id": CHAT, "delete_attachments": True}),
                    b"busy\n",
                )
                owner.close()
                thread.join(5)
                self.assertEqual(
                    self.request({"session_id": CHAT, "delete_attachments": True}),
                    b"deleted\n",
                )

                # Private document run never gets HOLT_ATTACHMENTS_DIR
                doc_owner, doc_thread = self.start_runner({"session_id": OTHER, "dir": None})
                with doc_owner.makefile("rb") as response:
                    self.assertEqual(response.readline().decode().strip(), "HAS=False")
                doc_owner.close()
                doc_thread.join(5)


class AgentctlAttachmentCliTest(unittest.TestCase):
    def test_validates_arguments_and_relays_put_get_cleanup(self):
        # Bad subcommand / arguments fail cleanly before touching socket
        with patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(agentctl.main(["chat-attachment"]), 2)
            self.assertEqual(agentctl.main(["chat-attachment", "put", "bad-id", ATT_PDF, "5"]), 2)
            self.assertEqual(agentctl.main(["chat-attachment", "put", CHAT, "../bad.pdf", "5"]), 2)
            self.assertEqual(agentctl.main(["chat-attachment", "put", CHAT, ATT_PDF, "0"]), 2)
            self.assertEqual(
                agentctl.main(["chat-attachment", "put", CHAT, ATT_PDF, str(agentctl.MAX_ATTACHMENT_BYTES + 1)]),
                2,
            )
            self.assertEqual(agentctl.main(["chat-attachment", "get", CHAT, "bad.html"]), 2)
            self.assertEqual(agentctl.main(["chat-attachment", "cleanup", CHAT, "--wrong"]), 2)

        with tempfile.TemporaryDirectory() as root:
            att_root = Path(root) / "chat-attachments"
            att_root.mkdir(mode=0o700)
            payload = b"%PDF-1.7\ncli roundtrip\n"

            def fake_socket():
                owner, conn = socket.socketpair()
                owner.settimeout(5)
                t = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
                t.start()
                return owner

            with patch.object(broker, "ATTACHMENTS_ROOT", str(att_root)), \
                    patch.object(agentctl, "chat_socket", side_effect=fake_socket), \
                    patch.object(agentctl, "set_no_new_privs"):
                fake_in = io.BytesIO(payload)
                fake_out = io.StringIO()
                with patch.object(agentctl.sys, "stdin", type("S", (), {"buffer": fake_in})()), \
                        patch("sys.stdout", fake_out):
                    rc = agentctl.main(["chat-attachment", "put", CHAT, ATT_PDF, str(len(payload))])
                self.assertEqual(rc, 0)
                self.assertEqual(fake_out.getvalue().strip(), "stored")

                out_buf = io.BytesIO()
                with patch.object(agentctl.sys, "stdout", type("S", (), {"buffer": out_buf})()):
                    rc = agentctl.main(["chat-attachment", "get", CHAT, ATT_PDF])
                self.assertEqual(rc, 0)
                self.assertEqual(out_buf.getvalue(), payload)

                cleanup_out = io.StringIO()
                with patch("sys.stdout", cleanup_out):
                    rc = agentctl.main(["chat-attachment", "cleanup", CHAT])
                self.assertEqual(rc, 0)
                self.assertEqual(cleanup_out.getvalue().strip(), "has_files")

                cleanup_out2 = io.StringIO()
                with patch("sys.stdout", cleanup_out2):
                    rc = agentctl.main(["chat-attachment", "cleanup", CHAT, "--delete-files"])
                self.assertEqual(rc, 0)
                self.assertEqual(cleanup_out2.getvalue().strip(), "deleted")


if __name__ == "__main__":
    unittest.main()
