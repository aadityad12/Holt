import { once } from "node:events";
import { UNANSWERED_MESSAGE } from "../src/approvals/service.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { chatServerMessageSchema, type ApprovalDto } from "@holt/shared";
import { afterEach, describe, expect, it } from "vitest";
import { setExactSecrets } from "../src/redact.js";
import { overSocket, startFullApp, type FullApp } from "./boundaries/full-app.js";
import { PROVIDER } from "./boundaries/providers.js";
import type { FakeChatProcess } from "./chat-helpers.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const KEY = "o/r#1";
const SLUG = "o__r__1";
const OTHER_KEY = "o/s#2";
const OTHER_SLUG = "o__s__2";
const CHAT_PROVIDER = "claude-chat";

afterEach(() => {
  setExactSecrets([]);
});

/** A value that looks like a credential, made here so no file holds one. */
const ghp = ["ghp", "a".repeat(36)].join("_");

interface Client {
  ws: WebSocket;
  frames: Record<string, unknown>[];
  of: (type: string) => Record<string, unknown>[];
  until: (predicate: (client: Client) => boolean, timeoutMs?: number) => Promise<void>;
}

async function connect(app: FullApp, cookie: string, id: string): Promise<Client> {
  const ws = new WebSocket(`ws+unix://${app.webSocket}:/ws/chat/${id}`, {
    headers: { cookie, origin: ORIGIN, "x-forwarded-for": PHONE },
  });
  const client: Client = {
    ws,
    frames: [],
    of: (type) => client.frames.filter((frame) => frame["type"] === type),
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
  };
  ws.on("message", (data: Buffer) => {
    const json = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
    expect(chatServerMessageSchema.safeParse(json).success, data.toString("utf8")).toBe(true);
    client.frames.push(json);
  });
  await once(ws, "open");
  return client;
}

interface Chat {
  app: FullApp;
  cookie: string;
  id: string;
  otherId: string;
  runner: (index?: number) => FakeChatProcess;
}

async function startChats(
  options: { mode?: string; approvalTimeoutMs?: number } = {},
): Promise<Chat> {
  const mode = options.mode ?? "pair";
  const app = await startFullApp({
    items: {
      [SLUG]: { key: KEY, slug: SLUG, status: "ready" },
      [OTHER_SLUG]: { key: OTHER_KEY, slug: OTHER_SLUG, status: "ready" },
    },
    modes: { [SLUG]: mode, [OTHER_SLUG]: mode },
    ...(options.approvalTimeoutMs === undefined
      ? {}
      : { approvalTimeoutMs: options.approvalTimeoutMs }),
    providers: {
      [CHAT_PROVIDER]: {
        argv: ["claude", "--model", "opus"],
        prompt: "",
        supports_read_only: true,
        read_only_args: [],
      },
    },
  });
  const { cookie } = await app.pair();
  const ids: string[] = [];
  for (const key of [KEY, OTHER_KEY]) {
    const response = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key, provider: CHAT_PROVIDER, kind: "chat" }),
      },
      cookie,
    );
    expect(response.statusCode, response.body).toBe(201);
    ids.push(response.json<{ session: { id: string } }>().session.id);
  }
  return {
    app,
    cookie,
    id: ids[0]!,
    otherId: ids[1]!,
    runner: (index = 0) => {
      const process = app.chat.processes[index];
      if (process === undefined) throw new Error("no runner");
      return process;
    },
  };
}

/** The runner of the session with this id. */
const runnerOf = (chat: Chat, id: string): FakeChatProcess => {
  const found = chat.app.chat.processes.find((process) => process.id === id);
  if (found === undefined) throw new Error(`no runner for ${id}`);
  return found;
};

const ask = (
  process: FakeChatProcess,
  id: string,
  tool = "Bash",
  extra: Record<string, unknown> = {},
  summary = '{"command":"ls"}',
): void => {
  process.say({ type: "permission_request", id, tool, input_summary: summary, ...extra });
};

function decide(
  chat: Chat,
  approvalId: string,
  body: Record<string, unknown>,
  headers: Record<string, string | undefined> = {},
  cookie: string | null = chat.cookie,
) {
  return chat.app.inject(
    {
      method: "POST",
      url: `/api/approvals/${approvalId}`,
      headers: { "content-type": "application/json", ...headers },
      payload: JSON.stringify(body),
    },
    cookie ?? undefined,
  );
}

const rows = (app: FullApp, sessionId?: string) =>
  app.server.db
    .prepare(
      `SELECT * FROM approvals ${sessionId === undefined ? "" : "WHERE session_id = ?"} ORDER BY created_at`,
    )
    .all(...(sessionId === undefined ? [] : [sessionId])) as Record<string, unknown>[];

const auditRows = (app: FullApp, action: string) =>
  app
    .audit()
    .filter((row) => row.action === action)
    .map((row) => ({ ...row, detail: JSON.parse(row.detail ?? "{}") as Record<string, unknown> }));

/** The owner denies every request of a session. */
async function denyAll(app: FullApp, cookie: string, sessionId: string): Promise<void> {
  for (const row of rows(app, sessionId)) {
    await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${String(row["id"])}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "deny" }),
      },
      cookie,
    );
  }
}

const ntfyCalls = (app: FullApp) =>
  app.github.mock.calls.filter(([url]) => String(url).includes("ntfy.example"));

async function eventually(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Starts a session's runner by opening its chat, and waits for the first frame. */
async function open(chat: Chat, id = chat.id): Promise<Client> {
  const client = await connect(chat.app, chat.cookie, id);
  await client.until((c) => c.of("replay").length === 1);
  return client;
}

describe("a request for permission", () => {
  it("is stored, shown to every viewer, and the phone is told the tool and the project only", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const secretCommand = `curl -H "Authorization: Bearer ${ghp}" https://example.com/SECRET-ARGUMENT`;
    ask(
      chat.runner(),
      "req-1",
      "Bash",
      { command: secretCommand },
      JSON.stringify({ command: secretCommand }),
    );
    await client.until((c) => c.of("approval").length === 1);

    const [row] = rows(chat.app, chat.id);
    expect(row).toMatchObject({
      session_id: chat.id,
      request_id: "req-1",
      source: "chat",
      tool: "Bash",
      status: "pending",
      guard_warning: 0,
      decided_at: null,
      decided_by_device: null,
    });
    expect(String(row?.["id"])).toMatch(/^apr_[0-9a-f]{24}$/);
    // The credential never reached the database or the socket.
    expect(JSON.stringify(rows(chat.app))).not.toContain(ghp);
    expect(JSON.stringify(client.frames)).not.toContain(ghp);
    expect(row?.["input_hash"]).toBe(
      createHash("sha256").update(String(row?.["summary"])).digest("hex"),
    );
    const card = client.of("approval")[0]?.["approval"] as ApprovalDto;
    expect(card).toMatchObject({
      id: row?.["id"],
      status: "pending",
      tool: "Bash",
      guard_warning: false,
    });
    expect(card.command).toContain("SECRET-ARGUMENT");
    // The event that the chat shows carries Holt's own name for the request.
    const shown = client
      .of("event")
      .find((f) => (f["event"] as { type: string }).type === "permission_request");
    expect((shown?.["event"] as { event: { approval_id?: string } }).event.approval_id).toBe(
      row?.["id"],
    );

    await eventually(() => ntfyCalls(chat.app).length === 1);
    const [, init] = ntfyCalls(chat.app)[0]!;
    const headers = init?.headers as Record<string, string>;
    expect(headers["Title"]).toBe("Approval needed");
    // Even with a viewer attached: a locked phone still needs the push.
    expect(headers["Click"]).toBe(`${ORIGIN}/work/${chat.id}/chat#approval-${String(row?.["id"])}`);
    expect(init?.body).toBe(`Bash in ${KEY}`);
    for (const secret of ["SECRET-ARGUMENT", "curl", ghp]) {
      expect(JSON.stringify(ntfyCalls(chat.app))).not.toContain(secret);
    }
    const requested = auditRows(chat.app, "approval.requested");
    expect(requested).toHaveLength(1);
    expect(JSON.stringify(requested)).not.toContain("SECRET-ARGUMENT");
    client.ws.close();
  });

  it("is kept once: the same request id again changes nothing", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rows(chat.app)).toHaveLength(1);
    expect(client.of("approval")).toHaveLength(1);
    expect(ntfyCalls(chat.app)).toHaveLength(1);
    client.ws.close();
  });

  it("is a request of a draft chat too, with no viewer at all", async () => {
    const chat = await startChats({ mode: "draft" });
    ask(
      chat.runner(),
      "req-1",
      "Write",
      {
        file_path: "a.txt",
        diff: "--- /dev/null\n+++ a.txt\n+hi",
      },
      '{"file_path":"a.txt","content":"hi"}',
    );
    await eventually(() => rows(chat.app, chat.id).length === 1);
    await eventually(() => ntfyCalls(chat.app).length === 1);
    expect(rows(chat.app)[0]).toMatchObject({ source: "chat", status: "pending" });
  });

  it("marks an input that mentions what the guard blocks", async () => {
    const chat = await startChats();
    const client = await open(chat);
    for (const [index, command] of [
      "gh pr create --title x",
      "git push origin main",
      "gh issue comment 3 --body hi",
      "gh api -X POST repos/o/r/issues",
      "ls -la",
    ].entries()) {
      ask(chat.runner(), `req-${index}`, "Bash", { command }, JSON.stringify({ command }));
    }
    await client.until((c) => c.of("approval").length === 5);
    expect(
      client.of("approval").map((frame) => (frame["approval"] as ApprovalDto).guard_warning),
    ).toEqual([true, true, true, true, false]);
    client.ws.close();
  });

  it("is denied unasked when too many wait at once", async () => {
    const chat = await startChats();
    const client = await open(chat);
    for (let index = 0; index < 22; index += 1) ask(chat.runner(), `req-${index}`);
    await eventually(() => chat.runner().sent("permission_response").length === 2);
    expect(rows(chat.app)).toHaveLength(20);
    expect(chat.runner().sent("permission_response")[0]).toMatchObject({
      allow: false,
      message: "Too many requests are waiting for approval",
    });
    client.ws.close();
  });
});

describe("POST /api/approvals/:id", () => {
  async function pending(chat: Chat, client: Client, requestId = "req-1"): Promise<string> {
    const before = client.of("approval").length;
    ask(chat.runner(), requestId);
    await client.until((c) => c.of("approval").length === before + 1);
    return (client.of("approval").at(-1)?.["approval"] as ApprovalDto).id;
  }

  it("approve reaches the runner once, tells every viewer, and writes an audit row without the input", async () => {
    const chat = await startChats();
    const first = await open(chat);
    const second = await open(chat);
    const id = await pending(chat, first);
    await second.until((c) => c.of("approval").length >= 1);
    const answer = await decide(chat, id, { decision: "approve", sessionId: chat.id });
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.json<{ approval: ApprovalDto }>().approval).toMatchObject({
      id,
      status: "approved",
    });
    expect(chat.runner().sent("permission_response")).toEqual([
      { type: "permission_response", id: "req-1", allow: true },
    ]);
    for (const client of [first, second]) {
      await client.until((c) =>
        c.of("approval").some((f) => (f["approval"] as ApprovalDto).status === "approved"),
      );
    }
    expect(rows(chat.app)[0]).toMatchObject({
      status: "approved",
      decided_by_device: "phone",
    });
    expect(typeof rows(chat.app)[0]?.["decided_at"]).toBe("string");
    const [audit] = auditRows(chat.app, "approval.decided");
    expect(audit).toMatchObject({
      actor: "owner:phone",
      target: chat.id,
      result: "ok",
      detail: {
        approval_id: id,
        session_id: chat.id,
        tool: "Bash",
        decision: "approve",
        device: "phone",
        source: "chat",
        input_sha256: rows(chat.app)[0]?.["input_hash"],
      },
    });
    expect(typeof audit?.detail["time_to_decide_ms"]).toBe("number");
    expect(JSON.stringify(audit)).not.toContain('"ls');
    // The agent goes on: that is recorded with how long it took.
    chat.runner().say({ type: "tool_result", id: "t1", ok: true, output_summary: "x" });
    await eventually(() => auditRows(chat.app, "approval.resumed").length === 1);
    const [resumed] = auditRows(chat.app, "approval.resumed");
    expect(resumed?.detail).toMatchObject({
      approval_id: id,
      decision: "approve",
      delivered: true,
    });
    expect(resumed?.detail["dispatch_ms"]).toBeLessThan(2000);
    expect(resumed?.detail["resume_ms"]).toBeLessThan(2000);
    first.ws.close();
    second.ws.close();
  });

  it("deny, with and without a note, reaches the runner as a denial", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const one = await pending(chat, client, "req-1");
    const two = await pending(chat, client, "req-2");
    expect((await decide(chat, one, { decision: "deny" })).statusCode).toBe(200);
    expect(
      (await decide(chat, two, { decision: "deny", message: `use a different name ${ghp}` }))
        .statusCode,
    ).toBe(200);
    const sent = chat.runner().sent("permission_response");
    expect(sent[0]).toEqual({ type: "permission_response", id: "req-1", allow: false });
    expect(sent[1]).toMatchObject({ id: "req-2", allow: false });
    expect(String(sent[1]?.["message"])).toContain("use a different name");
    expect(String(sent[1]?.["message"])).not.toContain(ghp);
    expect(rows(chat.app).map((row) => row["status"])).toEqual(["denied", "denied"]);
    expect(JSON.stringify(auditRows(chat.app, "approval.decided"))).not.toContain("different name");
    client.ws.close();
  });

  it("a second decision is 409 and sends nothing; a late answer to a decided request cannot flip it", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const id = await pending(chat, client);
    expect((await decide(chat, id, { decision: "deny" })).statusCode).toBe(200);
    for (const decision of ["approve", "deny"]) {
      const again = await decide(chat, id, { decision });
      expect(again.statusCode).toBe(409);
      expect(again.json<{ approval: ApprovalDto }>().approval.status).toBe("denied");
    }
    expect(chat.runner().sent("permission_response")).toHaveLength(1);
    expect(rows(chat.app)[0]?.["status"]).toBe("denied");
    expect(auditRows(chat.app, "approval.refused").map((row) => row.detail["reason"])).toEqual([
      "already_decided",
      "already_decided",
    ]);
    client.ws.close();
  });

  it("an id of another session is rejected, and an unknown id is 404", async () => {
    const chat = await startChats();
    const mine = await open(chat);
    const other = await open(chat, chat.otherId);
    const id = await pending(chat, mine);
    // Named with the other session: as if it did not exist.
    const wrong = await decide(chat, id, { decision: "approve", sessionId: chat.otherId });
    expect(wrong.statusCode).toBe(404);
    expect(runnerOf(chat, chat.id).sent("permission_response")).toEqual([]);
    expect(runnerOf(chat, chat.otherId).sent("permission_response")).toEqual([]);
    expect(rows(chat.app, chat.id)[0]?.["status"]).toBe("pending");
    for (const bad of ["apr_" + "0".repeat(24), "apr_nothex", "holt-0a1b2c3d"]) {
      expect((await decide(chat, bad, { decision: "approve" })).statusCode, bad).toBe(404);
    }
    // The same request id in another session is another approval.
    ask(runnerOf(chat, chat.otherId), "req-1");
    await other.until((c) => c.of("approval").length === 1);
    expect(rows(chat.app)).toHaveLength(2);
    const otherApproval = rows(chat.app, chat.otherId)[0]!;
    const right = await decide(chat, String(otherApproval["id"]), {
      decision: "approve",
      sessionId: chat.otherId,
    });
    expect(right.statusCode).toBe(200);
    expect(runnerOf(chat, chat.otherId).sent("permission_response")).toHaveLength(1);
    expect(runnerOf(chat, chat.id).sent("permission_response")).toEqual([]);
    mine.ws.close();
    other.ws.close();
  });

  it("refuses a bad body without deciding anything", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const id = await pending(chat, client);
    for (const body of [
      {},
      { decision: "always" },
      { decision: "approve", extra: 1 },
      { decision: "approve", message: "x".repeat(501) },
      { decision: "approve", remember: true },
    ]) {
      expect((await decide(chat, id, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(rows(chat.app)[0]?.["status"]).toBe("pending");
    expect(chat.runner().sent("permission_response")).toEqual([]);
    client.ws.close();
  });

  it("without the cookie is 401, with a wrong or missing Origin 403, and decides nothing", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const id = await pending(chat, client);
    expect((await decide(chat, id, { decision: "approve" }, {}, null)).statusCode).toBe(401);
    for (const origin of ["https://evil.example", "null", ""]) {
      expect((await decide(chat, id, { decision: "approve" }, { origin })).statusCode, origin).toBe(
        403,
      );
    }
    expect(
      (await decide(chat, id, { decision: "approve" }, { origin: undefined })).statusCode,
    ).toBe(403);
    expect(rows(chat.app)[0]?.["status"]).toBe("pending");
    expect(chat.runner().sent("permission_response")).toEqual([]);
    client.ws.close();
  });

  it("is not answerable from the agent socket", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const id = await pending(chat, client);
    const answer = await overSocket(
      chat.app.agentSocket,
      "POST",
      `/api/approvals/${id}`,
      { "content-type": "application/json", cookie: chat.cookie, origin: ORIGIN },
      JSON.stringify({ decision: "approve" }),
    );
    expect(answer.status).toBe(404);
    expect(rows(chat.app)[0]?.["status"]).toBe("pending");
    client.ws.close();
  });
});

describe("time", () => {
  it("a request nobody answers is denied, recorded expired and shown as expired", async () => {
    const chat = await startChats({ approvalTimeoutMs: 150 });
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const id = String(rows(chat.app)[0]?.["id"]);
    await client.until((c) =>
      c.of("approval").some((frame) => (frame["approval"] as ApprovalDto).status === "expired"),
    );
    expect(chat.runner().sent("permission_response")).toEqual([
      { type: "permission_response", id: "req-1", allow: false, message: UNANSWERED_MESSAGE },
    ]);
    expect(rows(chat.app)[0]?.["status"]).toBe("expired");
    const late = await decide(chat, id, { decision: "approve" });
    expect(late.statusCode).toBe(410);
    expect(late.json<{ approval: ApprovalDto }>().approval.status).toBe("expired");
    expect(chat.runner().sent("permission_response")).toHaveLength(1);
    const [expired] = auditRows(chat.app, "approval.expired");
    expect(expired?.detail).toMatchObject({
      approval_id: id,
      tool: "Bash",
      reason: "Approval timed out",
    });
    client.ws.close();
  });

  it("an overdue request is expired when it is answered, before any timer ticks", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const id = String(rows(chat.app)[0]?.["id"]);
    chat.app.server.db
      .prepare("UPDATE approvals SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), id);
    const late = await decide(chat, id, { decision: "approve" });
    expect(late.statusCode).toBe(410);
    expect(rows(chat.app)[0]?.["status"]).toBe("expired");
    expect(chat.runner().sent("permission_response")).toEqual([
      { type: "permission_response", id: "req-1", allow: false, message: UNANSWERED_MESSAGE },
    ]);
    client.ws.close();
  });

  it("a replay of the history never shows an overdue request as pending", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    chat.app.server.db
      .prepare("UPDATE approvals SET expires_at = ?")
      .run(new Date(Date.now() - 1000).toISOString());
    client.ws.close();
    const again = await open(chat);
    const [replay] = again.of("replay");
    expect((replay?.["approvals"] as ApprovalDto[]).map((a) => a.status)).toEqual(["expired"]);
    again.ws.close();
  });
});

describe("failing closed", () => {
  it("a dropped socket leaves the request pending and the runner waiting, and a new socket shows the card", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const id = String(rows(chat.app)[0]?.["id"]);
    client.ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rows(chat.app)[0]?.["status"]).toBe("pending");
    expect(chat.runner().sent("permission_response")).toEqual([]);
    const again = await open(chat);
    const [replay] = again.of("replay");
    expect(replay?.["approvals"]).toEqual([expect.objectContaining({ id, status: "pending" })]);
    // Still one runner, still waiting.
    expect(chat.app.chat.processes).toHaveLength(1);
    // Answered while nobody watched: the next socket sees the answer, never a stale button.
    again.ws.terminate();
    expect((await decide(chat, id, { decision: "deny" })).statusCode).toBe(200);
    const last = await open(chat);
    expect((last.of("replay")[0]?.["approvals"] as ApprovalDto[]).map((a) => a.status)).toEqual([
      "denied",
    ]);
    last.ws.close();
  });

  it("a runner that ended cannot be answered: the request expires and nothing is sent", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const id = String(rows(chat.app)[0]?.["id"]);
    chat.runner().exit(1);
    await client.until((c) =>
      c.of("approval").some((frame) => (frame["approval"] as ApprovalDto).status === "expired"),
    );
    expect(rows(chat.app)[0]?.["status"]).toBe("expired");
    expect((await decide(chat, id, { decision: "approve" })).statusCode).toBe(410);
    expect(chat.runner().sent("permission_response")).toEqual([]);
    client.ws.close();
  });

  it("a request left over from before a restart is closed and never approved", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    client.ws.close();
    const { ApprovalService } = await import("../src/approvals/service.js");
    const service = new ApprovalService({
      db: chat.app.server.db,
      audit: () => ({ ok: true, id: 1 }),
      notify: () => undefined,
      keyOf: () => undefined,
      respond: () => {
        throw new Error("nothing may be answered");
      },
      canRespond: () => false,
      stopAsking: () => undefined,
      changed: () => undefined,
      timeoutMs: 1000,
    });
    service.expireOrphans("Holt restarted");
    expect(rows(chat.app)[0]).toMatchObject({
      status: "expired",
      decision_message: "Holt restarted",
    });
    service.close();
  });
});

describe("the list of a session", () => {
  it("GET /api/sessions/:id/approvals lists them, for a session that exists", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const listed = await chat.app.inject(
      { url: `/api/sessions/${chat.id}/approvals` },
      chat.cookie,
    );
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ approvals: ApprovalDto[] }>().approvals).toEqual([
      expect.objectContaining({ session_id: chat.id, status: "pending" }),
    ]);
    // Nothing of the agent's own ids, devices or hashes.
    expect(Object.keys(listed.json<{ approvals: object[] }>().approvals[0]!)).not.toContain(
      "request_id",
    );
    expect(
      (await chat.app.inject({ url: "/api/sessions/holt-ffffffff/approvals" }, chat.cookie))
        .statusCode,
    ).toBe(404);
    expect(
      (await chat.app.inject({ url: "/api/sessions/nope/approvals" }, chat.cookie)).statusCode,
    ).toBe(400);
    client.ws.close();
  });
});

describe("a terminal session's permission hook", () => {
  async function startTerminal(app: FullApp, cookie: string, key = KEY) {
    const response = await app.inject(
      {
        method: "POST",
        url: "/api/sessions",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ key, provider: PROVIDER }),
      },
      cookie,
    );
    expect(response.statusCode, response.body).toBe(201);
    const id = response.json<{ session: { id: string } }>().session.id;
    const start = app.runner.starts.at(-1)!;
    return { id, token: start.env["HOLT_SESSION_TOKEN"]! };
  }

  const request = (app: FullApp, token: string | undefined, body: Record<string, unknown>) =>
    overSocket(
      app.agentSocket,
      "POST",
      "/internal/permission-request",
      {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      JSON.stringify(body),
    );

  async function terminalApp(approvalTimeoutMs?: number) {
    const app = await startFullApp({
      items: {
        [SLUG]: { key: KEY, slug: SLUG, status: "ready" },
        [OTHER_SLUG]: { key: OTHER_KEY, slug: OTHER_SLUG, status: "ready" },
      },
      ...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }),
    });
    const { cookie } = await app.pair();
    return { app, cookie };
  }

  it("waits for the owner's answer and hands it to the hook", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const pendingAnswer = request(app, token, {
      session_id: id,
      tool_name: "Bash",
      tool_input: { command: `echo ${ghp} && ls` },
    });
    await eventually(() => rows(app, id).length === 1);
    const [row] = rows(app, id);
    expect(row).toMatchObject({ source: "terminal", tool: "Bash", status: "pending" });
    expect(JSON.stringify(rows(app))).not.toContain(ghp);
    await eventually(() => ntfyCalls(app).length === 1);
    const [, init] = ntfyCalls(app)[0]!;
    expect((init?.headers as Record<string, string>)["Click"]).toBe(
      `${ORIGIN}/work/${id}#approval-${String(row?.["id"])}`,
    );
    expect(init?.body).toBe(`Bash in ${KEY}`);
    const answer = await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${String(row?.["id"])}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "deny", message: "not that" }),
      },
      cookie,
    );
    expect(answer.statusCode, answer.body).toBe(200);
    const reply = await pendingAnswer;
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ decision: "deny", message: "not that" });
    expect(rows(app, id)[0]?.["status"]).toBe("denied");
    // Answering twice does nothing.
    const again = await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${String(row?.["id"])}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "approve" }),
      },
      cookie,
    );
    expect(again.statusCode).toBe(409);
    const listed = await app.inject({ url: `/api/sessions/${id}/approvals` }, cookie);
    expect(listed.json<{ approvals: ApprovalDto[] }>().approvals[0]?.status).toBe("denied");
  });

  it("never lets a credential in the tool's name reach the database, the API or the phone", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const secrets = [
      ["ghp", "a".repeat(36)].join("_"),
      ["tk", "b".repeat(30)].join("_"),
      ["sk", "c".repeat(30)].join("-"),
      ["hst", "d".repeat(64)].join("_"),
    ];
    const pendingAnswers = secrets.slice(0, 2).map((secret) =>
      request(app, token, {
        session_id: id,
        tool_name: `mcp__${secret}`,
        tool_input: { command: "ls" },
      }),
    );
    await eventually(() => rows(app, id).length === 2);
    // Over the per-session limit of waiting hooks: refused unasked, yet nothing is stored.
    for (const secret of secrets.slice(2)) {
      const refused = await request(app, token, {
        session_id: id,
        tool_name: secret,
        tool_input: {},
      });
      expect(JSON.parse(refused.body)).toEqual({ decision: "none" });
    }
    await eventually(() => ntfyCalls(app).length === 2);
    const listed = await app.inject({ url: `/api/sessions/${id}/approvals` }, cookie);
    const everything = JSON.stringify([
      rows(app),
      listed.body,
      ntfyCalls(app),
      app.audit(),
      app.logs(),
    ]);
    for (const secret of secrets) expect(everything).not.toContain(secret.slice(4));
    expect(listed.body).toContain("[redacted]");
    await denyAll(app, cookie, id);
    await Promise.all(pendingAnswers);
  });

  it("keeps the agent socket free: a few hooks wait, the rest are told `none`, and events still work", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const body = { session_id: id, tool_name: "Bash", tool_input: { command: "ls" } };
    const waiting = [request(app, token, body), request(app, token, body)];
    await eventually(() => rows(app, id).length === 2);
    for (let index = 0; index < 5; index += 1) {
      const over = await request(app, token, body);
      expect(over.status).toBe(200);
      expect(JSON.parse(over.body)).toEqual({ decision: "none" });
    }
    expect(rows(app, id)).toHaveLength(2);
    for (const event of ["Activity", "Notification", "Stop"]) {
      const answer = await overSocket(
        app.agentSocket,
        "POST",
        "/internal/agent-event",
        { "content-type": "application/json", authorization: `Bearer ${token}` },
        JSON.stringify({ event, session_id: id }),
      );
      expect(answer.status, event).toBe(200);
    }
    await denyAll(app, cookie, id);
    for (const answer of await Promise.all(waiting)) {
      expect(JSON.parse(answer.body)).toMatchObject({ decision: "deny" });
    }
  });

  it("shuts down cleanly with a hook still waiting: it is answered, and the database closes", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const waiting = request(app, token, {
      session_id: id,
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    await eventually(() => rows(app, id).length === 1);
    const started = Date.now();
    await app.server.close();
    // Not the hook's five minutes, nor the server's own drain time.
    expect(Date.now() - started).toBeLessThan(4000);
    expect(JSON.parse((await waiting).body)).toEqual({ decision: "none" });
    expect(app.server.db.open).toBe(false);
  });

  it("expires what a session is still asking, and lets its hook go, when the session ends", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const waiting = request(app, token, {
      session_id: id,
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    await eventually(() => rows(app, id).length === 1);
    const approvalId = String(rows(app, id)[0]?.["id"]);
    const stopped = await app.inject(
      {
        method: "POST",
        url: `/api/sessions/${id}/stop`,
        headers: { "content-type": "application/json" },
        payload: "{}",
      },
      cookie,
    );
    expect(stopped.statusCode, stopped.body).toBeLessThan(300);
    expect(JSON.parse((await waiting).body)).toEqual({ decision: "none" });
    expect(rows(app, id)[0]).toMatchObject({
      status: "expired",
      decision_message: "The session ended",
    });
    const refused = await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${approvalId}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "approve" }),
      },
      cookie,
    );
    expect(refused.statusCode).toBe(410);
    expect(auditRows(app, "approval.decided")).toEqual([]);
  });

  it("marks a request the hook cut as truncated, in the record and for the owner", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const waiting = request(app, token, {
      session_id: id,
      tool_name: "Bash",
      tool_input: { command: "echo a\u2026[truncated]" },
      truncated: true,
    });
    await eventually(() => rows(app, id).length === 1);
    const listed = await app.inject({ url: `/api/sessions/${id}/approvals` }, cookie);
    expect(listed.json<{ approvals: ApprovalDto[] }>().approvals[0]).toMatchObject({
      truncated: true,
    });
    await denyAll(app, cookie, id);
    expect(JSON.parse((await waiting).body)).toMatchObject({ decision: "deny" });
  });

  it("an approval is an allow, and a request nobody answers is handed back to the terminal", async () => {
    const { app, cookie } = await terminalApp(150);
    const { id, token } = await startTerminal(app, cookie);
    const allowed = request(app, token, {
      session_id: id,
      tool_name: "Write",
      tool_input: { file_path: "a", content: "x" },
    });
    await eventually(() => rows(app, id).length === 1);
    const first = String(rows(app, id)[0]?.["id"]);
    // Before the wait is over.
    const approved = await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${first}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "approve" }),
      },
      cookie,
    );
    expect(approved.statusCode).toBe(200);
    expect(JSON.parse((await allowed).body)).toEqual({ decision: "allow" });
    const silent = await request(app, token, {
      session_id: id,
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect(JSON.parse(silent.body)).toEqual({ decision: "none" });
    expect(rows(app, id).map((row) => row["status"])).toEqual(["approved", "expired"]);
  });

  it("takes only the token of its own session, and says nothing for a chat session", async () => {
    const { app, cookie } = await terminalApp();
    const mine = await startTerminal(app, cookie, KEY);
    const other = await startTerminal(app, cookie, OTHER_KEY);
    const body = { tool_name: "Bash", tool_input: { command: "ls" } };
    expect((await request(app, undefined, { session_id: mine.id, ...body })).status).toBe(401);
    expect((await request(app, other.token, { session_id: mine.id, ...body })).status).toBe(403);
    expect((await request(app, mine.token, { session_id: mine.id, tool_name: "" })).status).toBe(
      400,
    );
    expect(
      (await request(app, mine.token, { session_id: mine.id, ...body, extra: 1 })).status,
    ).toBe(400);
    expect(rows(app)).toEqual([]);
  });

  it("an owner's closed hook ends the request: the terminal is asked instead", async () => {
    const { app, cookie } = await terminalApp();
    const { id, token } = await startTerminal(app, cookie);
    const { request: httpRequest } = await import("node:http");
    const req = httpRequest({
      socketPath: app.agentSocket,
      method: "POST",
      path: "/internal/permission-request",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      agent: false,
    });
    req.on("error", () => undefined);
    req.end(JSON.stringify({ session_id: id, tool_name: "Bash", tool_input: { command: "ls" } }));
    await eventually(() => rows(app, id).length === 1);
    req.destroy();
    await eventually(() => rows(app, id)[0]?.["status"] === "expired");
    const refused = await app.inject(
      {
        method: "POST",
        url: `/api/approvals/${String(rows(app, id)[0]?.["id"])}`,
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ decision: "approve" }),
      },
      cookie,
    );
    expect(refused.statusCode).toBe(410);
  });
});

describe("a chat session's own hook", () => {
  it("is told nothing to wait for: the chat asks for itself", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const token = chat.app.chat.processes[0]!.config.env["HOLT_SESSION_TOKEN"]!;
    const answer = await overSocket(
      chat.app.agentSocket,
      "POST",
      "/internal/permission-request",
      { "content-type": "application/json", authorization: `Bearer ${token}` },
      JSON.stringify({ session_id: chat.id, tool_name: "Bash", tool_input: { command: "ls" } }),
    );
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ decision: "none" });
    expect(rows(chat.app)).toEqual([]);
    client.ws.close();
  });
});

describe("a request that outlives its turn", () => {
  async function waitingChat() {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const id = (client.of("approval")[0]?.["approval"] as ApprovalDto).id;
    return { chat, client, id };
  }

  /** The request is over: expired, never answered, never reported as decided or resumed. */
  async function expectGone(chat: Chat, client: Client, id: string, note: string) {
    await eventually(() => rows(chat.app, chat.id)[0]?.["status"] === "expired");
    expect(rows(chat.app, chat.id)[0]).toMatchObject({ status: "expired", decision_message: note });
    await client.until((c) =>
      c.of("approval").some((f) => (f["approval"] as ApprovalDto).status === "expired"),
    );
    // The agent was told nothing: it dropped the request itself.
    expect(chat.runner().sent("permission_response")).toEqual([]);
    const late = await decide(chat, id, { decision: "approve", sessionId: chat.id });
    expect(late.statusCode).toBe(410);
    expect(chat.runner().sent("permission_response")).toEqual([]);
    expect(auditRows(chat.app, "approval.decided")).toEqual([]);
    expect(auditRows(chat.app, "approval.resumed")).toEqual([]);
    // The late answer is on record as refused, and nothing else.
    expect(auditRows(chat.app, "approval.refused")).toHaveLength(1);
  }

  it("Stop ends it: it expires, and a later answer gets a 410", async () => {
    const { chat, client, id } = await waitingChat();
    client.ws.send(JSON.stringify({ type: "cancel" }));
    await expectGone(chat, client, id, "The turn was stopped");
    expect(chat.runner().sent("cancel")).toHaveLength(1);
    client.ws.close();
  });

  it("the end of the turn ends it too", async () => {
    const { chat, client, id } = await waitingChat();
    chat.runner().say({ type: "status", state: "idle" });
    chat.runner().say({ type: "result", duration: 5, turns: 1 });
    await expectGone(chat, client, id, "The turn ended");
    client.ws.close();
  });

  it("the agent withdrawing it ends exactly that request", async () => {
    const { chat, client, id } = await waitingChat();
    ask(chat.runner(), "req-2");
    await client.until((c) => c.of("approval").length === 2);
    chat.runner().say({ type: "permission_cancelled", id: "req-1" });
    await eventually(() => rows(chat.app, chat.id)[0]?.["status"] === "expired");
    expect(rows(chat.app, chat.id).map((row) => row["status"])).toEqual(["expired", "pending"]);
    expect(rows(chat.app, chat.id)[0]?.["decision_message"]).toBe(
      "The agent cancelled the request",
    );
    expect(chat.runner().sent("permission_response")).toEqual([]);
    expect((await decide(chat, id, { decision: "approve" })).statusCode).toBe(410);
    // The line is not an event of the chat: nothing of it is stored or shown.
    expect(JSON.stringify(client.frames)).not.toContain("permission_cancelled");
    expect(chat.app.server.db.prepare("SELECT type FROM chat_events").all()).not.toContainEqual({
      type: "permission_cancelled",
    });
    // A request that was never asked is ignored.
    chat.runner().say({ type: "permission_cancelled", id: "unknown" });
    expect(rows(chat.app, chat.id)[1]?.["status"]).toBe("pending");
    client.ws.close();
  });

  it("claude's own control_cancel_request, through the real runner's mapping, ends it", async () => {
    const { mapLine } = (await import(
      pathToFileURL(join(REPO, "agent-runner", "runner.mjs")).href
    )) as {
      mapLine: (message: unknown, pending: Map<string, unknown>) => object[] | undefined;
    };
    const { chat, client } = await waitingChat();
    const pending = new Map<string, unknown>();
    const asked = mapLine(
      {
        type: "control_request",
        request_id: "req-9",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } },
      },
      pending,
    );
    expect(asked).toBeDefined();
    expect(pending.has("req-9")).toBe(true);
    for (const event of asked ?? []) chat.runner().say(event);
    await client.until((c) => c.of("approval").length === 2);
    const cancelled = mapLine({ type: "control_cancel_request", request_id: "req-9" }, pending);
    // Gone from the runner's map, so a late answer would be dropped there too.
    expect(pending.has("req-9")).toBe(false);
    expect(cancelled).toEqual([{ type: "permission_cancelled", id: "req-9" }]);
    for (const event of cancelled ?? []) chat.runner().say(event);
    await eventually(() => rows(chat.app, chat.id)[1]?.["status"] === "expired");
    expect(rows(chat.app, chat.id).map((row) => row["status"])).toEqual(["pending", "expired"]);
    // One that was answered or never asked says nothing at all.
    expect(mapLine({ type: "control_cancel_request", request_id: "req-9" }, pending)).toEqual([]);
    expect(mapLine({ type: "control_cancel_request" }, pending)).toEqual([]);
    client.ws.close();
  });

  it("the next request is not what shows the agent went on", async () => {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    const first = (client.of("approval")[0]?.["approval"] as ApprovalDto).id;
    expect((await decide(chat, first, { decision: "approve" })).statusCode).toBe(200);
    ask(chat.runner(), "req-2");
    await client.until((c) => c.of("approval").length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(auditRows(chat.app, "approval.resumed")).toEqual([]);
    chat.runner().say({ type: "tool_result", id: "t1", ok: true, output_summary: "x" });
    await eventually(() => auditRows(chat.app, "approval.resumed").length === 1);
    expect(auditRows(chat.app, "approval.resumed")[0]?.detail).toMatchObject({
      approval_id: first,
      delivered: true,
    });
    client.ws.close();
  });
});

describe("an answer the runner cannot hear", () => {
  async function waitingChat() {
    const chat = await startChats();
    const client = await open(chat);
    ask(chat.runner(), "req-1");
    await client.until((c) => c.of("approval").length === 1);
    return { chat, client, id: (client.of("approval")[0]?.["approval"] as ApprovalDto).id };
  }

  it("is refused with a 410 before it is recorded when the runner's input is closed", async () => {
    const { chat, client, id } = await waitingChat();
    chat.runner().unwritable = true;
    const answer = await decide(chat, id, { decision: "approve", sessionId: chat.id });
    expect(answer.statusCode, answer.body).toBe(410);
    expect(rows(chat.app, chat.id)[0]?.["status"]).toBe("expired");
    expect(auditRows(chat.app, "approval.decided")).toEqual([]);
    expect(chat.runner().sent("permission_response")).toEqual([]);
    client.ws.close();
  });

  it("is a 502, and no approval stands, when the write itself fails", async () => {
    const { chat, client, id } = await waitingChat();
    chat.runner().failWrites = true;
    const answer = await decide(chat, id, { decision: "approve", sessionId: chat.id });
    expect(answer.statusCode, answer.body).toBe(502);
    expect(answer.json<{ approval: ApprovalDto }>().approval.status).toBe("expired");
    expect(rows(chat.app, chat.id)[0]).toMatchObject({
      status: "expired",
      decision_message: "The agent did not receive the answer",
    });
    await client.until((c) =>
      c.of("approval").some((f) => (f["approval"] as ApprovalDto).status === "expired"),
    );
    const resumed = auditRows(chat.app, "approval.resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ result: "error", detail: { delivered: false } });
    client.ws.close();
  });
});

describe("a request that was cut", () => {
  it("from the runner is marked truncated, for the owner and in the record", async () => {
    const chat = await startChats();
    const client = await open(chat);
    const command = `echo ${"x".repeat(9000)}`;
    ask(chat.runner(), "req-1", "Bash", { command }, JSON.stringify({ command }));
    ask(chat.runner(), "req-2", "Bash", { command: "ls" }, JSON.stringify({ command: "ls" }));
    await client.until((c) => c.of("approval").length === 2);
    const [big, small] = client.of("approval").map((f) => f["approval"] as ApprovalDto);
    expect(big?.truncated).toBe(true);
    expect(big?.command?.endsWith("…[truncated]")).toBe(true);
    expect(small).not.toHaveProperty("truncated");
    client.ws.close();
  });
});
