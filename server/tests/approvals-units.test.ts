import { describe, expect, it } from "vitest";
import { mentionsGuardedAction } from "../src/approvals/guard-note.js";
import { viewOfToolInput } from "../src/approvals/display.js";
import { ApprovalService, MAX_PENDING_PER_SESSION } from "../src/approvals/service.js";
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
      expect(mentionsGuardedAction(text), text).toBe(true);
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
      expect(mentionsGuardedAction(text), text).toBe(false);
    }
  });

  it("flags text too long to read, as the guard blocks it unread", () => {
    expect(mentionsGuardedAction("a".repeat(100_001))).toBe(true);
  });
});

describe("the display of a terminal request", () => {
  it("shows a command, a path and a diff, and cleans credentials out", () => {
    const token = ["ghp", "a".repeat(36)].join("_");
    const bash = viewOfToolInput("Bash", { command: `echo ${token}` });
    expect(bash.display.command).not.toContain(token);
    expect(bash.summary).not.toContain(token);
    expect(bash.raw).toContain(token);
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
      return alive;
    },
    canRespond: () => alive,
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
    setAuditOk: (value: boolean) => {
      auditOk = value;
    },
  };
}

describe("ApprovalService", () => {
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
    expect(s.answers).toEqual([{ id: "r1", allow: false, message: "Approval timed out" }]);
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
});
