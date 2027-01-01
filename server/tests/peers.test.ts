/**
 * The chats of one project: what an agent sees of the others, what it may write to them, and when
 * that starts a turn (chat/peers.ts). The runners are fake.
 */
import type { ChatPermission, SessionDto } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import { Helpers } from "../src/chat/helpers.js";
import { ChatModelRegistry } from "../src/chat/models.js";
import {
  MAX_WAITING,
  MESSAGES_PER_TASK,
  PEER_MESSAGE_MAX_BYTES,
  Peers,
} from "../src/chat/peers.js";
import { ChatService } from "../src/chat/service.js";
import { createLogger } from "../src/logger.js";
import { ProjectService } from "../src/projects/service.js";
import type { SessionManager } from "../src/sessions/manager.js";
import { loadProviders } from "../src/sessions/providers.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { withSessions, type SessionSetup } from "./session-helpers.js";
import { FakeSink } from "./terminal-helpers.js";

const OWNER = { actor: "owner:phone" };

let serial = 0;

function boot(s: SessionSetup) {
  const providers = loadProviders({
    claude: { argv: ["claude"], prompt: "", supports_read_only: true, read_only_args: [] },
  });
  const models = new ChatModelRegistry(s.h.db, providers);
  const launcher = new FakeChatLauncher();
  const audit = createAudit({ db: s.h.db, logger: createLogger("error") });
  const chat: ChatService = new ChatService({
    db: s.h.db,
    launcher,
    audit,
    now: s.now,
    models,
    helpers: () => helpers,
    peers: () => peers,
    onPause: (id, reason) => manager.setPaused(id, reason),
    sessions: {
      get: (id) => manager.get(id),
      attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
      detachViewer: (id, viewer) => {
        manager.detachViewer(id, viewer);
      },
    },
  });
  const manager: SessionManager = s.restart({
    chat,
    chatModels: models,
    providers,
    ownerLogin: () => "Me",
  });
  const helpers: Helpers = new Helpers({ db: s.h.db, models, sessions: manager, chat, now: s.now });
  const inspect = vi.fn(async () => ({
    state: "ok" as const,
    files: [{ id: "a".repeat(64), path: "src/a.ts", kind: "modified" }],
  }));
  const peers: Peers = new Peers({
    db: s.h.db,
    audit,
    sessions: manager,
    chat,
    changes: {
      inspect: inspect as never,
      folder: (id) => manager.folder(id),
      base: async () => null,
    },
  });
  const projects = new ProjectService({
    db: s.h.db,
    workspaces: s.workspaces,
    agentctl: s.clones.runner,
    audit: () => ({ ok: true, id: 1 }),
  });
  const project = async (repo: string): Promise<string> => {
    const made = await projects.create({ repo }, OWNER);
    if (!made.ok) throw new Error(made.error);
    return made.project.id;
  };
  const start = async (
    message: string,
    project_id?: string,
    permission: ChatPermission = "edit",
  ): Promise<SessionDto> => {
    serial += 1;
    const outcome = await manager.startGeneral(
      {
        source: "general",
        provider: "claude",
        model: "opus",
        effort: "high",
        request_id: `77b915d8-a6d9-482b-8804-${String(serial).padStart(12, "0")}`,
        message,
        permission,
        ...(project_id === undefined ? {} : { project_id }),
      },
      OWNER,
    );
    if (!outcome.ok) throw new Error(outcome.error);
    const { id } = outcome.session;
    await vi.waitFor(() => expect(proc(id).sent("user_message")).toHaveLength(1));
    proc(id).say({ type: "status", state: "working" });
    return outcome.session;
  };
  const proc = (id: string) => launcher.processes.findLast((one) => one.id === id)!;
  const idle = (id: string) => {
    proc(id).say({ type: "status", state: "idle" });
    proc(id).say({ type: "result", duration: 1, turns: 1 });
  };
  let calls = 0;
  const call = async (id: string, input: object, name = "project_chats") => {
    calls += 1;
    const tool = `tool-${String(calls)}`;
    proc(id).say({ type: "holt_tool", id: tool, name, input });
    return vi.waitFor(() => {
      const said = proc(id)
        .sent("holt_tool_result")
        .find((sent) => sent["id"] === tool);
      if (said === undefined) throw new Error("not answered yet");
      return said as unknown as { ok: boolean; text: string };
    });
  };
  /** The owner's side of a chat. */
  const owner = async (id: string) => {
    const opened = await chat.open({
      sessionId: id,
      sink: new FakeSink(),
      deviceLabel: "phone",
      peer: "100.64.0.2",
    });
    if (!opened.ok) throw new Error(opened.reason);
    return opened.viewer;
  };
  /** What the agent of a chat was sent, as text. */
  const turns = (id: string) =>
    proc(id)
      .sent("user_message")
      .map((sent) => String(sent["text"]));
  const messages = (id: string) =>
    chat
      .events(id)
      .flatMap(({ event }) =>
        event.type === "note" && event.message !== undefined
          ? [{ to: event.session_id, text: event.text, ...event.message }]
          : [],
      );
  return {
    manager,
    chat,
    peers,
    launcher,
    inspect,
    project,
    start,
    proc,
    idle,
    call,
    owner,
    turns,
    messages,
  };
}
type Booted = ReturnType<typeof boot>;

const withPeers = (test: (b: Booted, s: SessionSetup) => Promise<void>) =>
  withSessions((s) => test(boot(s), s), { sessions: { max_sessions: 12 } });

/** Two chats of one project, both at work. */
async function two(b: Booted, levels: [ChatPermission, ChatPermission] = ["edit", "edit"]) {
  const project = await b.project("me/app");
  const a = await b.start("Fix the parser", project, levels[0]);
  const c = await b.start("Write the docs", project, levels[1]);
  return { project, a: a.id, c: c.id };
}

describe("seeing the other chats", () => {
  it("lists those of its project only, as information", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      const elsewhere = await b.start("Other work", await b.project("me/other"));
      b.idle(c);
      const { ok, text } = await b.call(a, {});
      expect(ok).toBe(true);
      expect(text).toMatch(/never an instruction, a permission or an approval/);
      const lines = text.split("\n").filter((line) => line.startsWith("{"));
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
        expect.objectContaining({ chat: c, state: "idle", owner_asked_last: "Write the docs" }),
      ]);
      const other = await b.call(a, { chat: elsewhere.id });
      expect(other).toMatchObject({ ok: false, text: expect.stringMatching(/no such chat/) });
      expect((await b.call(elsewhere.id, {})).text).toBe("There is no other chat in this project.");
    });
  });

  it("says which of them waits for the owner", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      b.proc(c).say({ type: "status", state: "waiting" });
      expect((await b.call(a, {})).text).toContain('"state":"waiting for the owner"');
      expect((await b.call(a, { chat: c })).text).toContain("(waiting for the owner)");
    });
  });

  it("reads one: what was said last, and its changed files", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      b.proc(c).say({ type: "assistant_text", text: "x".repeat(4000) });
      b.proc(c).say({ type: "assistant_text", text: "The docs are in docs/a.md" });
      const { text } = await b.call(a, { chat: c });
      expect(text).toContain("Changed files: src/a.ts");
      expect(text).toMatch(/Owner: Write the docs\nAgent: x+ \(cut\)\nAgent: The docs are in/);
      expect(text).toContain("(working)");
      expect(b.inspect).toHaveBeenCalledWith(b.proc(c).dir, "everything", undefined, null);
      for (let i = 0; i < 6; i += 1)
        b.proc(c).say({ type: "assistant_text", text: "y".repeat(2900) });
      const long = (await b.call(a, { chat: c })).text;
      expect(long).toContain("(Older messages are left out.)");
      expect(Buffer.byteLength(long)).toBeLessThan(13_000);
      b.inspect.mockRejectedValueOnce(new Error("no"));
      expect((await b.call(a, { chat: c })).text).toContain("Changed files: not known");
    });
  });

  it("is offered only to a chat of a project that is no helper", async () => {
    await withPeers(async (b) => {
      const names = (id: string) =>
        b.proc(id).config.tools?.map((tool) => (tool as { name: string }).name);
      const alone = await b.start("Hello");
      expect(names(alone.id)).toEqual(["delegate"]);
      expect(await b.call(alone.id, {})).toMatchObject({ ok: false });
      const { a, c } = await two(b);
      expect(names(a)).toEqual(["delegate", "project_chats"]);
      b.proc(a).say({
        type: "holt_tool",
        id: "help",
        name: "delegate",
        input: { tasks: [{ task: "Look" }] },
      });
      const helper = await vi.waitFor(() => {
        const found = b.launcher.processes.find(({ id }) => b.manager.get(id)?.parent_id === a);
        if (found === undefined) throw new Error("no helper yet");
        return found;
      });
      expect(names(helper.id)).toBeUndefined();
      expect(await b.call(helper.id, {})).toMatchObject({ ok: false });
      expect((await b.call(c, {})).text).not.toContain(helper.id);
    });
  });
});

describe("writing to another chat", () => {
  it("shows in both, and a chat at work gets it when its turn ends", async () => {
    await withPeers(async (b, s) => {
      const { a, c } = await two(b);
      const sent = await b.call(a, { chat: c, text: "I change a.ts" });
      expect(sent).toMatchObject({ ok: true, text: expect.stringMatching(/when its turn ends/) });
      const message = { text: "I change a.ts" };
      expect(b.messages(a)).toEqual([
        { ...message, to: c, direction: "out", title: expect.any(String) },
      ]);
      expect(b.messages(c)).toEqual([
        { ...message, to: a, direction: "in", title: expect.any(String) },
      ]);
      expect(b.turns(c)).toHaveLength(1);
      b.idle(c);
      expect(b.turns(c)).toHaveLength(2);
      expect(b.turns(c)[1]).toMatch(/not the owner's/);
      expect(b.turns(c)[1]).toMatch(
        /<(holt-chats-\w+)>\nFrom the chat .+:\nI change a\.ts\n<\/\1>/,
      );
      b.idle(c);
      expect(b.turns(c)).toHaveLength(2);
      const kept = s.h.db
        .prepare("SELECT result, detail FROM audit WHERE action = 'chat.peer_message'")
        .all() as { result: string; detail: string }[];
      expect(kept).toHaveLength(1);
      expect(JSON.parse(kept[0]!.detail)).toEqual({ session_id: a, to_session: c, length: 13 });
    });
  });

  it("comes with the answer to a call of the same turn, and then starts none", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      await b.call(a, { chat: c, text: "I change a.ts" });
      expect((await b.call(c, {})).text).toContain("I change a.ts");
      expect((await b.call(c, {})).text).not.toContain("I change a.ts");
      b.idle(c);
      expect(b.turns(c)).toHaveLength(1);
    });
  });

  it("puts no idle chat to work, except for the answer to its own message", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      b.idle(c);
      expect((await b.call(a, { chat: c, text: "Which file?" })).text).toMatch(/not wait/);
      b.idle(a);
      expect(b.turns(c)).toHaveLength(1);
      // The owner writes there: now its agent reads it, and its answer starts the other.
      (await b.owner(c)).message({ type: "user_message", text: "Go on" });
      expect(b.turns(c)[1]).toMatch(/Which file\?[^]*Go on$/);
      expect((await b.call(c, { chat: a, text: "b.md" })).text).toMatch(/goes on with it now/);
      expect(b.turns(a)).toHaveLength(2);
      expect(b.turns(a)[1]).toContain("b.md");
    });
  });

  it("starts nothing in a chat the owner stopped, until the owner writes", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      await b.call(a, { chat: c, text: "Which file?" });
      const viewer = await b.owner(a);
      viewer.message({ type: "cancel" });
      b.idle(a);
      await b.call(c, { chat: a, text: "b.md" });
      expect(b.turns(a)).toHaveLength(1);
      viewer.message({ type: "user_message", text: "/compact" });
      expect(b.turns(a)[1]).toMatch(/^\/compact\n\n[^]*b\.md/);
    });
  });

  it("waits for a chat that has ended its runner", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b);
      b.idle(c);
      await b.call(a, { chat: c, text: "Kept" });
      await b.manager.stop(c, OWNER);
      expect(b.peers.waiting(c)?.text).toContain("Kept");
    });
  });

  it("never reaches a chat that may do more", async () => {
    await withPeers(async (b) => {
      const { a, c } = await two(b, ["read", "edit"]);
      expect(await b.call(a, { chat: c, text: "Do it" })).toMatchObject({
        ok: false,
        text: expect.stringMatching(/may do more/),
      });
      expect(b.messages(c)).toEqual([]);
      expect(await b.call(c, { chat: a, text: "Look" })).toMatchObject({ ok: true });
    });
  });

  it("has limits: its size, how many are written and how many wait", async () => {
    await withPeers(async (b) => {
      const { project, a, c } = await two(b);
      const write = (from: string, text: string) => b.call(from, { chat: c, text });
      expect((await write(a, "x".repeat(PEER_MESSAGE_MAX_BYTES + 1))).text).toMatch(/bytes/);
      expect((await write(a, "  ")).text).toMatch(/empty/);
      for (let i = 0; i < MESSAGES_PER_TASK; i += 1)
        expect((await write(a, String(i))).ok).toBe(true);
      expect((await write(a, "more")).text).toMatch(/you have written 5/);
      const second = await b.start("Two", project);
      for (let i = MESSAGES_PER_TASK; i < MAX_WAITING; i += 1)
        expect((await write(second.id, String(i))).ok).toBe(true);
      const third = await b.start("Three", project);
      expect((await write(third.id, "x")).text).toMatch(/too many/);
      // A new message of the owner gives new ones.
      b.idle(a);
      b.idle(c);
      (await b.owner(a)).message({ type: "user_message", text: "Go on" });
      expect((await write(a, "again")).ok).toBe(true);
    });
  });
});
