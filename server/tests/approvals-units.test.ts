import { describe, expect, it } from "vitest";
import { mentionsGuardedAction } from "../src/approvals/guard-note.js";
import { viewOfToolInput } from "../src/approvals/display.js";
import {
  ApprovalService,
  MAX_PENDING_PER_SESSION,
  MAX_TERMINAL_WAITERS,
  MAX_TERMINAL_WAITERS_PER_SESSION,
  UNANSWERED_MESSAGE,
} from "../src/approvals/service.js";
import { sanitizeEvent } from "../src/chat/sanitize.js";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import type { AuditEntry } from "../src/audit.js";
import { makeTempDir } from "./helpers.js";

describe("what the guard blocks", () => {
  it("is found in the writes and the pushes the guard refuses", () => {
    for (const text of [
      "gh pr create --title x",
      "gh issue comment 3 --body hi",
      "gh issue close 4",
      "gh pr merge 5",
      "gh api -X POST repos/o/r/issues",
      "gh api repos/o/r/issues -f title=x",
      "gh api --method=PATCH repos/o/r",
      "gh workflow run build.yml",
      "git push",
      "git push origin main --force",
      "cd x && git  push -u origin HEAD",
      "git-push origin",
      "GH PR CREATE",
    ]) {
      expect(mentionsGuardedAction("Bash", { command: text }), text).toBe(true);
    }
  });

  it("is not found in what the guard lets through", () => {
    for (const text of [
      "ls -la",
      "git status",
      "git commit -m 'push the button'".replace("push", "ship"),
      "gh pr view 3",
      "gh issue list",
      "gh api repos/o/r/issues",
      "npm test",
      "echo hello",
    ]) {
      expect(mentionsGuardedAction("Bash", { command: text }), text).toBe(false);
    }
  });

  it("flags text too long to read, as the guard blocks it unread", () => {
    expect(mentionsGuardedAction("Bash", { command: "a".repeat(100_001) })).toBe(true);
  });
});

describe("what the guard blocks, by the kind of tool", () => {
  const bash = (command: string) => mentionsGuardedAction("Bash", { command });

  it("reads a shell command the way guard.py's agent profile does", () => {
    for (const command of [
      "gh release delete-asset v1 a.zip",
      "gh repo edit --mark-template",
      "gh project item-add 1 --owner o",
      "gh project item-archive 1",
      "gh project item-create 1",
      "gh project item-delete 1",
      "gh project item-edit --id 1",
      "gh project field-create 1",
      "gh project field-delete --id 1",
      "g'i't pu\\sh origin main",
      "gh pr cre''ate --title x",
      "http POST https://api.github.com/repos/o/r/issues",
      "xh --json PATCH https://api.github.com/repos/o/r",
      "curl -X POST https://api.github.com/repos/o/r/issues -d x",
      "curl -sSXPOST https://api.github.com/repos/o/r/issues",
      "wget --post-data=x https://api.github.com/repos/o/r/issues",
      "sudo ls",
      "doas ls",
      "pkexec ls",
      "run0 ls",
      "socat - UNIX-CONNECT:/run/holt/agent.sock",
      "curl --unix-socket /run/holt/web.sock http://localhost/",
      "nc -U /tmp/s",
      "git remote add x https://example.com/r",
      "git remote set-url origin https://example.com/r",
      "git config remote.origin.url https://example.com/r",
      "git config url.x.insteadOf y",
      "git -c alias.p=push p",
      "cat /etc/holt/config.toml",
      "ls /var/lib/holt",
      "cat ~holt/.ssh/id",
      "ls /run/credentials",
      "python3 -c \"requests.post('https://api.github.com/x')\"",
    ]) {
      expect(bash(command), command).toBe(true);
    }
  });

  it("lets a command through that only reads, or never touches GitHub", () => {
    for (const command of [
      "git status",
      "git config user.name x",
      "git remote -v",
      "curl https://api.github.com/repos/o/r",
      "curl -X GET https://api.github.com/repos/o/r",
      "curl -X POST http://localhost:3000/api",
      "wget https://github.com/o/r/archive/main.zip",
      "gh issue view 1",
      "gh api repos/o/r/issues",
      "ls /var/lib/apt",
      "cat /etc/hosts",
      "pnpm test",
    ]) {
      expect(bash(command), command).toBe(false);
    }
  });

  it("does not warn for a file tool that only mentions a push in what it writes", () => {
    const body = "Run `git push` and `gh pr create` and sudo as the owner.\nSee /etc/holt.";
    expect(mentionsGuardedAction("Write", { file_path: "docs/notes.md", content: body })).toBe(
      false,
    );
    expect(
      mentionsGuardedAction("Edit", {
        file_path: "tests/x.test.ts",
        old_string: "git push",
        new_string: "gh pr create",
      }),
    ).toBe(false);
    expect(mentionsGuardedAction("Read", { file_path: "/etc/hosts" })).toBe(false);
    // The tool's input as the text of its JSON is read the same.
    expect(
      mentionsGuardedAction("Write", JSON.stringify({ file_path: "a.md", content: body })),
    ).toBe(false);
  });

  it("warns for a file tool that names a path of Holt's", () => {
    for (const input of [
      { file_path: "/etc/holt/config.toml" },
      { file_path: "/var/lib/holt/holt.db" },
      { file_path: "/run/holt/agent.sock" },
      { path: "/srv/holt" },
      { file_path: "/tmp/../etc/holt/x" },
      { file_path: "x/../../etc/holt/x" },
      { notebook_path: "~holt/n.ipynb" },
    ]) {
      expect(mentionsGuardedAction("Edit", input), JSON.stringify(input)).toBe(true);
    }
    expect(mentionsGuardedAction("Glob", { pattern: "**/etc/holt/**" })).toBe(true);
    expect(mentionsGuardedAction("Read", "/var/lib/holt/holt.db")).toBe(true);
  });

  it("reads an unknown tool's name and every string of its input, but not a todo list", () => {
    expect(mentionsGuardedAction("mcp__github__create_issue", { title: "x" })).toBe(true);
    expect(mentionsGuardedAction("mcp__github__get_issue", { number: 1 })).toBe(false);
    expect(mentionsGuardedAction("WebFetch", { url: "https://x", prompt: "git push" })).toBe(true);
    expect(mentionsGuardedAction("TodoWrite", { todos: ["git push"] })).toBe(false);
    expect(mentionsGuardedAction("Task", { prompt: "git push", description: "gh pr create" })).toBe(
      false,
    );
  });
});

describe("the display of a terminal request", () => {
  it("marks a request that was cut anywhere as truncated, and one that was not as whole", () => {
    expect(viewOfToolInput("Bash", { command: "ls" }).display).toEqual({ command: "ls" });
    expect(viewOfToolInput("Bash", { command: "ls" }, true).display.truncated).toBe(true);
    expect(viewOfToolInput("Bash", { command: "x".repeat(9000) }).display).toMatchObject({
      truncated: true,
    });
    expect(
      viewOfToolInput("Write", { file_path: "a", content: "y".repeat(20_000) }).display.truncated,
    ).toBe(true);
    expect(viewOfToolInput("Read", { file_path: "p".repeat(2000) }).display.truncated).toBe(true);
    // The summary is what is read only when nothing else is shown.
    expect(viewOfToolInput("Odd", { text: "z".repeat(3000) }).display.truncated).toBe(true);
    expect(
      viewOfToolInput("Bash", { command: "ls", note: "z".repeat(3000) }).display.truncated,
    ).toBeUndefined();
  });

  it("shows a command, a path and a diff, and cleans credentials out", () => {
    const token = ["ghp", "a".repeat(36)].join("_");
    const bash = viewOfToolInput("Bash", { command: `echo ${token}` });
    expect(bash.display.command).not.toContain(token);
    expect(bash.summary).not.toContain(token);
    const write = viewOfToolInput("Write", { file_path: "a.txt", content: "x\ny" });
    expect(write.display).toEqual({
      file_path: "a.txt",
      diff: "--- /dev/null\n+++ a.txt\n+x\n+y",
    });
    const edit = viewOfToolInput("Edit", { file_path: "a.txt", old_string: "a", new_string: "b" });
    expect(edit.display.diff).toBe("--- a.txt\n+++ a.txt\n@@\n-a\n+b");
    const multi = viewOfToolInput("MultiEdit", {
      file_path: "a.txt",
      edits: [{ old_string: "a", new_string: "b" }, null, { old_string: "c", new_string: "d" }],
    });
    expect(multi.display.diff).toContain("-c\n+d");
    expect(viewOfToolInput("Read", { file_path: "/etc/hosts" }).display).toEqual({
      file_path: "/etc/hosts",
    });
    expect(viewOfToolInput("Odd", "text").display).toEqual({});
    expect(viewOfToolInput("Odd", undefined).summary).toBe("{}");
  });
});

describe("a request in the chat's events", () => {
  it("drops an approval id the runner made up, and cleans the command, path and diff", () => {
    const token = ["ghp", "b".repeat(36)].join("_");
    const event = sanitizeEvent({
      type: "permission_request",
      id: "r",
      tool: "Bash",
      input_summary: "{}",
      command: `echo ${token}`,
      file_path: `/x/${token}`,
      diff: `+${token}`,
      approval_id: `apr_${"9".repeat(24)}`,
    });
    expect(event).not.toHaveProperty("approval_id");
    expect(JSON.stringify(event)).not.toContain(token);
  });
});

function service(overrides: Partial<ConstructorParameters<typeof ApprovalService>[0]> = {}) {
  const db = openDatabase(makeTempDir());
  migrate(db);
  db.prepare(
    "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by, kind) " +
      "VALUES ('holt-aaaaaaaa', 'o/r#1', 'o__r__1', 'o/r', 'pair', 'p', 'holt-aaaaaaaa', 'running', '/w', '/b', '2026-12-17T00:00:00.000Z', 'owner', 'chat')",
  ).run();
  let clock = Date.parse("2026-12-17T00:00:00.000Z");
  const audited: AuditEntry[] = [];
  const answers: { id: string; allow: boolean; message: string | undefined }[] = [];
  let alive = true;
  let delivers = true;
  let auditOk = true;
  const approvals = new ApprovalService({
    db,
    audit: (entry) => {
      if (!auditOk) return { ok: false };
      audited.push(entry);
      return { ok: true, id: audited.length };
    },
    notify: () => undefined,
    keyOf: () => "o/r#1",
    respond: (approval, answer) => {
      answers.push({ id: approval.request_id, ...answer });
      return alive && delivers;
    },
    canRespond: () => alive,
    stopAsking: () => undefined,
    changed: () => undefined,
    timeoutMs: 60_000,
    now: () => clock,
    ...overrides,
  });
  const open = (requestId: string) =>
    approvals.open({
      sessionId: "holt-aaaaaaaa",
      requestId,
      source: "chat",
      tool: "Bash",
      summary: "{}",
      display: {},
      guardWarning: false,
    });
  const context = { actor: "owner:phone", device: "phone", peer: "100.64.0.2" };
  return {
    db,
    approvals,
    audited,
    answers,
    open,
    context,
    advance: (ms: number) => {
      clock += ms;
    },
    setAlive: (value: boolean) => {
      alive = value;
    },
    setDelivery: (value: boolean) => {
      delivers = value;
    },
    setAuditOk: (value: boolean) => {
      auditOk = value;
    },
  };
}

describe("ApprovalService", () => {
  const terminal = (
    s: ReturnType<typeof service>,
    requestId: string,
    sessionId = "holt-aaaaaaaa",
  ) =>
    s.approvals.open({
      sessionId,
      requestId,
      source: "terminal",
      tool: "Bash",
      summary: "{}",
      display: {},
      guardWarning: false,
    });

  it("keeps a credential in a tool's name out of the record, the DTO and the notification", () => {
    const sent: unknown[] = [];
    const s = service({ notify: (request) => sent.push(request) });
    const names = [
      ["ghp", "a".repeat(36)].join("_"),
      ["tk", "b".repeat(30)].join("_"),
      ["sk", "c".repeat(30)].join("-"),
      ["hst", "d".repeat(64)].join("_"),
      ["github_pat", "e".repeat(30)].join("_"),
    ];
    for (const name of names) {
      const opened = s.approvals.open({
        sessionId: "holt-aaaaaaaa",
        requestId: `r-${name.slice(0, 4)}`,
        source: "terminal",
        tool: `mcp__${name}`,
        summary: "{}",
        display: {},
        guardWarning: false,
      });
      if (!opened.ok) throw new Error("not opened");
      expect(opened.approval.tool).not.toContain(name.slice(4));
    }
    const everything = JSON.stringify([
      s.approvals.list("holt-aaaaaaaa"),
      s.audited,
      sent,
      s.db.prepare("SELECT tool FROM approvals").all(),
    ]);
    for (const name of names) expect(everything).not.toContain(name.slice(4));
    s.approvals.close();
  });

  it("answers every waiting hook `none` when it closes, then keeps and waits for nothing", async () => {
    const s = service();
    const first = terminal(s, "t1");
    if (!first.ok) throw new Error("not opened");
    const controller = new AbortController();
    const waiting = s.approvals.waitForDecision(first.approval, controller.signal);
    s.approvals.close();
    await expect(waiting).resolves.toEqual({ decision: "none" });
    // The hook's connection closing afterwards touches nothing: the database may be shut.
    s.db.close();
    expect(() => controller.abort()).not.toThrow();
    expect(terminal(s, "t2")).toEqual({ ok: false, reason: "failed" });
    await expect(
      s.approvals.waitForDecision(first.approval, new AbortController().signal),
    ).resolves.toEqual({ decision: "none" });
  });

  it("detaches the abort listener once a wait is over", async () => {
    const s = service();
    const opened = terminal(s, "t1");
    if (!opened.ok) throw new Error("not opened");
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      added += 1;
      add(...args);
    }) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      removed += 1;
      remove(...args);
    }) as typeof remove;
    const waiting = s.approvals.waitForDecision(opened.approval, signal);
    s.approvals.decide(opened.approval.id, { decision: "deny" }, s.context);
    await expect(waiting).resolves.toMatchObject({ decision: "deny" });
    expect(added).toBe(1);
    expect(removed).toBe(1);
    s.approvals.close();
  });

  it("keeps few hooks waiting at once, per session and in all", async () => {
    const s = service();
    for (let index = 0; index < 12; index += 1) {
      s.db
        .prepare(
          "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by, kind) " +
            `VALUES ('holt-bbbbbb${index.toString(16).padStart(2, "0")}', 'o/r#${index + 2}', 'o__r__${index + 2}', 'o/r${index + 2}', 'pair', 'p', 'holt-x${index}', 'running', '/w/${index}', '/b', '2026-12-17T00:00:00.000Z', 'owner', 'terminal')`,
        )
        .run();
    }
    const wait = (requestId: string, sessionId?: string) => {
      const opened = terminal(s, requestId, sessionId);
      if (!opened.ok) return opened;
      void s.approvals.waitForDecision(opened.approval);
      return opened;
    };
    for (let index = 0; index < MAX_TERMINAL_WAITERS_PER_SESSION; index += 1) {
      expect(wait(`a${index}`).ok).toBe(true);
    }
    expect(wait("a-over")).toEqual({ ok: false, reason: "too_many" });
    let total = MAX_TERMINAL_WAITERS_PER_SESSION;
    for (let index = 0; total < MAX_TERMINAL_WAITERS; index += 1) {
      const id = `holt-bbbbbb${index.toString(16).padStart(2, "0")}`;
      expect(wait(`b${index}`, id).ok).toBe(true);
      total += 1;
    }
    expect(wait("b-over", "holt-bbbbbb0b")).toEqual({ ok: false, reason: "too_many" });
    // A request over the limit left no record behind.
    expect(s.approvals.list("holt-bbbbbb0b")).toEqual([]);
    // A chat request is not a waiting hook.
    expect(s.open("chat-1").ok).toBe(true);
    s.approvals.close();
  });

  it("expires the overdue before it counts the pending against the limit", () => {
    const s = service();
    for (let index = 0; index < MAX_PENDING_PER_SESSION; index += 1) s.open(`r${index}`);
    expect(s.open("over")).toEqual({ ok: false, reason: "too_many" });
    s.advance(60_000);
    expect(s.open("fresh")).toMatchObject({ ok: true, created: true });
    s.approvals.close();
  });

  it("does not leave an answer standing that never reached the agent", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    // The runner was alive at the check and gone when the answer was written.
    const first = s.approvals.decide(
      opened.approval.id,
      { decision: "approve" },
      {
        ...s.context,
      },
    );
    expect(first.ok).toBe(true);
    const second = s.open("r2");
    if (!second.ok) throw new Error("not opened");
    s.setDelivery(false);
    const outcome = s.approvals.decide(second.approval.id, { decision: "approve" }, s.context);
    expect(outcome).toMatchObject({ ok: false, status: 502, error: "not delivered" });
    expect(s.approvals.get(second.approval.id)).toMatchObject({
      status: "expired",
      decision_message: "The agent did not receive the answer",
    });
    expect(
      s.audited.filter((e) => e.action === "approval.resumed" && e.result === "error"),
    ).toHaveLength(1);
    s.approvals.close();
  });

  it("closes one request of a session by the agent's own id, and only while it is pending", () => {
    const s = service();
    const one = s.open("r1");
    const two = s.open("r2");
    if (!one.ok || !two.ok) throw new Error("not opened");
    s.approvals.decide(two.approval.id, { decision: "approve" }, s.context);
    s.approvals.expireRequest("holt-aaaaaaaa", "r1", "The agent cancelled the request");
    s.approvals.expireRequest("holt-aaaaaaaa", "r2", "The agent cancelled the request");
    s.approvals.expireRequest("holt-aaaaaaaa", "nope", "x");
    expect(s.approvals.get(one.approval.id)).toMatchObject({
      status: "expired",
      decision_message: "The agent cancelled the request",
    });
    expect(s.approvals.get(two.approval.id)?.status).toBe("approved");
    // Nobody was told no: the agent withdrew the request itself.
    expect(s.answers).toEqual([{ id: "r2", allow: true, message: undefined }]);
    s.approvals.close();
  });

  it("denies a request nobody answered when the time is up, and tells the runner once", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    s.advance(59_999);
    s.approvals.sweep();
    expect(s.approvals.get(opened.approval.id)?.status).toBe("pending");
    s.advance(1);
    s.approvals.sweep();
    s.approvals.sweep();
    expect(s.approvals.get(opened.approval.id)).toMatchObject({
      status: "expired",
      decision_message: "Approval timed out",
    });
    expect(s.answers).toEqual([
      { id: "r1", allow: false, message: UNANSWERED_MESSAGE, timedOut: true },
    ]);
    expect(s.audited.filter((e) => e.action === "approval.expired")).toHaveLength(1);
    s.approvals.close();
  });

  it("does not decide when the audit row cannot be written: it stays pending and nothing is sent", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    s.setAuditOk(false);
    const outcome = s.approvals.decide(opened.approval.id, { decision: "approve" }, s.context);
    expect(outcome).toMatchObject({ ok: false, status: 503 });
    expect(s.approvals.get(opened.approval.id)?.status).toBe("pending");
    expect(s.answers).toEqual([]);
    s.setAuditOk(true);
    expect(s.approvals.decide(opened.approval.id, { decision: "approve" }, s.context).ok).toBe(
      true,
    );
    s.approvals.close();
  });

  it("expires instead of answering when no runner is alive to hear it", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    s.setAlive(false);
    const outcome = s.approvals.decide(opened.approval.id, { decision: "approve" }, s.context);
    expect(outcome).toMatchObject({ ok: false, status: 410 });
    expect(s.approvals.get(opened.approval.id)?.status).toBe("expired");
    expect(s.answers).toEqual([]);
    s.approvals.close();
  });

  it("only ever decides a request once, even when two answers race", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    const first = s.approvals.decide(opened.approval.id, { decision: "deny" }, s.context);
    const second = s.approvals.decide(opened.approval.id, { decision: "approve" }, s.context);
    expect([first.ok, second.ok]).toEqual([true, false]);
    expect(s.answers).toHaveLength(1);
    expect(s.audited.filter((e) => e.action === "approval.decided")).toHaveLength(1);
    s.approvals.close();
  });

  it("holds the pending ones of a session to a limit", () => {
    const s = service();
    for (let index = 0; index < MAX_PENDING_PER_SESSION; index += 1) {
      expect(s.open(`r${index}`).ok).toBe(true);
    }
    expect(s.open("one-more")).toEqual({ ok: false, reason: "too_many" });
    // A request already kept is still found.
    expect(s.open("r0")).toMatchObject({ ok: true, created: false });
    s.approvals.close();
  });

  it("closes the pending requests of a session that ended, answering nobody", () => {
    const s = service();
    s.open("r1");
    s.open("r2");
    s.approvals.expireSession("holt-aaaaaaaa", "The agent ended");
    expect(s.approvals.list("holt-aaaaaaaa").map((a) => [a.status, a.decision_message])).toEqual([
      ["expired", "The agent ended"],
      ["expired", "The agent ended"],
    ]);
    expect(s.answers).toEqual([]);
    s.approvals.close();
  });

  it("writes the note of a denial without a credential, control character or excess", () => {
    const s = service();
    const opened = s.open("r1");
    if (!opened.ok) throw new Error("not opened");
    const token = ["ghp", "c".repeat(36)].join("_");
    s.approvals.decide(
      opened.approval.id,
      { decision: "deny", message: `a\u0000b\nc ${token} ${"x".repeat(400)}` },
      s.context,
    );
    const [answer] = s.answers;
    expect(answer?.message).toMatch(/^a b c \[redacted\] x+$/);
    expect(answer?.message?.length).toBeLessThanOrEqual(500);
    s.approvals.close();
  });

  it("refuses to approve a truncated request at the API boundary, while still allowing deny", () => {
    const s = service();
    const opened = s.approvals.open({
      sessionId: "holt-aaaaaaaa",
      requestId: "r-cut",
      source: "chat",
      tool: "Bash",
      summary: "echo …[truncated]",
      display: { command: "echo …[truncated]", truncated: true },
      guardWarning: false,
    });
    if (!opened.ok) throw new Error("not opened");
    const refused = s.approvals.decide(opened.approval.id, { decision: "approve" }, s.context);
    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      error: "truncated request cannot be approved",
    });
    expect(s.answers).toEqual([]);
    expect(s.approvals.get(opened.approval.id)?.status).toBe("pending");
    expect(
      s.audited.some((e) => e.action === "approval.refused" && e.detail?.reason === "truncated"),
    ).toBe(true);
    const denied = s.approvals.decide(opened.approval.id, { decision: "deny" }, s.context);
    expect(denied.ok).toBe(true);
    expect(s.answers).toEqual([{ id: "r-cut", allow: false, message: undefined }]);
    s.approvals.close();
  });

  it("scrubs embedded provider keys from tool_use.name and permission_request.tool in chat events", () => {
    const sk = ["sk", "x".repeat(28)].join("-");
    const akia = ["AKIA", "0123456789ABCDEF"].join("");
    const toolUse = sanitizeEvent({
      type: "tool_use",
      id: "t1",
      name: `mcp__${sk}__${akia}`,
      input_summary: "{}",
    });
    const perm = sanitizeEvent({
      type: "permission_request",
      id: "p1",
      tool: `mcp__${sk}__${akia}`,
      input_summary: "{}",
    });
    const serialized = JSON.stringify([toolUse, perm]);
    expect(serialized).not.toContain(sk);
    expect(serialized).not.toContain(akia);
  });
});
