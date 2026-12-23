import { once } from "node:events";
import { WebSocket } from "ws";
import {
  CHAT_INPUT_SUMMARY_MAX_BYTES,
  CHAT_MAX_QUEUED_MESSAGES,
  CHAT_OUTPUT_SUMMARY_MAX_BYTES,
  chatServerMessageSchema,
  type StoredChatEvent,
} from "@holt/shared";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ChatModelRegistry } from "../src/chat/models.js";
import { ChatService } from "../src/chat/service.js";
import { loadProviders } from "../src/sessions/providers.js";
import { revokeAllSessions } from "../src/auth/sessions.js";
import { setExactSecrets } from "../src/redact.js";
import { startFullApp, type FullApp } from "./boundaries/full-app.js";
import { FakeChatLauncher, FakeChatProcess } from "./chat-helpers.js";
import { withSessions } from "./session-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const KEY = "o/r#1";
const SLUG = "o__r__1";
const CHAT_PROVIDER = "claude-chat";

afterEach(() => {
  setExactSecrets([]);
});

/** Values that look like credentials, made here so no file holds one. */
const ghp = ["ghp", "a".repeat(36)].join("_");
const pat = ["github_pat", "B".repeat(30)].join("_");
const ntfy = ["tk", "c".repeat(24)].join("_");
const hook = ["hst", "d".repeat(40)].join("_");
const pem = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const SECRETS = [ghp, pat, ntfy, hook, "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU"];

interface Client {
  ws: WebSocket;
  frames: Record<string, unknown>[];
  closed: Promise<{ code: number; reason: string }>;
  until: (predicate: (client: Client) => boolean, timeoutMs?: number) => Promise<void>;
  /** Frames of one type. */
  of: (type: string) => Record<string, unknown>[];
  /** The seq numbers of every event the client was told of, replay first. */
  seqs: () => number[];
  raw: string[];
  send: (message: unknown) => void;
}

function urlOf(app: FullApp, path: string): string {
  return `ws+unix://${app.webSocket}:${path}`;
}

async function connect(
  app: FullApp,
  cookie: string,
  id: string,
  options: { headers?: Record<string, string>; path?: string } = {},
): Promise<Client> {
  const ws = new WebSocket(urlOf(app, options.path ?? `/ws/chat/${id}`), {
    headers: { cookie, origin: ORIGIN, "x-forwarded-for": PHONE, ...options.headers },
  });
  const client: Client = {
    ws,
    frames: [],
    raw: [],
    closed: new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    }),
    until: (predicate, timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
          if (predicate(client)) resolve();
          else if (Date.now() - started > timeoutMs)
            reject(
              new Error(`timed out; got ${JSON.stringify(client.frames.map((f) => f["type"]))}`),
            );
          else setTimeout(check, 5);
        };
        check();
      }),
    of: (type) => client.frames.filter((frame) => frame["type"] === type),
    seqs: () =>
      client.frames.flatMap((frame) => {
        if (frame["type"] === "replay") {
          return (frame["events"] as StoredChatEvent[]).map((e) => e.seq);
        }
        return frame["type"] === "event" ? [(frame["event"] as StoredChatEvent).seq] : [];
      }),
    send: (message) => {
      ws.send(JSON.stringify(message));
    },
  };
  ws.on("message", (data: Buffer) => {
    const text = data.toString("utf8");
    client.raw.push(text);
    const json = JSON.parse(text) as Record<string, unknown>;
    // Every frame is one the protocol knows.
    expect(chatServerMessageSchema.safeParse(json).success, text).toBe(true);
    client.frames.push(json);
  });
  await once(ws, "open");
  return client;
}

async function status(app: FullApp, cookie: string, path: string, headers = {}): Promise<number> {
  const answer = await app.inject(
    {
      method: "GET",
      url: path,
      headers: { connection: "upgrade", upgrade: "websocket", ...headers },
    },
    cookie,
  );
  return answer.statusCode;
}

interface Started {
  app: FullApp;
  cookie: string;
  id: string;
  /** The runner of the session, once it has started. */
  runner: () => FakeChatProcess;
}

async function startChat(
  options: { mode?: string; provider?: string; items?: string[] } = {},
): Promise<Started & { response: Awaited<ReturnType<FullApp["inject"]>> }> {
  const app = await startFullApp({
    items: { [SLUG]: { key: KEY, slug: SLUG, status: "ready" } },
    ...(options.mode === undefined ? {} : { modes: { [SLUG]: options.mode } }),
    providers: {
      [CHAT_PROVIDER]: {
        argv: ["claude", "--model", "opus"],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
      "chat-yolo": {
        argv: ["claude", "--dangerously-skip-permissions"],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
      "chat-accept": {
        argv: ["claude", "--permission-mode", "acceptEdits"],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
    },
  });
  const { cookie } = await app.pair();
  const response = await app.inject(
    {
      method: "POST",
      url: "/api/sessions",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        key: KEY,
        provider: options.provider ?? CHAT_PROVIDER,
        kind: "chat",
      }),
    },
    cookie,
  );
  const id =
    response.statusCode === 201 ? response.json<{ session: { id: string } }>().session.id : "";
  return { app, cookie, id, response, runner: () => app.chat.last };
}

const event = (e: object) => e;
const stored = (client: Client): StoredChatEvent[] =>
  (client.of("replay")[0]?.["events"] as StoredChatEvent[] | undefined) ?? [];

describe("starting a chat session", () => {
  it("starts a draft chat at once, as the claude CLI with the provider's own arguments", async () => {
    const { app, response, id, runner } = await startChat();
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ session: { id, kind: "chat", mode: "draft" } });
    expect(app.runner.starts).toEqual([]);
    const process = runner();
    expect(process.id).toBe(id);
    expect(process.config).toMatchObject({
      mode: "draft",
      command: "claude",
      args: ["--model", "opus"],
    });
    // No prompt, no token of the user's: the variables of a session and nothing else.
    expect(Object.keys(process.config.env).sort()).toEqual([
      "HOLT_SESSION_ID",
      "HOLT_SESSION_TOKEN",
      "OSS_BRIEFING_DIR",
      "OSS_CONTRIB_DIR",
      "OSS_HOLT_MODE",
    ]);
    const listed = await app.inject({ url: "/api/sessions" }, (await app.pair()).cookie);
    expect(listed.json<{ sessions: { kind: string }[] }>().sessions[0]?.kind).toBe("chat");
  });

  it("refuses a provider that is not claude, or that sets permissions itself, in every mode", async () => {
    for (const provider of ["agent-cli", "chat-yolo", "chat-accept"]) {
      const { response, app } = await startChat({ provider });
      expect(response.statusCode, provider).toBe(400);
      expect(response.json<{ error: string }>().error).toContain("cannot run chat sessions");
      expect(app.chat.processes).toEqual([]);
    }
  });

  it("refuses a kind that is not terminal or chat", async () => {
    const { app, cookie } = await startChat({ provider: "agent-cli" });
    const answer = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key: KEY, provider: CHAT_PROVIDER, kind: "video" }),
      },
      cookie,
    );
    expect(answer.statusCode).toBe(400);
  });

  it("starts a pair chat only when a viewer attaches, with the runner told it is pair", async () => {
    const { app, cookie, id } = await startChat({ mode: "pair" });
    expect(app.chat.processes).toEqual([]);
    expect(app.server.db.prepare("SELECT status FROM agent_sessions WHERE id = ?").get(id)).toEqual(
      { status: "pending_attach" },
    );
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    expect(app.chat.last.config.mode).toBe("pair");
    expect(app.chat.last.config.args.join(" ")).not.toMatch(/permission|dangerously/);
    expect(app.server.db.prepare("SELECT status FROM agent_sessions WHERE id = ?").get(id)).toEqual(
      { status: "running" },
    );
    client.ws.close();
  });

  it("starts an own chat as own: the runner takes away its edit tools", async () => {
    const { app, cookie, id } = await startChat({ mode: "own" });
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    expect(app.chat.last.config.mode).toBe("own");
    // The clone's state is taken before the runner starts, to tell changes from.
    expect(app.clones.runner.workspaceStatus).toHaveBeenCalled();
    client.ws.close();
  });

  it("answers 502 and leaves nothing running when the runner cannot start", async () => {
    const app = await startFullApp({
      items: { [SLUG]: { key: KEY, slug: SLUG, status: "ready" } },
      providers: {
        [CHAT_PROVIDER]: {
          argv: ["claude"],
          prompt: "",
          supports_read_only: true,
          read_only_args: [],
        },
      },
    });
    app.chat.failStart = "agentctl: the runner is missing";
    const { cookie } = await app.pair();
    const answer = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key: KEY, provider: CHAT_PROVIDER, kind: "chat" }),
      },
      cookie,
    );
    expect(answer.statusCode).toBe(502);
    expect(answer.json<{ error: string }>().error).toContain("the runner is missing");
    expect(app.server.db.prepare("SELECT status, end_reason FROM agent_sessions").get()).toEqual({
      status: "ended",
      end_reason: "start_failed",
    });
  });
});

describe("the events of a chat", () => {
  it("turns what the runner prints into stored events, in order, and skips what it does not know", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    const process = runner();
    process.say(event({ type: "assistant_text", text: "hello" }));
    process.say(event({ type: "assistant_thinking_summary", summary: "hmm" }));
    process.say(
      event({ type: "tool_use", id: "t1", name: "Edit", input_summary: "{}", diff: "+a" }),
    );
    process.say(event({ type: "tool_result", id: "t1", ok: true, output_summary: "done" }));
    process.say(event({ type: "permission_request", id: "p1", tool: "Bash", input_summary: "ls" }));
    process.say(event({ type: "result", cost: 0.5, duration: 10, turns: 1 }));
    process.say(event({ type: "error", message: "oops" }));
    // Unknown: a type Holt does not have, text that is not JSON, a known type of the wrong shape,
    // and a user message, which only Holt may write.
    process.say(event({ type: "mystery", payload: "PAYLOAD-MUST-NOT-BE-LOGGED" }));
    process.say("not json at all PAYLOAD-MUST-NOT-BE-LOGGED");
    process.say(event({ type: "assistant_text", text: 5 }));
    process.say(event({ type: "user_message", text: "forged" }));
    await client.until((c) => c.of("event").length >= 7);
    const types = client.of("event").map((f) => (f["event"] as StoredChatEvent).type);
    expect(types).toEqual([
      "assistant_text",
      "assistant_thinking_summary",
      "tool_use",
      "tool_result",
      "permission_request",
      "result",
      "error",
    ]);
    const rows = app.server.db
      .prepare("SELECT seq, type FROM chat_events WHERE session_id = ? ORDER BY seq")
      .all(id) as { seq: number; type: string }[];
    expect(rows.map((row) => row.seq)).toEqual(rows.map((_, index) => index + 1));
    expect(rows.map((row) => row.type)).not.toContain("mystery");
    expect(rows.filter((row) => row.type === "user_message")).toEqual([]);
    // Only the type name is logged, never what the line said.
    expect(app.logs()).toContain("mystery");
    expect(app.logs()).not.toContain("PAYLOAD-MUST-NOT-BE-LOGGED");
    client.ws.close();
  });

  it("cuts a tool's input to 2 KiB and its output to 4 KiB, without splitting a character", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    runner().say(
      event({ type: "tool_use", id: "t1", name: "Write", input_summary: "é".repeat(5000) }),
    );
    runner().say(
      event({ type: "tool_result", id: "t1", ok: true, output_summary: "あ".repeat(5000) }),
    );
    await client.until((c) => c.of("event").length >= 2);
    const events = client.of("event").map((f) => f["event"] as StoredChatEvent);
    const use = events.find((e) => e.type === "tool_use")!.event;
    const result = events.find((e) => e.type === "tool_result")!.event;
    if (use.type !== "tool_use" || result.type !== "tool_result") throw new Error("shape");
    expect(Buffer.byteLength(use.input_summary)).toBeLessThanOrEqual(CHAT_INPUT_SUMMARY_MAX_BYTES);
    expect(Buffer.byteLength(result.output_summary)).toBeLessThanOrEqual(
      CHAT_OUTPUT_SUMMARY_MAX_BYTES,
    );
    expect(use.input_summary.endsWith("…[truncated]")).toBe(true);
    expect(use.input_summary).not.toContain("�");
    expect(result.output_summary).not.toContain("�");
    // What is stored is what was sent.
    const row = app.server.db
      .prepare("SELECT payload FROM chat_events WHERE session_id = ? AND type = 'tool_result'")
      .get(id) as { payload: string };
    expect(Buffer.byteLength(JSON.parse(row.payload).output_summary)).toBeLessThanOrEqual(4096);
    client.ws.close();
  });

  it("never lets a secret-shaped string reach SQLite, a WebSocket or the audit log", async () => {
    setExactSecrets(["exact-loaded-secret-value-1234"]);
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    const process = runner();
    const leak = (n: number) =>
      `${n}: ${ghp} ${pat} ${ntfy} ${hook} exact-loaded-secret-value-1234\n${pem}`;
    process.say(event({ type: "assistant_text", text: leak(1) }));
    process.say(event({ type: "assistant_thinking_summary", summary: leak(2) }));
    process.say(
      event({ type: "tool_use", id: "t1", name: "Bash", input_summary: leak(3), diff: leak(4) }),
    );
    process.say(event({ type: "tool_result", id: "t1", ok: true, output_summary: leak(5) }));
    process.say(
      event({ type: "permission_request", id: "p", tool: "Bash", input_summary: leak(6) }),
    );
    process.say(event({ type: "error", message: leak(7) }));
    // And what the owner types.
    client.send({ type: "user_message", text: leak(8) });
    await client.until((c) => c.of("event").length >= 7);
    const everything = [
      ...client.raw,
      ...(
        app.server.db.prepare("SELECT payload FROM chat_events").all() as { payload: string }[]
      ).map((row) => row.payload),
      ...app.audit().map((row) => `${row.detail ?? ""}${row.target}`),
      app.logs(),
    ].join("\n");
    for (const secret of [
      ...SECRETS,
      "exact-loaded-secret-value-1234",
      "BEGIN OPENSSH PRIVATE KEY",
    ]) {
      expect(everything.includes(secret), secret).toBe(false);
    }
    expect(everything).toContain("[redacted]");
    // The agent still got what was typed: only the copy that is kept is cleaned.
    expect(JSON.stringify(process.sent("user_message"))).toContain(ghp);
    client.ws.close();
  });
});

describe("reconnecting", () => {
  it("replays every stored event in order, and a second connection shows no event twice", async () => {
    const { app, cookie, id, runner } = await startChat();
    const first = await connect(app, cookie, id);
    await first.until((c) => c.of("replay").length === 1);
    for (let n = 1; n <= 3; n += 1) runner().say(event({ type: "assistant_text", text: `a${n}` }));
    await first.until((c) => c.of("event").length === 3);
    first.ws.close();
    await first.closed;
    // Events that arrive while nobody watches.
    for (let n = 4; n <= 5; n += 1) runner().say(event({ type: "assistant_text", text: `a${n}` }));
    const second = await connect(app, cookie, id);
    await second.until((c) => c.of("replay").length === 1);
    expect(second.frames[0]?.["type"]).toBe("replay");
    const replayed = stored(second);
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, index) => index + 1));
    expect(replayed.map((e) => (e.event.type === "assistant_text" ? e.event.text : ""))).toEqual([
      "",
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
    ]);
    runner().say(event({ type: "assistant_text", text: "a6" }));
    await second.until((c) => c.of("event").length === 1);
    const seqs = second.seqs();
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs.at(-1)).toBe(replayed.length + 1);
    second.ws.close();
  });

  it("keeps the newest 5000 events of a session and drops the oldest", async () => {
    const { app, id, runner } = await startChat();
    const process = runner();
    for (let n = 1; n <= 5002; n += 1)
      process.say(event({ type: "assistant_text", text: `m${n}` }));
    const rows = app.server.db
      .prepare(
        "SELECT MIN(seq) AS first, MAX(seq) AS last, COUNT(*) AS n FROM chat_events WHERE session_id = ?",
      )
      .get(id) as { first: number; last: number; n: number };
    // The runner's first line made seq 1, so 5003 were made, and the first 3 are gone.
    expect(rows).toEqual({ first: 4, last: 5003, n: 5000 });
  });

  it("tells a viewer of an ended session its history, then closes for good", async () => {
    const { app, cookie, id, runner } = await startChat();
    runner().say(event({ type: "assistant_text", text: "before the end" }));
    const stop = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${id}/stop`,
        headers: { "content-type": "application/json" },
        payload: "{}",
      },
      cookie,
    );
    expect(stop.statusCode).toBe(200);
    const client = await connect(app, cookie, id);
    const closed = await client.closed;
    expect(closed.code).toBe(4410);
    expect(JSON.stringify(stored(client))).toContain("before the end");
    expect(client.of("replay")[0]?.["status"]).toBe("ended");
    expect(client.of("error")).toEqual([]);
  });
});

describe("messages and the queue", () => {
  it("sends a message to the runner, and queues the next while the agent works", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    const process = runner();
    client.send({ type: "user_message", text: "first" });
    await client.until((c) => c.of("status").length >= 1);
    expect(process.sent("user_message")).toEqual([{ type: "user_message", text: "first" }]);
    client.send({ type: "user_message", text: "second" });
    client.send({ type: "user_message", text: "third" });
    await client.until((c) => c.of("status").some((s) => s["queued_count"] === 2));
    // Nothing more went out yet.
    expect(process.sent("user_message")).toHaveLength(1);
    // The turn ends: the runner says idle, then result.
    process.say(event({ type: "status", state: "idle" }));
    process.say(event({ type: "result", duration: 1, turns: 1 }));
    await client.until(() => process.sent("user_message").length === 2);
    expect(process.sent("user_message")[1]).toEqual({ type: "user_message", text: "second" });
    expect(client.of("status").some((s) => s["queued_count"] === 1)).toBe(true);
    process.say(event({ type: "status", state: "idle" }));
    process.say(event({ type: "result", duration: 1, turns: 2 }));
    await client.until(() => process.sent("user_message").length === 3);
    expect(process.sent("user_message").map((m) => m["text"])).toEqual([
      "first",
      "second",
      "third",
    ]);
    process.say(event({ type: "status", state: "idle" }));
    process.say(event({ type: "result", duration: 1, turns: 3 }));
    await client.until((c) => c.of("status").at(-1)?.["queued_count"] === 0);
    // The stored conversation is in the order it happened.
    const order = (
      app.server.db
        .prepare("SELECT type, payload FROM chat_events WHERE session_id = ? ORDER BY seq")
        .all(id) as { type: string; payload: string }[]
    )
      .filter((row) => row.type === "user_message" || row.type === "result")
      .map((row) => (row.type === "result" ? "result" : JSON.parse(row.payload).text));
    expect(order).toEqual(["first", "result", "second", "result", "third", "result"]);
    client.ws.close();
  });

  it("holds a message sent before the runner is ready, and refuses past the queue's limit", async () => {
    const app = await startFullApp({
      items: { [SLUG]: { key: KEY, slug: SLUG, status: "ready" } },
      providers: {
        [CHAT_PROVIDER]: {
          argv: ["claude"],
          prompt: "",
          supports_read_only: true,
          read_only_args: [],
        },
      },
    });
    app.chat.autoIdle = false;
    const { cookie } = await app.pair();
    const started = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key: KEY, provider: CHAT_PROVIDER, kind: "chat" }),
      },
      cookie,
    );
    const id = started.json<{ session: { id: string } }>().session.id;
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    expect(client.of("replay")[0]?.["status"]).toBe("starting");
    for (let n = 0; n < CHAT_MAX_QUEUED_MESSAGES + 1; n += 1)
      client.send({ type: "user_message", text: `m${n}` });
    await client.until((c) => c.of("error").length === 1);
    expect(client.of("error")[0]).toEqual({ type: "error", reason: "queue_full" });
    expect(app.chat.last.sent("user_message")).toEqual([]);
    app.chat.last.say({ type: "status", state: "idle" });
    await client.until(() => app.chat.last.sent("user_message").length === 1);
    expect(app.chat.last.sent("user_message")[0]).toEqual({ type: "user_message", text: "m0" });
    client.ws.close();
  });

  it("refuses a message that is too long or a frame that is not one, and forwards cancel", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    client.send({ type: "user_message", text: "x".repeat(16 * 1024 + 1) });
    await client.until((c) => c.of("error").length === 1);
    expect(client.of("error")[0]?.["reason"]).toBe("message_too_big");
    client.send({ type: "nonsense" });
    client.send({ type: "user_message", text: "" });
    await client.until((c) => c.of("error").length === 3);
    client.send({ type: "cancel" });
    await client.until(() => runner().sent("cancel").length === 1);
    expect(runner().sent("user_message")).toEqual([]);
    client.ws.close();
  });

  it("closes a connection whose frame is bigger than the chat accepts", async () => {
    const { app, cookie, id } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    client.ws.send("x".repeat(40 * 1024));
    expect((await client.closed).code).toBe(1009);
  });

  it("ends when the runner exits, and says so to the viewers", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    runner().exit(3);
    await client.until((c) => c.of("status").some((s) => s["state"] === "error"));
    const types = client.of("event").map((f) => (f["event"] as StoredChatEvent).event);
    expect(types).toContainEqual({
      type: "error",
      message: "the chat runner exited with status 3",
    });
    client.send({ type: "user_message", text: "anyone there?" });
    await client.until((c) => c.of("error").length === 1);
    expect(client.of("error")[0]?.["reason"]).toBe("session_ended");
    client.ws.close();
  });
});

describe("who may connect", () => {
  it("refuses no cookie, a foreign Origin, a stranger and a token in the address", async () => {
    const { app, cookie, id } = await startChat();
    const token = cookie.slice(cookie.indexOf("=") + 1);
    const path = `/ws/chat/${id}`;
    const refused = async (headers: Record<string, string>, address = path): Promise<number> => {
      const ws = new WebSocket(urlOf(app, address), { headers });
      return new Promise((resolve) => {
        ws.on("unexpected-response", (request, response) => {
          resolve(response.statusCode ?? 0);
          response.destroy();
          request.destroy();
        });
        ws.on("open", () => {
          ws.terminate();
          resolve(101);
        });
        ws.on("error", () => undefined);
      });
    };
    const base = { origin: ORIGIN, "x-forwarded-for": PHONE };
    expect(await refused({ ...base })).toBe(401);
    expect(await refused({ ...base }, `${path}?token=${token}`)).toBe(401);
    expect(await refused({ ...base, cookie, origin: "https://evil.example" })).toBe(403);
    expect(await refused({ cookie, "x-forwarded-for": PHONE })).toBe(403);
    expect(await refused({ ...base, cookie, "x-forwarded-for": "100.64.0.3" })).toBe(403);
    expect(await refused({ ...base, cookie })).toBe(101);
    expect(app.chat.processes).toHaveLength(1);
    void status;
  });

  it("closes the connection when its sign-in is revoked, and not another's", async () => {
    const { app, cookie, id } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    revokeAllSessions(app.server.db, Date.now());
    const closed = await client.closed;
    expect(closed.code).toBe(4401);
  });

  it("answers a session that is not a chat, or does not exist, with 4404", async () => {
    const { app, cookie } = await startChat();
    for (const id of ["holt-00000000", "holt-bad"]) {
      const client = await connect(app, cookie, id);
      expect((await client.closed).code).toBe(4404);
    }
  });

  it("limits the viewers of one chat", async () => {
    const { app, cookie, id } = await startChat();
    const clients: Client[] = [];
    for (let n = 0; n < 5; n += 1) {
      const client = await connect(app, cookie, id);
      await client.until((c) => c.of("replay").length === 1);
      clients.push(client);
    }
    const sixth = await connect(app, cookie, id);
    expect((await sixth.closed).code).toBe(4429);
    for (const client of clients) client.ws.close();
  });
});

describe("the audit log", () => {
  it("records chat.start, chat.message by length, chat.tool_use by hash and chat.end", async () => {
    const { app, cookie, id, runner } = await startChat();
    const client = await connect(app, cookie, id);
    await client.until((c) => c.of("replay").length === 1);
    const secretInput = `{"command":"cat ${ghp} && echo hello"}`;
    runner().say(event({ type: "tool_use", id: "t1", name: "Bash", input_summary: secretInput }));
    client.send({ type: "user_message", text: "héllo ✓ SECRET-MESSAGE-TEXT" });
    await client.until((c) => c.of("event").length >= 2);
    await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${id}/stop`,
        headers: { "content-type": "application/json" },
        payload: "{}",
      },
      cookie,
    );
    const rows = (action: string) =>
      app
        .audit()
        .filter((row) => row.action === action)
        .map((row) => ({
          ...row,
          detail: JSON.parse(row.detail ?? "{}") as Record<string, unknown>,
        }));
    expect(rows("chat.start")).toHaveLength(1);
    expect(rows("chat.start")[0]?.detail).toMatchObject({
      session_id: id,
      mode: "draft",
      provider: CHAT_PROVIDER,
    });
    const message = rows("chat.message");
    expect(message).toHaveLength(1);
    expect(message[0]?.detail).toEqual({
      session_id: id,
      length: Buffer.byteLength("héllo ✓ SECRET-MESSAGE-TEXT"),
    });
    expect(message[0]?.actor).toBe("owner:phone");
    const tool = rows("chat.tool_use");
    expect(tool).toHaveLength(1);
    const cleaned = secretInput.replace(ghp, "[redacted]");
    expect(tool[0]?.detail).toEqual({
      session_id: id,
      tool: "Bash",
      input_sha256: createHash("sha256").update(cleaned).digest("hex"),
    });
    const end = rows("chat.end");
    expect(end).toHaveLength(1);
    expect(end[0]?.detail).toEqual({ session_id: id, status: "stopped", turns: 0 });
    const text = JSON.stringify(app.audit());
    expect(text).not.toContain("SECRET-MESSAGE-TEXT");
    expect(text).not.toContain("echo hello");
    expect(text).not.toContain(ghp);
    client.ws.close();
  });
});

describe("a standalone chat", () => {
  const message = '  <img src=x onerror="window.hostile=true">  \nHello, agent.';
  const opening = {
    source: "general" as const,
    provider: "claude",
    model: "sonnet",
    effort: "high" as const,
    request_id: "66b915d8-a6d9-482b-8802-d63121ad1337",
    message,
  };

  const providers = {
    claude: {
      argv: ["claude"],
      prompt: "/contribute {key}",
      supports_read_only: true,
      read_only_args: [],
    },
    codex: { argv: ["codex"], prompt: "", supports_read_only: false, read_only_args: [] },
  };

  it("starts without Scout, keeps the first message exactly once and counts toward capacity", async () => {
    const app = await startFullApp({ providers, sessions: { max_sessions: 2 } });
    const { cookie } = await app.pair();
    const post = (body: object) =>
      app.inject({ method: "POST", url: "/api/sessions", payload: body }, cookie);
    expect((await post({ ...opening, key: KEY })).statusCode).toBe(400);
    expect((await post({ ...opening, model: "not-offered" })).statusCode).toBe(400);
    expect((await post({ ...opening, message: "🪴".repeat(5000) })).statusCode).toBe(413);
    const [made, retry] = await Promise.all([post(opening), post(opening)]);
    expect(made.statusCode, made.body).toBe(201);
    expect(retry.statusCode, retry.body).toBe(201);
    expect(made.json()).toEqual(retry.json());
    const { session } = made.json<{ session: { id: string } }>();
    const runner = app.chat.last;
    expect(session).toMatchObject({
      title: '<img src=x onerror="window.hostile=true">',
      key: null,
      slug: null,
      repo: null,
      mode: "draft",
      provider: "claude",
      model: "sonnet",
      effort: "high",
      task_kind: null,
      experiment: null,
      status: "running",
    });
    expect(runner.dir).toBe(`/srv/agent/chat-workspaces/${session.id}`);
    expect(Object.keys(runner.config.env).sort()).toEqual([
      "HOLT_SESSION_ID",
      "HOLT_SESSION_TOKEN",
    ]);
    expect(JSON.stringify(runner.config)).not.toContain(message);
    expect(app.chat.processes).toHaveLength(1);
    expect(runner.sent("user_message")).toEqual([{ type: "user_message", text: message }]);
    expect(await app.inject({ url: "/api/sessions" }, cookie).then((r) => r.json())).toMatchObject({
      sessions: [session],
    });
    expect(
      app.server.db
        .prepare("SELECT pending_message, initial_prompt_sent FROM agent_sessions")
        .get(),
    ).toEqual({ pending_message: null, initial_prompt_sent: 1 });
    expect(app.clones.runner.clone).not.toHaveBeenCalled();
    app.server.db
      .prepare(
        "INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id, input_tokens) " +
          "VALUES (?, 'claude', 'sonnet', ?, 'native', 'usage', 37)",
      )
      .run(Date.now(), session.id);
    expect((await app.inject({ url: "/api/usage" }, cookie)).json()).toMatchObject({
      by_session: [{ session_id: session.id, repo: null, key: null, input_tokens: 37 }],
      by_project: [{ project: "General chats", input_tokens: 37 }],
    });
    const socket = await connect(app, cookie, session.id);
    await socket.until((client) => client.of("replay").length === 1);
    expect(stored(socket).filter((event) => event.type === "user_message")).toEqual([
      expect.objectContaining({ event: { type: "user_message", text: message } }),
    ]);
    socket.ws.close();

    const codex = {
      ...opening,
      provider: "codex",
      model: "default",
      effort: null,
      request_id: "4f5bea76-2c92-4e39-b346-8786dc75ab21",
    };
    const second = await post(codex);
    expect(second.statusCode, second.body).toBe(201);
    expect(app.chat.last.config.command).toBe("codex");
    expect(app.chat.last.sent("user_message")).toEqual([{ type: "user_message", text: message }]);
    expect(app.chat.last.dir).not.toBe(runner.dir);
    expect(
      (await post({ ...codex, request_id: "28b0689b-7971-4f7e-82bb-2922c8ec2cde" })).statusCode,
    ).toBe(429);
    expect(app.logs()).not.toContain("window.hostile");
    expect(JSON.stringify(app.audit())).not.toContain("window.hostile");
  });

  it("recovers an unclaimed first message once and leaves a claimed turn alone after restart", async () => {
    await withSessions(async (s) => {
      const configured = loadProviders(providers);
      const models = new ChatModelRegistry(s.h.db, configured);
      function boot(autoIdle: boolean) {
        const launcher = new FakeChatLauncher();
        launcher.autoIdle = autoIdle;
        const chat = new ChatService({
          db: s.h.db,
          launcher,
          audit: () => ({ ok: true, id: 1 }),
          sessions: s.manager,
          models,
        });
        const manager = s.restart({ chat, chatModels: models, providers: configured });
        return { manager, chat, launcher };
      }

      const owner = { actor: "owner:phone" };
      const first = boot(false);
      const started = await first.manager.startGeneral(opening, owner);
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const id = started.session.id;
      expect(first.launcher.last.sent("user_message")).toEqual([]);
      first.chat.closeAll();

      const recovered = boot(true);
      await recovered.manager.recover();
      expect(recovered.launcher.last.id).toBe(id);
      expect(recovered.launcher.last.sent("user_message")).toEqual([
        { type: "user_message", text: message },
      ]);
      expect(
        recovered.chat.events(id).filter((event) => event.type === "user_message"),
      ).toHaveLength(1);
      recovered.chat.closeAll();

      const after = boot(true);
      await after.manager.recover();
      expect(await after.manager.startGeneral(opening, owner)).toMatchObject({
        ok: true,
        session: { id, status: "ended" },
      });
      expect(after.launcher.processes).toHaveLength(0);
    });
  });

  it("retries a failed runner start, renames by title, and archives files only on confirmation", async () => {
    const app = await startFullApp({ providers });
    const { cookie } = await app.pair();
    const post = (url: string, payload: object) =>
      app.inject({ method: "POST", url, payload }, cookie);
    app.chat.failStart = "CLI could not connect";
    const failed = await post("/api/sessions", opening);
    expect(failed.statusCode).toBe(502);
    expect(failed.body).toContain("CLI could not connect");
    expect(app.chat.last.sent("user_message")).toEqual([]);
    const id = app.chat.last.id;
    app.chat.failStart = undefined;
    expect((await post("/api/sessions", opening)).statusCode).toBe(201);
    expect(app.chat.last.id).toBe(id);
    expect(app.chat.last.sent("user_message")).toEqual([{ type: "user_message", text: message }]);

    const title = "<b>Renamed</b>";
    const rename = await app.inject(
      { method: "PATCH", url: `/api/sessions/${id}`, payload: { title } },
      cookie,
    );
    expect(rename.statusCode).toBe(200);
    expect(rename.json()).toMatchObject({ session: { id, title } });
    expect(
      (await app.inject({ url: `/api/publish/preview?session=${id}` }, cookie)).statusCode,
    ).toBe(409);
    expect(app.publishRuns.inspected).toEqual([]);
    expect((await post("/api/run-again", { session_id: id })).statusCode).toBe(400);
    const cleanup = `/api/sessions/${id}/cleanup`;
    expect((await post(cleanup, {})).statusCode).toBe(409);
    expect(app.clones.runner.deleteScratch).not.toHaveBeenCalled();
    app.clones.runner.deleteScratch.mockResolvedValueOnce("has_files");
    const hasFiles = await post(cleanup, { stopFirst: true });
    expect(hasFiles.statusCode).toBe(409);
    expect(app.chat.last.stopped).toBe(true);
    expect(app.clones.runner.deleteScratch).toHaveBeenLastCalledWith(id, false);
    const archived = await post(cleanup, { deleteFiles: true });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(app.clones.runner.deleteScratch).toHaveBeenLastCalledWith(id, true);
    const { history } = archived.json<{ history: { id: number } }>();
    expect(history).toMatchObject({ title, key: null, repo: null, transcript_available: true });
    expect(
      (await app.inject({ url: `/api/history/${history.id}/transcript` }, cookie)).body,
    ).toContain("Hello, agent.");
    expect((await post("/api/evaluations/rebuild", {})).statusCode).toBe(200);
    expect(app.server.db.prepare("SELECT * FROM session_outcomes").all()).toEqual([]);
    expect(JSON.stringify(app.audit())).not.toContain("Renamed");
  });
});
