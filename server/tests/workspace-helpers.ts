import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { makeTempDir } from "./helpers.js";

/** git with no user or system settings, as a fixture's author. */
export function git(directory: string, ...args: string[]): string {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * A real clone with one commit, in `at` or in a temp folder of its own. Its
 * `origin` is the GitHub address of the project a folder `<owner>__<repo>`
 * names, as `agentctl` leaves it, and of `o/r` otherwise. Nothing is fetched
 * from there.
 */
export function makeClone(at?: string): string {
  const upstream = makeTempDir();
  git(upstream, "init", "-q", "-b", "main");
  writeFileSync(join(upstream, "README"), "hello\n");
  git(upstream, "add", "README");
  git(upstream, "commit", "-q", "-m", "first");
  const clone = at ?? join(makeTempDir(), "clone");
  git(upstream, "clone", "-q", upstream, clone);
  const named = /^(.+?)__(.+)$/.exec(basename(clone));
  const project = named === null ? "o/r" : `${named[1]}/${named[2]}`;
  git(clone, "remote", "set-url", "origin", `https://github.com/${project}`);
  return clone;
}
