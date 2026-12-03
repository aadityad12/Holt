import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers.js";

/** A `dashboard.json` payload with one item in each of two groups, heavy fields included. */
export function dashboard(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    generated_at: "2026-12-01T00:00:00+00:00",
    login: "someone",
    digest: { date: "2026-12-01" },
    inbox: [
      {
        id: "ready",
        label: "Ready to send",
        items: [
          {
            key: "o/r#7",
            slug: "o__r__7",
            headline: "Fix a crash",
            patch: "+secret patch",
            pr: { title: "Fix" },
            post: "I would like to take this.",
            briefing: { summary: "long text" },
          },
        ],
      },
      {
        id: "briefings",
        label: "New briefings",
        items: [{ key: "o/r#8", slug: "o__r__8", briefing: { summary: "more" } }],
      },
      {
        id: "waiting",
        label: "Waiting",
        // As the scout writes it: no headline, briefing or field.
        items: [
          {
            key: "o/r#10",
            slug: "o__r__10",
            followup: {
              dir: "followups/o__r__10",
              kind: "small",
              reply: "Done, thanks.",
              talking_points: ["one"],
              comments_addressed: [1],
              problems: [],
              done: false,
              patch: "diff --git a/x b/x\n+secret follow-up\n",
            },
          },
        ],
      },
    ],
    to_do: 2,
    note: "a note",
    in_flight: [{ key: "o/r#9", slug: "o__r__9" }],
    portfolio: {
      merged_prs: 3,
      open_prs: 1,
      projects: [
        { repo: "o/a", merged: 3, open: 0 },
        { repo: "o/b", merged: 0, open: 1 },
        { repo: "o/c" },
      ],
    },
    limits: { featured: 3, summary: 200 },
    run_again: { daily_cap: 1, cooldown_minutes: 60 },
    projects: { home: null, repos: [] },
    log: { actions: [{ action: "later" }], runs: [{ found: 1 }] },
    ...overrides,
  };
}

/**
 * `dashboard.json` text with `overrides`, where each "@raw" string is replaced
 * by `raw`, for JSON that JSON.stringify cannot or would not write.
 */
export function rawDashboard(overrides: Record<string, unknown>, raw: string): string {
  return JSON.stringify(dashboard(overrides)).replaceAll('"@raw"', () => raw);
}

/** Arrays nested `depth` deep: JSON.parse reads it, JSON.stringify cannot write it. */
export function nested(depth: number): string {
  return "[".repeat(depth) + "]".repeat(depth);
}

const GIT_ENV: NodeJS.ProcessEnv = {
  PATH: process.env["PATH"] ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] })
    .toString("utf8")
    .trim();
}

export const BRANCH = "claude/scout-data";

export interface Remote {
  /** The file:// URL of the bare repository, so clones are really shallow. */
  url: string;
  bare: string;
  /** Commits files to the branch and returns the commit. `null` deletes a file. */
  commit: (files: Record<string, string | Buffer | null>) => string;
  /** `dashboard.json` with these overrides, committed. */
  publish: (overrides?: Record<string, unknown>) => string;
  /** Replaces the branch history with one new root commit. */
  rewrite: (files: Record<string, string>) => string;
  /** The temp working tree commits are made in. */
  work: string;
}

/** A temporary bare repository standing in for the data repository on GitHub. */
export function makeRemote(): Remote {
  const root = makeTempDir();
  const bare = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "--bare", "--initial-branch=main", bare);
  git(root, "init", `--initial-branch=${BRANCH}`, work);
  git(work, "remote", "add", "origin", bare);
  const write = (files: Record<string, string | Buffer | null>): void => {
    for (const [name, content] of Object.entries(files)) {
      const path = join(work, name);
      if (content === null) {
        rmSync(path, { force: true });
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  };
  const push = (message: string): string => {
    git(work, "add", "-A");
    git(work, "commit", "--allow-empty", "-m", message);
    git(work, "push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`);
    return git(work, "rev-parse", "HEAD");
  };
  const commit: Remote["commit"] = (files) => {
    write(files);
    return push("update");
  };
  return {
    url: pathToFileURL(bare).href,
    bare,
    work,
    commit,
    publish: (overrides = {}) => commit({ "dashboard.json": JSON.stringify(dashboard(overrides)) }),
    rewrite: (files) => {
      git(work, "checkout", "--orphan", "rewritten");
      write(files);
      const head = push("rewritten history");
      git(work, "checkout", "-B", BRANCH);
      git(work, "branch", "-D", "rewritten");
      return head;
    },
  };
}
