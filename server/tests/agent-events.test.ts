import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { Secret, type FetchLike } from "../src/credentials.js";
import { buildAgentApp } from "../src/events/routes.js";
import { MAX_EVENTS_PER_SESSION, AgentEventService } from "../src/events/service.js";
import { SessionTokens } from "../src/events/tokens.js";
import { createLogger } from "../src/logger.js";
import { NtfyNotifier } from "../src/notify/ntfy.js";
import { redactText } from "../src/redact.js";
import { isAgentSocketRequest } from "../src/sessions/channel.js";
import { KEY, withSessions, type SessionSetup } from "./session-helpers.js";
import { createLogCapture } from "./helpers.js";

const NTFY_TOKEN = ["tk", "0123456789abcdefghijklmnopqrstuv"].join("_");
const OTHER_KEY = "o/s#8";
const BRIEFING_TITLE = "Crash when the Frobnicator reloads the vault";
const BRIEFING_SUMMARY = "Maintainer wants the Frobnicator fixed before the Zephyr release";

interface Sent {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string;
}

interface Events {
  s: SessionSetup;
  app: ReturnType<typeof buildAgentApp>;
  notifier: NtfyNotifier;
  sent: Sent[];
  logs: () => string;
  /** The hook token of a started session. */
  tokenOf: (id: string) => string;
  post: (
    token: string | undefined,
    body: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  /** Sends one event as the hook of `id` would. */
  event: (
    id: string,
    event: string,
    extra?: Record<string, unknown>,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  advance: (ms: number) => void;
  statusOf: (id: string) => string;
  eventRows: (id: string) => { event: string; message: string | null }[];
  tokenRows: () => { session_id: string; token_hash: string; revoked_at: string | null }[];
}

async function withEvents(
  test: (e: Events) => Promise<void>,
  options: {
    fetchFn?: FetchLike;
    topic?: string;
    hasViewers?: (id: string) => boolean;
  } = {},
): Promise<void> {
  await withSessions(async (s) => {
    let clock = Date.parse("2026-12-14T12:00:00.000Z");
    const now = (): number => clock;
    const sent: Sent[] = [];
    const fetchFn: FetchLike =
      options.fetchFn ??
      (async (url, init) => {
        sent.push({
          url,
          method: init.method,
          headers: init.headers as Record<string, string>,
          body: String(init.body),
        });
        return new Response(null, { status: 200 });
      });
    const capture = createLogCapture();
    const logger = createLogger("trace", capture.stream);
    const notifier = new NtfyNotifier({
      baseUrl: "http://127.0.0.1:2586",
      topic: options.topic ?? "holt-topic1",
      publicOrigin: "https://holt.example.ts.net",
      token: new Secret(NTFY_TOKEN),
      logger,
      fetchFn,
      now,
    });
    const audit = createAudit({ db: s.h.db, logger });
    const app = buildAgentApp({
      logger,
      tokens: new SessionTokens(s.h.db),
      events: new AgentEventService({
        db: s.h.db,
        audit,
        hasViewers: options.hasViewers ?? ((id) => s.manager.viewerCount(id) > 0),
        notify: (request) => {
          notifier.notifyInBackground(request);
        },
        now,
      }),
      now,
    });
    const post: Events["post"] = async (token, body, headers = {}) => {
      const response = await app.inject({
        method: "POST",
        url: "/internal/agent-event",
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...headers,
        },
        payload: typeof body === "string" ? body : JSON.stringify(body),
      });
      await notifier.idle();
      return { status: response.statusCode, body: response.json() as Record<string, unknown> };
    };
    const tokenOf = (id: string): string => {
      const start = s.runner.starts.find((request) => request.id === id);
      return start!.env["HOLT_SESSION_TOKEN"]!;
    };
    try {
      await test({
        s,
        app,
        notifier,
        sent,
        logs: capture.text,
        tokenOf,
        post,
        event: (id, event, extra = {}) => post(tokenOf(id), { event, session_id: id, ...extra }),
        advance: (ms) => {
          clock += ms;
        },
        statusOf: (id) =>
          (s.sessionRows().find((row) => row.id === id) as { status: string }).status,
        eventRows: (id) =>
          s.h.db
            .prepare("SELECT event, message FROM agent_events WHERE session_id = ? ORDER BY id")
            .all(id) as { event: string; message: string | null }[],
        tokenRows: () =>
          s.h.db.prepare("SELECT * FROM session_tokens ORDER BY session_id").all() as {
            session_id: string;
            token_hash: string;
            revoked_at: string | null;
          }[],
      });
    } finally {
      await app.close();
    }
  });
}

/** An item whose briefing and title hold text that must never reach a phone. */
function addSecretItem(s: SessionSetup, key = KEY): void {
  s.addItem(
    key,
    { title: BRIEFING_TITLE, summary: BRIEFING_SUMMARY },
    { summary: BRIEFING_SUMMARY, title: BRIEFING_TITLE },
  );
}

describe("the session token", () => {
  it("is made when the agent starts, stored only as a hash, and handed over in the start request", async () => {
    await withEvents(async (e) => {
      addSecretItem(e.s);
      const session = await e.s.startSession();
      const token = e.tokenOf(session.id);
      expect(token).toMatch(/^hst_[0-9a-f]{64}$/);
      const [row] = e.tokenRows();
      expect(row).toEqual({
        session_id: session.id,
        token_hash: createHash("sha256").update(token).digest("hex"),
        created_at: expect.any(String),
        revoked_at: null,
      });
      // Nowhere in the database but as a hash.
      const dump = JSON.stringify(
        e.s.h.db.prepare("SELECT * FROM session_tokens").all().concat(e.s.sessionRows()),
      );
      expect(dump).not.toContain(token);
      // Registered with the redactor, as every secret is.
      expect(redactText(`the token is ${token}`)).toBe("the token is [redacted]");
    });
  });

  it("is not one the agent was started with a second time: each session has its own", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      e.s.addItem(OTHER_KEY);
      const a = await e.s.startSession(KEY);
      const b = await e.s.startSession(OTHER_KEY);
      expect(e.tokenOf(a.id)).not.toBe(e.tokenOf(b.id));
    });
  });

  it("is revoked when the session is stopped, and the agent can post nothing more", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      const token = e.tokenOf(session.id);
      expect((await e.event(session.id, "Notification")).status).toBe(200);
      await e.s.manager.stop(session.id, { actor: "owner" });
      expect(e.tokenRows()[0]!.revoked_at).not.toBeNull();
      const after = await e.event(session.id, "Notification");
      expect(after.status).toBe(401);
      expect(e.statusOf(session.id)).toBe("ended");
      // Nor does a new notification go out.
      expect(e.sent).toHaveLength(1);
      expect(token).toBeDefined();
    });
  });

  it("is revoked when the agent exits by itself (found by the tmux poll)", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      e.s.runner.exit(session.id, 0);
      await e.s.manager.tick();
      expect(e.statusOf(session.id)).toBe("exited");
      expect(e.tokenRows()[0]!.revoked_at).not.toBeNull();
      expect((await e.event(session.id, "Stop")).status).toBe(401);
    });
  });

  it("is revoked when the agent could not be started", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      e.s.runner.failStart = "tmux is down";
      const outcome = await e.s.manager.start({ key: KEY, provider: "claude" }, { actor: "owner" });
      expect(outcome.ok).toBe(false);
      const rows = e.tokenRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.revoked_at).not.toBeNull();
    });
  });

  it("can be revoked by id with SessionTokens.revoke, and again without harm", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      const tokens = new SessionTokens(e.s.h.db);
      tokens.revoke(session.id);
      tokens.revoke(session.id);
      tokens.revoke("holt-00000000");
      expect(tokens.check(e.tokenOf(session.id))).toEqual({ ok: false, reason: "revoked" });
    });
  });

  it("works again after a restart of Holt: only the hash is needed", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      const tokens = new SessionTokens(e.s.h.db);
      expect(tokens.check(e.tokenOf(session.id))).toEqual({ ok: true, sessionId: session.id });
    });
  });
});

describe("POST /internal/agent-event", () => {
  it("moves the session to waiting, keeps the event, audits its name and sends one notification", async () => {
    await withEvents(async (e) => {
      addSecretItem(e.s);
      const session = await e.s.startSession();
      expect(e.statusOf(session.id)).toBe("running");

      const answer = await e.event(session.id, "Notification", { message: "Claude needs you" });
      expect(answer).toEqual({ status: 200, body: { ok: true } });

      expect(e.statusOf(session.id)).toBe("waiting");
      expect(e.eventRows(session.id)).toEqual([
        { event: "Notification", message: "Claude needs you" },
      ]);
      const audited = e.s.rows("hook.event");
      expect(audited).toHaveLength(1);
      expect(audited[0]).toMatchObject({ actor: "agent", target: session.id, result: "ok" });
      expect(JSON.parse(audited[0]!.detail)).toEqual({
        event: "Notification",
        session_id: session.id,
      });

      expect(e.sent).toHaveLength(1);
      const [request] = e.sent;
      expect(request).toMatchObject({
        url: "http://127.0.0.1:2586/holt-topic1",
        method: "POST",
        body: "Session waiting for you (o/r#7)",
        headers: {
          Authorization: `Bearer ${NTFY_TOKEN}`,
          Title: expect.any(String),
          Priority: "high",
          Tags: expect.any(String),
          Click: `https://holt.example.ts.net/work/${session.id}`,
        },
      });
    });
  });

  it("maps each event to a state, and tells the owner only what needs them", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      await e.event(session.id, "PermissionRequest");
      expect(e.statusOf(session.id)).toBe("waiting");
      await e.event(session.id, "Activity");
      expect(e.statusOf(session.id)).toBe("running");
      e.advance(61_000);
      await e.event(session.id, "Stop");
      // Stop is the end of a turn, not of the process: it maps to waiting and
      // sends "Session waiting for you" (throttled within 60s), while the tmux
      // poll finds an exit.
      expect(e.statusOf(session.id)).toBe("waiting");
      // The permission request does not notify from here: the approval does (approvals.test.ts).
      expect(e.sent.map((request) => request.body)).toEqual(["Session waiting for you (o/r#7)"]);
      e.s.runner.exit(session.id, 0);
      await e.s.manager.tick();
      expect(e.statusOf(session.id)).toBe("exited");
    });
  });

  it("sends zero notifications for Stop and Notification when a viewer is attached", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY, { mode: "pair" });
      const session = await e.s.startSession();
      await e.s.manager.attachViewer(session.id, "v1");
      expect(e.s.manager.viewerCount(session.id)).toBe(1);

      expect((await e.event(session.id, "Notification")).status).toBe(200);
      expect(e.statusOf(session.id)).toBe("waiting");
      await e.event(session.id, "Activity");
      expect(e.statusOf(session.id)).toBe("running");
      e.advance(61_000);
      expect((await e.event(session.id, "Stop")).status).toBe(200);
      expect(e.statusOf(session.id)).toBe("waiting");
      expect(e.sent).toEqual([]);

      // Once the last viewer leaves, waiting / Stop notifies again.
      e.s.manager.detachViewer(session.id, "v1");
      expect(e.s.manager.viewerCount(session.id)).toBe(0);
      await e.event(session.id, "Stop");
      expect(e.sent.map((request) => request.body)).toEqual(["Session waiting for you (o/r#7)"]);
    });
  });

  it("records an Activity event only when it changes the state, so the quiet ones push nothing out", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      for (let n = 0; n < 5; n += 1) {
        await e.event(session.id, "Activity");
      }
      expect(e.eventRows(session.id)).toEqual([]);
      expect(e.s.rows("hook.event")).toHaveLength(0);
      await e.event(session.id, "Notification");
      await e.event(session.id, "Activity");
      expect(e.eventRows(session.id).map((row) => row.event)).toEqual(["Notification", "Activity"]);
      expect(e.s.rows("hook.event")).toHaveLength(2);
      expect(e.sent).toHaveLength(1);
    });
  });

  it("sends nothing more for the same kind within 60 seconds, and again after", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      await e.event(session.id, "Notification");
      await e.event(session.id, "Notification");
      await e.event(session.id, "PermissionRequest");
      expect(e.sent).toHaveLength(1);
      // The event itself is still handled.
      expect(e.eventRows(session.id)).toHaveLength(3);
      e.advance(59_000);
      await e.event(session.id, "Notification");
      expect(e.sent).toHaveLength(1);
      e.advance(2_000);
      await e.event(session.id, "Notification");
      expect(e.sent).toHaveLength(2);
      expect(e.notifier.stats()).toMatchObject({ sent: 2, throttled: 2 });
    });
  });

  it("keeps the last 200 events of each session", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      e.s.addItem(OTHER_KEY);
      const session = await e.s.startSession();
      const other = await e.s.startSession(OTHER_KEY);
      await e.event(other.id, "Notification", { message: "other" });
      for (let n = 0; n < MAX_EVENTS_PER_SESSION + 50; n += 1) {
        e.advance(200);
        await e.event(session.id, "Notification", { message: `m${n}` });
      }
      const rows = e.eventRows(session.id);
      expect(rows).toHaveLength(MAX_EVENTS_PER_SESSION);
      expect(rows[0]!.message).toBe("m50");
      expect(rows.at(-1)!.message).toBe(`m${MAX_EVENTS_PER_SESSION + 49}`);
      expect(e.eventRows(other.id)).toEqual([{ event: "Notification", message: "other" }]);
    });
  });

  it("rate-limits per session on POST /internal/agent-event with 429", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      e.s.addItem(OTHER_KEY);
      const session = await e.s.startSession(KEY);
      const other = await e.s.startSession(OTHER_KEY);
      // Burst of 20 succeeds; the 21st at the same instant is 429.
      for (let n = 0; n < 20; n += 1) {
        expect((await e.event(session.id, "Activity")).status).toBe(200);
      }
      const limited = await e.event(session.id, "Activity");
      expect(limited).toEqual({ status: 429, body: { error: "too_many_requests" } });
      // Another session has its own independent bucket.
      expect((await e.event(other.id, "Activity")).status).toBe(200);
      // 100ms refills 1 token at 10 req/s.
      e.advance(100);
      expect((await e.event(session.id, "Activity")).status).toBe(200);
      expect((await e.event(session.id, "Activity")).status).toBe(429);
    });
  });

  it("throttles repeat hook.event audit rows when state did not change", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      // running -> waiting (changed = true): audited.
      await e.event(session.id, "Notification");
      expect(e.s.rows("hook.event")).toHaveLength(1);
      // Unchanged repeat within 10s: event stored, audit throttled.
      e.advance(5_000);
      await e.event(session.id, "Notification");
      expect(e.eventRows(session.id)).toHaveLength(2);
      expect(e.s.rows("hook.event")).toHaveLength(1);
      // Different event on the same session: audited once, repeat throttled.
      await e.event(session.id, "PermissionRequest");
      await e.event(session.id, "PermissionRequest");
      expect(e.s.rows("hook.event")).toHaveLength(2);
      // After 10s from the first Notification, an unchanged Notification audits again.
      e.advance(5_000);
      await e.event(session.id, "Notification");
      expect(e.s.rows("hook.event")).toHaveLength(3);
      // A state change always audits immediately even inside 10s.
      await e.event(session.id, "Activity");
      await e.event(session.id, "Notification");
      expect(e.s.rows("hook.event")).toHaveLength(5);
    });
  });

  it("keeps a message short and plain, and never a token-like value", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      await e.event(session.id, "Notification", {
        message: `line one\nline two\u0007 ghp_${"a".repeat(30)} ${"x".repeat(120)}`,
      });
      const [row] = e.eventRows(session.id);
      // eslint-disable-next-line no-control-regex
      expect(row!.message).not.toMatch(/[\u0000-\u001f]/);
      expect(row!.message).not.toContain("ghp_");
      expect(Array.from(row!.message!).length).toBeLessThanOrEqual(200);
    });
  });

  it("does not change an ended session", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      await e.s.manager.stop(session.id, { actor: "owner" });
      // A token that was not revoked cannot happen; the state check holds anyway.
      e.s.h.db.prepare("UPDATE session_tokens SET revoked_at = NULL").run();
      const answer = await e.event(session.id, "Notification");
      expect(answer.status).toBe(409);
      expect(e.statusOf(session.id)).toBe("ended");
      expect(e.eventRows(session.id)).toEqual([]);
      expect(e.sent).toEqual([]);
    });
  });

  describe("refusals change nothing", () => {
    async function untouched(e: Events, id: string): Promise<void> {
      expect(e.statusOf(id)).toBe("running");
      expect(e.eventRows(id)).toEqual([]);
      expect(e.s.rows("hook.event")).toEqual([]);
      expect(e.sent).toEqual([]);
    }

    it("a missing token is 401", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        const answer = await e.post(undefined, { event: "Notification", session_id: session.id });
        expect(answer).toEqual({ status: 401, body: { error: "unauthorized" } });
        await untouched(e, session.id);
      });
    });

    it("a wrong, malformed or other-scheme token is 401", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        const body = { event: "Notification", session_id: session.id };
        const wrong = `hst_${"0".repeat(64)}`;
        for (const header of [
          `Bearer ${wrong}`,
          "Bearer nonsense",
          "Bearer ",
          `Basic ${wrong}`,
          wrong,
          `Bearer ${e.tokenOf(session.id)} extra`,
          `Bearer ${e.tokenOf(session.id).toUpperCase()}`,
        ]) {
          const answer = await e.post(undefined, body, { authorization: header });
          expect(answer.status, header).toBe(401);
        }
        await untouched(e, session.id);
      });
    });

    it("a revoked token is 401", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        new SessionTokens(e.s.h.db).revoke(session.id);
        const answer = await e.event(session.id, "Notification");
        expect(answer.status).toBe(401);
        await untouched(e, session.id);
      });
    });

    it("a token is refused for another session: 403", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        e.s.addItem(OTHER_KEY);
        const a = await e.s.startSession(KEY);
        const b = await e.s.startSession(OTHER_KEY);
        const answer = await e.post(e.tokenOf(a.id), { event: "Notification", session_id: b.id });
        expect(answer).toEqual({ status: 403, body: { error: "forbidden" } });
        await untouched(e, a.id);
        await untouched(e, b.id);
        // And the right session still works.
        expect((await e.event(b.id, "Notification")).status).toBe(200);
      });
    });

    it("an unknown event, an extra field or a bad session id is 400", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        const token = e.tokenOf(session.id);
        const id = session.id;
        const bodies: unknown[] = [
          { event: "PreToolUse", session_id: id },
          { event: "notification", session_id: id },
          { event: "", session_id: id },
          { session_id: id },
          { event: "Notification" },
          { event: "Notification", session_id: "holt-xyz" },
          { event: "Notification", session_id: id, extra: 1 },
          { event: "Notification", session_id: id, message: 5 },
          { event: "Notification", session_id: id, message: "x".repeat(201) },
          [],
          "just text",
          null,
        ];
        for (const body of bodies) {
          const answer = await e.post(token, body);
          expect(answer.status, JSON.stringify(body)).toBe(400);
        }
        const broken = await e.post(token, "{not json");
        expect(broken.status).toBe(400);
        await untouched(e, id);
      });
    });

    it("a body of 5 KiB is 413", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        const big = {
          event: "Notification",
          session_id: session.id,
          message: "x".repeat(5 * 1024),
        };
        const answer = await e.post(e.tokenOf(session.id), big);
        expect(answer).toEqual({ status: 413, body: { error: "payload_too_large" } });
        await untouched(e, session.id);
      });
    });

    it("anything but JSON is 415", async () => {
      await withEvents(async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        const answer = await e.post(
          e.tokenOf(session.id),
          JSON.stringify({ event: "Notification", session_id: session.id }),
          { "content-type": "text/plain" },
        );
        expect(answer.status).toBe(415);
        await untouched(e, session.id);
      });
    });
  });

  it("answers an event even when ntfy is down, slow or refuses", async () => {
    for (const fetchFn of [
      (async () => {
        throw new Error("connect ECONNREFUSED");
      }) as FetchLike,
      (async () => new Response("no", { status: 500 })) as FetchLike,
      // Never answers at all.
      (() => new Promise<Response>(() => undefined)) as FetchLike,
    ]) {
      await withEvents(
        async (e) => {
          e.s.addItem(KEY);
          const session = await e.s.startSession();
          const response = await e.app.inject({
            method: "POST",
            url: "/internal/agent-event",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${e.tokenOf(session.id)}`,
            },
            payload: JSON.stringify({ event: "Notification", session_id: session.id }),
          });
          expect(response.statusCode).toBe(200);
          expect(e.statusOf(session.id)).toBe("waiting");
          expect(e.eventRows(session.id)).toHaveLength(1);
        },
        { fetchFn },
      );
    }
  });

  it("logs a failure to reach ntfy without the ntfy token", async () => {
    await withEvents(
      async (e) => {
        e.s.addItem(KEY);
        const session = await e.s.startSession();
        await e.event(session.id, "Notification");
        expect(e.logs()).toContain("could not be reached");
        expect(e.logs()).not.toContain(NTFY_TOKEN);
        expect(e.notifier.stats().failed).toBe(1);
      },
      {
        fetchFn: (async () => {
          throw new Error(`failed with Authorization: Bearer ${NTFY_TOKEN}`);
        }) as FetchLike,
      },
    );
  });
});

describe("what a phone is told", () => {
  it("holds none of the item's title, summary or briefing, whatever the event says", async () => {
    await withEvents(async (e) => {
      addSecretItem(e.s);
      const session = await e.s.startSession();
      for (const event of ["Notification", "PermissionRequest", "Stop"]) {
        // The agent's own words, which may repeat anything it read.
        await e.event(session.id, event, { message: `${BRIEFING_TITLE} / ${BRIEFING_SUMMARY}` });
        e.advance(61_000);
      }
      expect(e.sent.length).toBeGreaterThanOrEqual(2);
      const everything = JSON.stringify(e.sent);
      for (const text of [BRIEFING_TITLE, BRIEFING_SUMMARY, "Frobnicator", "Zephyr", "vault"]) {
        expect(everything).not.toContain(text);
      }
      // What is there: the fixed texts, and the key of the item.
      expect(e.sent.map((request) => request.body)).toEqual([
        "Session waiting for you (o/r#7)",
        "Session waiting for you (o/r#7)",
      ]);
      for (const request of e.sent) {
        for (const value of Object.values(request.headers)) {
          expect(value).toMatch(/^[ -~]*$/);
        }
      }
    });
  });
});

describe("the hourly limit", () => {
  it("sends 30 and drops and counts the 31st", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      for (let n = 0; n < 31; n += 1) {
        await e.event(session.id, "Notification");
        // Past the minute of the same kind, inside the hour: 31 x 61 s is 31 minutes.
        e.advance(61_000);
      }
      expect(e.sent).toHaveLength(30);
      expect(e.notifier.stats()).toMatchObject({ sent: 30, dropped: 1 });
      expect(e.logs()).toContain("hourly limit");
      // The event itself was still handled.
      expect(e.eventRows(session.id)).toHaveLength(31);
      // An hour after the first one, there is room again.
      e.advance(3_600_000);
      await e.event(session.id, "Notification");
      expect(e.sent).toHaveLength(31);
    });
  });
});

describe("the agent socket's router", () => {
  it("answers 404 to every other path and method, whatever the token", async () => {
    await withEvents(async (e) => {
      e.s.addItem(KEY);
      const session = await e.s.startSession();
      const headers = { authorization: `Bearer ${e.tokenOf(session.id)}` };
      const probes: [string, string][] = [
        ["GET", "/api/status"],
        ["GET", "/api/sessions"],
        ["POST", "/api/sessions"],
        ["GET", "/api/audit"],
        ["POST", "/api/pair"],
        ["GET", "/healthz"],
        ["GET", "/"],
        ["GET", "/index.html"],
        ["GET", "/pair"],
        ["GET", "/audit"],
        ["GET", "/internal/agent-event"],
        ["PUT", "/internal/agent-event"],
        ["POST", "/internal/agent-event/"],
        ["POST", "/internal/other"],
        ["POST", "//internal/agent-event"],
      ];
      for (const [method, url] of probes) {
        const response = await e.app.inject({
          method: method as "GET",
          url,
          headers: { ...headers, "content-type": "application/json" },
          ...(method === "GET" ? {} : { payload: "{}" }),
        });
        expect(response.statusCode, `${method} ${url}`).toBe(404);
        expect(response.json()).toEqual({ error: "not_found" });
      }
      expect(e.statusOf(session.id)).toBe("running");
      const routes = e.app
        .printRoutes({ commonPrefix: false })
        .split("\n")
        .filter(
          (line) => line.includes("(POST") || line.includes("(GET") || line.includes("(HEAD"),
        );
      expect(routes.join("\n")).not.toMatch(/api|healthz|pair|audit/);
    });
  });

  it("marks every request as one that came in on the agent socket", async () => {
    await withEvents(async (e) => {
      const seen: boolean[] = [];
      e.app.addHook("onRequest", async (request) => {
        seen.push(isAgentSocketRequest(request));
      });
      await e.app.inject({ method: "GET", url: "/api/status" });
      await e.post(undefined, {});
      expect(seen).toEqual([true, true]);
    });
  });

  it("sends the security headers and never caches", async () => {
    await withEvents(async (e) => {
      const response = await e.app.inject({ method: "GET", url: "/" });
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-security-policy"]).toBeDefined();
    });
  });
});

describe("the token stays out of every record", () => {
  it("is in no log line, audit row, error text or table but as a hash", async () => {
    await withEvents(async (e) => {
      addSecretItem(e.s);
      const session = await e.s.startSession();
      const token = e.tokenOf(session.id);
      const other = `hst_${"1".repeat(64)}`;

      await e.event(session.id, "Notification", { message: "hello" });
      await e.event(session.id, "Stop");
      // Refused requests are logged as well; they must not carry it either.
      await e.post(token, { event: "Nope", session_id: session.id });
      await e.post(token, { event: "Stop", session_id: "holt-00000000" });
      await e.post(other, { event: "Stop", session_id: session.id });
      await e.post(token, "x".repeat(6000));
      await e.s.manager.stop(session.id, { actor: "owner" });
      await e.event(session.id, "Stop");

      const audit = JSON.stringify(e.s.h.db.prepare("SELECT * FROM audit").all());
      const tables = JSON.stringify(
        ["session_tokens", "agent_events", "agent_sessions"].map((table) =>
          e.s.h.db.prepare(`SELECT * FROM ${table}`).all(),
        ),
      );
      for (const text of [e.logs(), audit, tables, e.s.h.logs(), JSON.stringify(e.sent)]) {
        expect(text).not.toContain(token);
        expect(text).not.toContain(other);
      }
      expect(e.logs()).not.toContain("authorization");
    });
  });
});

describe("the unattended warning", () => {
  it("is given once, five minutes before the stop, and again after a viewer came back", async () => {
    const warnings: string[] = [];
    await withSessions(async (s) => {
      const manager = s.restart({
        onUnattendedWarning: (session) => {
          warnings.push(session.id);
        },
      });
      s.addItem(KEY, { mode: "pair" });
      const started = await manager.start({ key: KEY, provider: "claude" }, { actor: "owner" });
      if (!started.ok) throw new Error(started.error);
      const id = started.session.id;
      await manager.attachViewer(id, "v1");
      manager.detachViewer(id, "v1");
      // 30 minutes to the stop: the warning is due at 25.
      s.h.advance(24 * 60_000);
      await manager.tick();
      expect(warnings).toEqual([]);
      s.h.advance(2 * 60_000);
      await manager.tick();
      await manager.tick();
      expect(warnings).toEqual([id]);
      // Somebody looks, and leaves again: a new period, a new warning.
      await manager.attachViewer(id, "v2");
      manager.detachViewer(id, "v2");
      s.h.advance(26 * 60_000);
      await manager.tick();
      expect(warnings).toEqual([id, id]);
      s.h.advance(5 * 60_000);
      await manager.tick();
      expect(manager.get(id)?.status).toBe("ended");
      expect(warnings).toHaveLength(2);
    });
  });

  it("is not given when the limit is five minutes or less", async () => {
    const warnings: string[] = [];
    await withSessions(
      async (s) => {
        const manager = s.restart({
          onUnattendedWarning: (session) => {
            warnings.push(session.id);
          },
        });
        s.addItem(KEY, { mode: "pair" });
        const started = await manager.start({ key: KEY, provider: "claude" }, { actor: "owner" });
        if (!started.ok) throw new Error(started.error);
        await manager.attachViewer(started.session.id, "v1");
        manager.detachViewer(started.session.id, "v1");
        s.h.advance(4 * 60_000);
        await manager.tick();
        expect(warnings).toEqual([]);
      },
      { sessions: { pair_unattended_stop_minutes: 5 } },
    );
  });
});

describe("real session exit notification", () => {
  it("sends Session finished when a session genuinely exits with no viewer, and nothing when watched or stopped", async () => {
    const sent: string[] = [];
    await withSessions(async (s) => {
      const notifier = new NtfyNotifier({
        baseUrl: "http://127.0.0.1:2586",
        topic: "holt-topic1",
        publicOrigin: "https://holt.example.ts.net",
        token: new Secret(NTFY_TOKEN),
        logger: createLogger("info", createLogCapture().stream),
        fetchFn: async (_url, init) => {
          sent.push(String(init.body));
          return new Response(null, { status: 200 });
        },
      });
      const manager = s.restart({
        onFinished: (session) => {
          notifier.notifyInBackground({
            kind: "finished",
            sessionId: session.id,
            ...(session.key === null ? {} : { key: session.key }),
          });
        },
      });
      s.addItem(KEY);
      s.addItem(OTHER_KEY, { mode: "pair" });
      const thirdKey = "o/t#9";
      s.addItem(thirdKey);

      // Draft session with no viewer exits on its own -> "Session finished".
      const draftOutcome = await manager.start(
        { key: KEY, provider: "claude" },
        { actor: "owner" },
      );
      if (!draftOutcome.ok) throw new Error(draftOutcome.error);
      s.runner.exit(draftOutcome.session.id, 0);
      await manager.tick();
      await notifier.idle();
      expect(manager.get(draftOutcome.session.id)?.status).toBe("exited");
      expect(sent).toEqual(["Session finished"]);

      // Pair session with a viewer attached exits -> nothing sent.
      const pairOutcome = await manager.start(
        { key: OTHER_KEY, provider: "claude" },
        { actor: "owner" },
      );
      if (!pairOutcome.ok) throw new Error(pairOutcome.error);
      await manager.attachViewer(pairOutcome.session.id, "v1");
      s.runner.exit(pairOutcome.session.id, 0);
      await manager.tick();
      await notifier.idle();
      expect(manager.get(pairOutcome.session.id)?.status).toBe("exited");
      expect(sent).toEqual(["Session finished"]);

      // Draft session stopped by the owner -> nothing sent.
      const stoppedOutcome = await manager.start(
        { key: thirdKey, provider: "claude" },
        { actor: "owner" },
      );
      if (!stoppedOutcome.ok) throw new Error(stoppedOutcome.error);
      const stopResult = await manager.stop(stoppedOutcome.session.id, { actor: "owner" });
      expect(stopResult.ok).toBe(true);
      await manager.tick();
      await notifier.idle();
      expect(manager.get(stoppedOutcome.session.id)?.status).toBe("ended");
      expect(sent).toEqual(["Session finished"]);
    });
  });
});
