import { createHash } from "node:crypto";
import {
  actionDispatchResponseSchema,
  pendingResponseSchema,
  type PendingResponse,
} from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { ACT_CONTRACT } from "../src/dispatch/contract.js";
import { NO_CREDENTIAL_ERROR } from "../src/dispatch/dispatcher.js";
import { buildApp, listRoutes } from "../src/http.js";
import { openDatabase } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { createLogger } from "../src/logger.js";
import { createLogCapture, makeTempDir } from "./helpers.js";
import { Secret } from "../src/credentials.js";
import { actRun, ORIGIN, START, TOKEN, withActions, type Harness } from "./dispatch-helpers.js";

const MINUTE = 60_000;
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

function sent(h: Harness, call = 0): Record<string, unknown> {
  return JSON.parse(String(h.github.mock.calls[call]![1].body)) as Record<string, unknown>;
}

function listed(response: { json: () => unknown }): PendingResponse["pending"] {
  return pendingResponseSchema.parse(response.json()).pending;
}

/** Every action of the contract, so the ones off by default can be tried. */
const ALL = ACT_CONTRACT.actions;

/** The invalid list of "validates the input" in oss-scout's worker/test/index.test.js. */
const WORKER_INVALID: [string, unknown][] = [
  ["not JSON", "not json"],
  ["an array", "[]"],
  ["null", "null"],
  ["no key", { action: "submit" }],
  ["no action", { key: "o/r#7" }],
  ["merge", { key: "o/r#7", action: "merge" }],
  ["an array action", { key: "o/r#7", action: ["submit"] }],
  ["a key with no number", { key: "o/r", action: "submit" }],
  ["a key with a letter number", { key: "o/r#x", action: "submit" }],
  ["a path key", { key: "../../x#1", action: "submit" }],
  ["a key with a newline", { key: "o/r#7\nfoo", action: "submit" }],
  ["a key with a command", { key: "o/r#7; rm -rf /", action: "submit" }],
  ["a numeric key", { key: 7, action: "submit" }],
  ["a 257-character title", { key: "o/r#7", action: "submit", title: "t".repeat(257) }],
  ["a numeric title", { key: "o/r#7", action: "submit", title: 5 }],
  ["a 60001-character body", { key: "o/r#7", action: "submit", body: "b".repeat(60001) }],
  ["a body whose base64 is too long", { key: "o/r#7", action: "submit", body: "b".repeat(50000) }],
  ["an object body", { key: "o/r#7", action: "submit", body: { x: 1 } }],
  ["a summary with no body", { key: "o/r#7", action: "summary" }],
  ["a numeric summary", { key: "o/r#7", action: "summary", body: 5 }],
  ["a two-line summary", { key: "o/r#7", action: "summary", body: "line one\nline two" }],
  ["a CRLF summary", { key: "o/r#7", action: "summary", body: "line one\r\nline two" }],
  ["a 201-character summary", { key: "o/r#7", action: "summary", body: "s".repeat(201) }],
  ["a feature key with no number", { key: "o/r", action: "feature" }],
  ["a pair key with a letter number", { key: "o/r#x", action: "pair" }],
  ["Prepare", { key: "o/r#7", action: "Prepare" }],
];

describe("POST /api/actions input checks (the Worker's vectors)", () => {
  // Every action enabled, so each vector fails for its own reason; then the defaults.
  it.each(WORKER_INVALID)("answers 400 to %s and calls nothing", async (_label, payload) => {
    for (const enabled of [ALL, undefined]) {
      await withActions(
        async (h) => {
          const response = await h.post(payload);
          expect(response.statusCode).toBe(400);
          expect(actionDispatchResponseSchema.parse(response.json())).toMatchObject({ ok: false });
          expect(h.github).not.toHaveBeenCalled();
          expect(h.tableRows()).toEqual([]);
          expect(h.rows()).toMatchObject([{ result: "refused" }]);
          expect(h.rows("action.dispatch_start")).toEqual([]);
          expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({
            body_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            run_id: null,
          });
        },
        enabled === undefined ? {} : { enabled },
      );
    }
  });

  it("says which check failed", async () => {
    await withActions(async (h) => {
      const error = async (payload: unknown) => (await h.post(payload)).json().error as string;
      expect(await error("not json")).toBe("bad JSON");
      expect(await error("")).toBe("bad JSON");
      expect(await error("[]")).toBe("expected a JSON object");
      expect(await error("7")).toBe("expected a JSON object");
      expect(await error({ key: "o/r", action: "later" })).toBe("bad key");
      expect(await error({ key: "o/r#7", action: "merge" })).toBe("bad action");
    });
  });

  it("answers 400 bad action to submit while it is not enabled, and to a name outside the contract", async () => {
    await withActions(
      async (h) => {
        for (const action of ["submit", "merge"]) {
          const response = await h.post({ key: "o/r#7", action });
          expect(response.statusCode).toBe(400);
          expect(response.json()).toEqual({ ok: false, error: "bad action" });
        }
        expect(h.github).not.toHaveBeenCalled();
      },
      { enabled: ["later", "merge"] },
    );
    await withActions(async (h) => {
      expect((await h.post({ key: "o/r#7", action: "merge" })).json()).toEqual({
        ok: false,
        error: "bad action",
      });
      expect(h.github).not.toHaveBeenCalled();
      const submit = await h.post({ key: "o/r#8", action: "submit", body: "A fix." });
      expect(submit.statusCode).toBe(200);
    });
  });

  it("answers 415 to a body that is not JSON by type", async () => {
    await withActions(async (h) => {
      for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
        const response = await h.post('{"key":"o/r#7","action":"later"}', {
          "content-type": type,
        });
        expect(response.statusCode, type).toBe(415);
      }
      expect(h.github).not.toHaveBeenCalled();
      expect(h.tableRows()).toEqual([]);
    });
  });

  it("answers 413 to a request over 200000 bytes, and records it", async () => {
    await withActions(async (h) => {
      const frame = JSON.stringify({ key: "o/r#7", action: "later", extra: "" });
      const exact = frame.replace('""', `"${"x".repeat(200_000 - frame.length)}"`);
      expect(Buffer.byteLength(exact)).toBe(200_000);
      const large = await h.post(`${exact} `);
      expect(large.statusCode).toBe(413);
      expect(large.headers["cache-control"]).toBe("no-store");
      expect(large.json()).toEqual({ ok: false, error: "request too large" });
      expect(h.github).not.toHaveBeenCalled();
      expect(h.rows()).toMatchObject([{ result: "refused", actor: "owner:phone" }]);
      expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({ reason: "request too large" });
      expect((await h.post(exact)).statusCode).toBe(200);
    });
  });

  it("counts bytes, not characters", async () => {
    await withActions(async (h) => {
      const response = await h.post({ key: "o/r#7", action: "later", body: "é".repeat(100_001) });
      expect(response.statusCode).toBe(413);
    });
  });

  it("leaves other request errors to the app's own handler", async () => {
    await withActions(async (h) => {
      const short = await h.post('{"key":"o/r#7"}', { "content-length": "3" });
      expect(short.statusCode).toBe(400);
      expect(short.json()).toEqual({ error: "bad_request" });
    });
    await withActions(async (h) => {
      vi.spyOn(h.store, "insert").mockImplementation(() => {
        throw new Error("disk gone");
      });
      const response = await h.post({ key: "o/r#7", action: "later" });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: "internal_error" });
      expect(h.github).not.toHaveBeenCalled();
    });
  });
});

describe("POST /api/actions dispatches", () => {
  it.each(["later", "skip", "pair", "unpair"])(
    "sends %s exactly as the Worker does",
    async (action) => {
      await withActions(async (h) => {
        const response = await h.post({ key: "o/r#7", action });
        expect(response.statusCode).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(actionDispatchResponseSchema.parse(response.json())).toEqual({
          ok: true,
          pending: {
            id: 1,
            key: "o/r#7",
            action,
            dispatched_at: "2026-12-01T00:00:00.000Z",
            run_id: null,
            run_url: null,
            status: "dispatched",
            finished_at: null,
            error: null,
          },
        });
        expect(h.github).toHaveBeenCalledOnce();
        const [url, init] = h.github.mock.calls[0]!;
        expect(url).toBe(
          "https://api.github.com/repos/someone/oss-scout-data/actions/workflows/act.yml/dispatches",
        );
        expect(init).toMatchObject({ method: "POST", redirect: "error" });
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.headers).toEqual({
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          "User-Agent": "holt",
          "X-GitHub-Api-Version": "2022-11-28",
        });
        expect(String(init.body)).toBe(
          `{"ref":"main","inputs":{"key":"o/r#7","action":"${action}",` +
            `"title":"","body_b64":"","dry_run":"false"}}`,
        );
        expect(Object.keys(sent(h)["inputs"] as object)).toEqual(ACT_CONTRACT.inputs);
      });
    },
  );

  it("sends a title and a UTF-8 body, and never a client's dry_run", async () => {
    await withActions(async (h) => {
      await h.post({
        key: "a-b/c.d_e#123",
        action: "later",
        title: "New title",
        body: "Body with ünïcode ✓",
        dry_run: "true",
        dryRun: true,
        inputs: { dry_run: "true" },
      });
      expect(sent(h)["inputs"]).toEqual({
        key: "a-b/c.d_e#123",
        action: "later",
        title: "New title",
        body_b64: b64("Body with ünïcode ✓"),
        dry_run: "false",
      });
    });
  });

  it.each(ACT_CONTRACT.no_text_actions)("ignores invalid title and body for %s", async (action) => {
    await withActions(
      async (h) => {
        const response = await h.post({ key: "o/r#7", action, title: 5, body: { x: 1 } });
        expect(response.statusCode).toBe(200);
        expect(sent(h)["inputs"]).toEqual({
          key: "o/r#7",
          action,
          title: "",
          body_b64: "",
          dry_run: "false",
        });
      },
      { enabled: ALL },
    );
  });

  it.each([["Fixes a crash for 10M installs"], ["ünï ✓"], ["s".repeat(200)], [""]])(
    "sends the summary %j as base64, without a title",
    async (line) => {
      await withActions(
        async (h) => {
          const response = await h.post({
            key: "o/r#7",
            action: "summary",
            title: "ignored",
            body: line,
          });
          expect(response.statusCode).toBe(200);
          expect(sent(h)["inputs"]).toEqual({
            key: "o/r#7",
            action: "summary",
            title: "",
            body_b64: b64(line),
            dry_run: "false",
          });
        },
        { enabled: ["summary"] },
      );
    },
  );

  it("records the signed-in session as the actor, whatever the request claims", async () => {
    await withActions(async (h) => {
      await h.post(
        { key: "o/r#7", action: "later", actor: "admin:root", user: "someone" },
        {
          "x-user": "intruder",
          "x-forwarded-user": "intruder",
          ["tailscale" + "-user-login"]: "intruder@example.com",
        },
      );
      for (const row of [...h.rows("action.dispatch_start"), ...h.rows()]) {
        expect(row.actor).toBe("owner:phone");
        expect(row.peer).toBe("100.64.0.2");
        expect(row.target).toBe("o/r#7");
        expect(row.detail).not.toContain("intruder");
      }
    });
  });
});

describe("sign-in and Origin on the action routes", () => {
  it("registers them", async () => {
    await withActions(async (h) => {
      await h.app.ready();
      const routes = listRoutes(h.app).map((route) => `${route.method} ${route.url}`);
      expect(routes).toEqual(expect.arrayContaining(["POST /api/actions", "GET /api/pending"]));
    });
  });

  it.each([
    ["no Origin", {}],
    ["another Origin", { origin: "https://evil.example" }],
    ["a look-alike Origin", { origin: `${ORIGIN}.evil.example` }],
    ["a null Origin", { origin: "null" }],
  ])("answers 403 to a POST with %s: no call, no row", async (_label, headers) => {
    await withActions(async (h) => {
      const response = await h.request({
        method: "POST",
        url: "/api/actions",
        headers: { ...headers, "content-type": "application/json" },
        payload: JSON.stringify({ key: "o/r#7", action: "later" }),
      });
      expect(response.statusCode).toBe(403);
      expect(h.github).not.toHaveBeenCalled();
      expect(h.tableRows()).toEqual([]);
    });
  });

  it("answers 401 without a session cookie: no call, no row", async () => {
    await withActions(async (h) => {
      const post = await h.app.inject({
        method: "POST",
        url: "/api/actions",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ key: "o/r#7", action: "later" }),
      });
      expect(post.statusCode).toBe(401);
      expect((await h.app.inject({ url: "/api/pending" })).statusCode).toBe(401);
      expect(h.github).not.toHaveBeenCalled();
      expect(h.tableRows()).toEqual([]);
      expect(h.rows()).toEqual([]);
      // Only the attempt to act is recorded, not the read.
      expect(h.rows("request.refused")).toHaveLength(1);
    });
  });

  it("records a 401, a 415 and a mismatched Content-Length on POST /api/actions", async () => {
    await withActions(async (h) => {
      const payload = JSON.stringify({ key: "o/r#7", action: "later" });
      const json = { origin: ORIGIN, "content-type": "application/json" };
      const unsigned = await h.app.inject({
        method: "POST",
        url: "/api/actions",
        headers: json,
        // Not JSON: a body that is never parsed cannot change the answer.
        payload: "{",
      });
      expect(unsigned.statusCode).toBe(401);
      const typed = await h.post(payload, { "content-type": "text/plain" });
      expect(typed.statusCode).toBe(415);
      const short = await h.post(payload, { "content-length": "3" });
      expect(short.statusCode).toBe(400);
      expect(short.json()).toEqual({ error: "bad_request" });

      expect(h.rows("request.refused").map((row) => JSON.parse(row.detail))).toEqual(
        [
          ["session", "no_session"],
          ["content_type", "not_json"],
        ].map(([check, reason]) => ({
          check,
          reason,
          method: "POST",
          route: "/api/actions",
          suppressed: 0,
        })),
      );
      expect(h.rows()).toMatchObject([{ result: "refused", actor: "owner:phone" }]);
      expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({ reason: "bad request" });
      expect(h.github).not.toHaveBeenCalled();
      expect(h.tableRows()).toEqual([]);
    });
  });

  it("never stores or repeats a key whose owner is a credential", async () => {
    await withActions(async (h) => {
      const secret = "loaded-owner-value-6620";
      new Secret(secret);
      const response = await h.post({ key: `${secret}/repo#1`, action: "later" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ ok: false, error: "bad key" });
      expect(h.github).not.toHaveBeenCalled();
      expect(h.tableRows()).toEqual([]);
      expect(h.rows()).toMatchObject([{ result: "refused", target: "[redacted]/repo#1" }]);
      const stored =
        response.body +
        h.logs() +
        JSON.stringify(h.db.prepare("SELECT * FROM audit").all()) +
        h.db.serialize().toString("latin1");
      expect(stored).not.toContain(secret);
    });
  });

  it("refuses a foreign Origin on GET /api/pending and never caches it", async () => {
    await withActions(async (h) => {
      const foreign = await h.request({
        url: "/api/pending",
        headers: { origin: "https://evil.example" },
      });
      expect(foreign.statusCode).toBe(403);
      for (const headers of [{}, { origin: ORIGIN }]) {
        const own = await h.request({ url: "/api/pending", headers });
        expect(own.statusCode).toBe(200);
        expect(own.headers["cache-control"]).toBe("no-store");
        expect(own.json()).toEqual({ pending: [] });
      }
    });
  });

  it("without sign-in details treats every Origin as foreign and names the actor owner", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    const dispatchAction = vi.fn(async () => ({
      ok: false as const,
      status: 409 as const,
      error: "busy",
    }));
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      actions: {
        dispatcher: { dispatchAction } as never,
        store: { list: () => [] } as never,
      },
    });
    try {
      expect(
        (await app.inject({ url: "/api/pending", headers: { origin: ORIGIN } })).statusCode,
      ).toBe(403);
      expect((await app.inject({ url: "/api/pending" })).statusCode).toBe(200);
      const post = await app.inject({
        method: "POST",
        url: "/api/actions",
        headers: { "content-type": "application/json" },
        payload: "{}",
      });
      expect(post.statusCode).toBe(409);
      expect(dispatchAction).toHaveBeenCalledWith({}, { actor: "owner", peer: "" });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("registers none of them without action services", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
    });
    try {
      expect((await app.inject({ url: "/api/pending" })).statusCode).toBe(404);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("GitHub failures", () => {
  it("answers 502 to a 403 with none of GitHub's text, and lets the owner retry", async () => {
    await withActions(async (h) => {
      h.answer(async () => new Response("secret detail from upstream", { status: 403 }));
      const response = await h.post({ key: "o/r#7", action: "later" });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ ok: false, error: "GitHub refused the request (403)" });
      expect(listed(await h.pending())).toMatchObject([
        {
          status: "failed",
          finished_at: "2026-12-01T00:00:00.000Z",
          error: "GitHub refused the request (403)",
        },
      ]);
      expect(h.rows()).toMatchObject([{ result: "error" }]);
      expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({
        pending_id: 1,
        reason: "GitHub refused the request (403)",
      });
      expect(h.logs() + JSON.stringify(h.rows())).not.toContain("secret detail");

      h.answer(async () => new Response(null, { status: 204 }));
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(200);
    });
  });

  it.each([
    [
      "a network error",
      () => new TypeError(`fetch failed near Bearer ${TOKEN}`),
      "could not reach GitHub: fetch failed near Bearer [redacted]",
    ],
    [
      "a timeout",
      () => Object.assign(new Error("aborted"), { name: "TimeoutError" }),
      "GitHub did not answer in time",
    ],
  ])("keeps the item reserved after %s, and finds the run", async (_label, failure, reason) => {
    await withActions(async (h) => {
      h.answer(async () => {
        throw failure();
      });
      const poll = vi.spyOn(h.runs, "pollNow");
      const response = await h.post({ key: "o/r#7", action: "later" });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({
        ok: false,
        error: "GitHub did not confirm the request; check GitHub",
      });
      expect(poll).toHaveBeenCalledOnce();
      expect(h.tableRows()).toMatchObject([{ status: "dispatched", finished_at: null }]);
      expect(h.rows()).toMatchObject([{ result: "error" }]);
      expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({ pending_id: 1, reason });
      expect(h.logs() + response.body + JSON.stringify(h.rows())).not.toContain(TOKEN);

      h.answer(async () => new Response(null, { status: 204 }));
      const retry = await h.post({ key: "o/r#7", action: "later" });
      expect(retry.statusCode).toBe(409);
      expect(h.github).toHaveBeenCalledOnce();

      // GitHub had started it after all.
      h.setRuns([actRun({ status: "completed", conclusion: "success" })]);
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([{ status: "succeeded", run_id: 100 }]);
      expect(h.sync).toHaveBeenCalledOnce();
    });
  });

  it("keeps the item reserved after a 504, and finds the run", async () => {
    await withActions(async (h) => {
      h.answer(async () => new Response("secret detail from upstream", { status: 504 }));
      const poll = vi.spyOn(h.runs, "pollNow");
      const response = await h.post({ key: "o/r#7", action: "later" });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toEqual({ ok: false, error: "GitHub refused the request (504)" });
      expect(poll).toHaveBeenCalledOnce();
      expect(h.tableRows()).toMatchObject([{ status: "dispatched", finished_at: null }]);
      expect(h.rows()).toMatchObject([{ result: "error" }]);
      expect(JSON.parse(h.rows()[0]!.detail)).toMatchObject({
        pending_id: 1,
        reason: "GitHub refused the request (504)",
      });
      expect(h.logs() + response.body + JSON.stringify(h.rows())).not.toContain("secret detail");

      h.answer(async () => new Response(null, { status: 204 }));
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(409);
      expect(h.github).toHaveBeenCalledOnce();

      h.setRuns([actRun({ status: "in_progress" })]);
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([{ status: "running", run_id: 100 }]);
    });
  });

  it("times out an unconfirmed dispatch that GitHub never started", async () => {
    await withActions(async (h) => {
      h.answer(async () => {
        throw new Error("socket hang up");
      });
      await h.post({ key: "o/r#7", action: "later" });
      h.advance(30 * MINUTE);
      expect(listed(await h.pending())).toMatchObject([
        { status: "timed_out", error: "check GitHub" },
      ]);
    });
  });

  it("answers 503 without the github-dispatch credential, and records no pending row", async () => {
    await withActions(
      async (h) => {
        const response = await h.post({ key: "o/r#7", action: "later" });
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({
          ok: false,
          error: NO_CREDENTIAL_ERROR,
        });
        expect(h.github).not.toHaveBeenCalled();
        expect(h.tableRows()).toEqual([]);
        expect(h.rows()).toMatchObject([{ result: "error" }]);
      },
      { credential: undefined },
    );
  });

  it("sends nothing when the audit log cannot be written first", async () => {
    await withActions(
      async (h) => {
        const response = await h.post({ key: "o/r#7", action: "later" });
        expect(response.statusCode).toBe(503);
        expect(response.json().error).toBe(
          "the audit log could not be written, so nothing was sent",
        );
        expect(h.github).not.toHaveBeenCalled();
        expect(h.tableRows()).toEqual([]);
      },
      {
        wrapAudit: (audit) => (entry) =>
          entry.action === "action.dispatch_start" ? { ok: false } : audit(entry),
      },
    );
  });
});

describe("pending actions over HTTP", () => {
  it("answers 409 while the item has an unfinished action, with no second call", async () => {
    await withActions(async (h) => {
      let release!: (response: Response) => void;
      h.answer(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      );
      const first = h.post({ key: "o/r#7", action: "later" });
      await vi.waitFor(() => expect(h.github).toHaveBeenCalledOnce());
      // The row is written before GitHub is asked.
      expect(h.tableRows()).toMatchObject([{ key: "o/r#7", status: "dispatched" }]);
      const second = await h.post({ key: "o/r#7", action: "skip" });
      expect(second.statusCode).toBe(409);
      expect(second.json()).toEqual({
        ok: false,
        error: "an action is already running for this item",
      });
      release(new Response(null, { status: 204 }));
      expect((await first).statusCode).toBe(200);
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(409);
      expect(h.github).toHaveBeenCalledOnce();
      expect(h.tableRows()).toHaveLength(1);
      expect(h.rows().map((row) => row.result)).toEqual(["refused", "ok", "refused"]);

      h.answer(async () => new Response(null, { status: 204 }));
      expect((await h.post({ key: "o/r#8", action: "later" })).statusCode).toBe(200);
    });
  });

  it("polls the runs right after a dispatch, and faster until it ends", async () => {
    await withActions(async (h) => {
      expect(h.runs.getSnapshot().poll_interval_seconds).toBe(60);
      const poll = vi.spyOn(h.runs, "pollNow");
      await h.post({ key: "o/r#7", action: "later" });
      expect(poll).toHaveBeenCalledOnce();
      expect(h.runs.getSnapshot().poll_interval_seconds).toBe(15);
    });
  });

  it("goes dispatched, running, succeeded, and syncs once", async () => {
    await withActions(async (h) => {
      await h.post({ key: "o/r#7", action: "later" });
      h.setRuns([actRun({ status: "in_progress" })]);
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([
        { status: "running", run_id: 100, run_url: "https://github.com/o/r/actions/runs/100" },
      ]);
      expect(h.sync).not.toHaveBeenCalled();

      h.advance(2 * MINUTE);
      h.setRuns([actRun({ status: "completed", conclusion: "success" })]);
      await h.poll();
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([
        { status: "succeeded", finished_at: "2026-12-01T00:02:00.000Z", error: null },
      ]);
      expect(h.sync).toHaveBeenCalledOnce();
    });
  });

  it("keeps a failed run listed with its link", async () => {
    await withActions(async (h) => {
      await h.post({ key: "o/r#7", action: "later" });
      h.setRuns([actRun({ status: "completed", conclusion: "failure" })]);
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([
        {
          status: "failed",
          run_url: "https://github.com/o/r/actions/runs/100",
          error: "workflow failure",
        },
      ]);
      expect(h.sync).not.toHaveBeenCalled();
    });
  });

  it("times out after 30 minutes with no run, says check GitHub, and drops it a day later", async () => {
    await withActions(async (h) => {
      await h.post({ key: "o/r#7", action: "later" });
      h.advance(30 * MINUTE - 1);
      expect(listed(await h.pending())).toMatchObject([{ status: "dispatched" }]);
      h.advance(1);
      expect(listed(await h.pending())).toMatchObject([
        { status: "timed_out", error: "check GitHub", finished_at: "2026-12-01T00:30:00.000Z" },
      ]);
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(200);
      expect(listed(await h.pending()).map((row) => row.id)).toEqual([2, 1]);

      h.advance(24 * 60 * MINUTE + 1);
      // The second one has timed out only now, so it is the one still listed.
      expect(listed(await h.pending()).map((row) => row.id)).toEqual([2]);
    });
  });

  it("lets a POST through once the earlier action is 30 minutes old", async () => {
    await withActions(async (h) => {
      await h.post({ key: "o/r#7", action: "later" });
      h.advance(30 * MINUTE);
      expect((await h.post({ key: "o/r#7", action: "skip" })).statusCode).toBe(200);
      expect(h.tableRows().map((row) => row["status"])).toEqual(["timed_out", "dispatched"]);
    });
  });
});

describe("the data sync after a run", () => {
  it("answers 409 for the item until the sync has ended", async () => {
    await withActions(async (h) => {
      let release!: () => void;
      h.sync.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      await h.post({ key: "o/r#7", action: "later" });
      h.setRuns([actRun({ status: "completed", conclusion: "success" })]);
      await h.poll();
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(409);
      expect(listed(await h.pending())).toMatchObject([{ status: "running", run_id: 100 }]);
      expect(h.sync).toHaveBeenCalledOnce();

      release();
      await vi.waitFor(() => expect(h.tableRows()[0]!["status"]).toBe("succeeded"));
      expect((await h.post({ key: "o/r#7", action: "later" })).statusCode).toBe(200);
    });
  });
});

describe("a dry run next to a real action", () => {
  const request = { key: "o/r#7", action: "later" };
  const dryRun = { actor: "admin:me", dryRun: true };

  it("refuses a real action while the dry run is unfinished", async () => {
    await withActions(async (h) => {
      expect(await h.dispatcher.dispatchAction(request, dryRun)).toMatchObject({ ok: true });
      expect((await h.post(request)).statusCode).toBe(409);
      h.setRuns([actRun({ status: "in_progress" })]);
      await h.poll();
      expect((await h.post(request)).statusCode).toBe(409);
      expect(h.github).toHaveBeenCalledOnce();
      expect(h.tableRows()).toMatchObject([{ dry_run: 1, status: "running", run_id: 100 }]);
      expect(listed(await h.pending())).toEqual([]);
    });
  });

  it("never gives the finished dry run's run to a later real action", async () => {
    await withActions(async (h) => {
      await h.dispatcher.dispatchAction(request, dryRun);
      const dry = actRun({ id: 100, status: "completed", conclusion: "success" });
      h.setRuns([dry]);
      await h.poll();
      expect(h.sync).not.toHaveBeenCalled();

      // Soon enough that the dry run's run is within the clock slack.
      h.advance(2_000);
      expect((await h.post(request)).statusCode).toBe(200);
      await h.poll();
      expect(h.tableRows()).toMatchObject([
        { dry_run: 1, status: "succeeded", run_id: 100 },
        { dry_run: 0, status: "dispatched", run_id: null },
      ]);
      expect(listed(await h.pending()).map((row) => row.id)).toEqual([2]);

      const real = actRun({
        id: 101,
        created_at: new Date(START + 3_000).toISOString(),
        status: "in_progress",
      });
      h.setRuns([real, dry]);
      await h.poll();
      expect(listed(await h.pending())).toMatchObject([{ id: 2, status: "running", run_id: 101 }]);
    });
  });
});

describe("the audit log of runs", () => {
  it.each([
    ["succeeded", "success", "ok", undefined],
    ["failed", "failure", "error", "workflow failure"],
    ["timed_out", null, "error", "check GitHub"],
  ])("holds the run and the end of a %s action", async (status, conclusion, result, reason) => {
    await withActions(async (h) => {
      await h.post({ key: "o/r#7", action: "later" });
      h.setRuns([actRun({ status: "in_progress" })]);
      await h.poll();
      if (conclusion === null) {
        h.advance(30 * MINUTE);
      } else {
        h.setRuns([actRun({ status: "completed", conclusion })]);
      }
      await h.poll();
      await vi.waitFor(() => expect(h.rows("action.run_finished")).toHaveLength(1));
      const base = { pending_id: 1, key: "o/r#7", action: "later", run_id: 100, dry_run: false };
      const system = { actor: "system", peer: "local", target: "o/r#7" };
      const [matched] = h.rows("action.run_matched");
      expect(h.rows("action.run_matched")).toHaveLength(1);
      expect(matched).toMatchObject({ ...system, result: "ok" });
      expect(JSON.parse(matched!.detail)).toEqual({ ...base, status: "running" });
      const [finished] = h.rows("action.run_finished");
      expect(finished).toMatchObject({ ...system, result });
      expect(JSON.parse(finished!.detail)).toEqual({
        ...base,
        status,
        ...(reason === undefined ? {} : { reason }),
      });
    });
  });
});

describe("the audit log and secrets", () => {
  it("records lengths and a digest of the body, never the body or title", async () => {
    await withActions(async (h) => {
      const title = "private-title-words";
      const body = "private-body-words ✓";
      await h.post({ key: "o/r#7", action: "later", title, body });
      await h.post({ key: "o/r#7", action: "later", title, body });
      await h.post({ key: "o/r#8", action: "merge", title, body });
      const expected = {
        body_sha256: sha256(body),
        title_length: title.length,
        body_length: body.length,
      };
      const [start] = h.rows("action.dispatch_start");
      expect(JSON.parse(start!.detail)).toEqual({
        ...expected,
        key: "o/r#7",
        action: "later",
        pending_id: 1,
      });
      expect(h.rows().map((row) => [row.result, JSON.parse(row.detail)])).toEqual([
        ["ok", { ...expected, key: "o/r#7", action: "later", run_id: null, pending_id: 1 }],
        [
          "refused",
          {
            ...expected,
            key: "o/r#7",
            action: "later",
            run_id: null,
            reason: "an action is already running for this item",
          },
        ],
        [
          "refused",
          { ...expected, key: "o/r#8", action: "merge", run_id: null, reason: "bad action" },
        ],
      ]);
      const everything =
        h.logs() +
        JSON.stringify(h.db.prepare("SELECT * FROM audit").all()) +
        JSON.stringify(h.tableRows());
      expect(everything).not.toContain("private-body-words");
      expect(everything).not.toContain("private-title-words");
    });
  });

  it("bounds what a caller can put in a row, so the digest is never cut off", async () => {
    await withActions(async (h) => {
      const hostile = '"\\'.repeat(2_000);
      await h.post({ key: hostile, action: hostile, title: hostile, body: hostile });
      await h.post({ key: "é\u0000\n", action: 5, title: 5, body: [] });
      const [first, second] = h.rows().map((row) => JSON.parse(row.detail));
      expect(first).not.toHaveProperty("_truncated");
      expect(first).not.toHaveProperty("_dropped");
      expect(first.body_sha256).toBe(sha256(hostile));
      expect(first.key).toHaveLength(140);
      expect(first.action).toHaveLength(32);
      expect(second).toEqual({
        body_sha256: sha256(""),
        key: "???",
        action: "",
        title_length: 0,
        body_length: 0,
        run_id: null,
        reason: "bad key",
      });
    });
  });

  it("never lets the credential reach a response, a log, the audit table or a pending row", async () => {
    await withActions(async (h) => {
      const bodies: string[] = [];
      // A client that sends the value itself, in every field.
      bodies.push((await h.post({ key: TOKEN, action: TOKEN, title: TOKEN, body: TOKEN })).body);
      h.answer(async () => new Response(`echo ${TOKEN}`, { status: 401 }));
      bodies.push((await h.post({ key: "o/r#1", action: "later" })).body);
      h.answer(async () => {
        throw new Error(`invalid header value "Bearer ${TOKEN}"`);
      });
      bodies.push((await h.post({ key: "o/r#2", action: "later" })).body);
      h.answer(async () => new Response(null, { status: 204 }));
      bodies.push((await h.post({ key: "o/r#3", action: "later" })).body);
      bodies.push((await h.pending()).body);
      const everything =
        bodies.join("") +
        h.logs() +
        JSON.stringify(h.db.prepare("SELECT * FROM audit").all()) +
        JSON.stringify(h.tableRows());
      expect(everything).toContain("[redacted]");
      expect(everything).not.toContain(TOKEN);
      for (const row of h.rows()) {
        expect(JSON.parse(row.detail).body_sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    });
  });
});
