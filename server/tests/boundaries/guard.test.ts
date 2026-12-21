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
import { parseConfig } from "../../src/config.js";
import { cloneFolderName, DEFAULT_CONTRIB_DIR } from "../../src/workspaces/repo.js";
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

function runGuardEvent(
  tool: string,
  input: Record<string, unknown>,
  eventCwd: string,
): { status: number | null; stderr: string } {
  // Run python from an unrelated temp dir; guard.py evaluates the event's `cwd`.
  const workdir = makeTempDir();
  const event = {
    session_id: "boundary-test",
    transcript_path: join(workdir, "transcript.jsonl"),
    cwd: eventCwd,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: input,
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

function runGuard(command: string): { status: number | null; stderr: string } {
  // Not this checkout: the guard blocks every call made from inside a Holt folder.
  const workdir = makeTempDir();
  return runGuardEvent("Bash", { command, description: "boundary test" }, workdir);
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

describe("oss-scout's guard allows Holt's default session workspace and briefing paths", () => {
  const defaultConfig = parseConfig('public_origin = "https://holt.example.ts.net"\n', {});
  const sessionCwd = join(DEFAULT_CONTRIB_DIR, cloneFolderName("openssl/openssl"));
  const briefingFile = join(
    defaultConfig.sessions.briefings_dir,
    "openssl__openssl__1",
    "briefing.json",
  );

  it.each([
    ["Bash", { command: "printenv OSS_HOLT_MODE" }],
    ["Bash", { command: "git status" }],
    ["Bash", { command: `cat ${briefingFile}` }],
    ["Read", { file_path: briefingFile }],
  ] as const)("allows %s %o from default session cwd", (tool, input) => {
    const { status, stderr } = runGuardEvent(tool, { ...input }, sessionCwd);
    expect(status, stderr).toBe(0);
  });

  it("still blocks pushes and Holt config reads from default session cwd", () => {
    const push = runGuardEvent("Bash", { command: "git push origin main" }, sessionCwd);
    expect(push.status, push.stderr).toBe(2);
    expect(push.stderr).not.toContain("could not check this tool call");

    const readConfig = runGuardEvent("Read", { file_path: "/etc/holt/config.toml" }, sessionCwd);
    expect(readConfig.status, readConfig.stderr).toBe(2);
    expect(readConfig.stderr).not.toContain("could not check this tool call");
  });

  it.each(["/srv/holt", "/srv/holt/oss-contrib/openssl__openssl", "/var/lib/holt"])(
    "blocks tool calls when cwd is under %s",
    (blockedCwd) => {
      const { status, stderr } = runGuardEvent("Bash", { command: "git status" }, blockedCwd);
      expect(status, stderr).toBe(2);
      expect(stderr).toContain("Holt's folders and credentials are off limits");
    },
  );

  it("keeps deploy workspace roots in sync with Holt's default contrib directory", () => {
    const agentctl = readFileSync(join(REPO_ROOT, "deploy", "files", "agentctl"), "utf8");
    const chatBroker = readFileSync(
      join(REPO_ROOT, "deploy", "files", "agent-chat-broker"),
      "utf8",
    );
    const ownerctl = readFileSync(join(REPO_ROOT, "deploy", "files", "ownerctl"), "utf8");
    expect(agentctl).toContain(`WORKSPACE_ROOT = "${DEFAULT_CONTRIB_DIR}"`);
    expect(chatBroker).toContain(`ROOT = '${DEFAULT_CONTRIB_DIR}'`);
    expect(ownerctl).toContain(`CLONE_ROOT = "${DEFAULT_CONTRIB_DIR}"`);
  });
});
