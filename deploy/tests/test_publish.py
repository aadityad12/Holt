"""Tests for Publish (#23): `ownerctl publish`, `agentctl publish-preview`, and
the provisioning and verification that go with them.

Run with: python3 -m unittest discover -s deploy/tests
"""

import contextlib
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from test_deploy import (
    AGENTCTL,
    DEPLOY,
    FILES,
    OWNER_SUDOERS,
    OWNERCTL,
    OWNERCTL_INSTALLED,
    PROVISION,
    VERIFY_BOUNDARY,
    agentctl,
    bash_functions,
    call_agentctl,
    commit,
    git,
    load_script_module,
)

PUBLISH_SUDOERS = FILES / "holt-ownerctl-publish.sudoers"
HEAD_PATTERN = re.compile(r"^[0-9a-f]{40}$")
DISCLOSURE = "Disclosure: an assistant helped and I read every line."
MARKERS = ["co-authored-by", "generated with", "\U0001f916"]


class FakeSystem:
    """Stands in for git, gh, holtgit and the text checker.

    holtgit runs the real git in the clone, so the audit, the status and the log
    are real; a push is recorded and not made. gh answers from `gh`, a function
    of its arguments.
    """

    def __init__(
        self,
        module,
        *,
        login="me",
        compare="behind",
        parents=None,
        pr_fails=False,
        default_branch="main",
        upstream_branches=None,
        pull=None,
    ):
        self.module = module
        self.login = login
        self.compare = compare
        self.parents = parents
        self.pr_fails = pr_fails
        self.default_branch = default_branch
        # Branches the project already has on GitHub, as {name: sha}.
        self.upstream_branches = upstream_branches or {}
        # What GitHub says of an open pull request, in the order ownerctl asks.
        self.pull = pull
        self.calls: list[dict] = []
        self.forked = False

    def __call__(self, argv, *, env, cwd, input_text=None, timeout=120, pass_fds=()):
        self.calls.append({"argv": list(argv), "env": dict(env), "cwd": cwd, "input": input_text})
        module = self.module
        if argv[0] == module.PYTHON:
            return self.scout(argv, input_text)
        if argv[0] == module.GH:
            return self.gh(argv[1:])
        if argv[0] == module.HOLTGIT:
            if "push" in argv:
                return subprocess.CompletedProcess(argv, 0, "", "")
            git_env = {k: v for k, v in env.items() if k != "GIT_ALLOW_PROTOCOL"}
            return subprocess.run(
                ["git", "-c", "core.hooksPath=/dev/null", *argv[1:]],
                env=git_env,
                cwd=cwd,
                capture_output=True,
                encoding="utf-8",
                check=False,
                pass_fds=pass_fds,
            )
        raise AssertionError(f"unexpected command {argv}")

    def scout(self, argv, text):
        if "--list-markers" in argv:
            return subprocess.CompletedProcess(argv, 0, json.dumps(MARKERS), "")
        title = next(a for a in argv if a.startswith("--title=")).removeprefix("--title=")
        disclosure = next((a.removeprefix("--disclosure=") for a in argv if a.startswith("--disclosure=")), None)
        problems = []
        if any(marker in (title + text).lower() for marker in MARKERS):
            problems.append("the text holds an AI marker")
        if disclosure is not None and disclosure not in text:
            problems.append("the disclosure sentence is missing")
        out = json.dumps({"ok": not problems, "problems": problems})
        return subprocess.CompletedProcess(argv, 1 if problems else 0, out, "")

    def gh(self, args):
        argv = ["gh", *args]
        if args[:2] == ["api", "user"]:
            return subprocess.CompletedProcess(argv, 0, f"{self.login}\n", "")
        if args[0] == "api" and "/compare/" in args[1]:
            return subprocess.CompletedProcess(argv, 0, f"{self.compare}\n", "")
        if args[0] == "api" and "/git/ref/heads/" in args[1]:
            name = args[1].split("/git/ref/heads/", 1)[1]
            if name in self.upstream_branches:
                return subprocess.CompletedProcess(argv, 0, f"{self.upstream_branches[name]}\n", "")
            return subprocess.CompletedProcess(argv, 1, "", "gh: Not Found (HTTP 404)")
        if args[0] == "api" and "/pulls/" in args[1]:
            if self.pull is None:
                return subprocess.CompletedProcess(argv, 1, "", "gh: Not Found (HTTP 404)")
            return subprocess.CompletedProcess(argv, 0, "\n".join(self.pull) + "\n", "")
        if args[0] == "api" and args[1].startswith("repos/") and ".default_branch" in args:
            return subprocess.CompletedProcess(argv, 0, f"{self.default_branch}\n", "")
        if args[0] == "api" and args[1].startswith("repos/"):
            if self.parents is not None:
                text = self.parents if not callable(self.parents) else self.parents(self)
                if text is None:
                    return subprocess.CompletedProcess(argv, 1, "", "gh: Not Found (HTTP 404)")
                return subprocess.CompletedProcess(argv, 0, text, "")
            return subprocess.CompletedProcess(argv, 0, "octo/widgets octo/widgets\n", "")
        if args[:2] == ["repo", "fork"]:
            self.forked = True
            return subprocess.CompletedProcess(argv, 0, "", "")
        if args[:2] == ["pr", "create"]:
            if self.pr_fails:
                return subprocess.CompletedProcess(argv, 1, "", "gh: a pull request already exists")
            return subprocess.CompletedProcess(argv, 0, "https://github.com/octo/widgets/pull/42\n", "")
        raise AssertionError(f"unexpected gh {args}")

    def of(self, command: str) -> list[dict]:
        return [c for c in self.calls if command in c["argv"]]


class OwnerctlPublishTest(unittest.TestCase):
    def setUp(self) -> None:
        self.ownerctl = load_script_module("ownerctl_publish", OWNERCTL)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.root = os.path.join(self.tmp, "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "octo__widgets")
        os.mkdir(self.dir)
        git(self.dir, "init", "-q", "-b", "main")
        git(self.dir, "remote", "add", "origin", "https://github.com/octo/widgets")
        commit(self.dir, "README")
        git(self.dir, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(self.dir, "switch", "-q", "-c", "fix/widget")
        commit(self.dir, "widget.js")
        for name in ("check_user", "set_no_new_privs"):
            patcher = mock.patch.object(self.ownerctl, name, lambda *a: None)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("check_socket_dir", "check_scout_dir"):
            patcher = mock.patch.object(self.ownerctl, name, lambda *a: None)
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = mock.patch.object(self.ownerctl.os, "umask", lambda *a: 0)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.ownerctl.FORK_WAIT_SECONDS = 0
        self.head = git(self.dir, "rev-parse", "HEAD").strip()
        self.config_before = Path(self.dir, ".git", "config").read_text()

    def request(self, **over) -> dict:
        request = {
            "key": "octo/widgets#7",
            "repo": "octo/widgets",
            "branch": "fix/widget",
            "base": "main",
            "head": self.head,
            "clone_path": self.dir,
            "title": "Fix the widget",
            "body": f"Fixes the widget.\n\n{DISCLOSURE}",
            "disclosure": DISCLOSURE,
        }
        request.update(over)
        return request

    def publish(self, fake: FakeSystem | None = None, raw: bytes | None = None, **over):
        fake = fake or FakeSystem(self.ownerctl)
        stream = io.BytesIO(raw if raw is not None else json.dumps(self.request(**over)).encode())
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.ownerctl.main(["publish"], runner=fake, root=self.root, stream=stream)
        return code, json.loads(out.getvalue()), fake

    def assert_refused(self, reason: str, **over) -> dict:
        code, answer, fake = self.publish(**over)
        self.assertEqual(code, 1, answer)
        self.assertFalse(answer["ok"])
        self.assertIn(reason, answer["reason"])
        self.assertEqual(fake.of("push"), [], "nothing is pushed after a refusal")
        self.assertEqual(fake.of("create"), [], "no pull request is opened after a refusal")
        return answer

    # --- the whole flow -------------------------------------------------------

    def test_pushes_the_reviewed_commit_to_the_fork_and_opens_the_pull_request(self) -> None:
        code, answer, fake = self.publish()
        self.assertEqual(code, 0, answer)
        self.assertEqual(
            answer,
            {
                "ok": True,
                "pr_url": "https://github.com/octo/widgets/pull/42",
                "branch": "fix/widget",
                "base": "main",
                "login": "me",
            },
        )
        pushes = fake.of("push")
        self.assertEqual(len(pushes), 1)
        argv = pushes[0]["argv"]
        private = argv[1].removeprefix("--git-dir=")
        self.assertEqual(argv[0], "/usr/local/bin/holtgit")
        self.assertFalse(any(a.startswith("--work-tree") for a in argv), "a push needs no work tree")
        self.assertEqual(argv[-3:], ["push", "fork", "fix/widget"])
        self.assertIn("credential.helper=", argv)
        self.assertIn("credential.https://github.com.helper=!/usr/bin/gh auth git-credential", argv)
        self.assertFalse(any(a in ("--force", "-f", "--force-with-lease", "--mirror", "--all") for a in argv))
        # The directory git reads is a private one, not the clone's .git.
        self.assertNotEqual(private, os.path.join(self.dir, ".git"))
        self.assertFalse(os.path.exists(private), "removed with the temporary folder")
        env = pushes[0]["env"]
        self.assertEqual(env["GH_CONFIG_DIR"], "/srv/holt/owner-gh")
        self.assertEqual(env["GIT_CONFIG_GLOBAL"], "/dev/null")
        self.assertEqual(env["GIT_ALLOW_PROTOCOL"], "https")
        # A folder of its own, whatever TMPDIR is (it can be under the real home).
        self.assertNotEqual(os.path.realpath(env["HOME"]), os.path.realpath(os.path.expanduser("~")))
        self.assertTrue(os.path.basename(env["HOME"]).startswith("ownerctl-publish-"))
        # gh pr create, with the head on the owner's fork.
        create = fake.of("create")[0]["argv"]
        self.assertEqual(
            create[:11],
            [
                "/usr/bin/gh",
                "pr",
                "create",
                "--repo",
                "octo/widgets",
                "--head",
                "me:fix/widget",
                "--base",
                "main",
                "--title=Fix the widget",
                "--body-file",
            ],
        )
        # ownerctl writes nothing in the clone: `agentctl publish-record` does.
        self.assertEqual(git(self.dir, "remote").split(), ["origin"])
        self.assertEqual(git(self.dir, "for-each-ref", "refs/remotes/fork").strip(), "")
        self.assertEqual(self.config_before, Path(self.dir, ".git", "config").read_text())

    # --- a push to an open pull request ----------------------------------------

    OPEN = ("open", "Me", "me/widgets", "fix/widget", "Octo/widgets", "main")
    NO_TEXT = {"pull": 7, "title": "", "body": "", "disclosure": None}

    def test_adds_commits_to_an_open_pull_request_without_a_text(self) -> None:
        code, answer, fake = self.publish(FakeSystem(self.ownerctl, pull=self.OPEN), **self.NO_TEXT)
        self.assertEqual(code, 0, answer)
        self.assertEqual(answer["pr_url"], "https://github.com/octo/widgets/pull/7")
        self.assertEqual([call["argv"][-3:] for call in fake.of("push")], [["push", "fork", "fix/widget"]])
        self.assertEqual(fake.of("create"), [])
        checked = [c for c in fake.of(self.ownerctl.PYTHON) if "--list-markers" not in c["argv"]]
        self.assertEqual(checked, [], "there is no text to check")
        asked = next(c["argv"] for c in fake.calls if any("/pulls/" in a for a in c["argv"]))
        self.assertEqual(asked[1:3], ["api", "repos/octo/widgets/pulls/7"])

    def test_refuses_a_pull_request_that_is_not_the_one_of_this_branch(self) -> None:
        cases = {
            "is not open": (0, "closed"),
            "is not yours": (1, "somebody"),
            "is not from fix/widget of me/widgets": (2, "somebody/widgets"),
            "is not from fix/widget": (3, "fix/other"),
            "does not go into main": (5, "release"),
        }
        pulls = [(reason, [*self.OPEN[:at], value, *self.OPEN[at + 1 :]]) for reason, (at, value) in cases.items()]
        pulls.append(("does not go into main", [*self.OPEN[:4], "octo/other", "main"]))
        pulls.append(("did not describe", self.OPEN[:5]))
        pulls.append(("asking GitHub for pull request #7", None))
        for reason, pull in pulls:
            with self.subTest(reason):
                code, answer, fake = self.publish(FakeSystem(self.ownerctl, pull=pull), **self.NO_TEXT)
                self.assertEqual(code, 1, answer)
                self.assertIn(reason, answer["reason"])
                self.assertEqual(fake.of("push"), [])

    def test_the_commits_of_an_open_pull_request_pass_the_same_checks(self) -> None:
        git(self.dir, "commit", "-q", "--allow-empty", "-m", "More\n\nCo-authored-by: A <a@example.com>")
        head = git(self.dir, "rev-parse", "HEAD").strip()
        fake = FakeSystem(self.ownerctl, pull=self.OPEN)
        code, answer, fake = self.publish(fake, **self.NO_TEXT, head=head)
        self.assertEqual(code, 1, answer)
        self.assertEqual(fake.of("push"), [])

    def test_checks_run_before_anything_is_sent(self) -> None:
        _, _, fake = self.publish()
        names = []
        for call in fake.calls:
            argv = call["argv"]
            if argv[0].endswith("python3"):
                names.append("scout")
            elif argv[0].endswith("gh"):
                names.append("gh " + " ".join(argv[1:3]))
            else:
                names.append("git " + next((a for a in argv if a in ("push", "status", "log", "ls-files", "remote")), "?"))
        self.assertEqual(names[0], "scout")
        self.assertLess(names.index("git status"), names.index("git push"))
        self.assertLess(names.index("git log"), names.index("git push"))
        self.assertLess(names.index("gh api user"), names.index("git push"))
        self.assertLess(names.index("git push"), names.index("gh pr create"))

    def test_the_text_checker_is_the_trusted_scout_run_isolated(self) -> None:
        _, _, fake = self.publish()
        check = fake.calls[0]
        self.assertEqual(check["argv"][:3], ["/usr/bin/python3", "-I", "-c"])
        self.assertEqual(check["argv"][4:6], ["/opt/oss-scout", "check-text"])
        self.assertIn("--json", check["argv"])
        self.assertIn(f"--disclosure={DISCLOSURE}", check["argv"])
        self.assertEqual(check["input"], f"Fixes the widget.\n\n{DISCLOSURE}")
        self.assertEqual(check["env"]["PATH"], "/usr/bin:/bin")
        self.assertNotIn("PYTHONPATH", check["env"])

    def test_no_fork_is_made_for_the_owners_own_repository(self) -> None:
        fake = FakeSystem(self.ownerctl, login="octo")
        code, answer, fake = self.publish(fake)
        self.assertEqual(code, 0, answer)
        self.assertEqual([c for c in fake.calls if c["argv"][1:3] == ["repo", "fork"]], [])
        self.assertEqual(answer["login"], "octo")
        self.assertIn("octo:fix/widget", fake.of("create")[0]["argv"])

    def test_makes_a_fork_when_there_is_none_and_waits_for_it(self) -> None:
        answers = iter([None, None, "octo/widgets octo/widgets\n"])
        fake = FakeSystem(self.ownerctl, parents=lambda _: next(answers))
        code, answer, fake = self.publish(fake)
        self.assertEqual(code, 0, answer)
        self.assertTrue(fake.forked)
        fork = next(c for c in fake.calls if c["argv"][1:3] == ["repo", "fork"])["argv"]
        self.assertEqual(fork, ["/usr/bin/gh", "repo", "fork", "octo/widgets", "--clone=false", "--remote=false"])

    def test_refuses_a_repository_of_the_owners_that_is_not_a_fork(self) -> None:
        fake = FakeSystem(self.ownerctl, parents="someone/else someone/else\n")
        code, answer, fake = self.publish(fake)
        self.assertEqual(code, 1)
        self.assertIn("is not a fork of octo/widgets", answer["reason"])
        self.assertEqual(fake.of("push"), [])

    def test_refuses_an_origin_base_that_github_does_not_know(self) -> None:
        for status in ("ahead", "diverged", ""):
            with self.subTest(status):
                code, answer, fake = self.publish(FakeSystem(self.ownerctl, compare=status))
                self.assertEqual(code, 1)
                self.assertIn("is not part of octo/widgets on GitHub", answer["reason"])
                self.assertEqual(fake.of("push"), [])

    def test_a_failed_pull_request_says_the_branch_is_pushed_and_records_no_tracking(self) -> None:
        code, answer, fake = self.publish(FakeSystem(self.ownerctl, pr_fails=True))
        self.assertEqual(code, 1)
        self.assertTrue(answer["pushed"])
        self.assertIn("gh pr create failed", answer["reason"])
        self.assertEqual(len(fake.of("push")), 1)
        refs = git(self.dir, "for-each-ref", "refs/remotes/fork").strip()
        self.assertEqual(refs, "", "so the commits still count as unpushed, and a retry is possible")
        code, answer, _ = self.publish()
        self.assertEqual(code, 0, answer)

    def test_the_clone_is_never_touched_and_git_never_runs_in_it(self) -> None:
        _, _, fake = self.publish()
        for call in fake.calls:
            argv = call["argv"]
            self.assertNotIn("-C", argv)
            for forbidden in ("remote", "update-ref", "config", "branch", "set-url"):
                self.assertNotIn(forbidden, argv)
            if argv[0] == self.ownerctl.HOLTGIT:
                self.assertTrue(argv[1].startswith("--git-dir="))
                self.assertNotEqual(argv[1], f"--git-dir={self.dir}/.git")
        self.assertEqual(git(self.dir, "status", "--porcelain").strip(), "")
        self.assertEqual(self.config_before, Path(self.dir, ".git", "config").read_text())

    # --- the default branch, from GitHub ---------------------------------------

    def test_refuses_the_default_branch_github_names_even_when_origin_head_is_forged(self) -> None:
        git(self.dir, "switch", "-q", "-c", "develop")
        git(self.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        fake = FakeSystem(self.ownerctl, default_branch="develop")
        code, answer, fake = self.publish(fake, branch="develop")
        self.assertEqual(code, 1, answer)
        self.assertIn("default branch (develop)", answer["reason"])
        self.assertEqual(fake.of("push"), [])
        self.assertEqual(fake.of("create"), [])
        self.assertEqual([c for c in fake.calls if c["argv"][1:3] == ["repo", "fork"]], [])

    def test_refuses_the_default_branch_in_any_case(self) -> None:
        git(self.dir, "switch", "-q", "-c", "Develop")
        code, answer, fake = self.publish(
            FakeSystem(self.ownerctl, default_branch="develop"), branch="Develop"
        )
        self.assertEqual(code, 1, answer)
        self.assertEqual(fake.of("push"), [])

    def test_a_default_branch_that_cannot_be_read_refuses(self) -> None:
        for named in ("", "../x", "a b"):
            with self.subTest(named):
                code, answer, fake = self.publish(FakeSystem(self.ownerctl, default_branch=named))
                self.assertEqual(code, 1, answer)
                self.assertEqual(fake.of("push"), [])

    def test_refuses_an_unrelated_branch_that_the_owners_own_project_has(self) -> None:
        fake = FakeSystem(self.ownerctl, login="octo", upstream_branches={"fix/widget": "a" * 40})
        code, answer, fake = self.publish(fake)
        self.assertEqual(code, 1, answer)
        self.assertIn("not the commit you reviewed", answer["reason"])
        self.assertEqual(fake.of("push"), [])

    def test_the_owners_own_project_accepts_a_new_branch_and_the_same_commit_again(self) -> None:
        for upstream in ({}, {"fix/widget": self.head}):
            with self.subTest(upstream):
                fake = FakeSystem(self.ownerctl, login="octo", upstream_branches=upstream)
                code, answer, fake = self.publish(fake)
                self.assertEqual(code, 0, answer)
                self.assertEqual(len(fake.of("push")), 1)

    def test_a_fork_is_not_asked_about_existing_branches(self) -> None:
        fake = FakeSystem(self.ownerctl, upstream_branches={"fix/widget": "a" * 40})
        code, answer, _ = self.publish(fake)
        self.assertEqual(code, 0, answer)

    def test_any_failure_after_the_push_still_says_the_branch_is_pushed(self) -> None:
        with mock.patch.object(self.ownerctl, "open_pull_request", side_effect=ValueError("boom")):
            code, answer, fake = self.publish()
        self.assertEqual(code, 1)
        self.assertTrue(answer["pushed"], answer)
        self.assertEqual(len(fake.of("push")), 1)

    # --- the request ----------------------------------------------------------

    def test_refuses_bad_requests_and_runs_nothing(self) -> None:
        cases = {
            "a branch that climbs out": {"branch": "../x"},
            "a branch with a space": {"branch": "a b"},
            "a branch with a semicolon": {"branch": "x;y"},
            "a branch that starts with a dash": {"branch": "-x"},
            "the default branch": {"branch": "main"},
            "the same branch as the base": {"branch": "fix/widget", "base": "fix/widget"},
            "a base that climbs out": {"base": "../main"},
            "a short head": {"head": "abc"},
            "a head in upper case": {"head": "A" * 40},
            "a newline in the title": {"title": "a\nb"},
            "a tab in the title": {"title": "a\tb"},
            "a delete character in the title": {"title": "a\x7fb"},
            "a next-line character in the title": {"title": "a\u0085b"},
            "a line separator in the title": {"title": "a\u2028b"},
            "a paragraph separator in the title": {"title": "a\u2029b"},
            "an empty title": {"title": " "},
            "a title over 256 characters": {"title": "x" * 257},
            "a body over 60,000 characters": {"body": "x" * 60_001},
            "an empty body": {"body": ""},
            "a null byte in the body": {"body": "a\0b"},
            "a key for another repository": {"key": "octo/other#7"},
            "a repository with a slash too many": {"repo": "octo/widgets/x", "key": "octo/widgets/x#7"},
            "an empty disclosure": {"disclosure": ""},
            "a pull request with a text": {"pull": 7},
            "a pull request with a disclosure": {**self.NO_TEXT, "disclosure": DISCLOSURE},
            "no text and no pull request": {**self.NO_TEXT, "pull": None},
            "pull request zero": {**self.NO_TEXT, "pull": 0},
            "a pull request that is true": {**self.NO_TEXT, "pull": True},
            "a pull request that is text": {**self.NO_TEXT, "pull": "7"},
        }
        for label, over in cases.items():
            with self.subTest(label):
                fake = FakeSystem(self.ownerctl)
                code, answer, fake = self.publish(fake, **over)
                self.assertEqual(code, 1)
                self.assertFalse(answer["ok"])
                self.assertEqual(fake.calls, [])

    def test_refuses_a_clone_path_outside_the_clone_root(self) -> None:
        outside = os.path.join(self.tmp, "elsewhere", "octo__widgets")
        os.makedirs(outside)
        link = os.path.join(self.root, "octo__widgets-link")
        os.symlink(self.dir, link)
        for path in [outside, link, self.root, os.path.join(self.root, "..", "octo__widgets"), "relative", f"{self.dir}/", os.path.join(self.root, "other__repo")]:
            with self.subTest(path):
                code, answer, fake = self.publish(clone_path=path)
                self.assertEqual(code, 1)
                self.assertIn("clone_path", answer["reason"] + " clone_path")
                self.assertEqual(fake.calls, [])

    def test_refuses_a_clone_that_is_a_symlink(self) -> None:
        real = os.path.join(self.tmp, "real")
        os.rename(self.dir, real)
        os.symlink(real, self.dir)
        code, answer, fake = self.publish()
        self.assertEqual(code, 1)
        self.assertEqual(fake.calls, [])

    def test_refuses_unusable_input(self) -> None:
        cases = {
            "not JSON": b"{nope",
            "not an object": b"[]",
            "an unknown field": json.dumps({**self.request(), "force": True}).encode(),
            "a missing field": json.dumps({k: v for k, v in self.request().items() if k != "head"}).encode(),
            "a number for a text": json.dumps({**self.request(), "title": 7}).encode(),
            "more than 512 KiB": b" " * (512 * 1024 + 1),
        }
        for label, raw in cases.items():
            with self.subTest(label):
                fake = FakeSystem(self.ownerctl)
                code, answer, fake = self.publish(fake, raw=raw)
                self.assertEqual(code, 1)
                self.assertFalse(answer["ok"])
                self.assertEqual(answer["pushed"], False)
                self.assertEqual(fake.calls, [])

    def test_is_run_with_a_private_umask(self) -> None:
        seen = []
        with mock.patch.object(self.ownerctl.os, "umask", lambda mask: seen.append(mask) or 0):
            self.publish()
        self.assertEqual(seen, [0o077])

    # --- the clone ------------------------------------------------------------

    def test_refuses_a_planted_pre_push_hook(self) -> None:
        hook = Path(self.dir, ".git", "hooks", "pre-push")
        hook.write_text("#!/bin/sh\nid\n")
        hook.chmod(0o755)
        answer = self.assert_refused("workspace audit found")
        self.assertTrue(any(".git/hooks/pre-push" in finding for finding in answer["findings"]))

    def test_refuses_what_the_workspace_audit_refuses(self) -> None:
        cases = {
            "another remote": lambda: git(self.dir, "remote", "add", "evil", "https://github.com/octo/widgets"),
            "a push URL": lambda: git(self.dir, "config", "remote.origin.pushurl", "https://github.com/x/y"),
            "an ssh command": lambda: git(self.dir, "config", "core.sshCommand", "id"),
            "an alias": lambda: git(self.dir, "config", "alias.push", "!id"),
            "a hooks path": lambda: git(self.dir, "config", "core.hooksPath", "/tmp/x"),
            "another project's origin": lambda: git(self.dir, "remote", "set-url", "origin", "https://github.com/octo/other"),
            "an alternates file": lambda: Path(self.dir, ".git", "objects", "info", "alternates").write_text("/tmp\n"),
            "a graft": lambda: Path(self.dir, ".git", "info", "grafts").write_text(f"{self.head}\n"),
        }
        for label, change in cases.items():
            with self.subTest(label):
                snapshot = Path(self.dir, ".git", "config").read_text()
                change()
                code, answer, fake = self.publish()
                self.assertEqual(code, 1, answer)
                self.assertTrue(answer["findings"], answer)
                self.assertEqual(fake.of("push"), [])
                Path(self.dir, ".git", "config").write_text(snapshot)
                for leftover in ("objects/info/alternates", "info/grafts"):
                    Path(self.dir, ".git", leftover).unlink(missing_ok=True)

    def test_refuses_malformed_or_extra_settings_of_the_fork_remote(self) -> None:
        good = "+refs/heads/*:refs/remotes/fork/*"
        cases = {
            "a parent folder": ("https://github.com/../widgets", good, None),
            "a dot owner": ("https://github.com/./widgets", good, None),
            "a dash owner": ("https://github.com/-bad/widgets", good, None),
            "a query": ("https://github.com/evil?x=/widgets", good, None),
            "a space": ("https://github.com/a b/widgets", good, None),
            "a user name": ("https://github.com/user@host/widgets", good, None),
            "another project": ("https://github.com/me/other", good, None),
            "a dot project": ("https://github.com/me/..", good, None),
            "a refspec that climbs out": ("https://github.com/me/widgets", "+refs/heads/*:refs/remotes/fork/../../heads/*", None),
            "a promisor": ("https://github.com/me/widgets", good, ("promisor", "true")),
            "a partial clone filter": ("https://github.com/me/widgets", good, ("partialclonefilter", "blob:none")),
        }
        for label, (url, fetch, extra) in cases.items():
            with self.subTest(label):
                snapshot = Path(self.dir, ".git", "config").read_text()
                git(self.dir, "remote", "add", "fork", "https://github.com/me/widgets")
                git(self.dir, "config", "remote.fork.url", url)
                git(self.dir, "config", "remote.fork.fetch", fetch)
                if extra:
                    git(self.dir, "config", f"remote.fork.{extra[0]}", extra[1])
                code, answer, fake = self.publish()
                self.assertEqual(code, 1, answer)
                self.assertTrue(answer["findings"], answer)
                self.assertEqual(fake.of("push"), [])
                Path(self.dir, ".git", "config").write_text(snapshot)

    def test_accepts_the_fork_remote_of_an_earlier_publish(self) -> None:
        git(self.dir, "remote", "add", "fork", "https://github.com/me/widgets")
        git(self.dir, "config", "remote.fork.fetch", "+refs/heads/*:refs/remotes/fork/*")
        code, answer, _ = self.publish()
        self.assertEqual(code, 0, answer)

    def test_refuses_a_symlink_in_place_of_a_folder_of_the_clone(self) -> None:
        elsewhere = os.path.join(self.tmp, "elsewhere")
        os.mkdir(elsewhere)
        os.rename(os.path.join(self.dir, ".git", "refs"), os.path.join(elsewhere, "refs"))
        os.symlink(os.path.join(elsewhere, "refs"), os.path.join(self.dir, ".git", "refs"))
        code, answer, fake = self.publish()
        self.assertEqual(code, 1, answer)
        self.assertEqual(fake.of("push"), [])

    def test_refuses_a_git_folder_that_is_a_symlink(self) -> None:
        real = os.path.join(self.tmp, "real-git")
        os.rename(os.path.join(self.dir, ".git"), real)
        os.symlink(real, os.path.join(self.dir, ".git"))
        code, answer, fake = self.publish()
        self.assertEqual(code, 1, answer)
        self.assertEqual(fake.of("push"), [])

    def test_all_the_copied_files_share_one_size_budget(self) -> None:
        index = os.path.getsize(os.path.join(self.dir, ".git", "index"))
        self.assertGreater(index, 8)
        with mock.patch.object(self.ownerctl, "MAX_INDEX_BYTES", index - 1):
            self.assert_refused("too large")
        Path(self.dir, ".git", "sharedindex.x").write_bytes(b"x" * 100)
        with mock.patch.object(self.ownerctl, "MAX_INDEX_BYTES", index + 50):
            self.assert_refused("too large")

    def test_refuses_a_dirty_tree_even_with_an_untracked_file(self) -> None:
        Path(self.dir, "notes.txt").write_text("x")
        self.assert_refused("uncommitted changes")

    def test_refuses_a_head_that_moved_since_the_review(self) -> None:
        commit(self.dir, "later.js")
        self.assert_refused("moved since you reviewed it")

    def test_refuses_another_branch_than_the_reviewed_one(self) -> None:
        git(self.dir, "switch", "-q", "-c", "other")
        self.assert_refused("another branch")

    def test_refuses_a_detached_head(self) -> None:
        git(self.dir, "switch", "-q", "--detach")
        self.assert_refused("detached HEAD")

    def test_refuses_when_there_is_no_origin_base(self) -> None:
        git(self.dir, "update-ref", "-d", "refs/remotes/origin/main")
        self.assert_refused("origin has no branch main")

    def test_refuses_when_there_are_no_commits_beyond_the_base(self) -> None:
        git(self.dir, "update-ref", "refs/remotes/origin/main", "HEAD")
        code, answer, fake = self.publish()
        self.assertEqual(code, 1)
        self.assertIn("no commits on fix/widget", answer["reason"])
        self.assertEqual(fake.of("push"), [])

    def test_refuses_a_commit_message_with_an_ai_marker_or_trailer(self) -> None:
        messages = [
            "Fix\n\nCo-Authored-By: Someone <a@b.c>",
            "Fix\n\nco-authored-by: x",
            "Fix\n\nAssisted-by: x",
            "Fix\n\nGenerated with a tool",
            "Fix \U0001f916",
        ]
        for message in messages:
            with self.subTest(message):
                Path(self.dir, "m.txt").write_text(message)
                git(self.dir, "add", "m.txt")
                git(self.dir, "commit", "-q", "-m", message)
                head = git(self.dir, "rev-parse", "HEAD").strip()
                code, answer, fake = self.publish(head=head)
                self.assertEqual(code, 1, answer)
                self.assertIn("AI marker or trailer", answer["reason"])
                self.assertEqual(fake.of("push"), [])
                git(self.dir, "reset", "-q", "--hard", "HEAD~1")

    def test_refuses_an_ai_marker_in_an_author_or_committer(self) -> None:
        cases = {
            "author name": {"GIT_AUTHOR_NAME": "Robot \U0001f916"},
            "author email": {"GIT_AUTHOR_EMAIL": "generated with@example.invalid"},
            "committer name": {"GIT_COMMITTER_NAME": "Robot \U0001f916"},
            "committer email": {"GIT_COMMITTER_EMAIL": "generated with@example.invalid"},
        }
        for label, variables in cases.items():
            with self.subTest(label):
                Path(self.dir, "a.txt").write_text(label)
                git(self.dir, "add", "a.txt")
                env = {
                    **os.environ,
                    "GIT_CONFIG_GLOBAL": "/dev/null",
                    "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t",
                    "GIT_AUTHOR_EMAIL": "t@example.invalid",
                    "GIT_COMMITTER_NAME": "t",
                    "GIT_COMMITTER_EMAIL": "t@example.invalid",
                    **variables,
                }
                subprocess.run(
                    ["git", "-C", self.dir, "commit", "-q", "-m", "A plain message"],
                    check=True,
                    env=env,
                    capture_output=True,
                )
                head = git(self.dir, "rev-parse", "HEAD").strip()
                code, answer, fake = self.publish(head=head)
                self.assertEqual(code, 1, answer)
                self.assertIn("AI marker or trailer", answer["reason"])
                self.assertEqual(fake.of("push"), [])
                git(self.dir, "reset", "-q", "--hard", "HEAD~1")

    def test_allows_a_signed_off_by_trailer(self) -> None:
        Path(self.dir, "s.txt").write_text("s")
        git(self.dir, "add", "s.txt")
        git(self.dir, "commit", "-q", "-m", "Fix\n\nSigned-off-by: Aadi <aadi@example.com>")
        code, answer, _ = self.publish(head=git(self.dir, "rev-parse", "HEAD").strip())
        self.assertEqual(code, 0, answer)

    # --- the text -------------------------------------------------------------

    def test_refuses_text_the_scout_refuses_and_shows_why(self) -> None:
        cases = {
            "a co-author trailer": f"x\n\nCo-Authored-By: Someone <a@b.c>\n{DISCLOSURE}",
            "a robot emoji": f"\U0001f916 {DISCLOSURE}",
            "a missing disclosure": "Fixes the widget.",
        }
        for label, body in cases.items():
            with self.subTest(label):
                answer = self.assert_refused("text check refused", body=body)
                self.assertTrue(answer["problems"])

    def test_a_checker_that_cannot_run_refuses(self) -> None:
        class Broken(FakeSystem):
            def scout(self, argv, text):
                return subprocess.CompletedProcess(argv, 0, "not json", "")

        code, answer, fake = self.publish(Broken(self.ownerctl))
        self.assertEqual(code, 1)
        self.assertIn("could not be run", answer["reason"])
        self.assertEqual(fake.of("push"), [])

    # --- the source -----------------------------------------------------------

    def test_never_forces_never_uses_a_shell_and_never_reads_the_clones_settings(self) -> None:
        source = OWNERCTL.read_text()
        for forbidden in ["--force", "shell=True", "os.system", "os.popen", "--receive-pack", "--exec"]:
            if forbidden == "--force":
                # Named once, in the rule that it is never used.
                self.assertNotRegex(source, r'"--force[a-z-]*"')
            else:
                self.assertNotIn(forbidden, source)
        self.assertIn("GIT_CONFIG_GLOBAL", source)
        self.assertIn("hooksPath = /dev/null", source)


class ScoutDirectoryTest(unittest.TestCase):
    """ownerctl runs the checker as the owner, so it must be root's, or refuses."""

    def setUp(self) -> None:
        self.ownerctl = load_script_module("ownerctl_scout", OWNERCTL)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.scout = os.path.join(self.tmp, "oss-scout")
        os.makedirs(os.path.join(self.scout, "scout"))
        for folder in (self.scout, os.path.join(self.scout, "scout")):
            os.chmod(folder, 0o755)

    def trusting(self, uid: int):
        return mock.patch.object(self.ownerctl, "SCOUT_TRUSTED_UIDS", (uid,))

    def test_accepts_closed_folders_of_a_trusted_owner(self) -> None:
        with self.trusting(os.getuid()):
            self.ownerctl.check_scout_dir(self.scout)

    def test_the_only_trusted_owner_is_root(self) -> None:
        self.assertEqual(self.ownerctl.SCOUT_TRUSTED_UIDS, (0,))
        self.assertEqual(self.ownerctl.SCOUT_DIR, "/opt/oss-scout")

    def test_refuses_folders_of_anyone_else(self) -> None:
        with self.trusting(os.getuid() + 1):
            with self.assertRaisesRegex(self.ownerctl.PublishFailure, "belong to root"):
                self.ownerctl.check_scout_dir(self.scout)

    def test_refuses_a_folder_others_can_write(self) -> None:
        for mode in (0o775, 0o757, 0o777):
            for which in (self.scout, os.path.join(self.scout, "scout")):
                with self.subTest(mode=oct(mode), which=which):
                    os.chmod(which, mode)
                    with self.trusting(os.getuid()):
                        with self.assertRaises(self.ownerctl.PublishFailure):
                            self.ownerctl.check_scout_dir(self.scout)
                    os.chmod(which, 0o755)

    def test_refuses_a_symlink_in_place_of_either_folder(self) -> None:
        real = os.path.join(self.tmp, "real")
        os.rename(os.path.join(self.scout, "scout"), real)
        os.symlink(real, os.path.join(self.scout, "scout"))
        with self.trusting(os.getuid()):
            with self.assertRaises(self.ownerctl.PublishFailure):
                self.ownerctl.check_scout_dir(self.scout)
        link = os.path.join(self.tmp, "link")
        os.symlink(self.scout, link)
        with self.trusting(os.getuid()):
            with self.assertRaises(self.ownerctl.PublishFailure):
                self.ownerctl.check_scout_dir(link)

    def test_refuses_a_missing_scout_folder(self) -> None:
        os.rmdir(os.path.join(self.scout, "scout"))
        with self.trusting(os.getuid()):
            with self.assertRaises(self.ownerctl.PublishFailure):
                self.ownerctl.check_scout_dir(self.scout)

    def test_the_request_cannot_name_the_checkout_or_its_owners(self) -> None:
        self.assertNotIn("scout_dir", self.ownerctl.REQUEST_KEYS)
        self.assertNotIn("uid", " ".join(self.ownerctl.REQUEST_KEYS))

    def test_publish_checks_the_checkout_before_running_it(self) -> None:
        calls = []
        runner = lambda *a, **k: calls.append(a)  # noqa: E731
        with mock.patch.object(self.ownerctl, "check_scout_dir", side_effect=self.ownerctl.PublishFailure("no")):
            with self.assertRaises(self.ownerctl.PublishFailure):
                self.ownerctl.publish({"clone_path": "x", "repo": "a/b"}, self.tmp, runner)
        self.assertEqual(calls, [])


class AgentctlPublishPreviewTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.root = os.path.join(self.tmp, "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "o__r")
        upstream = os.path.join(self.tmp, "upstream")
        os.mkdir(upstream)
        git(upstream, "init", "-q", "-b", "main")
        commit(upstream, "README")
        git(self.tmp, "clone", "-q", upstream, self.dir)
        git(self.dir, "switch", "-q", "-c", "fix/1")

    def preview(self, *extra: str) -> dict:
        code, out, err = call_agentctl(["publish-preview", self.dir, *extra], agentctl.run_command, self.root)
        self.assertEqual(code, 0, err)
        return json.loads(out)

    def test_describes_a_fix_branch(self) -> None:
        commit(self.dir, "a.js")
        Path(self.dir, "a.js").write_text("a<script>alert(1)</script>")
        git(self.dir, "commit", "-qam", "Change a")
        found = self.preview()
        self.assertEqual(found["branch"], "fix/1")
        self.assertEqual(found["default_branch"], "main")
        self.assertEqual(found["base"], "main")
        self.assertRegex(found["head"], HEAD_PATTERN)
        self.assertFalse(found["dirty"])
        self.assertTrue(found["base_found"])
        self.assertTrue(found["unpushed"])
        self.assertEqual(len(found["commits"]), 2)
        self.assertEqual(found["authors"], ["t <t@example.invalid>"])
        self.assertIn("a.js", found["diff_stat"])
        self.assertIn("+a<script>alert(1)</script>", found["diff"])
        self.assertFalse(found["diff_truncated"])
        self.assertEqual(
            sorted(found),
            sorted(
                "branch default_branch base head dirty dirty_paths base_found unpushed commits authors diff_stat diff diff_truncated".split()
            ),
        )

    def test_sees_a_dirty_tree_and_the_default_branch(self) -> None:
        git(self.dir, "switch", "-q", "main")
        Path(self.dir, "README").write_text("changed")
        found = self.preview()
        self.assertEqual(found["branch"], "main")
        self.assertTrue(found["dirty"])
        self.assertEqual(found["dirty_paths"], ["README"])
        self.assertEqual(found["commits"], [])

    def test_a_branch_pushed_to_a_remote_is_not_unpushed(self) -> None:
        commit(self.dir, "a.js")
        git(self.dir, "update-ref", "refs/remotes/fork/fix/1", "HEAD")
        self.assertFalse(self.preview()["unpushed"])

    def test_names_the_base_it_is_given_and_reports_a_missing_one(self) -> None:
        commit(self.dir, "a.js")
        found = self.preview("nope")
        self.assertEqual(found["base"], "nope")
        self.assertFalse(found["base_found"])
        self.assertEqual(found["commits"], [])

    def test_cuts_a_diff_at_the_limit(self) -> None:
        Path(self.dir, "big.txt").write_text("x" * (agentctl.MAX_PREVIEW_DIFF_BYTES + 5000))
        git(self.dir, "add", "big.txt")
        git(self.dir, "commit", "-qm", "big")
        found = self.preview()
        self.assertTrue(found["diff_truncated"])
        self.assertLessEqual(len(found["diff"].encode()), agentctl.MAX_PREVIEW_DIFF_BYTES)

    def test_never_runs_a_program_a_clone_names(self) -> None:
        marker = Path(self.tmp, "ran")
        program = f"touch {marker}"
        commit(self.dir, "a.js")
        git(self.dir, "config", "core.fsmonitor", program)
        git(self.dir, "config", "diff.external", program)
        git(self.dir, "config", "core.pager", program)
        Path(self.dir, ".gitattributes").write_text("*.js diff=evil\n")
        git(self.dir, "config", "diff.evil.textconv", program)
        git(self.dir, "config", "diff.evil.command", program)
        try:
            call_agentctl(["publish-preview", self.dir], agentctl.run_command, self.root)
        finally:
            self.assertFalse(marker.exists(), "a program named by the clone was run")

    def test_refuses_bad_arguments(self) -> None:
        for argv in (
            ["publish-preview"],
            ["publish-preview", self.dir, "a", "b"],
            ["publish-preview", self.dir, "../x"],
            ["publish-preview", self.dir, "-x"],
            ["publish-preview", self.dir, "a b"],
            ["publish-preview", os.path.join(self.tmp, "elsewhere")],
            ["publish-preview", "relative"],
        ):
            with self.subTest(argv):
                code, out, _ = call_agentctl(argv, agentctl.run_command, self.root)
                self.assertNotEqual(code, 0)
                self.assertEqual(out, "")

    def test_refuses_a_graft(self) -> None:
        Path(self.dir, ".git", "info").mkdir(exist_ok=True)
        Path(self.dir, ".git", "info", "grafts").write_text("")
        code, out, err = call_agentctl(["publish-preview", self.dir], agentctl.run_command, self.root)
        self.assertNotEqual(code, 0)
        self.assertIn("grafts", err)


class AgentctlPublishRecordTest(unittest.TestCase):
    """What a clone keeps of a publish, written by agent after ownerctl is done."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = os.path.realpath(temporary.name)
        self.root = os.path.join(self.tmp, "oss-contrib")
        os.mkdir(self.root)
        self.dir = os.path.join(self.root, "octo__widgets")
        upstream = os.path.join(self.tmp, "upstream")
        os.mkdir(upstream)
        git(upstream, "init", "-q", "-b", "main")
        commit(upstream, "README")
        git(self.tmp, "clone", "-q", upstream, self.dir)
        git(self.dir, "remote", "set-url", "origin", "https://github.com/octo/widgets")
        git(self.dir, "switch", "-q", "-c", "fix/v1.2")
        commit(self.dir, "a.js")
        self.head = git(self.dir, "rev-parse", "HEAD").strip()

    def record(self, **over) -> tuple[int, str, str]:
        values = {
            "dir": self.dir,
            "repo": "octo/widgets",
            "login": "me",
            "branch": "fix/v1.2",
            "head": self.head,
            **over,
        }
        argv = ["publish-record", *(values[k] for k in ("dir", "repo", "login", "branch", "head"))]
        return call_agentctl(argv, agentctl.run_command, self.root)

    def test_records_the_fork_its_ref_and_the_tracking(self) -> None:
        code, out, err = self.record()
        self.assertEqual((code, out.strip()), (0, "recorded"), err)
        self.assertEqual(git(self.dir, "remote", "get-url", "fork").strip(), "https://github.com/me/widgets")
        self.assertEqual(git(self.dir, "remote", "get-url", "origin").strip(), "https://github.com/octo/widgets")
        self.assertEqual(git(self.dir, "rev-parse", "refs/remotes/fork/fix/v1.2").strip(), self.head)
        self.assertEqual(git(self.dir, "config", "branch.fix/v1.2.remote").strip(), "fork")
        self.assertEqual(git(self.dir, "config", "branch.fix/v1.2.merge").strip(), "refs/heads/fix/v1.2")
        self.assertEqual(
            git(self.dir, "config", "remote.fork.fetch").strip(), "+refs/heads/*:refs/remotes/fork/*"
        )

    def test_is_repeatable_and_changes_the_address_of_an_older_fork(self) -> None:
        git(self.dir, "remote", "add", "fork", "https://github.com/old/widgets")
        self.assertEqual(self.record()[0], 0)
        self.assertEqual(self.record()[0], 0)
        self.assertEqual(git(self.dir, "config", "--get-all", "remote.fork.url").split(), ["https://github.com/me/widgets"])

    def test_what_it_writes_passes_the_workspace_audit_shape(self) -> None:
        self.record()
        ownerctl = load_script_module("ownerctl_record", OWNERCTL)
        fd = os.open(os.path.join(self.dir, ".git"), os.O_RDONLY | os.O_DIRECTORY)
        try:
            findings, _ = ownerctl.audit_clone(fd, "octo/widgets")
        finally:
            os.close(fd)
        self.assertEqual(findings, [])

    def test_refuses_a_branch_that_is_not_at_the_published_commit(self) -> None:
        commit(self.dir, "later.js")
        code, _, err = self.record()
        self.assertEqual(code, 1)
        self.assertIn("not at the commit", err)
        self.assertEqual(git(self.dir, "remote").split(), ["origin"])
        self.assertEqual(git(self.dir, "for-each-ref", "refs/remotes/fork").strip(), "")

    def test_refuses_bad_arguments(self) -> None:
        cases = {
            "a login with a slash": {"login": "a/b"},
            "a login that starts with a dash": {"login": "-me"},
            "a branch that climbs out": {"branch": "../x"},
            "a branch with a space": {"branch": "a b"},
            "a short head": {"head": "abc"},
            "a repository that is not the clone": {"repo": "octo/other"},
            "a directory outside the root": {"dir": os.path.join(self.tmp, "elsewhere")},
        }
        for label, over in cases.items():
            with self.subTest(label):
                code, out, _ = self.record(**over)
                self.assertNotEqual(code, 0)
                self.assertEqual(out, "")
        self.assertEqual(git(self.dir, "remote").split(), ["origin"])
        self.assertNotEqual(call_agentctl(["publish-record", self.dir], agentctl.run_command, self.root)[0], 0)

    def test_refuses_a_config_that_is_a_symlink(self) -> None:
        config = Path(self.dir, ".git", "config")
        real = Path(self.tmp, "real-config")
        real.write_text(config.read_text())
        config.unlink()
        config.symlink_to(real)
        self.assertNotEqual(self.record()[0], 0)
        self.assertNotIn("fork", real.read_text())

    def test_never_runs_a_program_a_clone_names(self) -> None:
        marker = Path(self.tmp, "ran")
        program = f"touch {marker}"
        git(self.dir, "config", "core.fsmonitor", program)
        git(self.dir, "config", "core.hooksPath", "/nonexistent")
        git(self.dir, "config", "core.pager", program)
        hook = Path(self.dir, ".git", "hooks", "reference-transaction")
        hook.write_text(f"#!/bin/sh\n{program}\n")
        hook.chmod(0o755)
        try:
            self.record()
        finally:
            self.assertFalse(marker.exists(), "a program named by the clone was run")


class PublishSudoersTest(unittest.TestCase):
    def rules(self, path: Path) -> list[str]:
        return [
            line
            for line in path.read_text().splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]

    def test_publish_has_one_rule_for_publish_alone(self) -> None:
        self.assertEqual(
            self.rules(PUBLISH_SUDOERS),
            [f"holt ALL=(@OWNER_USER@) NOPASSWD: {OWNERCTL_INSTALLED} publish"],
        )

    def test_attach_has_one_rule_for_attach_alone(self) -> None:
        self.assertEqual(
            self.rules(OWNER_SUDOERS),
            [f"holt ALL=(@OWNER_USER@) NOPASSWD: {OWNERCTL_INSTALLED} attach"],
        )

    def test_the_two_are_installed_to_two_files(self) -> None:
        source = PROVISION.read_text()
        self.assertIn("OWNER_SHELL_SUDOERS=/etc/sudoers.d/holt-ownerctl\n", source)
        self.assertIn("PUBLISH_SUDOERS=/etc/sudoers.d/holt-ownerctl-publish\n", source)
        self.assertIn("step owner-shell step_owner_shell\nstep publish step_publish\n", source)


SCOUT_CONFIG = '[scout]\ndata_repo = "o/data"\ndata_branch = "main"\ntool_repo = "o/tool"\n'


class PublishProvisionTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.tmp = Path(os.path.realpath(temporary.name))
        (self.tmp / "work").mkdir()
        self.config = self.tmp / "config.toml"
        self.sudoers = self.tmp / "sudoers-holt-ownerctl-publish"
        self.attach_sudoers = self.tmp / "sudoers-holt-ownerctl"
        self.units = self.tmp / "units"
        self.units.mkdir()
        self.scout = self.tmp / "oss-scout"

    def make_scout(self) -> None:
        (self.scout / ".git").mkdir(parents=True)
        (self.scout / "scout").mkdir()
        (self.scout / "scout" / "__main__.py").write_text("")

    def run_step(self, **stubbed: str) -> list[str]:
        stubs = r"""
set -euo pipefail
STATUS=unchanged
WARNINGS=()
die() { echo "die: $*"; exit 1; }
changed() { [[ $STATUS == skipped ]] || STATUS=changed; }
skipped() { STATUS=skipped; WARNINGS+=("$1"); }
refuse_symlink() { [[ ! -L $1 ]] || die "symlink $1"; }
ensure_dir() { echo "ensure_dir $*"; }
ensure_file() {
  if ! cmp -s "$1" "$2"; then
    cp "$1" "$2"
    changed
  fi
  echo "ensure_file $(basename "$1") ${*:2}"
}
id() {
  local flag= name
  [[ $1 != -* ]] || { flag=$1; shift; }
  name=$1
  grep -qw -- "$name" <<<"$KNOWN_USERS" || return 1
  case $flag in
    -u) echo "$STUB_UID" ;;
    -gn) echo "$name" ;;
    -nG) echo "$STUB_GROUPS" ;;
  esac
}
usermod() { echo "usermod $*"; }
exec 3>&1
visudo() { echo "visudo" >&3; return 0; }
systemctl() {
  case $1 in
    is-enabled) [[ $STUB_ENABLED == 1 ]] ;;
    *) echo "systemctl $*" >&3 ;;
  esac
}
env() { while [[ ${1:-} == *=* ]]; do shift; done; "$@"; }
git() {
  echo "git $*" >&3
  mkdir -p "${@: -1}/.git" "${@: -1}/scout"
  : >"${@: -1}/scout/__main__.py"
}
"""
        variables = "".join(
            f"{name}={value}\n"
            for name, value in {
                "HOLT_CONFIG": self.config,
                "PUBLISH_SUDOERS": self.sudoers,
                "OWNER_GH_DIR": self.tmp / "owner-gh",
                "SCOUT_DIR": self.scout,
                "SCOUT_REPO_URL": "https://github.com/someone/oss-scout.git",
                "SCOUT_UPDATE_UNIT_DIR": self.units,
                "SYSTEMD_FILES_DIR": DEPLOY / "systemd",
                "FILES_DIR": FILES,
                "TMP_DIR": self.tmp / "work",
            }.items()
        )
        functions = bash_functions(
            PROVISION,
            "publish_owner_setting",
            "scout_configured",
            "ensure_scout_checkout",
            "step_publish",
        )
        script = (
            stubs
            + variables
            + functions
            + 'step_publish\necho "status $STATUS"\n'
            + 'for warning in ${WARNINGS[@]+"${WARNINGS[@]}"}; do echo "warning: $warning"; done\n'
        )
        env = {
            **os.environ,
            "KNOWN_USERS": "aadi sam root holt agent",
            "STUB_UID": "1000",
            "STUB_GROUPS": "aadi sudo contrib",
            "STUB_ENABLED": "1",
            **stubbed,
        }
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False, env=env)
        return [line.replace(str(self.tmp), "TMP") for line in result.stdout.splitlines()]

    def test_installs_the_rule_with_the_owner_shell_off(self) -> None:
        self.make_scout()
        for label, text in [
            ("[publish] user", '[publish]\nunix_user = "aadi"\n'),
            ("owner shell's user, shell off", '[owner_shell]\nenabled = false\nunix_user = "aadi"\n'),
            ("owner shell's user, shell on", '[owner_shell]\nenabled = true\nunix_user = "aadi"\n'),
            ("both, publish first", '[publish]\nunix_user = "aadi"\n[owner_shell]\nunix_user = "sam"\n'),
        ]:
            with self.subTest(label):
                self.sudoers.unlink(missing_ok=True)
                self.config.write_text(text)
                lines = self.run_step()
                self.assertIn("status changed", lines)
                self.assertEqual(
                    self.sudoers.read_text().splitlines()[-1],
                    f"holt ALL=(aadi) NOPASSWD: {OWNERCTL_INSTALLED} publish",
                )
                self.assertIn("ensure_dir TMP/owner-gh aadi aadi 700", lines)
                self.assertFalse(self.attach_sudoers.exists(), "the attach rule is not this step's")

    def test_removes_the_rule_when_no_owner_user_is_left(self) -> None:
        self.make_scout()
        self.sudoers.write_text("old\n")
        self.config.write_text('public_origin = "x"\n')
        self.assertIn("status changed", self.run_step())
        self.assertFalse(self.sudoers.exists())

    def test_installs_nothing_when_the_config_cannot_be_read(self) -> None:
        self.make_scout()
        self.config.write_text("[publish\n")
        lines = self.run_step()
        self.assertIn("status skipped", lines)
        self.assertFalse(self.sudoers.exists())

    def test_refuses_users_that_are_not_the_owner(self) -> None:
        self.make_scout()
        for user in ["root", "holt", "agent", "Aadi", "a b", "nobody-here"]:
            with self.subTest(user):
                self.config.write_text(f'[publish]\nunix_user = "{user}"\n')
                lines = self.run_step()
                self.assertTrue(any(line.startswith("die:") for line in lines), lines)
                self.assertFalse(self.sudoers.exists())

    def test_adds_the_owner_to_contrib_and_warns_about_the_login(self) -> None:
        self.make_scout()
        self.config.write_text('[publish]\nunix_user = "aadi"\n')
        lines = self.run_step(STUB_GROUPS="aadi sudo")
        self.assertIn("usermod -aG contrib aadi", lines)
        self.assertTrue(
            any(line.startswith("warning: Publish has no GitHub login yet") for line in lines), lines
        )
        self.assertTrue(any("GH_CONFIG_DIR=TMP/owner-gh gh auth login" in line for line in lines), lines)

    def test_installs_the_scout_checkout_timer_and_enables_it(self) -> None:
        self.config.write_text(SCOUT_CONFIG)
        lines = self.run_step(STUB_ENABLED="0")
        self.assertTrue(any(line.startswith(
                "git -c core.hooksPath=/dev/null -c submodule.recurse=false clone --quiet --depth 1 --branch main"
            ) for line in lines), lines)
        self.assertTrue((self.scout / "scout" / "__main__.py").exists())
        self.assertIn("systemctl enable --now holt-oss-scout-update.timer", lines)
        self.assertTrue((self.units / "holt-oss-scout-update.service").exists())
        self.assertTrue((self.units / "holt-oss-scout-update.timer").exists())

    def test_makes_no_checkout_for_a_holt_without_scout(self) -> None:
        self.config.write_text('[publish]\nunix_user = "aadi"\n')
        lines = self.run_step(STUB_ENABLED="0")
        self.assertFalse(self.scout.exists())
        self.assertFalse(any("oss-scout" in line for line in lines), lines)
        self.assertTrue(self.sudoers.exists())

    def test_keeps_a_checkout_that_is_there_up_to_date_without_scout(self) -> None:
        self.make_scout()
        self.config.write_text('public_origin = "x"\n')
        self.assertIn(
            "systemctl enable --now holt-oss-scout-update.timer", self.run_step(STUB_ENABLED="0")
        )

    def test_is_idempotent_with_the_checkout_in_place(self) -> None:
        self.make_scout()
        self.config.write_text('[publish]\nunix_user = "aadi"\n')
        self.run_step()
        self.assertIn("status unchanged", self.run_step())

    def test_refuses_a_scout_folder_that_is_not_a_checkout(self) -> None:
        self.scout.mkdir()
        self.config.write_text('[publish]\nunix_user = "aadi"\n')
        self.assertTrue(any(line.startswith("die:") for line in self.run_step()))


class OssScoutUpdateUnitTest(unittest.TestCase):
    service = (DEPLOY / "systemd" / "holt-oss-scout-update.service").read_text()
    timer = (DEPLOY / "systemd" / "holt-oss-scout-update.timer").read_text()

    def test_service_fetches_and_resets_to_the_main_branch_only(self) -> None:
        self.assertIn("Type=oneshot", self.service)
        self.assertIn("fetch --depth 1 origin main", self.service)
        self.assertIn("reset --hard FETCH_HEAD", self.service)
        self.assertNotIn("User=", self.service.replace("User=root", ""))
        for line in (
            "ProtectSystem=strict",
            "ProtectHome=yes",
            "NoNewPrivileges=yes",
            "PrivateTmp=yes",
            "CapabilityBoundingSet=\n",
            "PrivateDevices=yes",
            "ProtectKernelTunables=yes",
            "ProtectKernelModules=yes",
            "ProtectControlGroups=yes",
            "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
            "GIT_ALLOW_PROTOCOL=https",
        ):
            self.assertIn(line, self.service)
        self.assertEqual(self.service.count("-c core.fsmonitor=false"), 2)
        self.assertRegex(self.service, r"ReadWritePaths=/opt/oss-scout\b")

    def test_timer_runs_weekly_and_catches_up(self) -> None:
        self.assertIn("OnCalendar=weekly", self.timer)
        self.assertIn("Persistent=true", self.timer)
        self.assertIn("WantedBy=timers.target", self.timer)


class VerifyBoundaryPublishTest(unittest.TestCase):
    RULE = f"holt ALL=(aadi) NOPASSWD: {OWNERCTL_INSTALLED} publish"

    def run_checks(self, **overrides: str) -> list[str]:
        source = VERIFY_BOUNDARY.read_text()
        start = source.index("# begin check_publish")
        block = source[start : source.index("# end check_publish", start)]
        helpers = "FAILED=0\n" + "".join(
            re.search(rf"^{name}\(\).*?(?:^\}}\n|\}}\n)", source, re.MULTILINE | re.DOTALL).group(0)
            for name in ["pass", "fail", "expect_ok", "expect_fail", "as_agent_test", "as_holt_test"]
        )
        stubs = r"""
set -uo pipefail
sudo() {
  case $1 in
    sed) [[ $STUB_INSTALLED == 1 ]] && echo aadi ;;
    test) if [[ $3 == /opt/oss-scout ]]; then [[ -n $STUB_SCOUT_STAT ]]; else [[ $STUB_INSTALLED == 1 ]]; fi ;;
    stat)
      case $4 in
        /opt/oss-scout) echo "$STUB_SCOUT_STAT" ;;
        */owner-gh) echo "$STUB_GH_STAT" ;;
        *) echo "$STUB_RULES_STAT" ;;
      esac
      ;;
    visudo) return 0 ;;
    grep) printf '%s\n' "$STUB_RULES" ;;
  esac
}
as_agent() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ && $5 == -w ]]; then
    return "$STUB_SCOUT_AGENT_W_RC"
  fi
  case "$*" in
    *" sudo -n -u "*) echo "$STUB_AGENT_SUDO_OUT"; return "$STUB_AGENT_SUDO_RC" ;;
    *"ownerctl publish"*) return "$STUB_AGENT_CTL_RC" ;;
    *) return "$STUB_AGENT_READ_RC" ;;
  esac
}
as_holt() {
  if [[ $1 == bash && $2 == -c && $3 == 'builtin test "$@"' && $4 == _ && $5 == -w ]]; then
    return "$STUB_SCOUT_HOLT_W_RC"
  fi
  case "$*" in
    "sudo -n -l -u aadi /usr/local/libexec/holt/ownerctl publish") return "$STUB_HOLT_PUBLISH_RC" ;;
    "sudo -n -l -u aadi /usr/local/libexec/holt/ownerctl publish extra") return "$STUB_HOLT_EXTRA_RC" ;;
    *) return "$STUB_HOLT_READ_RC" ;;
  esac
}
systemctl() { return "$STUB_TIMER_RC"; }
scout_off() { return "$STUB_SCOUT_OFF_RC"; }
"""
        env = {
            **os.environ,
            "STUB_INSTALLED": "1",
            "STUB_SCOUT_STAT": "directory 755 root:root",
            "STUB_GH_STAT": "directory 700 aadi",
            "STUB_RULES_STAT": "440 root:root",
            "STUB_RULES": self.RULE,
            "STUB_AGENT_CTL_RC": "1",
            "STUB_AGENT_SUDO_OUT": "sudo: a password is required",
            "STUB_AGENT_SUDO_RC": "1",
            "STUB_AGENT_READ_RC": "1",
            "STUB_SCOUT_AGENT_W_RC": "1",
            "STUB_SCOUT_HOLT_W_RC": "1",
            "STUB_HOLT_PUBLISH_RC": "0",
            "STUB_HOLT_EXTRA_RC": "1",
            "STUB_HOLT_READ_RC": "1",
            "STUB_TIMER_RC": "0",
            "STUB_SCOUT_OFF_RC": "1",
            **overrides,
        }
        script = stubs + helpers + block + "check_publish\n"
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False, env=env)
        return result.stdout.splitlines()

    def failed(self, **overrides: str) -> list[str]:
        return [line for line in self.run_checks(**overrides) if line.startswith("FAIL")]

    def test_passes_when_everything_is_as_provisioned(self) -> None:
        lines = self.run_checks()
        self.assertEqual([line for line in lines if line.startswith("FAIL")], [], lines)
        self.assertGreaterEqual(len([line for line in lines if line.startswith("PASS")]), 10)

    def test_is_called_after_the_owner_shell_check(self) -> None:
        source = VERIFY_BOUNDARY.read_text()
        self.assertLess(source.index("\ncheck_owner_shell\n"), source.index("\ncheck_publish\n"))

    def test_skips_the_rule_checks_with_no_owner_user(self) -> None:
        lines = self.run_checks(STUB_INSTALLED="0")
        self.assertEqual([line for line in lines if line.startswith("FAIL")], [])
        self.assertTrue(any(line.startswith("SKIP") for line in lines), lines)

    def test_a_missing_checkout_is_a_fault_only_with_scout(self) -> None:
        missing = {"STUB_SCOUT_STAT": "", "STUB_TIMER_RC": "1"}
        self.assertEqual(self.failed(**missing, STUB_SCOUT_OFF_RC="0"), [])
        self.assertEqual(len(self.failed(**missing)), 2)
        # One that is there is checked, with or without Scout.
        self.assertEqual(len(self.failed(STUB_SCOUT_STAT="directory 777 root:root", STUB_SCOUT_OFF_RC="0")), 1)

    def test_fails_each_thing_that_is_wrong(self) -> None:
        cases = {
            "scout not root's": {"STUB_SCOUT_STAT": "directory 775 aadi:aadi"},
            "scout writable by holt": {"STUB_SCOUT_HOLT_W_RC": "0"},
            "scout writable by agent": {"STUB_SCOUT_AGENT_W_RC": "0"},
            "timer not enabled": {"STUB_TIMER_RC": "1"},
            "rule file writable": {"STUB_RULES_STAT": "644 root:root"},
            "rule with an extra command": {"STUB_RULES": self.RULE + " attach"},
            "rule for root": {"STUB_RULES": self.RULE.replace("(aadi)", "(root)")},
            "holt cannot publish": {"STUB_HOLT_PUBLISH_RC": "1"},
            "holt may add an argument": {"STUB_HOLT_EXTRA_RC": "0"},
            "agent can run ownerctl": {"STUB_AGENT_CTL_RC": "0"},
            "agent's sudo is not refused": {"STUB_AGENT_SUDO_OUT": "something else", "STUB_AGENT_SUDO_RC": "1"},
            "gh dir is open": {"STUB_GH_STAT": "directory 755 aadi"},
            "agent can read the gh login": {"STUB_AGENT_READ_RC": "0"},
            "holt can read the gh login": {"STUB_HOLT_READ_RC": "0"},
        }
        for label, overrides in cases.items():
            with self.subTest(label):
                self.assertTrue(self.failed(**overrides), label)


class HoltgitCommentTest(unittest.TestCase):
    def test_no_longer_says_publishing_is_planned_or_that_u_is_forbidden(self) -> None:
        text = (DEPLOY / "bin" / "holtgit").read_text()
        self.assertNotIn("planned in #23", text)
        self.assertNotIn("without -u", text)


if __name__ == "__main__":
    unittest.main()
