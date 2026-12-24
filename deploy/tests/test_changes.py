"""Exercise the Changes reader against real repositories and configuration."""

import json
import tempfile
import time
import unittest
from pathlib import Path

from test_deploy import agentctl, call_agentctl, git


class ChangesTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.repo = self.root / "copy-example-12345678"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        for name in ("edited.py", "deleted", "old name", "staged", "replaced/inside"):
            file = self.repo / name
            file.parent.mkdir(exist_ok=True)
            file.write_text("before\nsecond\n")
        (self.repo / "old name").write_text("unique rename content\n")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-qm", "base")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(self.repo, "switch", "-qc", "topic")

    def inspect(self, *args, scope="everything", repo=None):
        code, out, err = call_agentctl(
            ["changes", str(repo or self.repo), scope, *args], agentctl.run_command, str(self.root)
        )
        self.assertEqual(code, 0, (out, err))
        return json.loads(out)

    def test_layers_renames_binary_large_and_literal_names(self):
        names = ['-dash', 'a\nline.txt', 'a\rline.txt', 'é "quote".rs', ':(glob)*']
        (self.repo / "edited.py").write_text("committed\nsecond\n")
        git(self.repo, "commit", "-qam", "topic")
        (self.repo / "staged").write_text("staged\nsecond\n")
        git(self.repo, "add", "staged")
        (self.repo / "staged").write_text("working\nsecond\n")
        (self.repo / "deleted").unlink()
        git(self.repo, "mv", "old name", "new name")
        (self.repo / "binary").write_bytes(b"hello\x00world")
        (self.repo / "large").write_text("x" * (agentctl.MAX_CHANGE_BLOB + 1))
        for name in names:
            (self.repo / name).write_text("<script>text</script>\n")
        files = {file["path"]: file for file in self.inspect()["files"]}
        self.assertEqual(set(files), {*names, "edited.py", "staged", "deleted", "new name", "binary", "large"})
        self.assertEqual([files["edited.py"][key] for key in ("status", "added", "removed")], ["M", 1, 1])
        self.assertEqual(files["deleted"]["status"], "D")
        self.assertEqual(files["new name"]["status"], "R")
        self.assertEqual(files["new name"]["old_path"], "old name")
        self.assertTrue(files["binary"]["binary"])
        self.assertEqual(self.inspect(files["binary"]["id"], "whole")["state"], "binary")
        self.assertEqual(self.inspect(files["large"]["id"], "diff")["state"], "too_large")
        self.assertEqual(self.inspect(files["large"]["id"], "whole")["state"], "too_large")
        self.assertEqual(self.inspect(files["deleted"]["id"], "whole")["text"], "before\nsecond\n")
        detail = self.inspect(files["staged"]["id"], "whole")
        self.assertIn("+working\n", detail["patch"])
        self.assertEqual(detail["text"], "working\nsecond\n")
        for name in names:
            self.assertEqual(self.inspect(files[name]["id"], "whole")["text"], "<script>text</script>\n")
        pending = {file["path"] for file in self.inspect(scope="uncommitted")["files"]}
        self.assertEqual(pending, set(files) - {"edited.py"})
        self.assertEqual(self.inspect(files["edited.py"]["id"], "diff", scope="uncommitted"),
                         {"state": "file_missing"})

    def test_clone_config_symlink_and_invalid_requests(self):
        marker = self.root / "ran"
        script = self.root / "program"
        script.write_text(f"#!/bin/sh\ntouch '{marker}'\n")
        script.chmod(0o755)
        value = str(script)
        for key in ("core.fsmonitor", "core.pager", "core.hooksPath", "diff.external",
                    "diff.payload.textconv", "filter.payload.clean", "filter.payload.process"):
            # Write the trap settings without using git to read them back.
            section, setting = key.rsplit(".", 1)
            words = section.split(".", 1)
            section = words[0] if len(words) == 1 else f'{words[0]} "{words[1]}"'
            with (self.repo / ".git/config").open("a") as config:
                config.write(f"\n[{section}]\n\t{setting} = {value}\n")
        (self.repo / ".gitattributes").write_text("* diff=payload filter=payload\n")
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "inside").write_text("never read this")
        (self.repo / "replaced/inside").unlink()
        (self.repo / "replaced").rmdir()
        (self.repo / "replaced").symlink_to(outside)
        files = {file["path"]: file for file in self.inspect()["files"]}
        self.assertTrue(files["replaced"]["link"])
        link = self.inspect(files["replaced"]["id"], "whole")
        self.assertEqual(link["text"], str(outside))
        self.assertNotIn("never read this", json.dumps(link))
        self.assertEqual(self.inspect(files["replaced/inside"]["id"], "whole")["text"], "before\nsecond\n")
        for path in (str(outside), "../outside", ".git/config", "replaced/inside", "--help"):
            code, _, _ = call_agentctl(
                ["changes", str(self.repo), "everything", path, "whole"],
                agentctl.run_command, str(self.root),
            )
            self.assertEqual(code, 2)
        with (self.repo / ".git/config").open("a") as config:
            config.write(f"\n[include]\n\tpath = {script}\n")
        code, _, err = call_agentctl(
            ["changes", str(self.repo), "everything"], agentctl.run_command, str(self.root)
        )
        self.assertEqual(code, 1)
        self.assertIn("includes another file", err)
        self.assertFalse(marker.exists())
        self.assertEqual(self.inspect(repo=self.root / "gone"), {"state": "clone_missing"})

    def test_clean_ignored_unborn_and_missing_base(self):
        self.assertEqual(self.inspect()["files"], [])
        (self.repo / ".git/info/exclude").write_text("local-cache\n")
        (self.repo / "local-cache").write_text("ignored\n")
        self.assertEqual(self.inspect()["files"], [])
        (self.repo / "staged").write_text("only in the index and work tree\n")
        git(self.repo, "add", "staged")
        files = self.inspect(scope="uncommitted")["files"]
        self.assertEqual([entry["path"] for entry in files], ["staged"])
        git(self.repo, "update-ref", "-d", "refs/remotes/origin/main")
        git(self.repo, "branch", "-D", "main")
        self.assertEqual(self.inspect(), {"state": "base_missing"})
        self.assertEqual(len(self.inspect(scope="uncommitted")["files"]), 1)

        empty = self.root / "unborn"
        empty.mkdir()
        git(empty, "init", "-q", "-b", "main")
        (empty / "new").write_bytes(b"one\r\ntwo\r\n")
        files = self.inspect(repo=empty)["files"]
        self.assertEqual(files[0]["status"], "A")
        self.assertEqual(self.inspect(files[0]["id"], "whole", repo=empty)["text"], "one\r\ntwo\r\n")

    def test_everything_compares_to_the_merge_base(self):
        git(self.repo, "switch", "-q", "main")
        (self.repo / "base-only").write_text("added on the other branch\n")
        git(self.repo, "add", "base-only")
        git(self.repo, "commit", "-qm", "advance base")
        git(self.repo, "update-ref", "refs/remotes/origin/main", "HEAD")
        git(self.repo, "switch", "-q", "topic")
        (self.repo / "edited.py").write_text("on topic\nsecond\n")
        git(self.repo, "commit", "-qam", "advance topic")
        self.assertEqual([entry["path"] for entry in self.inspect()["files"]], ["edited.py"])
        self.assertEqual(self.inspect(scope="uncommitted")["files"], [])
        git(self.repo, "update-ref", "refs/remotes/origin/release/current", "HEAD")
        self.assertEqual(self.inspect("--base=release/current")["files"], [])
        self.assertEqual(self.inspect("--base=release/missing"), {"state": "base_missing"})

    def test_submodule_is_compared_by_id_and_never_opened(self):
        oid = git(self.repo, "rev-parse", "HEAD").strip()
        git(self.repo, "update-index", "--add", "--cacheinfo", f"160000,{oid},module")
        (self.repo / "module").mkdir()
        (self.repo / "module/.git").write_text("gitdir: /missing\n")
        files = self.inspect()["files"]
        self.assertEqual(len(files), 1)
        self.assertTrue(files[0]["submodule"])
        self.assertEqual(self.inspect(files[0]["id"], "whole")["state"], "binary")

    def test_300_files_and_no_clone_writes(self):
        for index in range(300):
            (self.repo / f"file-{index}").write_text(f"line {index}\n")
        index = self.repo / ".git/index"
        before = index.read_bytes()
        stamp = index.stat().st_mtime_ns
        started = time.monotonic()
        files = self.inspect()["files"]
        elapsed = time.monotonic() - started
        self.assertEqual(len(files), 300)
        self.assertLess(elapsed, 10)
        self.assertEqual(index.read_bytes(), before)
        self.assertEqual(index.stat().st_mtime_ns, stamp)
        self.assertTrue(all(file["added"] == 1 for file in files))
        print(f"Changes list for 300 files: {elapsed:.3f}s")
