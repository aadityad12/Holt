"""Exercise reading one commit's files against a real repository."""

import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from test_deploy import RecordingRunner, agentctl, call_agentctl, git


class CommitFilesTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.repo = self.root / "copy-12345678"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "src").mkdir()
        (self.repo / "src/a.py").write_text("one\n")
        (self.repo / "run.sh").write_text("#!/bin/sh\n")
        (self.repo / "run.sh").chmod(0o755)
        self.commit("base")

    def commit(self, message):
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-qm", message)
        return git(self.repo, "rev-parse", "HEAD").strip()

    def call(self, start="HEAD", expect=0, repo=None):
        code, out, err = call_agentctl(
            ["commit-files", str(repo or self.repo), start], agentctl.run_command, str(self.root)
        )
        self.assertEqual(code, expect, (out, err))
        return json.loads(out) if code == 0 else err

    def contents(self, answer):
        return {
            file["path"]: (base64.b64decode(file["data"]), file["executable"])
            for file in answer["files"]
        }

    def test_gives_the_committed_files_byte_for_byte_whatever_the_folder_holds(self):
        first = git(self.repo, "rev-parse", "HEAD").strip()
        (self.repo / "bin").write_bytes(bytes(range(256)) + b"\r\n")
        (self.repo / "empty").write_bytes(b"")
        (self.repo / "a b é.txt").write_text("x")
        second = self.commit("more")
        git(self.repo, "tag", "-am", "note", "v1")
        (self.repo / "src/a.py").write_text("not committed\n")
        (self.repo / "new").write_text("not committed\n")
        answer = self.call()
        self.assertEqual((answer["state"], answer["commit"], answer["skipped"]), ("ok", second, 0))
        self.assertEqual(
            self.contents(answer),
            {
                "a b é.txt": (b"x", False),
                "bin": (bytes(range(256)) + b"\r\n", False),
                "empty": (b"", False),
                "run.sh": (b"#!/bin/sh\n", True),
                "src/a.py": (b"one\n", False),
            },
        )
        for start in ("main", "v1", second[:10], second):
            self.assertEqual(self.call(start)["commit"], second)
        self.assertEqual(sorted(self.contents(self.call(first))), ["run.sh", "src/a.py"])

    def test_leaves_out_links_submodules_and_names_it_cannot_say(self):
        (self.repo / "link").symlink_to("/etc/passwd")
        with open(os.fsencode(self.repo) + b"/\xff", "w") as odd:
            odd.write("x")
        git(self.repo, "add", "-A")
        head = git(self.repo, "rev-parse", "HEAD").strip()
        git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{head},module")
        git(self.repo, "commit", "-qm", "odd")
        answer = self.call()
        self.assertEqual(answer["skipped"], 3)
        self.assertEqual(sorted(self.contents(answer)), ["run.sh", "src/a.py"])

    def test_runs_nothing_that_the_clone_names(self):
        mark = self.root / "ran"
        program = f"touch {mark}; cat"
        (self.repo / ".gitattributes").write_text(
            "* filter=evil diff=evil text eol=crlf ident export-ignore\n"
        )
        (self.repo / "src/a.py").write_text("$Id$\none\n")
        self.commit("attributes")
        for key in (
            "filter.evil.smudge",
            "filter.evil.clean",
            "filter.evil.process",
            "diff.evil.textconv",
            "core.fsmonitor",
            "core.pager",
            "core.sshCommand",
        ):
            git(self.repo, "config", key, program)
        hooks = self.repo / ".git/hooks"
        hooks.mkdir(exist_ok=True)
        for name in ("post-checkout", "reference-transaction", "post-index-change"):
            (hooks / name).write_text(f"#!/bin/sh\n{program}\n")
            (hooks / name).chmod(0o755)
        self.assertEqual(self.contents(self.call())["src/a.py"], (b"$Id$\none\n", False))
        self.assertFalse(mark.exists())

    def test_does_not_take_a_replacement_for_the_commit(self):
        real = git(self.repo, "rev-parse", "HEAD:src/a.py").strip()
        other = git(self.repo, "hash-object", "-w", "run.sh").strip()
        git(self.repo, "replace", real, other)
        self.assertEqual(self.contents(self.call())["src/a.py"], (b"one\n", False))

    def test_refuses_more_than_a_task_may_have(self):
        with mock.patch.object(agentctl, "MAX_COMMIT_FILES", 1):
            self.assertEqual(self.call(), {"state": "too_large"})
        with mock.patch.object(agentctl, "MAX_COMMIT_FILES", 2):
            self.assertEqual(self.call()["state"], "ok")
        size = len("one\n#!/bin/sh\n")
        with mock.patch.object(agentctl, "MAX_COMMIT_BYTES", size - 1):
            self.assertEqual(self.call(), {"state": "too_large"})
        with mock.patch.object(agentctl, "MAX_COMMIT_BYTES", size):
            self.assertEqual(self.call()["state"], "ok")

    def test_says_what_is_not_there(self):
        blob = git(self.repo, "rev-parse", "HEAD:src/a.py").strip()
        for start in ("nope", "origin/main", "0" * 40, blob):
            with self.subTest(start=start):
                self.assertEqual(self.call(start), {"state": "commit_missing"})
        self.assertEqual(
            self.call(repo=self.root / "copy-00000000"), {"state": "clone_missing"}
        )

    def test_bad_arguments_run_nothing(self):
        outside = Path(tempfile.gettempdir()) / "elsewhere"
        for args in (
            [],
            [str(self.repo)],
            [str(self.repo), "HEAD", "more"],
            [str(self.repo), "--all"],
            [str(self.repo), "HEAD:src"],
            [str(self.repo), "a..b"],
            [str(self.repo), "HEAD\n"],
            [str(self.repo), "HEAD^{tree}"],
            [str(self.repo), ""],
            [str(outside), "HEAD"],
            ["relative", "HEAD"],
        ):
            with self.subTest(args=args):
                runner = RecordingRunner()
                code, out, _ = call_agentctl(["commit-files", *args], runner, str(self.root))
                self.assertEqual((code, out, runner.calls), (2, "", []))

    def test_refuses_a_linked_folder(self):
        link = self.root / "copy-87654321"
        link.symlink_to(self.repo)
        code, out, _ = call_agentctl(
            ["commit-files", str(link), "HEAD"], agentctl.run_command, str(self.root)
        )
        self.assertNotIn('"ok"', out)
        self.assertNotIn("b25l", out)


if __name__ == "__main__":
    unittest.main()
