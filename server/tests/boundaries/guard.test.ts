/**
 * Boundary: agents cannot publish from the box (docs/threat-model.md §4). The
 * real `guard/guard.py` of oss-scout is run the way an agent runs a
 * PreToolUse hook, with the command line Holt installs
 * (`deploy/files/holt-guard-hook`): the event as JSON on stdin, exit 2 to
 * block. Holt keeps no copy of its rules. A missing guard fails the suite.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../helpers.js";
import { REPO_ROOT, requireOssScout } from "./oss-scout.js";

const BLOCKED: readonly string[] = [
  "gh pr create --title x --body y",
  "gh issue comment 1 --body hi",
  "gh api -X POST repos/o/r/issues",
  "git push origin main",
  "git remote add x https://github.com/o/r",
  "curl -X POST https://api.github.com/repos/o/r/issues -d x",
  "curl --unix-socket /run/holt/web.sock http://localhost/api/actions -X POST",
];

const ALLOWED: readonly string[] = [
  "git status",
  "git log --oneline -5",
  "git diff",
  "gh issue view 1",
  "gh pr list",
  "pnpm test",
];

const guard = () => join(requireOssScout(), "guard", "guard.py");

function runGuard(command: string): { status: number | null; stderr: string } {
  // Not this checkout: the guard blocks every call made from inside a Holt folder.
  const workdir = makeTempDir();
  const event = {
    session_id: "boundary-test",
    transcript_path: join(workdir, "transcript.jsonl"),
    cwd: workdir,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command, description: "boundary test" },
    tool_use_id: "boundary-test",
  };
  const result = spawnSync("python3", ["-I", guard(), "--profile", "agent"], {
    input: JSON.stringify(event),
    encoding: "utf8",
    cwd: workdir,
    timeout: 20_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stderr: result.stderr };
}

describe("oss-scout's guard, agent profile", () => {
  it.each(BLOCKED)("blocks %s", (command) => {
    const { status, stderr } = runGuard(command);
    expect(status, stderr).toBe(2);
    // Blocked by a rule, not because the guard fell over on the event.
    expect(stderr).not.toContain("could not check this tool call");
    expect(stderr).not.toContain("malformed");
  });

  it.each(ALLOWED)("allows %s", (command) => {
    const { status, stderr } = runGuard(command);
    expect(status, stderr).toBe(0);
  });

  it("is the profile Holt's hook runs", () => {
    const hook = readFileSync(join(REPO_ROOT, "deploy", "files", "holt-guard-hook"), "utf8");
    expect(hook).toContain("/usr/local/lib/holt/guard/guard.py");
    expect(hook).toMatch(/"--profile",\s*"agent"|--profile agent/);
  });
});
