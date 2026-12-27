/** What a chat left running, as Holt keeps and shows it (chat/work.ts) and acts on it. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { ChatWorkDto } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import { ChatService } from "../src/chat/service.js";
import {
  ChatWork,
  cleanText,
  endedNote,
  formatDuration,
  parseSnapshot,
  progressOf,
  visibleWork,
  type EndedWork,
  type WorkStopFn,
} from "../src/chat/work.js";
import { openDatabase, type Db } from "../src/db.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import type { SessionManager, SessionWork } from "../src/sessions/manager.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";

const CHAT = "holt-0000000a";
const OTHER = "holt-0000000b";
const STRANGER = "holt-0000000c";
const STARTED = 1_800_000_000;

class FakeRelay extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
  /** The broker sends a snapshot of every chat's work. */
  send(chats: Record<string, unknown[]>): void {
    this.stdout.write(`${JSON.stringify({ type: "work", chats })}\n`);
  }
  end(): void {
    this.emit("close", 0, null);
  }
}

const item = (pid: number, extra: Record<string, unknown> = {}) => ({
  id: `${pid}-${pid * 10}`,
  started: STARTED,
  command: "make release",
  line: null,
  ...extra,
});

/** Lets the relay's stream deliver what was written. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(
  db: Db = migrated(),
  stop?: WorkStopFn,
  turnStartedAt?: (sessionId: string) => number | undefined,
) {
  const relays: FakeRelay[] = [];
  const spawned: (readonly string[])[] = [];
  const ended: EndedWork[] = [];
  const work = new ChatWork({
    db,
    isChat: (id) => id === CHAT || id === OTHER,
    ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
    onEnded: (end) => ended.push(end),
    spawn: (file, args) => {
      spawned.push([file, ...args]);
      const relay = new FakeRelay();
      relays.push(relay);
      return relay as unknown as ChildProcess;
    },
    ...(stop === undefined ? {} : { stop }),
    retryMs: 5,
  });
  return { db, work, relays, spawned, ended, relay: () => relays.at(-1)! };
}

function migrated(): Db {
  const db = openDatabase(makeTempDir());
  migrate(db);
  for (const id of [CHAT, OTHER, STRANGER]) {
    db.prepare(
      "INSERT INTO agent_sessions (id, title, start_request_id, dir, mode, provider, tmux_name, status, started_at, started_by, kind) " +
        "VALUES (?, 'A chat', ?, '/x/' || ?, 'draft', 'claude', ?, 'running', '2027-01-01T00:00:00Z', 'owner', 'chat')",
    ).run(id, crypto.randomUUID(), id, id);
  }
  return db;
}

describe("what the broker reports", () => {
  it("is read through the one relay, and each chat sees only its own work", async () => {
    const { work, relay, spawned } = setup();
    work.start();
    expect(spawned).toEqual([
      ["/usr/bin/sudo", "-n", "-u", "agent", "/usr/local/libexec/holt/agentctl", "chat-work"],
    ]);
    relay().send({
      [CHAT]: [item(41, { line: "[182/289] Building CXX object x.o" })],
      [OTHER]: [item(42)],
    });
    await flush();
    expect(work.list(CHAT)).toEqual([
      {
        id: "41-410",
        command: "make release",
        started_at: new Date(STARTED * 1000).toISOString(),
        line: "[182/289] Building CXX object x.o",
        progress: { done: 182, total: 289 },
        checked: true,
      },
    ]);
    expect(work.list(OTHER).map((entry) => entry.id)).toEqual(["42-420"]);
    expect(work.has(CHAT)).toBe(true);
    work.close();
    expect(relay().killed).toBe(true);
  });

  it("files nothing under a session that is not a chat Holt knows", async () => {
    const { work, relay, db } = setup();
    work.start();
    relay().send({ [STRANGER]: [item(43)], "holt-ffffffff": [item(44)] });
    await flush();
    expect(work.list(STRANGER)).toEqual([]);
    expect(db.prepare("SELECT * FROM chat_work").all()).toEqual([]);
  });

  it("ignores a line that is not exactly what the broker sends", async () => {
    const { work, relay } = setup();
    work.start();
    relay().send({ [CHAT]: [item(41)] });
    await flush();
    for (const bad of [
      "not json",
      JSON.stringify({ type: "other", chats: {} }),
      JSON.stringify({ type: "work", chats: [] }),
      JSON.stringify({ type: "work", chats: { "../x": [] } }),
      JSON.stringify({ type: "work", chats: { [CHAT]: [{ ...item(41), id: "41-410; x" }] } }),
      JSON.stringify({ type: "work", chats: { [CHAT]: [{ ...item(41), started: -1 }] } }),
      JSON.stringify({ type: "work", chats: { [CHAT]: [{ ...item(41), command: 7 }] } }),
    ]) {
      expect(parseSnapshot(bad)).toBeUndefined();
      relay().stdout.write(`${bad}\n`);
    }
    await flush();
    // A bad line changes nothing: the work is not taken to have ended.
    expect(work.list(CHAT).map((entry) => entry.id)).toEqual(["41-410"]);
    const many = Array.from({ length: 9 }, (_, n) => item(100 + n));
    expect(
      parseSnapshot(JSON.stringify({ type: "work", chats: { [CHAT]: many } }))?.get(CHAT),
    ).toHaveLength(5);
  });

  it("cleans hostile command and output text, cuts it short, and keeps it text", async () => {
    const { work, relay } = setup();
    work.start();
    const token = "ghp_" + "a".repeat(36);
    relay().send({
      [CHAT]: [
        item(41, {
          command: `curl -H "Authorization: Bearer ${"b".repeat(30)}" ${token} \u202e<img src=x onerror=alert(1)>\u0007 ${"y".repeat(400)}`,
          line: `\u001b[31m${token}\u001b[0m \u2066done\r\n`,
        }),
      ],
    });
    await flush();
    const [shown] = work.list(CHAT);
    expect(shown!.command).not.toContain(token);
    expect(shown!.command).not.toContain("b".repeat(30));
    // eslint-disable-next-line no-control-regex
    expect(shown!.command).not.toMatch(/[\u0000-\u001f\u202e\u2066]/);
    expect(shown!.command.length).toBeLessThanOrEqual(200);
    expect(shown!.command.endsWith("…")).toBe(true);
    // Still the characters it was: shown as text, a tag stays a tag's letters.
    expect(shown!.command).toContain("<img src=x onerror=alert(1)>");
    expect(shown!.line).not.toContain(token);
    // eslint-disable-next-line no-control-regex
    expect(shown!.line).not.toMatch(/[\u0000-\u001f\u2066]/);
    expect(cleanText("\u0000\u0000", 10)).toBe("");
  });

  it("counts progress only from a clear [n/m] or n%", () => {
    expect(progressOf("[182/289] Building")).toEqual({ done: 182, total: 289 });
    expect(progressOf("Downloading 45% of it")).toEqual({ done: 45, total: 100 });
    expect(progressOf("(12.5%)")).toEqual({ done: 12, total: 100 });
    for (const line of ["[3/0] x", "[9/3] x", "120% done", "v1.2%x", "about 45 percent", null])
      expect(progressOf(line)).toBeNull();
  });
});

describe("when work ends, and across restarts", () => {
  it("says the work ended, never that it worked, and forgets it", async () => {
    const { work, relay, ended, db } = setup();
    work.start();
    relay().send({ [CHAT]: [item(41)] });
    await flush();
    relay().send({});
    await flush();
    expect(ended).toEqual([
      {
        sessionId: CHAT,
        command: "make release",
        started_at: new Date(STARTED * 1000).toISOString(),
        watched: true,
        stopped: false,
      },
    ]);
    expect(work.list(CHAT)).toEqual([]);
    expect(db.prepare("SELECT * FROM chat_work").all()).toEqual([]);
    const note = endedNote(ended[0]!, STARTED * 1000 + 42 * 60_000);
    expect(note).toBe('"make release" ended after 42 min');
    expect(note).not.toMatch(/succe|finished|passed|fail/i);
  });

  it("does not note or alert for a command that started and ended within one turn", async () => {
    let turnAt: number | undefined = STARTED * 1000;
    const { work, relay, ended } = setup(migrated(), undefined, () => turnAt);
    work.start();
    // Started during the active turn and gone before the turn finishes: never left running.
    relay().send({ [CHAT]: [item(41, { started: STARTED + 1 })] });
    await flush();
    expect(work.visible(CHAT)).toEqual([]);
    relay().send({});
    await flush();
    expect(ended).toEqual([]);
    // Now a detached build outlives the turn, and finishes during a later turn: noted.
    relay().send({ [CHAT]: [item(42, { started: STARTED + 2 })] });
    await flush();
    turnAt = undefined;
    expect(work.visible(CHAT).map((entry) => entry.id)).toEqual(["42-420"]);
    turnAt = (STARTED + 60) * 1000;
    relay().send({});
    await flush();
    expect(ended).toEqual([expect.objectContaining({ sessionId: CHAT, watched: true })]);
    work.close();
  });

  it("keeps showing work across a restart of Holt, unchecked until the broker answers", async () => {
    const first = setup();
    first.work.start();
    first.relay().send({ [CHAT]: [item(41, { line: "[1/2] a" })], [OTHER]: [item(42)] });
    await flush();
    first.work.close();
    const again = setup(first.db);
    // Before the relay answers: what was kept, with no line, not checked.
    expect(again.work.list(CHAT)).toEqual([
      expect.objectContaining({
        id: "41-410",
        command: "make release",
        checked: false,
        line: null,
      }),
    ]);
    again.work.start();
    again.relay().send({ [CHAT]: [item(41, { command: "changed", line: "[2/2] b" })] });
    await flush();
    expect(again.work.list(CHAT)).toEqual([
      expect.objectContaining({ command: "make release", line: "[2/2] b", checked: true }),
    ]);
    // What ended while Holt was down is said plainly to have ended unseen.
    expect(again.ended).toEqual([expect.objectContaining({ sessionId: OTHER, watched: false })]);
    expect(endedNote(again.ended[0]!, Date.now())).toBe(
      '"make release" is no longer running. It ended while Holt could not watch it.',
    );
  });

  it("marks the work unchecked while the relay is down, and starts it again", async () => {
    const { work, relays, relay, ended } = setup();
    work.start();
    relay().send({ [CHAT]: [item(41)] });
    await flush();
    relay().end();
    expect(work.list(CHAT)[0]!.checked).toBe(false);
    await vi.waitFor(() => expect(relays).toHaveLength(2));
    relay().send({});
    await flush();
    // The first answer of a new relay cannot say when the work ended.
    expect(ended).toEqual([expect.objectContaining({ watched: false })]);
    work.close();
  });
});

describe("Stop", () => {
  it("goes to the broker for work that runs in that chat only", async () => {
    const stop = vi.fn<WorkStopFn>(async () => "stopped");
    const { work, relay, ended } = setup(migrated(), stop);
    work.start();
    relay().send({ [CHAT]: [item(41)], [OTHER]: [item(42)] });
    await flush();
    expect(await work.stop(CHAT, "42-420")).toEqual({
      ok: false,
      status: 404,
      error: "that is not running in this chat",
    });
    expect(stop).not.toHaveBeenCalled();
    expect(await work.stop(CHAT, "41-410")).toEqual({ ok: true, result: "stopped" });
    expect(stop).toHaveBeenCalledWith(CHAT, "41-410");
    relay().send({ [OTHER]: [item(42)] });
    await flush();
    expect(ended).toEqual([expect.objectContaining({ sessionId: CHAT, stopped: true })]);
    expect(endedNote(ended[0]!, STARTED * 1000 + 30_000)).toBe(
      '"make release" was stopped after 30 s',
    );
  });

  it("says a failure, and does not call work stopped that ended by itself", async () => {
    let answer: "gone" | Error = new Error("sudo: a password is required");
    const stop: WorkStopFn = async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const { work, relay, ended } = setup(migrated(), stop);
    work.start();
    relay().send({ [CHAT]: [item(41)] });
    await flush();
    expect(await work.stop(CHAT, "41-410")).toEqual({
      ok: false,
      status: 502,
      error: "the work could not be stopped",
    });
    answer = "gone";
    expect(await work.stop(CHAT, "41-410")).toEqual({ ok: true, result: "gone" });
    relay().send({});
    await flush();
    expect(ended).toEqual([expect.objectContaining({ stopped: false, watched: true })]);
  });
});

describe("what is shown", () => {
  const entry = (startedAt: number): ChatWorkDto => ({
    id: `${startedAt}-1`,
    command: "x",
    started_at: new Date(startedAt).toISOString(),
    line: null,
    progress: null,
    checked: true,
  });

  it("leaves out what the turn that runs started: the turn shows it already", () => {
    const old = entry(1_000_000);
    const fresh = entry(2_000_000);
    expect(visibleWork([old, fresh], undefined)).toEqual([old, fresh]);
    expect(visibleWork([old, fresh], 1_999_000)).toEqual([old]);
  });

  it("says how long in plain words", () => {
    expect(formatDuration(12_000)).toBe("12 s");
    expect(formatDuration(42 * 60_000)).toBe("42 min");
    expect(formatDuration(125 * 60_000)).toBe("2 h 5 min");
    expect(formatDuration(120 * 60_000)).toBe("2 h");
  });
});

// --- under the session manager -------------------------------------------------

const OWNER = { actor: "owner:phone" };

class FakeWork implements SessionWork {
  readonly running = new Map<string, ChatWorkDto[]>();
  failStop = false;
  readonly stopped: string[] = [];
  current(): boolean {
    return true;
  }
  visible(id: string): ChatWorkDto[] {
    return this.list(id);
  }
  list(id: string): ChatWorkDto[] {
    return this.running.get(id) ?? [];
  }
  async stop(id: string, workId: string) {
    if (!this.list(id).some((entry) => entry.id === workId))
      return {
        ok: false as const,
        status: 404 as const,
        error: "that is not running in this chat",
      };
    if (this.failStop) return { ok: false as const, status: 502 as const, error: "no" };
    this.stopped.push(`${id} ${workId}`);
    this.running.set(
      id,
      this.list(id).filter((entry) => entry.id !== workId),
    );
    return { ok: true as const, result: "stopped" as const };
  }
}

const BUILD: ChatWorkDto = {
  id: "41-410",
  command: "make release",
  started_at: "2027-01-01T00:00:00.000Z",
  line: "[1/2] a",
  progress: { done: 1, total: 2 },
  checked: true,
};

async function withWork(
  test: (
    s: SessionSetup & {
      work: FakeWork;
      chatManager: SessionManager;
      service: ChatService;
      launcher: FakeChatLauncher;
    },
  ) => Promise<void>,
): Promise<void> {
  const work = new FakeWork();
  await withSessions(
    async (s) => {
      const audit = createAudit({ db: s.h.db, logger: createLogger("error") });
      const launcher = new FakeChatLauncher();
      const service = new ChatService({
        db: s.h.db,
        launcher,
        audit,
        now: s.now,
        sessions: {
          get: (id) => chatManager.get(id),
          attachViewer: (id, viewer) => chatManager.attachViewer(id, viewer),
          detachViewer: (id, viewer) => {
            chatManager.detachViewer(id, viewer);
          },
        },
      });
      const chatManager: SessionManager = s.restart({ chat: service, work });
      await test({ ...s, work, chatManager, service, launcher });
    },
    { work },
  );
}

const startChat = async (s: SessionSetup & { chatManager: SessionManager }, mode = "draft") => {
  s.addItem(KEY, { mode });
  const outcome = await s.chatManager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.session;
};

describe("a chat with work running", () => {
  it("lists the work with the session", async () => {
    await withWork(async (s) => {
      const session = await startChat(s);
      s.work.running.set(session.id, [BUILD]);
      expect(s.chatManager.get(session.id)?.work).toEqual([BUILD]);
      const listed = await s.get("/api/sessions");
      expect(listed.json().sessions[0].work).toEqual([BUILD]);
    });
  });

  it("does not rest, and does once the work has ended", async () => {
    await withWork(async (s) => {
      const session = await startChat(s, "pair");
      await s.chatManager.attachViewer(session.id, "tab");
      s.chatManager.detachViewer(session.id, "tab");
      s.launcher.last.say({ type: "result", duration: 1, turns: 1 });
      s.work.running.set(session.id, [BUILD]);
      s.h.advance(31 * 60_000);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)?.status).toBe("running");
      s.work.running.delete(session.id);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "idle",
      });
    });
  });

  it("Stop session ends the work first, audited, and stops nothing when that fails", async () => {
    await withWork(async (s) => {
      const session = await startChat(s);
      s.work.running.set(session.id, [BUILD]);
      s.work.failStop = true;
      expect(await s.chatManager.stop(session.id, OWNER)).toMatchObject({ ok: false, status: 502 });
      expect(s.chatManager.get(session.id)?.status).toBe("running");
      s.work.failStop = false;
      expect(await s.chatManager.stop(session.id, OWNER)).toMatchObject({ ok: true });
      expect(s.work.stopped).toEqual([`${session.id} 41-410`]);
      expect(s.chatManager.get(session.id)?.status).toBe("ended");
      const rows = s.rows("chat.work_stop");
      expect(rows.map((row) => row.result)).toEqual(["error", "ok"]);
      expect(JSON.parse(rows[1]!.detail as string)).toEqual({
        session_id: session.id,
        work_id: "41-410",
        result: "stopped",
      });
      // Nothing of the command reaches the audit.
      expect(JSON.stringify(rows)).not.toContain("make");
    });
  });

  it("is stopped through its own route by the signed-in owner only", async () => {
    await withWork(async (s) => {
      const session = await startChat(s);
      s.work.running.set(session.id, [BUILD]);
      const post = (url: string, headers: Record<string, string> = {}) =>
        s.h.request({
          method: "POST",
          url,
          headers: {
            origin: "https://holt.example.ts.net",
            "content-type": "application/json",
            ...headers,
          },
          payload: "{}",
        });
      expect((await post(`/api/sessions/${session.id}/work/41-410;x/stop`)).statusCode).toBe(400);
      expect((await post(`/api/sessions/${session.id}/work/42-420/stop`)).statusCode).toBe(404);
      expect(
        (
          await post(`/api/sessions/${session.id}/work/41-410/stop`, {
            origin: "https://evil.example",
          })
        ).statusCode,
      ).toBe(403);
      expect(s.work.stopped).toEqual([]);
      const done = await post(`/api/sessions/${session.id}/work/41-410/stop`);
      expect(done.statusCode).toBe(200);
      expect(done.json().session.work).toEqual([]);
      expect(s.work.stopped).toEqual([`${session.id} 41-410`]);
      expect(s.rows("chat.work_stop").map((row) => row.result)).toEqual(["refused", "ok"]);
    });
  });

  it("gets the line that its work ended, whether its runner still runs or not", async () => {
    await withWork(async (s) => {
      const session = await startChat(s);
      s.service.note(session.id, '"make release" ended after 42 min');
      await s.chatManager.stop(session.id, OWNER);
      s.service.note(session.id, '"npm test" ended after 3 min');
      const notes = s.service
        .events(session.id)
        .filter((stored) => stored.event.type === "note")
        .map((stored) => (stored.event as { text: string }).text);
      expect(notes).toEqual(
        expect.arrayContaining([
          '"make release" ended after 42 min',
          '"npm test" ended after 3 min',
        ]),
      );
    });
  });

  it("counts a turn for a moment after its end, so its last command is not taken for left work", async () => {
    await withWork(async (s) => {
      let now = 1_000_000;
      const launcher = new FakeChatLauncher();
      const service = new ChatService({
        db: s.h.db,
        launcher,
        audit: createAudit({ db: s.h.db, logger: createLogger("error") }),
        now: () => now,
        sessions: {
          get: (id) => manager.get(id),
          attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
          detachViewer: (id, viewer) => {
            manager.detachViewer(id, viewer);
          },
        },
      });
      const manager: SessionManager = s.restart({ chat: service, work: s.work });
      s.addItem(KEY, { mode: "draft" });
      const started = await manager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
      if (!started.ok) throw new Error(started.error);
      const { id } = started.session;
      const say = (line: object) => launcher.last.say(line);
      say({ type: "status", state: "idle" });

      now += 60_000;
      const began = now;
      say({ type: "status", state: "working" });
      now += 10_000;
      expect(service.turnStartedAt(id)).toBe(began);
      say({ type: "status", state: "idle" });
      say({ type: "result", duration: 1, turns: 1 });
      now += 4000;
      expect(service.turnStartedAt(id)).toBe(began);
      now += 1000;
      expect(service.turnStartedAt(id)).toBeUndefined();
    });
  });

  it("cannot be cleaned up or archived until the work ends", async () => {
    await withWork(async (s) => {
      const session = await startChat(s);
      await s.chatManager.stop(session.id, OWNER);
      s.work.running.set(session.id, [BUILD]);
      const refused = await s.cleanup(session.id, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe(
        "something this chat started is still running: stop it first",
      );
    });
  });
});
