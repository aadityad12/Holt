/** The chat sessions under the session manager: the mode rules of #14 apply to a chat as they do to a terminal. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createChatLauncher } from "../src/chat/process.js";
import { describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import { createLogger } from "../src/logger.js";
import { ChatService } from "../src/chat/service.js";
import type { SessionManager } from "../src/sessions/manager.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { FakeSink } from "./terminal-helpers.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";

const OWNER = { actor: "owner:phone" };
const FIVE_MINUTES = 5 * 60_000;
const EDITED = { dirty: true, branch: "fix/1", unpushed_branches: ["fix/1"] };

interface ChatSetup extends SessionSetup {
  chat: FakeChatLauncher;
  service: ChatService;
  /** The manager that runs chat sessions (the one of `s` does not). */
  chatManager: SessionManager;
}

async function withChat(
  test: (s: ChatSetup) => Promise<void>,
  options: Parameters<typeof withSessions>[1] = {},
): Promise<void> {
  await withSessions(async (s) => {
    const chat = new FakeChatLauncher();
    const audit = createAudit({ db: s.h.db, logger: createLogger("error") });
    const service = new ChatService({
      db: s.h.db,
      launcher: chat,
      audit,
      now: s.now,
      sessions: {
        get: (id) => chatManager?.get(id),
        attachViewer: (id, viewer) => chatManager!.attachViewer(id, viewer),
        detachViewer: (id, viewer) => {
          chatManager?.detachViewer(id, viewer);
        },
      },
    });
    const work = { list: () => [], visible: () => [], current: () => true, stop: vi.fn() };
    const chatManager = s.restart({ chat: service, work });
    await test({ ...s, chat, service, chatManager });
  }, options);
}

const start = async (s: ChatSetup, provider = "claude") => {
  const outcome = await s.chatManager.start({ key: KEY, provider, kind: "chat" }, OWNER);
  if (!outcome.ok) throw new Error(`refused: ${outcome.error}`);
  return outcome.session;
};

describe("a chat session under the mode rules", () => {
  it("draft starts the runner at once, with no viewer", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const session = await start(s);
      expect(session).toMatchObject({ kind: "chat", status: "running", mode: "draft" });
      expect(s.chat.last.config.mode).toBe("draft");
      expect(s.runner.starts).toEqual([]);
      expect(s.rows("chat.start")).toHaveLength(1);
    });
  });

  it("pair waits for a chat viewer, and gives up on one that never comes", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await start(s);
      expect(session.status).toBe("pending_attach");
      expect(s.chat.processes).toEqual([]);
      s.h.advance(61_000);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)).toMatchObject({
        status: "ended",
        end_reason: "attach_timeout",
      });
      expect(s.chat.processes).toEqual([]);
    });
  });

  it("pair starts when the first viewer opens the chat, and is unattended when the last leaves", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "pair" });
      const session = await start(s);
      const sink = new FakeSink();
      const opened = await s.service.open({
        sessionId: session.id,
        sink,
        deviceLabel: "phone",
        peer: "100.64.0.2",
      });
      expect(opened.ok).toBe(true);
      expect(s.chat.last.config.mode).toBe("pair");
      expect(s.chatManager.get(session.id)).toMatchObject({ status: "running", viewers: 1 });
      expect(sink.texts("replay")).toHaveLength(1);
      if (opened.ok) opened.viewer.leave();
      expect(s.chatManager.get(session.id)?.unattended_since).not.toBeNull();
      // Its opening turn goes on: it is not stopped for being left alone.
      s.h.advance(31 * 60_000);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)?.status).toBe("running");
      expect(s.chat.last.stopped).toBe(false);
    });
  });

  it("own runs the clone's change detector, and flags a change once", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await start(s);
      await s.chatManager.attachViewer(session.id, "tab");
      expect(s.chat.last.config.mode).toBe("own");
      expect(s.clones.runner.workspaceStatus).toHaveBeenCalled();
      s.h.advance(FIVE_MINUTES);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)?.own_changed).toBe(false);
      Object.assign(s.clones.state.status, EDITED);
      s.h.advance(FIVE_MINUTES);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)).toMatchObject({
        own_changed: true,
        own_banner: "files changed in an own project",
      });
      expect(s.rows("session.own_changed")).toHaveLength(1);
    });
  });

  it("own tells the owner's own save from a change of the agent", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const session = await start(s);
      await s.chatManager.attachViewer(session.id, "tab");
      const changed = () => s.chatManager.get(session.id)?.own_changed;
      const check = async () => {
        s.h.advance(FIVE_MINUTES);
        await s.chatManager.tick();
      };
      await check();
      const saved = s.chatManager.ownerEdits(session.id, async () => {
        Object.assign(s.clones.state.status, EDITED);
        return "saved";
      });
      expect(await saved).toBe("saved");
      await check();
      expect(changed()).toBe(false);
      // What the agent changed before a save is still found.
      Object.assign(s.clones.state.status, { ...EDITED, porcelain_sha256: "9".repeat(64) });
      await s.chatManager.ownerEdits(session.id, async () => "saved");
      expect(changed()).toBe(true);
    });
  });

  it("refuses a provider that cannot read only, for an own chat, as a terminal session is", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "own" });
      const outcome = await s.chatManager.start(
        { key: KEY, provider: "codex", kind: "chat" },
        OWNER,
      );
      expect(outcome).toMatchObject({ ok: false, status: 400 });
      expect(s.chat.processes).toEqual([]);
    });
  });

  it("refuses a mode it does not know, as a terminal session is", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "yolo" });
      const outcome = await s.chatManager.start(
        { key: KEY, provider: "claude", kind: "chat" },
        OWNER,
      );
      expect(outcome.ok).toBe(false);
      expect(s.chat.processes).toEqual([]);
    });
  });

  it("is refused where there is no chat", async () => {
    await withSessions(async (s) => {
      s.addItem(KEY);
      const outcome = await s.manager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
      expect(outcome).toMatchObject({ ok: false, status: 503 });
    });
  });

  it("ends when the runner exits by itself, and when Holt restarts the runner is lost", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const session = await start(s);
      s.chat.last.exit(0);
      await s.chatManager.tick();
      expect(s.chatManager.get(session.id)).toMatchObject({ status: "exited", exit_code: 0 });
      expect(s.rows("chat.end")).toHaveLength(1);
    });
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const session = await start(s);
      // A new process knows no runner of the old one.
      const restarted = s.restart({
        chat: new ChatService({
          db: s.h.db,
          launcher: new FakeChatLauncher(),
          audit: createAudit({ db: s.h.db, logger: createLogger("error") }),
          sessions: {
            get: () => undefined,
            attachViewer: async () => ({ ok: false, status: 404, error: "x" }),
            detachViewer: () => undefined,
          },
        }),
      });
      await restarted.recover();
      expect(restarted.get(session.id)).toMatchObject({ status: "ended", end_reason: "lost" });
    });
  });

  it("stops the runner when the session is stopped", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const session = await start(s);
      const stopped = await s.chatManager.stop(session.id, OWNER);
      expect(stopped, JSON.stringify(stopped)).toMatchObject({ ok: true });
      expect(s.chat.last.stopped).toBe(true);
      expect(s.runner.commands).not.toContainEqual(["stop", session.id]);
      expect(s.rows("chat.end").map((row) => JSON.parse(row.detail))).toEqual([
        { session_id: session.id, status: "stopped", turns: 0 },
      ]);
    });
  });

  it("deletes the events of a session when it is cleaned up", async () => {
    await withChat(async (s) => {
      s.addItem(KEY, { mode: "draft", status: "merged" });
      const session = await start(s);
      s.chat.last.say({ type: "assistant_text", text: "kept until clean up" });
      const count = () =>
        (s.h.db.prepare("SELECT COUNT(*) AS n FROM chat_events").get() as { n: number }).n;
      expect(count()).toBeGreaterThan(0);
      await s.chatManager.stop(session.id, OWNER);
      const cleaned = await s.cleanup(session.id);
      expect(cleaned.statusCode, cleaned.body).toBe(200);
      expect(count()).toBe(0);
    });
  });
});

it("returns 502 when the chat CLI cannot start", async () => {
  const runner = fileURLToPath(new URL("../../agent-runner/runner.mjs", import.meta.url));
  const launcher = createChatLauncher({
    spawn: () => spawn(process.execPath, [runner], { stdio: ["pipe", "pipe", "pipe"] }),
  });
  await withSessions(
    async (s) => {
      s.addItem(KEY, { mode: "draft" });
      const response = await s.post({ key: KEY, provider: "claude", kind: "chat" });
      expect(response.statusCode).toBe(502);
      expect(s.sessionRows()).toMatchObject([{ status: "ended", end_reason: "start_failed" }]);
    },
    {
      chat: {
        async start(request) {
          const child = launcher.launch({
            id: request.id,
            dir: request.dir,
            config: { mode: request.mode, command: "/nonexistent/claude", args: [], env: {} },
          });
          try {
            await child.ready;
          } finally {
            await child.stop();
          }
        },
        async stop() {},
        status: (name) => ({ name, state: "missing", exit_code: null }),
        agentState: () => undefined,
        working: () => false,
        quietFor: () => undefined,
        pause: () => undefined,
        keepWorking: () => undefined,
        resume: () => undefined,
        rest: () => undefined,
      },
    },
  );
});

describe("continuing a chat that ended", () => {
  const open = (s: ChatSetup, id: string) =>
    s.service.open({ sessionId: id, sink: new FakeSink(), deviceLabel: "phone", peer: "p" });
  const send = (s: ChatSetup, id: string, text: string) =>
    s.service.sendMessageWithAttachments(id, text, [], OWNER);

  /** A `pair` chat with one turn behind it that rests, because nobody watched it. */
  async function leftAlone(s: ChatSetup, conversation?: string) {
    s.addItem(KEY, { mode: "pair" });
    const { id } = await start(s);
    const opened = await open(s, id);
    s.chat.last.say({ type: "assistant_text", text: "The bug is in least.cpp." });
    if (conversation !== undefined)
      s.chat.last.say({ type: "conversation", provider: "claude", id: conversation });
    s.chat.last.say({ type: "result", duration: 1, turns: 1 });
    if (opened.ok) opened.viewer.leave();
    s.h.advance(31 * 60_000);
    await s.chatManager.tick();
    expect(s.chatManager.get(id)).toMatchObject({ end_reason: "idle", can_continue: true });
    return id;
  }

  it("goes on in the same session and folder, and tells the agent what was said", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s);
      const outcome = await s.chatManager.continueChat(id, OWNER);
      expect(outcome).toMatchObject({
        ok: true,
        session: { id, status: "running", end_reason: null, can_continue: false },
      });
      expect(s.chat.processes).toHaveLength(2);
      expect(s.chat.last.dir).toBe(s.chat.processes[0]!.dir);
      expect(s.chat.last.config.resume).toBeUndefined();
      expect(await send(s, id, "go on")).toEqual({ ok: true, queued: false });
      // The opening prompt is not repeated.
      const sent = s.chat.last.sent("user_message").map((m) => String(m["text"]));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("The bug is in least.cpp.");
      expect(sent[0]).toMatch(/go on$/);
      expect(s.rows("session.continue")).toHaveLength(1);
      // Left alone again when its turn is done, it rests again.
      s.chat.last.say({ type: "result", duration: 1, turns: 1 });
      s.h.advance(31 * 60_000);
      await s.chatManager.tick();
      expect(s.chatManager.get(id)?.end_reason).toBe("idle");
    });
  });

  it("hands the CLI its own conversation, and repeats nothing when it has it", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s, "5f0c1d2e-aaaa-bbbb-cccc-0123456789ab");
      s.chat.autoIdle = false;
      const going = s.chatManager.continueChat(id, OWNER);
      await vi.waitFor(() => expect(s.chat.processes).toHaveLength(2));
      expect(s.chat.last.config.resume).toBe("5f0c1d2e-aaaa-bbbb-cccc-0123456789ab");
      s.chat.last.say({ type: "conversation_resumed", resumed: true });
      s.chat.last.say({ type: "status", state: "idle" });
      expect((await going).ok).toBe(true);
      await send(s, id, "go on");
      expect(s.chat.last.sent("user_message")).toMatchObject([{ text: "go on" }]);
    });
  });

  it("tells the whole record to a CLI that no longer has its conversation", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s, "5f0c1d2e-aaaa-bbbb-cccc-0123456789ab");
      s.chat.autoIdle = false;
      const going = s.chatManager.continueChat(id, OWNER);
      await vi.waitFor(() => expect(s.chat.processes).toHaveLength(2));
      s.chat.last.say({ type: "conversation_resumed", resumed: false });
      s.chat.last.say({ type: "status", state: "idle" });
      await going;
      await send(s, id, "go on");
      expect(s.chat.last.sent("user_message")[0]!["text"]).toContain("The bug is in least.cpp.");
    });
  });

  it("can be tried again when the agent does not start", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s);
      s.chat.failStart = "not signed in";
      expect(await s.chatManager.continueChat(id, OWNER)).toMatchObject({ ok: false, status: 502 });
      expect(s.chatManager.get(id)).toMatchObject({ status: "ended", can_continue: true });
      s.chat.failStart = undefined;
      expect((await s.chatManager.continueChat(id, OWNER)).ok).toBe(true);
    });
  });

  it("starts one agent for two taps, and none beside another session on the item", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s);
      const both = await Promise.all([
        s.chatManager.continueChat(id, OWNER),
        s.chatManager.continueChat(id, OWNER),
      ]);
      expect(both.map((outcome) => outcome.ok)).toEqual([true, true]);
      expect(s.chat.processes).toHaveLength(2);
      await s.chatManager.stop(id, OWNER);
      await start(s);
      expect(await s.chatManager.continueChat(id, OWNER)).toMatchObject({ ok: false, status: 409 });
    });
  });

  it("refuses a chat that was cleaned up", async () => {
    await withChat(async (s) => {
      const id = await leftAlone(s);
      s.h.db
        .prepare(
          "INSERT INTO session_history (session_id, title, mode, provider, started_at, outcome_note, created_at) " +
            "VALUES (?, 'x', 'pair', 'claude', 'x', '', 'x')",
        )
        .run(id);
      expect(s.chatManager.get(id)?.can_continue).toBe(false);
      expect(await s.chatManager.continueChat(id, OWNER)).toMatchObject({ ok: false, status: 409 });
    });
  });
});
