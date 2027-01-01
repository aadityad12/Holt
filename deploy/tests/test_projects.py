"""Project folders and separate copies: real git, in temporary folders."""
import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

import test_publish
from test_deploy import agentctl, call_agentctl, commit, git
from test_general_chat import broker

COPY = "copy-abcdef12"
EMPTY = "project-abcdef12"


class FoldersTestCase(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.root = os.path.join(self.tmp, "oss-contrib")
        os.mkdir(self.root)
        self.upstream = os.path.join(self.tmp, "upstream")
        os.mkdir(self.upstream)
        git(self.upstream, "init", "-q", "-b", "main")
        commit(self.upstream, "README")
        self.copy = os.path.join(self.root, COPY)
        self.calls: list[list[str]] = []
        umask = os.umask(0o077)
        self.addCleanup(os.umask, umask)

    def runner(self, argv, **kwargs):
        """Real git, with GitHub's address answered by the local upstream."""
        self.calls.append(argv)
        if "clone" in argv:
            local = [self.upstream if a.startswith("https://github.com/") else a for a in argv]
            local = [a for a in local if a != "--filter=blob:none" and not a.startswith("protocol.")]
            local = [a for i, a in enumerate(local) if not (a == "-c" and local[i + 1] == "-c")]
            done = subprocess.run(
                ["/usr/bin/git", "clone", "-q", "--", *local[-2:]], capture_output=True, text=True
            )
            if done.returncode == 0:
                git(local[-1], "remote", "set-url", "origin", "https://github.com/o/r")
            return done
        if "fetch" in argv:
            return subprocess.run(
                ["/usr/bin/git", "fetch", "-q", self.upstream, argv[-1]],
                capture_output=True, text=True,
            )
        return agentctl.run_command(argv, **kwargs)

    def agentctl(self, *argv: str) -> tuple[int, str, str]:
        code, out, err = call_agentctl(list(argv), self.runner, self.root)
        return code, out.strip(), err

    def make_copy(self) -> None:
        code, out, err = self.agentctl("clone-copy", "o/r", COPY)
        self.assertEqual((code, out), (0, "cloned"), err)


class CloneCopyTest(FoldersTestCase):
    def test_is_an_ordinary_clone_on_a_branch_of_its_own(self) -> None:
        os.mkdir(os.path.join(self.root, "o__r"))
        self.make_copy()
        self.assertEqual(git(self.copy, "branch", "--show-current").strip(), "holt-abcdef12")
        self.assertTrue(os.path.isdir(os.path.join(self.copy, ".git")))
        self.assertFalse(os.path.exists(os.path.join(self.copy, ".git/objects/info/alternates")))
        # The clone asks GitHub for the default branch, with the settings of `clone`.
        self.assertIn("https://github.com/o/r", self.calls[0])
        self.assertIn("--filter=blob:none", self.calls[0])
        self.assertNotIn("--branch", self.calls[0])
        self.assertEqual(sorted(os.listdir(self.root)), [COPY, "o__r"])
        self.assertEqual(self.agentctl("clone-copy", "o/r", COPY)[:2], (0, "exists"))

    def test_a_failed_clone_or_branch_leaves_nothing(self) -> None:
        for failing in ("clone", "switch"):
            with self.subTest(failing):
                def runner(argv, **kwargs):
                    if failing in argv:
                        return subprocess.CompletedProcess(argv, 1, "", "no")
                    return self.runner(argv, **kwargs)

                code, _, _ = call_agentctl(["clone-copy", "o/r", COPY], runner, self.root)
                self.assertEqual(code, 1)
                self.assertEqual(os.listdir(self.root), [])

    def pull_request(self) -> str:
        """A commit that only a pull request has, as GitHub keeps it. Returns its name."""
        git(self.upstream, "switch", "-q", "-c", "theirs")
        commit(self.upstream, "theirs.txt")
        head = git(self.upstream, "rev-parse", "HEAD").strip()
        git(self.upstream, "switch", "-q", "main")
        git(self.upstream, "update-ref", "refs/pull/12/head", head)
        git(self.upstream, "branch", "-q", "-D", "theirs")
        git(self.upstream, "config", "uploadpack.allowAnySHA1InWant", "true")
        return head

    def test_stands_at_the_commit_of_a_pull_request(self) -> None:
        head = self.pull_request()
        code, out, err = self.agentctl("clone-copy", "o/r", COPY, "12", head, "main")
        self.assertEqual((code, out), (0, "cloned"), err)
        self.assertEqual(git(self.copy, "rev-parse", "HEAD").strip(), head)
        self.assertEqual(git(self.copy, "branch", "--show-current").strip(), "holt-abcdef12")
        self.assertTrue(os.path.exists(os.path.join(self.copy, "theirs.txt")))
        self.assertEqual(git(self.copy, "diff", "--name-only", "origin/main...HEAD").split(), ["theirs.txt"])
        # It is on GitHub, so nothing would be lost with the copy.
        self.assertEqual(self.agentctl("folder-remove", COPY)[:2], (0, "deleted"))
        fetch = next(call for call in self.calls if "fetch" in call)
        self.assertEqual(fetch[-2:], ["origin", f"+{head}:refs/remotes/origin/pull/12"])
        self.assertIn("core.hooksPath=/dev/null", fetch)
        self.assertIn("submodule.recurse=false", fetch)

    def test_a_commit_that_is_not_there_leaves_nothing(self) -> None:
        self.pull_request()
        code, _, err = self.agentctl("clone-copy", "o/r", COPY, "12", "f" * 40, "main")
        self.assertEqual(code, 1)
        self.assertIn("could not be fetched from GitHub", err)
        self.assertEqual(os.listdir(self.root), [])

    def test_a_base_that_is_gone_is_no_reason_to_refuse(self) -> None:
        head = self.pull_request()
        self.assertEqual(
            self.agentctl("clone-copy", "o/r", COPY, "12", head, "gone/branch")[:2], (0, "cloned")
        )

    def test_refuses_other_names_and_a_symlink_in_its_place(self) -> None:
        for argv in (
            ["o/r"], ["o/r", "../x"], ["o/r", "copy-ABCDEF12"], ["o/r", "o__r"], ["o/r", EMPTY],
            ["--help", COPY], ["o/r", COPY, "x"], ["o/r", COPY + "\n"],
            ["o/r", COPY, "12"], ["o/r", COPY, "0", "a" * 40, "main"],
            ["o/r", COPY, "-1", "a" * 40, "main"], ["o/r", COPY, "12", "main", "main"],
            ["o/r", COPY, "12", "a" * 39, "main"], ["o/r", COPY, "12", "a" * 40, "--upload-pack=x"],
            ["o/r", COPY, "12", "a" * 40, "a..b"], ["o/r", COPY, "12", "a" * 40, "main", "x"],
        ):
            with self.subTest(argv):
                self.assertEqual(self.agentctl("clone-copy", *argv)[0], 2)
        os.symlink(self.upstream, self.copy)
        self.assertEqual(self.agentctl("clone-copy", "o/r", COPY)[0], 1)
        self.assertEqual(self.calls, [])

    def test_status_reads_the_copy_and_not_the_projects_clone(self) -> None:
        self.assertFalse(json.loads(self.agentctl("workspace-status", COPY)[1])["exists"])
        self.make_copy()
        status = json.loads(self.agentctl("workspace-status", COPY)[1])
        self.assertEqual(status["dir_name"], COPY)
        self.assertEqual(status["origin_url"], "https://github.com/o/r")
        self.assertEqual((status["branch"], status["dirty"]), ("holt-abcdef12", False))
        self.assertEqual((status["unpushed_branches"], status["stashed"]), ([], False))
        commit(self.copy, "new.txt")
        status = json.loads(self.agentctl("workspace-status", COPY)[1])
        self.assertEqual(status["unpushed_branches"], ["holt-abcdef12"])
        self.assertFalse(json.loads(self.agentctl("workspace-status", "o/r")[1])["exists"])
        self.assertEqual(self.agentctl("workspace-status", EMPTY)[0], 2)


class ProjectCreateTest(FoldersTestCase):
    def test_makes_an_empty_folder_the_group_can_use(self) -> None:
        self.assertEqual(self.agentctl("project-create", EMPTY)[:2], (0, "created"))
        folder = os.path.join(self.root, EMPTY)
        self.assertEqual(os.stat(folder).st_mode & 0o777, 0o775)
        Path(folder, "note").write_text("kept")
        self.assertEqual(self.agentctl("project-create", EMPTY)[:2], (0, "exists"))
        self.assertEqual(Path(folder, "note").read_text(), "kept")

    def test_refuses_other_names_and_anything_but_a_folder(self) -> None:
        for argv in ([], ["x"], ["../project-abcdef12"], [COPY], ["o/r"], [EMPTY, "x"]):
            with self.subTest(argv):
                self.assertEqual(self.agentctl("project-create", *argv)[0], 2)
        os.symlink(self.upstream, os.path.join(self.root, EMPTY))
        self.assertEqual(self.agentctl("project-create", EMPTY)[0], 1)


class FolderRemoveTest(FoldersTestCase):
    def remove(self, *argv: str) -> str:
        code, out, err = self.agentctl("folder-remove", *argv)
        self.assertEqual(code, 0, err)
        return out

    def test_a_clean_copy_goes_and_an_absent_one_is_gone_already(self) -> None:
        self.make_copy()
        self.assertEqual(self.remove(COPY), "deleted")
        self.assertFalse(os.path.exists(self.copy))
        self.assertEqual(self.remove(COPY), "deleted")
        self.assertEqual(self.remove("o/r"), "deleted")

    def test_every_kind_of_work_keeps_the_copy_until_confirmed(self) -> None:
        def untracked() -> None:
            Path(self.copy, "note").write_text("x")

        def changed() -> None:
            Path(self.copy, "README").write_text("changed")

        def stashed() -> None:
            changed()
            git(self.copy, "stash")

        def detached() -> None:
            git(self.copy, "switch", "-q", "--detach")
            commit(self.copy, "lost")

        def worktree() -> None:
            git(self.copy, "worktree", "add", "-q", os.path.join(self.tmp, "tree"), "-b", "other")

        def no_git() -> None:
            os.rename(os.path.join(self.copy, ".git"), os.path.join(self.copy, "git"))

        cases = [untracked, changed, stashed, detached, worktree, no_git, lambda: commit(self.copy, "c")]
        for make in cases:
            with self.subTest(make.__name__):
                self.make_copy()
                make()
                self.assertEqual(self.remove(COPY), "has_work")
                self.assertTrue(os.path.isdir(self.copy))
                self.assertEqual(self.remove(COPY, "--delete-files"), "deleted")
                self.assertFalse(os.path.exists(self.copy))

    def test_a_copy_that_cannot_be_checked_is_kept(self) -> None:
        self.make_copy()
        Path(self.copy, ".git", "config").write_text("[broken")
        code, out, _ = self.agentctl("folder-remove", COPY)
        self.assertEqual((code, out), (1, ""))
        self.assertTrue(os.path.isdir(self.copy))

    def test_removes_the_main_clone_and_an_empty_project_by_the_same_rule(self) -> None:
        clone = os.path.join(self.root, "O__r")
        git(self.tmp, "clone", "-q", self.upstream, clone)
        commit(clone, "mine")
        self.assertEqual(self.remove("o/r"), "has_work")
        self.assertEqual(self.remove("o/r", "--delete-files"), "deleted")
        self.agentctl("project-create", EMPTY)
        Path(self.root, EMPTY, "note").write_text("x")
        self.assertEqual(self.remove(EMPTY), "has_work")
        self.assertEqual(self.remove(EMPTY, "--delete-files"), "deleted")
        self.agentctl("project-create", EMPTY)
        self.assertEqual(self.remove(EMPTY), "deleted")
        self.assertEqual(os.listdir(self.root), [])

    def test_never_follows_a_symlink_inside_or_in_its_place(self) -> None:
        outside = Path(self.tmp, "outside")
        outside.mkdir()
        (outside / "keep").write_text("x")
        os.symlink(outside, self.copy)
        self.assertEqual(self.agentctl("folder-remove", COPY, "--delete-files")[0], 1)
        self.assertTrue(os.path.islink(self.copy))
        os.unlink(self.copy)
        self.make_copy()
        os.symlink(outside, os.path.join(self.copy, "link"))
        self.assertEqual(self.remove(COPY, "--delete-files"), "deleted")
        self.assertEqual((outside / "keep").read_text(), "x")

    def test_refuses_any_other_folder(self) -> None:
        for argv in (
            [], ["."], [".."], ["o__r"], ["/"], [self.root], ["../upstream"], ["copy-*"],
            [COPY, "--force"], [COPY, "--delete-files", "x"], ["o/.."], ["--delete-files"],
        ):
            with self.subTest(argv):
                self.assertEqual(self.agentctl("folder-remove", *argv)[0], 2)
        self.assertTrue(os.path.isdir(self.upstream))


class BrokerFolderTest(FoldersTestCase):
    """The broker's hold on a folder is what makes folder-remove answer `busy`."""

    def setUp(self) -> None:
        super().setUp()
        self.agentctl("project-create", EMPTY)
        self.folder = os.path.join(self.root, EMPTY)
        runner = Path(self.tmp, "runner")
        runner.write_text(
            "import os, sys\n"
            "print(os.environ.get('HOLT_GENERAL_CHAT', '0'), os.getcwd(), flush=True)\n"
            "sys.stdin.read()\n"
        )
        original = subprocess.Popen
        for name, value in [
            ("ROOT", self.root),
            ("RUNNER", str(runner)),
            ("RUNNER_MODULES", ()),
            ("TRUSTED_UID", os.getuid()),
        ]:
            patcher = mock.patch.object(broker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(
            broker.subprocess,
            "Popen",
            side_effect=lambda _argv, **kw: original(["/usr/bin/python3", "-I", str(runner)], **kw),
        )
        self.popen = patcher.start()
        self.addCleanup(patcher.stop)

    def chat(self, **header):
        owner, conn = socket.socketpair()
        owner.settimeout(5)
        self.addCleanup(owner.close)
        thread = threading.Thread(target=broker.handle, args=(conn,), daemon=True)
        thread.start()
        owner.sendall(json.dumps({"session_id": "holt-abcdef12", **header}).encode() + b"\n")
        with owner.makefile("rb") as response:
            return owner, thread, response.readline().decode().strip()

    def test_a_running_chat_makes_the_folder_busy_even_when_deletion_is_confirmed(self) -> None:
        owner, thread, said = self.chat(dir=self.folder, general=True)
        self.assertEqual(said, f"1 {self.folder}")
        self.assertEqual(self.agentctl("folder-remove", EMPTY, "--delete-files")[:2], (0, "busy"))
        self.assertTrue(os.path.isdir(self.folder))
        owner.close()
        thread.join(5)
        self.assertEqual(self.agentctl("folder-remove", EMPTY)[:2], (0, "deleted"))

    def test_a_pick_is_not_marked_general(self) -> None:
        _, _, said = self.chat(dir=self.folder)
        self.assertEqual(said, f"0 {self.folder}")

    def test_no_chat_starts_in_a_folder_that_is_being_removed(self) -> None:
        fd = os.open(self.folder, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        self.assertEqual(self.chat(dir=self.folder, general=True)[2], "")
        self.popen.assert_not_called()

    def test_refuses_other_headers(self) -> None:
        for header in (
            {"dir": self.folder, "general": False},
            {"dir": self.folder, "general": 1},
            {"dir": None, "general": True},
            {"scratch": True, "general": True},
            {"dir": self.folder, "other": True},
            {"dir": self.root + "/../upstream", "general": True},
        ):
            with self.subTest(header):
                self.assertEqual(self.chat(**header)[2], "")
        self.popen.assert_not_called()


class PublishFromACopyTest(test_publish.OwnerctlPublishTest):
    """Every check of a publish, again, with the work in a copy."""

    def setUp(self) -> None:
        super().setUp()
        copy = os.path.join(self.root, COPY)
        os.rename(self.dir, copy)
        self.dir = copy

    def test_a_copy_of_another_repository_is_refused(self) -> None:
        git(self.dir, "remote", "set-url", "origin", "https://github.com/octo/other")
        code, answer, fake = self.publish()
        self.assertEqual(code, 1)
        self.assertFalse(answer["ok"])
        self.assertEqual(fake.of("push"), [])

    def test_other_folder_names_are_still_refused(self) -> None:
        for name in ("copy-ABCDEF12", "copy-abcdef123", EMPTY, "octo__other"):
            other = os.path.join(self.root, name)
            os.rename(self.dir, other)
            self.dir = other
            with self.subTest(name):
                self.assert_refused("must be the clone of")


class RecordInACopyTest(FoldersTestCase):
    def test_records_only_in_a_copy_of_that_repository(self) -> None:
        self.make_copy()
        commit(self.copy, "fix")
        head = git(self.copy, "rev-parse", "HEAD").strip()
        record = lambda repo: self.agentctl("publish-record", self.copy, repo, "me", "holt-abcdef12", head)
        code, _, err = record("o/other")
        self.assertEqual(code, 1)
        self.assertIn("not a clone of that repository", err)
        self.assertEqual(git(self.copy, "remote").split(), ["origin"])
        self.assertEqual(record("o/r")[:2], (0, "recorded"))
        self.assertEqual(git(self.copy, "remote", "get-url", "fork").strip(), "https://github.com/me/r")


if __name__ == "__main__":
    unittest.main()
