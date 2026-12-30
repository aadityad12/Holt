"""Exercise the owner's editor commands against a real repository."""

import hashlib
import io
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from test_deploy import agentctl, call_agentctl, git


def version(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FilesTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.repo = self.root / "copy-12345678"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "src").mkdir()
        (self.repo / "src/a.py").write_text("one\n")
        (self.repo / "gone").write_text("x\n")
        (self.repo / ".gitignore").write_text("built/\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "base")

    def call(self, *args, stdin=b"", expect=0):
        with mock.patch.object(agentctl.sys, "stdin", mock.Mock(buffer=io.BytesIO(stdin))):
            code, out, err = call_agentctl(list(args), agentctl.run_command, str(self.root))
        self.assertEqual(code, expect, (out, err))
        return json.loads(out) if code == 0 else err

    def read(self, path, **options):
        return self.call("file-read", str(self.repo), path, **options)

    def write(self, path, before, data, **options):
        return self.call(
            "file-write", str(self.repo), path, version(before), str(len(data)), stdin=data, **options
        )

    def test_lists_tracked_and_new_files_but_not_ignored_or_deleted_ones(self):
        (self.repo / "gone").unlink()
        (self.repo / "new é.txt").write_text("new\n")
        (self.repo / "built").mkdir()
        (self.repo / "built/out").write_text("x")
        self.assertEqual(
            self.call("file-list", str(self.repo)),
            {"state": "ok", "paths": [".gitignore", "new é.txt", "src/a.py"], "cut": False},
        )
        with mock.patch.object(agentctl, "MAX_LISTED_FILES", 1):
            self.assertTrue(self.call("file-list", str(self.repo))["cut"])
        self.assertEqual(self.call("file-list", str(self.root / "copy-00000000")), {"state": "clone_missing"})

    def test_reads_text_and_says_why_it_cannot_read_the_rest(self):
        self.assertEqual(
            self.read("src/a.py"), {"state": "ok", "version": version(b"one\n"), "text": "one\n"}
        )
        (self.repo / "crlf").write_bytes(b"a\r\nb\r\n")
        self.assertEqual(self.read("crlf")["text"], "a\r\nb\r\n")
        (self.repo / "binary").write_bytes(b"a\0b")
        (self.repo / "latin").write_bytes(b"\xe9")
        (self.repo / "large").write_bytes(b"x" * (agentctl.MAX_EDIT_BYTES + 1))
        self.assertEqual(self.read("binary"), {"state": "binary"})
        self.assertEqual(self.read("latin"), {"state": "binary"})
        self.assertEqual(self.read("large"), {"state": "too_large"})
        self.assertEqual(self.read("src"), {"state": "not_file"})
        self.assertEqual(self.read("absent/file"), {"state": "missing"})

    def test_writes_only_over_the_version_that_was_read(self):
        path = self.repo / "src/a.py"
        path.chmod(0o755)
        self.assertEqual(
            self.write("src/a.py", b"one\n", b"two\n"), {"state": "saved", "version": version(b"two\n")}
        )
        self.assertEqual(path.read_bytes(), b"two\n")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755)
        self.assertEqual(self.write("src/a.py", b"one\n", b"three\n"), {"state": "conflict"})
        self.assertEqual(path.read_bytes(), b"two\n")
        self.assertEqual(self.write("absent", b"", b"x"), {"state": "missing"})
        self.assertFalse((self.repo / "absent").exists())
        self.assertEqual(sorted(os.listdir(self.repo / "src")), ["a.py"])
        # An emptied file is a file too.
        self.assertEqual(self.write("src/a.py", b"two\n", b"")["state"], "saved")

    def test_never_follows_a_link_or_leaves_the_work_tree(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "secret").write_text("secret\n")
        (self.repo / "link").symlink_to(outside / "secret")
        (self.repo / "folder").symlink_to(outside)
        self.assertEqual(self.read("link"), {"state": "not_file"})
        self.assertEqual(self.write("link", b"secret\n", b"x"), {"state": "not_file"})
        for path in ("folder/secret",):
            # A linked folder is refused, by whichever error the kernel gives.
            self.assertNotIn("secret\n", json.dumps(self.read(path)))
            self.assertEqual(self.write(path, b"secret\n", b"x"), {"state": "missing"})
        for path in ("../outside/secret", str(outside / "secret"), ".git/config", "src/.GIT/x", "a//b", "", "a\nb"):
            self.read(path, expect=2)
            self.write(path, b"secret\n", b"x", expect=2)
        self.assertEqual((outside / "secret").read_text(), "secret\n")

    def test_refuses_text_that_did_not_arrive_whole_and_bad_arguments(self):
        good = version(b"one\n")
        self.call("file-write", str(self.repo), "src/a.py", good, "9", stdin=b"two\n", expect=1)
        self.call("file-write", str(self.repo), "src/a.py", good, "1", stdin=b"two\n", expect=1)
        self.call("file-write", str(self.repo), "src/a.py", "main", "1", stdin=b"x", expect=2)
        self.call(
            "file-write", str(self.repo), "src/a.py", good, str(agentctl.MAX_EDIT_BYTES + 1), expect=2
        )
        self.assertEqual((self.repo / "src/a.py").read_text(), "one\n")


if __name__ == "__main__":
    unittest.main()
