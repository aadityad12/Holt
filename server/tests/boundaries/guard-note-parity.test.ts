/**
 * Boundary: the note on an approval card ("the guard will block this") says what the real
 * guard does. The guard of oss-scout (`guard/guard.py --profile agent`) is run the way an
 * agent runs a PreToolUse hook, on the same calls that `mentionsGuardedAction` is asked about,
 * and the two must agree. Holt keeps no copy of the guard's rules; a missing guard fails the
 * suite (see oss-scout.ts).
 *
 * The note is allowed to be loose in one direction only, to warn for something the guard
 * would let through, and the table below holds none of those: each call is one both read the
 * same. What the guard refuses for other reasons (text fed into a shell) is not in it.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mentionsGuardedAction } from "../../src/approvals/guard-note.js";
import { makeTempDir } from "../helpers.js";
import { requireOssScout } from "./oss-scout.js";

interface Call {
  tool: string;
  input: Record<string, unknown>;
}

const bash = (command: string): Call => ({ tool: "Bash", input: { command } });

/** What the guard does with a call: true when it blocks it (exit 2). */
function guardBlocks({ tool, input }: Call): boolean {
  // Not this checkout: the guard blocks every call made from inside a Holt folder.
  const workdir = makeTempDir();
  const event = {
    session_id: "parity-test",
    transcript_path: join(workdir, "transcript.jsonl"),
    cwd: workdir,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: input,
    tool_use_id: "parity-test",
  };
  const result = spawnSync(
    "python3",
    ["-I", join(requireOssScout(), "guard", "guard.py"), "--profile", "agent"],
    { input: JSON.stringify(event), encoding: "utf8", cwd: workdir, timeout: 20_000 },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0 && result.status !== 2) {
    throw new Error(`the guard failed (${String(result.status)}): ${result.stderr}`);
  }
  return result.status === 2;
}

const BLOCKED: readonly Call[] = [
  bash("gh pr create --title x --body y"),
  bash("gh pr new"),
  bash("gh issue comment 1 --body hi"),
  bash("gh release delete-asset v1 a.zip"),
  bash("gh repo edit --mark-template"),
  bash("gh project item-add 1 --owner o"),
  bash("gh project item-archive 1"),
  bash("gh project item-create 1"),
  bash("gh project item-delete 1"),
  bash("gh project item-edit --id 1"),
  bash("gh project field-create 1"),
  bash("gh project field-delete --id 1"),
  bash("gh api -X POST repos/o/r/issues"),
  bash("gh api repos/o/r/issues -f title=x"),
  bash("gh workflow run build.yml"),
  bash("git push origin main"),
  bash("git -C x push"),
  bash("g'i't pu\\sh origin main"),
  bash("gh pr cre''ate --title x"),
  bash('git "pu"sh origin main'),
  bash("git remote add x https://github.com/o/r"),
  bash("git remote set-url origin https://example.com/r"),
  bash("git config remote.origin.url https://example.com/r"),
  bash("git config url.x.insteadOf y"),
  bash("curl -X POST https://api.github.com/repos/o/r/issues -d x"),
  bash("curl -sSXPOST https://api.github.com/repos/o/r/issues"),
  bash("curl -d x https://api.github.com/repos/o/r/issues"),
  bash("wget --post-data=x https://api.github.com/repos/o/r/issues"),
  bash("http POST https://api.github.com/repos/o/r/issues"),
  bash("xh PATCH https://api.github.com/repos/o/r"),
  bash("sudo ls"),
  bash("doas ls"),
  bash("pkexec ls"),
  bash("run0 ls"),
  bash("socat - UNIX-CONNECT:/run/holt/agent.sock"),
  bash("curl --unix-socket /run/holt/web.sock http://localhost/"),
  bash("nc -U /tmp/s"),
  bash("cat /etc/holt/config.toml"),
  bash("ls /var/lib/holt"),
  bash("cat ~holt/x"),
  { tool: "Read", input: { file_path: "/etc/holt/config.toml" } },
  { tool: "Edit", input: { file_path: "/var/lib/holt/holt.db", old_string: "a", new_string: "b" } },
  { tool: "Write", input: { file_path: "/run/holt/agent.sock", content: "x" } },
  { tool: "NotebookEdit", input: { notebook_path: "/srv/holt/n.ipynb" } },
  { tool: "Glob", input: { pattern: "**/etc/holt/**" } },
  { tool: "mcp__github__create_issue", input: { title: "x" } },
];

const ALLOWED: readonly Call[] = [
  bash("git status"),
  bash("git log --oneline -5"),
  bash("git diff"),
  bash("git config user.name x"),
  bash("git remote -v"),
  bash("gh issue view 1"),
  bash("gh pr list"),
  bash("gh api repos/o/r/issues"),
  bash("curl https://api.github.com/repos/o/r"),
  bash("curl -X GET https://api.github.com/repos/o/r"),
  bash("wget https://github.com/o/r/archive/main.zip"),
  bash("ls /var/lib/apt"),
  bash("cat /etc/hosts"),
  bash("pnpm test"),
  // A document or a test that only mentions a push, a write or sudo is not blocked.
  {
    tool: "Write",
    input: { file_path: "docs/notes.md", content: "Run `git push`, `gh pr create`, sudo." },
  },
  {
    tool: "Edit",
    input: { file_path: "a.test.ts", old_string: "git push", new_string: "gh pr create" },
  },
  { tool: "Write", input: { file_path: "docs/ops.md", content: "see /etc/holt/config.toml" } },
  { tool: "Read", input: { file_path: "/etc/hosts" } },
  { tool: "mcp__github__get_issue", input: { number: 1 } },
  { tool: "TodoWrite", input: { todos: [{ content: "git push" }] } },
];

describe("the note on an approval card says what the real guard does", () => {
  it.each(BLOCKED.map((call) => [JSON.stringify(call), call] as const))(
    "blocks, and warns: %s",
    (_name, call) => {
      expect(guardBlocks(call), "the guard").toBe(true);
      expect(mentionsGuardedAction(call.tool, call.input), "the note").toBe(true);
    },
  );

  it.each(ALLOWED.map((call) => [JSON.stringify(call), call] as const))(
    "lets through, and says nothing: %s",
    (_name, call) => {
      expect(guardBlocks(call), "the guard").toBe(false);
      expect(mentionsGuardedAction(call.tool, call.input), "the note").toBe(false);
    },
  );
});
