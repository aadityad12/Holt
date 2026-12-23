/**
 * The permission level of a chat on the server: who may change it, what a change does to what
 * waits, where a chat starts, and that a retry, a restart and a provider switch keep it.
 * What the runner itself allows is in chat-permission-runner and chat-codex-runner.
 */
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  chatServerMessageSchema,
  type ChatPermission,
  type ProjectDto,
  type SessionDto,
  type StartGeneralChatRequest,
} from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { ChatModelRegistry } from "../src/chat/models.js";
import { ChatService } from "../src/chat/service.js";
import { openDatabase } from "../src/db.js";
import { loadMigrations, migrate } from "../src/migrate.js";
import { ProjectService } from "../src/projects/service.js";
import type { SessionManager } from "../src/sessions/manager.js";
import { loadProviders } from "../src/sessions/providers.js";
import { ORIGIN, overSocket, PHONE, startFullApp, type FullApp } from "./boundaries/full-app.js";
import { FakeChatLauncher, type FakeChatProcess } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";
import { KEY, SLUG, withSessions, type SessionSetup } from "./session-helpers.js";
import { FakeSink } from "./terminal-helpers.js";

const OWNER = { actor: "owner:phone" };
const BY = { actor: "owner:phone", peer: PHONE };
const PROVIDERS = {
  claude: {
    argv: ["claude"],
    prompt: "/contribute {key}",
    supports_read_only: true,
    read_only_args: [],
  },
  codex: { argv: ["codex"], prompt: "", supports_read_only: false, read_only_args: [] },
};

let serial = 0;
function opening(extra: Partial<StartGeneralChatRequest> = {}): StartGeneralChatRequest {
  serial += 1;
  return {
    source: "general",
    provider: "claude",
    model: "sonnet",
    effort: null,
    request_id: `77b915d8-a6d9-482b-8802-${String(serial).padStart(12, "0")}`,
    message: "Hello, agent.",
    ...extra,
  };
}

/** A session manager with chats on fake runners, on the database of `s`. */
function boot(s: SessionSetup, login: string | undefined = "Me") {
  const providers = loadProviders(PROVIDERS);
  const models = new ChatModelRegistry(s.h.db, providers);
  const launcher = new FakeChatLauncher();
  const chat = new ChatService({
    db: s.h.db,
    launcher,
    audit: () => ({ ok: true, id: 1 }),
    sessions: {
      get: (id) => manager.get(id),
      attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
      detachViewer: (id, viewer) => {
        manager.detachViewer(id, viewer);
      },
    },
    models,
    permissionTimeoutMs: 40,
  });
  const manager: SessionManager = s.restart({
    chat,
    chatModels: models,
    providers,
    ownerLogin: () => login,
  });
  const projects = new ProjectService({
    db: s.h.db,
    workspaces: s.workspaces,
    agentctl: s.clones.runner,
    audit: () => ({ ok: true, id: 1 }),
  });
  const start = async (extra: Partial<StartGeneralChatRequest> = {}): Promise<SessionDto> => {
    const outcome = await manager.startGeneral(opening(extra), OWNER);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.session;
  };
  const project = async (request: Parameters<typeof projects.create>[0]): Promise<string> => {
    const made = await projects.create(request, OWNER);
    if (!made.ok) throw new Error(made.error);
    return made.project.id;
  };
  const kept = (id: string) =>
    s.h.db.prepare("SELECT permission FROM agent_sessions WHERE id = ?").pluck().get(id);
  return { manager, chat, launcher, start, project, kept };
}

/** The runner says it holds what it was last told. */
const confirm = (proc: FakeChatProcess, queued = false): void => {
  const level = proc.sent("set_permission").at(-1)!["level"];
  proc.say({ type: "permission_applied", level, queued });
};

describe("where a new chat starts", () => {
  it.each<[string, Parameters<ProjectService["create"]>[0] | undefined, string, ChatPermission]>([
    ["no project", undefined, "Me", "edit"],
    ["a project without a repository", { name: "Notes" }, "Me", "edit"],
    ["the owner's repository", { repo: "me/app" }, "Me", "edit"],
    ["somebody else's repository", { repo: "o/r" }, "Me", "read"],
    ["a repository whose owner only looks alike", { repo: "me-too/app" }, "Me", "read"],
    ["a repository while the owner's name is unknown", { repo: "me/app" }, "", "read"],
  ])("%s", async (_, request, login, level) => {
    await withSessions(async (s) => {
      const b = boot(s, login);
      const chat = await b.start(
        request === undefined ? {} : { project_id: await b.project(request) },
      );
      expect(chat.permission).toBe(level);
      expect(b.launcher.last.config.permission).toBe(level);
      expect(b.kept(chat.id)).toBe(level);
      const repo = request !== undefined && "repo" in request ? request.repo : null;
      expect(b.manager.chatRules(repo ?? null)).toEqual({
        chat_mode: "draft",
        default_permission: level,
      });
    });
  });

  it("takes the level the owner chose, for that chat only", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const project_id = await b.project({ repo: "o/r" });
        const full = await b.start({ project_id, permission: "full" });
        expect(full.permission).toBe("full");
        expect(b.launcher.last.config.permission).toBe("full");
        expect((await b.start({ project_id })).permission).toBe("read");
        expect((await b.start()).permission).toBe("edit");
        expect(JSON.stringify(s.h.db.prepare("SELECT * FROM chat_preferences").all())).not.toMatch(
          /full|permission/,
        );
      },
      { sessions: { max_sessions: 5 } },
    );
  });

  it("keeps the limits of an `own` project at Full access", async () => {
    const mode = "own";
    await withSessions(async (s) => {
      s.scout.modes.set("me/app", [mode]);
      const b = boot(s);
      const project_id = await b.project({ repo: "me/app" });
      const chat = await b.start({ project_id, permission: "full" });
      expect(chat).toMatchObject({ mode, permission: "edit" });
      expect(b.chat.setPermission(chat.id, "full", BY)).toMatchObject({ ok: false, status: 409 });
      // A row that says more than the chat may have still starts with its limits.
      s.h.db.prepare("UPDATE agent_sessions SET permission = 'full'").run();
      await b.manager.attachViewer(chat.id, "phone");
      expect(b.launcher.last.config).toMatchObject({ mode, permission: "edit" });
      // Tighter is fine.
      expect(b.chat.setPermission(chat.id, "read", BY)).toMatchObject({ ok: true });
      expect(b.launcher.last.sent("set_permission")).toEqual([
        { type: "set_permission", level: "read" },
      ]);
    });
  });

  it.each(["draft", "pair"])("lets the owner give a `%s` pick Full access", async (mode) => {
    await withSessions(async (s) => {
      s.addItem(KEY, { mode });
      const b = boot(s);
      const started = await b.manager.start({ key: KEY, provider: "claude", kind: "chat" }, OWNER);
      if (!started.ok) throw new Error(started.error);
      const { id } = started.session;
      if (mode === "pair") await b.manager.attachViewer(id, "phone");
      // It is never the start, only a choice.
      expect(started.session.permission).toBe("edit");
      expect(b.launcher.last.config).toMatchObject({ mode, permission: "edit" });
      expect(b.chat.setPermission(id, "full", BY)).toMatchObject({ ok: true });
      expect(b.launcher.last.sent("set_permission")).toEqual([
        { type: "set_permission", level: "full" },
      ]);
      confirm(b.launcher.last);
      expect(b.kept(id)).toBe("full");
    });
  });
});

describe("what keeps the level", () => {
  it("a retry of a failed start, which may only make it stricter", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const failing = async (extra: Partial<StartGeneralChatRequest>) => {
        const request = opening(extra);
        b.launcher.failStart = "no";
        expect(await b.manager.startGeneral(request, OWNER)).toMatchObject({ ok: false });
        b.launcher.failStart = undefined;
        return request;
      };
      const again = async (request: StartGeneralChatRequest) => {
        const outcome = await b.manager.startGeneral(request, OWNER);
        if (!outcome.ok) throw new Error(outcome.error);
        expect(b.launcher.last.config.permission).toBe(outcome.session.permission);
        await b.manager.stop(outcome.session.id, OWNER);
        return outcome.session.permission;
      };
      const read = await failing({ permission: "read" });
      const unsaid = { ...read };
      delete unsaid.permission;
      expect(await again(unsaid)).toBe("read");
      expect(await again(await failing({ permission: "full" }))).toBe("full");
      expect(await again({ ...(await failing({ permission: "read" })), permission: "full" })).toBe(
        "read",
      );
      expect(await again({ ...(await failing({ permission: "full" })), permission: "read" })).toBe(
        "read",
      );
    });
  });

  it("a start that Holt goes on with after it restarted", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      b.launcher.autoIdle = false;
      const chat = await b.start({ permission: "full" });
      expect(b.chat.setPermission(chat.id, "read", BY)).toMatchObject({ ok: true });
      b.chat.closeAll();
      const again = boot(s);
      await again.manager.recover();
      await vi.waitFor(() => expect(again.launcher.processes).toHaveLength(1));
      expect(again.launcher.last.config.permission).toBe("read");
      await vi.waitFor(() => expect(again.manager.get(chat.id)!.status).toBe("running"));
      expect(again.manager.get(chat.id)!.permission).toBe("read");
      again.chat.closeAll();
    });
  });

  it("a switch to the other provider", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const chat = await b.start({ permission: "read" });
      const sink = new FakeSink();
      const opened = await b.chat.open({
        sessionId: chat.id,
        sink,
        deviceLabel: "phone",
        peer: PHONE,
      });
      if (!opened.ok) throw new Error(opened.reason);
      const proc = b.launcher.last;
      proc.say({ type: "status", state: "idle" });
      opened.viewer.message({ type: "set_model", provider: "codex", model: "default" });
      proc.say({ type: "model_applied", provider: "codex", model: "default", effort: null });
      expect(b.manager.get(chat.id)).toMatchObject({ provider: "codex", permission: "read" });
      expect(proc.sent("set_permission")).toEqual([]);
      // The new provider cannot change its sandbox in a turn: the viewer is told.
      expect(b.chat.setPermission(chat.id, "edit", BY)).toMatchObject({ ok: true });
      confirm(proc, true);
      expect(sink.texts("permission").at(-1)).toMatchObject({
        state: { permission: "edit", next_turn: true },
      });
      proc.say({ type: "permission_applied", level: "edit", queued: false });
      expect(sink.texts("permission").at(-1)).toMatchObject({
        state: { permission: "edit", next_turn: false },
      });
      expect(b.chat.events(chat.id).map(({ event }) => event)).toContainEqual({
        type: "note",
        text: "Permission: Can edit, from the next reply",
      });
    });
  });
});

describe("a runner that does not do what it is told", () => {
  it("is not used for a level it does not know", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      b.launcher.knowsPermissions = false;
      for (const permission of ["read", "full"] as const) {
        const refused = await b.manager.startGeneral(opening({ permission }), OWNER);
        expect(refused).toMatchObject({ ok: false });
        expect(JSON.stringify(refused)).toContain("does not know permission levels");
        expect(b.launcher.last.stopped).toBe(true);
        expect(b.launcher.last.sent("user_message")).toEqual([]);
      }
      // As every chat did before there were levels.
      const chat = await b.start({ permission: "edit" });
      for (const level of ["read", "full"] as const) {
        expect(b.chat.setPermission(chat.id, level, BY)).toMatchObject({ ok: false, status: 409 });
      }
      expect(b.kept(chat.id)).toBe("edit");
      expect(b.launcher.last.sent("set_permission")).toEqual([]);
    });
  });

  it("ends the chat when it does not confirm a stricter level", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const chat = await b.start({ permission: "full" });
      const proc = b.launcher.last;
      expect(b.chat.setPermission(chat.id, "edit", BY)).toMatchObject({ ok: true });
      // Of another change, so no answer to this one.
      proc.say({ type: "permission_applied", level: "full", queued: false });
      await vi.waitFor(() => expect(proc.stopped).toBe(true));
      expect(b.kept(chat.id)).toBe("edit");
      expect(JSON.stringify(b.chat.events(chat.id))).toContain("did not confirm Can edit");
    });
  });

  it("goes back when it does not confirm a looser one", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const chat = await b.start({ permission: "read" });
      const proc = b.launcher.last;
      expect(b.chat.setPermission(chat.id, "full", BY)).toMatchObject({ ok: true });
      expect(b.kept(chat.id)).toBe("full");
      await vi.waitFor(() => expect(b.kept(chat.id)).toBe("read"));
      expect(proc.stopped).toBe(false);
      expect(proc.sent("set_permission").map(({ level }) => level)).toEqual(["full", "read"]);
      expect(b.manager.get(chat.id)!.permission).toBe("read");
    });
  });

  it("leaves a confirmed change alone", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const chat = await b.start({ permission: "full" });
      const proc = b.launcher.last;
      b.chat.setPermission(chat.id, "read", BY);
      confirm(proc);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(proc.stopped).toBe(false);
      expect(b.kept(chat.id)).toBe("read");
    });
  });
});

/** A chat of the whole server, with a viewer. */
async function open(options: { permission?: ChatPermission; pick?: string } = {}) {
  const app = await startFullApp({
    ...(options.pick === undefined
      ? {}
      : {
          items: { [SLUG]: { key: KEY, slug: SLUG, status: "ready" } },
          modes: { [SLUG]: options.pick },
        }),
    providers: PROVIDERS,
  });
  const { cookie } = await app.pair();
  const send = (method: "POST" | "PUT", url: string, body: unknown, headers = {}, as = cookie) =>
    app.inject(
      {
        method,
        url,
        headers: { "content-type": "application/json", ...headers },
        payload: JSON.stringify(body),
      },
      as === "" ? undefined : as,
    );
  const started = await send(
    "POST",
    "/api/sessions",
    options.pick === undefined
      ? opening(options.permission === undefined ? {} : { permission: options.permission })
      : { key: KEY, provider: "claude", kind: "chat" },
  );
  expect(started.statusCode, started.body).toBe(201);
  const { id } = started.json<{ session: SessionDto }>().session;
  const frames: Record<string, unknown>[] = [];
  const ws = new WebSocket(`ws+unix://${app.webSocket}:/ws/chat/${id}`, {
    headers: { cookie, origin: ORIGIN, "x-forwarded-for": PHONE },
  });
  ws.on("message", (data: Buffer) => {
    frames.push(chatServerMessageSchema.parse(JSON.parse(data.toString("utf8"))));
  });
  await once(ws, "open");
  await vi.waitFor(() => expect(frames.some(({ type }) => type === "replay")).toBe(true));
  return {
    app,
    cookie,
    id,
    ws,
    frames,
    send,
    set: (permission: unknown, headers = {}, as = cookie) =>
      send("PUT", `/api/sessions/${id}/permission`, { permission }, headers, as),
    proc: app.chat.last,
  };
}

const kept = (app: FullApp, id: string) =>
  app.server.db.prepare("SELECT permission FROM agent_sessions WHERE id = ?").pluck().get(id);
const approvals = (app: FullApp) =>
  app.server.db.prepare("SELECT id, tool, status FROM approvals ORDER BY created_at, id").all() as {
    id: string;
    tool: string;
    status: string;
  }[];

describe("changing it", () => {
  it("is told to every viewer, kept, shown to the next one and audited", async () => {
    const { app, id, ws, frames, set, proc } = await open();
    expect(frames.find(({ type }) => type === "replay")).toMatchObject({
      permission: { permission: "edit", next_turn: false },
    });
    // In the middle of a turn.
    proc.say({ type: "status", state: "working" });
    const answer = await set("full");
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toEqual({ permission: "full", next_turn: false });
    expect(proc.sent("set_permission")).toEqual([{ type: "set_permission", level: "full" }]);
    confirm(proc);
    await vi.waitFor(() =>
      expect(frames.filter(({ type }) => type === "permission").at(-1)).toMatchObject({
        state: { permission: "full" },
      }),
    );
    expect(kept(app, id)).toBe("full");
    const row = app.audit().find(({ action }) => action === "chat.permission_change");
    expect(row).toMatchObject({ target: id, result: "ok" });
    expect(JSON.parse(row!.detail!)).toEqual({ session_id: id, from: "edit", to: "full" });
    // Setting what it is says nothing twice.
    expect((await set("full")).statusCode).toBe(200);
    expect(proc.sent("set_permission")).toHaveLength(1);
    ws.close();
  });

  it("closes what waits when it goes down, and a late yes stays a no", async () => {
    const { app, id, ws, set, send, proc } = await open({ pick: "pair" });
    const ask = (request: string, tool: string) => {
      proc.say({
        type: "permission_request",
        id: request,
        tool,
        input_summary: "{}",
        ...(tool === "Bash" ? { command: "make" } : { file_path: "/srv/agent/x" }),
      });
    };
    ask("req-1", "Bash");
    ask("req-2", "Read");
    await vi.waitFor(() => expect(approvals(app)).toHaveLength(2));
    const bash = approvals(app).find(({ tool }) => tool === "Bash")!;
    expect((await set("read")).statusCode).toBe(200);
    const status = () => Object.fromEntries(approvals(app).map((row) => [row.tool, row.status]));
    expect(status()).toEqual({ Bash: "expired", Read: "pending" });
    const late = await send("POST", `/api/approvals/${bash.id}`, { decision: "approve" });
    expect(late.statusCode).toBe(410);
    expect(proc.sent("permission_response").filter(({ allow }) => allow === true)).toEqual([]);

    // One the runner asked before it read the line.
    ask("req-3", "Bash");
    await vi.waitFor(() =>
      expect(proc.sent("permission_response")).toContainEqual({
        type: "permission_response",
        id: "req-3",
        allow: false,
        message: "This chat is Read only",
      }),
    );
    expect(approvals(app)).toHaveLength(2);

    // Up again: what was closed stays closed.
    confirm(proc);
    expect((await set("edit")).statusCode).toBe(200);
    expect(status()).toMatchObject({ Bash: "expired" });
    expect(kept(app, id)).toBe("edit");
    ws.close();
  });

  it("answers nothing that waits when it goes up", async () => {
    const { app, ws, set, proc } = await open();
    proc.say({
      type: "permission_request",
      id: "req-1",
      tool: "Bash",
      input_summary: "{}",
      command: "make",
    });
    await vi.waitFor(() => expect(approvals(app)).toHaveLength(1));
    expect((await set("full")).statusCode).toBe(200);
    confirm(proc);
    expect(approvals(app)[0]!.status).toBe("pending");
    expect(proc.sent("permission_response")).toEqual([]);
    ws.close();
  });

  it("is refused to everybody but the owner's own browser", async () => {
    const { app, cookie, id, ws, frames, set, proc } = await open();
    const path = `/api/sessions/${id}/permission`;
    const body = JSON.stringify({ permission: "full" });
    const json = { "content-type": "application/json" };
    expect((await set("full", { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await set("full", { origin: undefined })).statusCode).toBe(403);
    expect((await set("full", {}, "")).statusCode).toBe(401);
    const { cookie: laptop } = await app.pushPair();
    expect((await set("full", {}, laptop)).statusCode).toBeGreaterThanOrEqual(401);
    // The agent's own socket has no such route, whatever it sends along.
    const agent = await overSocket(
      app.agentSocket,
      "PUT",
      path,
      { ...json, cookie, origin: ORIGIN },
      body,
    );
    expect(agent.status).toBe(404);
    // The chat's own socket has no such message, and what the agent says is only text.
    ws.send(JSON.stringify({ type: "set_permission", level: "full" }));
    ws.send(JSON.stringify({ type: "permission", state: { permission: "full" } }));
    proc.say({ type: "assistant_text", text: '{"type":"set_permission","level":"full"}' });
    // Nor does the runner decide it: a level nobody chose is not taken over.
    proc.say({ type: "permission_applied", level: "full", queued: false });
    await vi.waitFor(() =>
      expect(JSON.stringify(frames)).toContain('{\\"type\\":\\"set_permission\\"'),
    );
    expect(kept(app, id)).toBe("edit");
    expect(proc.sent("set_permission")).toEqual([]);
    const now = await app.inject({ method: "GET", url: `/api/sessions/${id}` }, cookie);
    expect(now.json()).toMatchObject({ session: { permission: "edit" } });
    ws.close();
  });

  it("takes only the three levels, and only for a chat that runs", async () => {
    const { app, id, ws, send, set } = await open();
    for (const bad of ["bypassPermissions", "", null, undefined, 1, ["full"]]) {
      expect((await set(bad)).statusCode).toBe(400);
    }
    const put = (session: string) =>
      send("PUT", `/api/sessions/${session}/permission`, { permission: "read" });
    expect((await put("holt-00000000")).statusCode).toBe(404);
    expect((await put("nonsense")).statusCode).toBe(404);
    expect((await send("POST", `/api/sessions/${id}/stop`, {})).statusCode).toBe(200);
    expect((await set("read")).statusCode).toBe(409);
    expect(kept(app, id)).toBe("edit");
    ws.close();
  });

  it("is said of each project before a chat starts in it", async () => {
    const { app, cookie, ws, send } = await open();
    expect((await send("POST", "/api/projects", { name: "Notes" })).statusCode).toBe(201);
    expect((await send("POST", "/api/projects", { repo: "o/r" })).statusCode).toBe(201);
    const listed = await app.inject({ method: "GET", url: "/api/projects" }, cookie);
    const rules = listed
      .json<{ projects: ProjectDto[] }>()
      .projects.map(({ repo, chat_mode, default_permission }) => [
        repo,
        chat_mode,
        default_permission,
      ]);
    expect(rules).toHaveLength(2);
    // No Scout data, so nobody knows whose repository it is.
    expect(rules).toEqual(
      expect.arrayContaining([
        [null, "draft", "edit"],
        ["o/r", expect.anything(), "read"],
      ]),
    );
    ws.close();
  });
});

describe("the migration", () => {
  it("leaves every chat as it was, at Can edit, and gives a row without a level Read only", () => {
    const old = join(makeTempDir(), "migrations");
    mkdirSync(old);
    for (const { name, sql, version } of loadMigrations()) {
      if (version < 25) writeFileSync(join(old, name), sql);
    }
    const db = openDatabase(makeTempDir());
    try {
      migrate(db, old);
      const add = (id: string) =>
        db
          .prepare(
            "INSERT INTO agent_sessions (id,title,start_request_id,mode,kind,provider,tmux_name,status,dir,started_at,started_by) " +
              "VALUES (?, 'x', ?, 'draft', 'chat', 'claude', ?, 'ended', ?, '2026-01-01', 'owner')",
          )
          .run(id, id, id, `/tmp/${id}`);
      add("holt-00000001");
      migrate(db);
      add("holt-00000002");
      expect(db.prepare("SELECT permission FROM agent_sessions ORDER BY id").pluck().all()).toEqual(
        ["edit", "read"],
      );
      expect(() => db.prepare("UPDATE agent_sessions SET permission = 'all'").run()).toThrow(
        /CHECK/,
      );
    } finally {
      db.close();
    }
  });
});
