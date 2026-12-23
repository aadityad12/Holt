import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createLogger, knownErrorCode, LOGGED_HEADERS, REDACT_PATHS } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { redact } from "../src/redact.js";
import { listenOnUnixSocket } from "../src/sockets.js";
import { collectStatus } from "../src/status.js";
import { createLogCapture, getOverSocket, makeTempDir } from "./helpers.js";

/** Code-shaped values that are on no list. None may reach a log line. */
const REVIEW_SAMPLES = [
  "ERR_REVIEW_SAMPLE",
  "SQLITE_REVIEW_SAMPLE",
  "HPE_REVIEW_SAMPLE",
  "FST_REVIEW_SAMPLE",
];

/**
 * An app with a database. `signedIn` lets every request through the sign-in
 * gate, standing in for a signed-in owner, so a test reaches its routes. Without
 * it the app has no sign-in dependencies and refuses everything but /healthz.
 */
function setup({ signedIn = true }: { signedIn?: boolean } = {}) {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("info", capture.stream);
  const app = buildApp(
    signedIn ? { db, logger, signInGate: async () => undefined } : { db, logger },
  );
  return { db, capture, app };
}

describe("GET /healthz", () => {
  it('returns exactly {"ok":true}', async () => {
    const { app, db } = setup();
    try {
      const response = await app.inject({ method: "GET", url: "/healthz" });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('{"ok":true}');
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("GET /api/status", () => {
  it("is not reachable without sign-in: every request is denied", async () => {
    const { app, db } = setup({ signedIn: false });
    try {
      for (const headers of [
        {},
        { cookie: "holt_session=anything" },
        { authorization: "Bearer anything" },
      ]) {
        const response = await app.inject({ method: "GET", url: "/api/status", headers });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "unauthorized" });
        expect(response.body).not.toContain("version");
        expect(response.body).not.toContain("database");
      }
    } finally {
      await app.close();
      db.close();
    }
  });

  it("denies other methods too", async () => {
    const { app, db } = setup({ signedIn: false });
    try {
      const response = await app.inject({ method: "POST", url: "/api/status" });
      expect([401, 404, 405]).toContain(response.statusCode);
      expect(response.body).not.toContain("uptime");
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("collectStatus", () => {
  it("reports version, uptime and database state", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      const status = collectStatus(db, 1_000, 66_500);
      expect(status.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(status.uptime_seconds).toBe(65);
      expect(status.database).toEqual({ state: "ok", schema_version: 17 });
    } finally {
      db.close();
    }
  });

  it("reports a database error when the database is closed", () => {
    const db = openDatabase(makeTempDir());
    db.close();
    expect(collectStatus(db, 0, 1000).database).toEqual({ state: "error" });
  });
});

describe("error handling", () => {
  it("does not leak error text or stack traces to the client", async () => {
    const { app, db, capture } = setup();
    app.get("/boom", () => {
      throw new Error("database path /var/lib/holt exploded");
    });
    app.get("/bad", () => {
      throw Object.assign(new Error("field x is wrong"), { statusCode: 400 });
    });
    try {
      const boom = await app.inject({ method: "GET", url: "/boom" });
      expect(boom.statusCode).toBe(500);
      expect(boom.json()).toEqual({ error: "internal_error" });
      expect(boom.body).not.toContain("exploded");

      const bad = await app.inject({ method: "GET", url: "/bad" });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toEqual({ error: "bad_request" });
    } finally {
      await app.close();
      db.close();
    }
    // The detail goes to the log instead.
    expect(capture.text()).toContain("exploded");
  });
});

describe("logging", () => {
  it("redacts the Cookie and Authorization headers in log output", async () => {
    const { app, db, capture } = setup();
    try {
      await app.inject({
        method: "GET",
        url: "/healthz",
        headers: {
          cookie: "__Host-holt_session=cookie-value-1234",
          authorization: "Bearer bearer-value-5678",
          "user-agent": "holt-test",
        },
      });
    } finally {
      await app.close();
      db.close();
    }

    const output = capture.text();
    expect(output).not.toContain("cookie-value-1234");
    expect(output).not.toContain("bearer-value-5678");

    const incoming = capture.entries().find((entry) => entry["msg"] === "incoming request") as {
      req: { headers: Record<string, string> };
    };
    expect(incoming.req.headers["cookie"]).toBe("[redacted]");
    expect(incoming.req.headers["authorization"]).toBe("[redacted]");
    // Other headers are still logged, so the redaction is selective.
    expect(incoming.req.headers["user-agent"]).toBe("holt-test");
  });

  it("drops the query string from the logged URL", async () => {
    const { app, db, capture } = setup();
    try {
      await app.inject({ method: "GET", url: "/healthz?code=abc123&token=xyz789" });
    } finally {
      await app.close();
      db.close();
    }
    expect(capture.text()).not.toContain("abc123");
    expect(capture.text()).not.toContain("xyz789");
    expect(capture.text()).toContain('"url":"/healthz"');
  });

  it("gives every request its own id and ignores a client-supplied one", async () => {
    const { app, db, capture } = setup();
    try {
      await app.inject({ method: "GET", url: "/healthz", headers: { "request-id": "forged" } });
      await app.inject({ method: "GET", url: "/healthz" });
    } finally {
      await app.close();
      db.close();
    }
    const ids = new Set(
      capture
        .entries()
        .filter((entry) => typeof entry["req"] === "object")
        .map((entry) => entry["reqId"]),
    );
    expect(ids.size).toBe(2);
    expect(ids.has("forged")).toBe(false);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it.each(["token", "secret", "password", "code"])("redacts any key named %s", (key) => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.info({ [key]: "value-top" }, "top level");
    logger.info({ body: { [key]: "value-nested" } }, "nested");
    logger.info({ a: { b: { [key]: "value-deep" } } }, "deeper");
    logger.info({ a: { b: { c: { [key]: "value-deepest" } } } }, "deepest");

    expect(capture.text()).not.toMatch(/value-(top|nested|deep|deepest)/);
    const entries = capture.entries();
    expect(entries).toHaveLength(4);
    expect(capture.text().match(/\[redacted\]/g)).toHaveLength(4);
  });

  it("lists the paths named in the issue", () => {
    expect(REDACT_PATHS).toContain("req.headers.cookie");
    expect(REDACT_PATHS).toContain("req.headers.authorization");
  });

  it("logs only allowlisted request headers, and Cookie and Authorization as [redacted]", async () => {
    const { app, db, capture } = setup();
    try {
      await app.inject({
        method: "GET",
        url: "/healthz",
        headers: {
          host: "holt.example.ts.net",
          "user-agent": "holt-test",
          "content-type": "application/json",
          origin: "https://holt.example.ts.net",
          referer:
            "https://holt.example.ts.net/page?code=referer-code-1111&token=referer-token-2222",
          cookie: "__Host-holt_session=cookie-value-1234",
          authorization: "Bearer bearer-value-5678",
          "proxy-authorization": "Basic proxy-value-9999",
          "x-api-key": "api-key-value-3333",
          "sec-websocket-protocol": "holt, ws-protocol-token-4444",
          "x-holt-token": "holt-token-value-7777",
        },
      });
    } finally {
      await app.close();
      db.close();
    }

    const output = capture.text();
    for (const leaked of [
      "cookie-value-1234",
      "bearer-value-5678",
      "proxy-value-9999",
      "api-key-value-3333",
      "ws-protocol-token-4444",
      "holt-token-value-7777",
      "referer-code-1111",
      "referer-token-2222",
    ]) {
      expect(output).not.toContain(leaked);
    }

    const incoming = capture.entries().find((entry) => entry["msg"] === "incoming request") as {
      req: { headers: Record<string, string> };
    };
    expect(Object.keys(incoming.req.headers).sort()).toEqual(
      [
        ...LOGGED_HEADERS.filter((name) => name !== "content-length"),
        "cookie",
        "authorization",
      ].sort(),
    );
    expect(incoming.req.headers["cookie"]).toBe("[redacted]");
    expect(incoming.req.headers["authorization"]).toBe("[redacted]");
    expect(incoming.req.headers["referer"]).toBe("https://holt.example.ts.net/page");
  });

  it("does not log a 404 URL or query string, and does not echo it back", async () => {
    const { app, db, capture } = setup();
    let response;
    try {
      response = await app.inject({
        method: "GET",
        url: "/no/such/route?token=query-token-1234&code=query-code-5678",
      });
    } finally {
      await app.close();
      db.close();
    }
    expect(response.statusCode).toBe(404);
    expect(response.body).toBe('{"error":"not_found"}');
    expect(capture.text()).not.toContain("query-token-1234");
    expect(capture.text()).not.toContain("query-code-5678");
    expect(capture.text()).toContain("/no/such/route");
    expect(capture.entries().some((entry) => entry["msg"] === "route not found")).toBe(true);
  });

  it("redacts secret keys at any depth, inside arrays, and survives cycles", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);

    let deep: Record<string, unknown> = { token: "deep-value-1" };
    for (let level = 0; level < 20; level += 1) {
      deep = { level: { ...deep } };
    }
    const cyclic: Record<string, unknown> = { password: "cycle-value-2", name: "loop" };
    cyclic["self"] = cyclic;

    logger.info(
      { deep, list: [{ secret: "array-value-3" }, [{ a: { code: "array-value-4" } }]] },
      "x",
    );
    logger.info({ cyclic }, "cycle");
    logger.info({ Token: "mixed-case-value-5" }, "case");

    expect(capture.text()).not.toMatch(/(deep|cycle|array|mixed-case)-value-\d/);
    const [first, second] = capture.entries();
    expect(first?.["list"]).toEqual([{ secret: "[redacted]" }, [{ a: { code: "[redacted]" } }]]);
    expect(second?.["cyclic"]).toMatchObject({
      password: "[redacted]",
      name: "loop",
      self: "[Circular]",
    });
  });

  it("redact leaves the input unchanged and replaces binary data", () => {
    const input = { nested: { token: "keep-me" }, bytes: Buffer.from("Authorization: secret") };
    const output = redact(input) as { nested: { token: string }; bytes: string };
    expect(input.nested.token).toBe("keep-me");
    expect(output.nested.token).toBe("[redacted]");
    expect(output.bytes).toBe("[Binary 21 bytes]");
  });

  it("always redacts `code`, and adds errno_code only for a known identifier on an Error", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.error({ err: Object.assign(new Error("odd"), { code: "K3MQ9XD4HTA7" }) }, "pairing");
    logger.error({ err: Object.assign(new Error("missing"), { code: "ENOENT" }) }, "errno");
    logger.error({ err: Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }) }, "sqlite");
    logger.error({ err: Object.assign(new Error("odd"), { code: "4/0AbCdEf-oauth-code" }) }, "c");
    logger.error({ err: Object.assign(new Error("odd"), { token: "err-token-1" }) }, "d");
    logger.error({ err: { code: "QTAX7M3K9DHE" } }, "plain");
    logger.info({ code: "plain-code-2" }, "g");

    const entries = capture.entries();
    const err = (index: number) => entries[index]?.["err"] as Record<string, unknown>;

    expect(err(0)["code"]).toBe("[redacted]");
    expect(err(0)).not.toHaveProperty("errno_code");

    expect(err(1)["code"]).toBe("[redacted]");
    expect(err(1)["errno_code"]).toBe("ENOENT");
    expect(err(2)["code"]).toBe("[redacted]");
    expect(err(2)["errno_code"]).toBe("SQLITE_BUSY");

    expect(err(3)["code"]).toBe("[redacted]");
    expect(err(3)).not.toHaveProperty("errno_code");

    expect(err(5)["code"]).toBe("[redacted]");
    expect(err(5)).not.toHaveProperty("errno_code");

    expect(entries[6]?.["code"]).toBe("[redacted]");
    expect(capture.text()).not.toMatch(
      /K3MQ9XD4HTA7|oauth-code|err-token-1|plain-code-2|QTAX7M3K9DHE/,
    );
  });

  it("keeps an unrecognized code-shaped error value out of the entire log line", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    for (const code of REVIEW_SAMPLES) {
      logger.error({ err: Object.assign(new Error("example"), { code }) });
    }
    logger.error({ err: Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }) });
    const text = capture.text();
    expect(text).toContain('"code":"[redacted]"');
    expect(text).toContain('"errno_code":"SQLITE_BUSY"');
    for (const code of REVIEW_SAMPLES) {
      expect(text).not.toContain(code);
    }
  });

  it("keeps the errno_code of real Fastify errors", async () => {
    const { app, db, capture } = setup();
    app.post("/echo", (request) => request.body);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/echo",
        headers: { "content-type": "application/json" },
        payload: '{"not json',
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
      db.close();
    }
    const failed = capture.entries().find((entry) => entry["msg"] === "request failed");
    expect(failed?.["err"]).toMatchObject({
      code: "[redacted]",
      errno_code: "FST_ERR_CTP_INVALID_JSON_BODY",
    });
  });

  it("keeps the errno_code of real SQLite errors", () => {
    const dir = makeTempDir();
    const thrown = (work: () => unknown): Error => {
      try {
        work();
      } catch (error) {
        return error as Error;
      }
      throw new Error("expected an error");
    };

    const notDb = join(dir, "not-a.db");
    writeFileSync(notDb, "this is not an SQLite database file, only some text\n".repeat(20));
    const notADatabase = thrown(() => new Database(notDb).pragma("user_version"));

    const dbPath = join(dir, "real.db");
    const writer = new Database(dbPath);
    writer.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    writer.prepare("INSERT INTO t VALUES ('a')").run();
    const duplicate = thrown(() => writer.prepare("INSERT INTO t VALUES ('a')").run());
    writer.close();
    const reader = new Database(dbPath, { readonly: true });
    const readOnly = thrown(() => reader.prepare("INSERT INTO t VALUES ('b')").run());
    reader.close();

    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    for (const err of [notADatabase, duplicate, readOnly]) {
      logger.error({ err }, "sqlite");
    }
    const codes = capture
      .entries()
      .map((entry) => (entry["err"] as Record<string, unknown>)["errno_code"]);
    expect(codes).toEqual(["SQLITE_NOTADB", "SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_READONLY"]);
  });

  it.each([
    ["ENOENT", true],
    ["EACCES", true],
    ["SQLITE_BUSY_RECOVERY", true],
    ["FST_ERR_BAD_URL", true],
    ["HPE_INVALID_METHOD", true],
    ["ERR_HTTP_REQUEST_TIMEOUT", true],
    ["ERR_STREAM_PREMATURE_CLOSE", true],
    ["FST_ERR_CTP_BODY_TOO_LARGE", true],
    ["FST_ERR_VALIDATION", true],
    ["HPE_INVALID_CHUNK_SIZE", true],
    ["HPE_CHUNK_EXTENSIONS_OVERFLOW", true],
    ["SQLITE_IOERR_SHORT_READ", true],
    ["SQLITE_CANTOPEN_ISDIR", true],
    ["SQLITE_BUSY_TIMEOUT", true],
    ["ERR_REVIEW_SAMPLE", false],
    ["SQLITE_REVIEW_SAMPLE", false],
    ["HPE_REVIEW_SAMPLE", false],
    ["FST_REVIEW_SAMPLE", false],
    ["FST_ERR_", false],
    ["HPE_", false],
    ["K3MQ9XD4HTA7", false],
    ["enoent", false],
    ["constructor", false],
    ["SQLITE_", false],
    ["SQLITE_BUSYNESS", false],
    ["ERR_" + "A".repeat(80), false],
  ])("knownErrorCode(%s) is %s", (code, known) => {
    expect(knownErrorCode(code)).toBe(known ? code : undefined);
  });

  it("knownErrorCode ignores values that are not strings", () => {
    expect(knownErrorCode(42)).toBeUndefined();
    expect(knownErrorCode(undefined)).toBeUndefined();
  });

  it("drops rawPacket from logged errors", () => {
    const capture = createLogCapture();
    const logger = createLogger("trace", capture.stream);
    const error = Object.assign(new Error("Parse Error"), {
      code: "HPE_INVALID_METHOD",
      rawPacket: Buffer.from("GARBAGE Authorization: Bearer packet-secret-1"),
    });
    logger.trace({ err: error }, "client error");
    expect(capture.text()).not.toContain("packet-secret-1");
    expect(capture.text()).not.toContain("rawPacket");
    expect(capture.text()).toContain("HPE_INVALID_METHOD");
  });

  it("writes JSON lines with a level name", () => {
    const capture = createLogCapture();
    createLogger("info", capture.stream).info("hello");
    expect(capture.entries()[0]).toMatchObject({ level: "info", msg: "hello", service: "holt" });
  });
});

describe("child logger bindings", () => {
  it("redacts secret keys in top-level, nested and chained child bindings", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);

    const child = logger.child({
      token: "child-token-1",
      nested: { password: "child-pass-2" },
      keep: "visible",
    });
    child.info("child");
    const grandchild = child.child({
      secret: "grand-secret-3",
      deeper: [{ a: { code: "grand-4" } }],
    });
    grandchild.info("grandchild");
    grandchild.child({ Password: "great-5" }).info("great-grandchild");

    expect(capture.text()).not.toMatch(/(child-token|child-pass|grand-secret|grand|great)-\d/);
    const [first, second, third] = capture.entries();
    expect(first).toMatchObject({
      token: "[redacted]",
      nested: { password: "[redacted]" },
      keep: "visible",
    });
    expect(second).toMatchObject({
      token: "[redacted]",
      secret: "[redacted]",
      deeper: [{ a: { code: "[redacted]" } }],
      keep: "visible",
    });
    expect(third).toMatchObject({ Password: "[redacted]", secret: "[redacted]" });
  });

  it("passes options through and survives bindings that are not plain objects", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    const quiet = logger.child({ part: "db" }, { level: "error" });
    quiet.info("hidden");
    quiet.error("shown");
    expect(capture.entries()).toHaveLength(1);
    expect(capture.entries()[0]).toMatchObject({ part: "db", msg: "shown" });
    expect(() => logger.child(undefined as never)).toThrow();
  });

  it("redacts bindings of Fastify's per-request logger and keeps reqId", async () => {
    const { app, db, capture } = setup();
    app.get("/with-child", (request) => {
      request.log
        .child({ token: "request-token-1", nested: { password: "request-pass-2" } })
        .info("from child");
      return { ok: true };
    });
    try {
      await app.inject({ method: "GET", url: "/with-child" });
    } finally {
      await app.close();
      db.close();
    }
    expect(capture.text()).not.toMatch(/request-(token|pass)-\d/);
    const line = capture.entries().find((entry) => entry["msg"] === "from child");
    expect(line).toMatchObject({ token: "[redacted]", nested: { password: "[redacted]" } });
    expect(line?.["reqId"]).toMatch(/^[0-9a-f-]{36}$/);
    const incoming = capture.entries().find((entry) => entry["msg"] === "incoming request");
    expect(incoming?.["reqId"]).toBe(line?.["reqId"]);
  });

  it("redacts bindings added with setBindings on the root, a child and a grandchild", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.setBindings({ token: "root-token-1", nested: { password: "root-pass-2" }, keep: "a" });
    logger.info("root");

    const child = logger.child({ part: "db" });
    child.setBindings({ secret: "child-secret-3", deeper: [{ code: "child-code-4" }] });
    child.info("child");

    const grandchild = child.child({ part: "tx" });
    grandchild.setBindings({ Password: "grand-pass-5" });
    grandchild.info("grandchild");

    expect(capture.text()).not.toMatch(/(root|child|grand)-(token|pass|secret|code)-\d/);
    const [first, second, third] = capture.entries();
    expect(first).toMatchObject({
      token: "[redacted]",
      nested: { password: "[redacted]" },
      keep: "a",
    });
    expect(second).toMatchObject({
      secret: "[redacted]",
      deeper: [{ code: "[redacted]" }],
      part: "db",
    });
    expect(third).toMatchObject({ Password: "[redacted]", part: "tx" });
  });

  describe("child options", () => {
    const attempts: [string, unknown][] = [
      ["redact: []", { redact: [] }],
      ["redact paths", { redact: { paths: ["nothing"] } }],
      ["a req serializer", { serializers: { req: (value: unknown) => value } }],
      ["an undefined err serializer", { serializers: { err: undefined } }],
      ["a token serializer", { serializers: { token: () => "visible-token-1" } }],
      ["a serializer that is not the logger's own", { serializers: { res: () => "x" } }],
      ["a log formatter", { formatters: { log: (object: object) => object } }],
      ["a bindings formatter", { formatters: { bindings: (bindings: object) => bindings } }],
      ["a level formatter", { formatters: { level: (label: string) => ({ lvl: label }) } }],
      [
        "a level formatter with customLevels",
        {
          formatters: { level: (label: string) => ({ level: label }) },
          customLevels: { audit: 35 },
        },
      ],
      ["customLevels", { customLevels: { audit: 35 } }],
      ["a mixin", { mixin: () => ({ token: "visible-token-2" }) }],
      ["hooks", { hooks: { logMethod: () => undefined } }],
      ["msgPrefix", { msgPrefix: "x " }],
      ["a symbol key", { [Symbol.for("pino.serializers")]: {} }],
      ["a redact option inherited from the prototype", Object.create({ redact: [] }) as object],
      [
        "a non-plain object",
        new (class Options {
          redact = [];
        })(),
      ],
      ["an array", []],
      ["a string", "info"],
    ];

    it.each(attempts)("refuses %s", (_label, options) => {
      const capture = createLogCapture();
      const logger = createLogger("info", capture.stream);
      expect(() => logger.child({ part: "db" }, options as never)).toThrow(TypeError);
      expect(() => logger.child({ part: "db" }).child({ more: 1 }, options as never)).toThrow(
        TypeError,
      );
      expect(capture.text()).toBe("");
    });

    it("does not take a member inherited from Object.prototype for one of the logger's serializers", () => {
      const logger = createLogger("info", createLogCapture().stream);
      // A parent with no serializers record of its own is compared against an
      // empty object, which inherits toString from Object.prototype.
      const bare = Object.create(logger, {
        [Symbol.for("pino.serializers")]: { value: undefined },
      }) as typeof logger;
      expect(() =>
        bare.child({}, { serializers: { toString: Object.prototype.toString } } as never),
      ).toThrow(/serializers\.toString would replace a log serializer/);
    });

    it("names the refused option and says why", () => {
      const logger = createLogger("info", createLogCapture().stream);
      expect(() => logger.child({}, { redact: [] })).toThrow(
        /option redact is not allowed, because it can bypass log redaction/,
      );
      expect(() => logger.child({}, { serializers: { err: undefined } } as never)).toThrow(
        /serializers\.err would replace a log serializer/,
      );
    });

    it("keeps redacting the cookie and authorization paths after a refused child", () => {
      const capture = createLogCapture();
      const logger = createLogger("info", capture.stream);
      expect(() => logger.child({}, { redact: [] })).toThrow(TypeError);
      const child = logger.child({ part: "db" });
      child.info(
        { req: { headers: { cookie: "session=c-1", authorization: "Bearer a-2" } } },
        "request",
      );
      expect(capture.text()).not.toMatch(/c-1|a-2/);
      expect(capture.entries()[0]).toMatchObject({
        req: { headers: { cookie: "[redacted]", authorization: "[redacted]" } },
      });
    });

    it("still accepts level", () => {
      const capture = createLogCapture();
      const logger = createLogger("info", capture.stream);
      const quiet = logger.child({ part: "db" }, { level: "warn" });
      quiet.info("hidden");
      quiet.warn("shown");
      const loud = logger.child({ part: "db" }, { level: "debug" });
      loud.debug("debug shown");
      // An empty options object and a missing one are fine too.
      logger.child({ a: 1 }, {}).info("empty options");
      logger.child({ a: 2 }, undefined).info("no options");
      expect(capture.entries().map((entry) => entry["msg"])).toEqual([
        "shown",
        "debug shown",
        "empty options",
        "no options",
      ]);
    });

    it("accepts the call Fastify makes when it wraps the logger", () => {
      const logger = createLogger("info", createLogCapture().stream);
      const own = (logger as unknown as Record<symbol, unknown>)[Symbol.for("pino.serializers")];
      // Fastify passes the logger's own serializers back, plus two keys set to undefined.
      expect(() =>
        logger.child({}, {
          logger: undefined,
          genReqId: undefined,
          serializers: { ...(own as object) },
        } as never),
      ).not.toThrow();
      expect(() => logger.child({}, { genReqId: () => "id" } as never)).toThrow(TypeError);
    });

    it("refuses options in Fastify's per-request logger too, and keeps logging redacted", async () => {
      const { app, db, capture } = setup();
      let refused = 0;
      app.get("/bypass", (request) => {
        for (const options of [
          { redact: [] },
          { serializers: { req: (value: unknown) => value } },
          { formatters: { log: (object: object) => object } },
        ]) {
          try {
            request.log.child({}, options as never);
          } catch (error) {
            if (error instanceof TypeError) {
              refused += 1;
            }
          }
        }
        return { ok: true };
      });
      try {
        await app.inject({
          method: "GET",
          url: "/bypass",
          headers: { cookie: "holt_session=request-cookie-1", authorization: "Bearer req-auth-2" },
        });
      } finally {
        await app.close();
        db.close();
      }
      expect(refused).toBe(3);
      expect(capture.text()).not.toMatch(/request-cookie-1|req-auth-2/);
      const incoming = capture.entries().find((entry) => entry["msg"] === "incoming request");
      const completed = capture.entries().find((entry) => entry["msg"] === "request completed");
      expect(incoming?.["reqId"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(completed?.["reqId"]).toBe(incoming?.["reqId"]);
      expect(incoming).toMatchObject({
        req: { headers: { cookie: "[redacted]", authorization: "[redacted]" } },
      });
      expect(completed).toMatchObject({ res: { statusCode: 200 } });
    });

    it("refuses a route's own log serializers when the route is registered", async () => {
      const { app, db } = setup();
      try {
        expect(() =>
          app.get("/serializers", { logSerializers: { req: (value: unknown) => value } }, () => ({
            ok: true,
          })),
        ).toThrow(/logSerializers is not allowed/);
      } finally {
        await app.close();
        db.close();
      }
    });
  });
});

/** Starts the app on a Unix socket, because inject() rewrites the request target. */
async function listening(app: ReturnType<typeof setup>["app"]): Promise<string> {
  await app.ready();
  const socket = join(makeTempDir(), "s.sock");
  await listenOnUnixSocket(app.server, socket);
  return socket;
}

describe("URL sanitizing in logs", () => {
  it("redacts token-shaped text in incoming request headers after sanitizing the Referer", async () => {
    const { app, db, capture } = setup();
    const token = ["ghp", "Q7x".repeat(10)].join("_");
    try {
      const response = await app.inject({
        method: "GET",
        url: "/healthz",
        headers: { "user-agent": `test/${token}`, referer: `https://example.org/${token}?q=omit` },
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
      db.close();
    }
    expect(capture.text().includes(token)).toBe(false);
    expect(capture.entries().find((entry) => entry["msg"] === "incoming request")).toMatchObject({
      req: {
        headers: { "user-agent": "test/[redacted]", referer: "https://example.org/[redacted]" },
      },
    });
  });

  it("logs only the path of an absolute-form request target (no userinfo, host or query)", async () => {
    const { app, db, capture } = setup();
    let response;
    try {
      const socket = await listening(app);
      response = await getOverSocket(
        socket,
        "http://user-name:pass-word-1@evil.example:8080/some/path?token=abs-token-2",
      );
    } finally {
      await app.close();
      db.close();
    }
    expect(response.status).toBe(404);
    expect(capture.text()).not.toMatch(/user-name|pass-word-1|evil\.example|abs-token-2|frag-3/);
    expect(
      capture
        .entries()
        .some((entry) => (entry["req"] as { url?: string } | undefined)?.url === "/some/path"),
    ).toBe(true);
    const notFound = capture.entries().find((entry) => entry["msg"] === "route not found");
    expect(notFound?.["path"]).toBe("/some/path");
  });

  it("keeps userinfo and fragment out of the log when the target is rejected as a bad URL", async () => {
    const { app, db, capture } = setup();
    let response;
    try {
      const socket = await listening(app);
      response = await getOverSocket(
        socket,
        "http://user-name:pass-word-1@evil.example/some/path?token=abs-token-2#frag-3",
      );
    } finally {
      await app.close();
      db.close();
    }
    expect(response.body).toMatch(/^\{"error":"(bad_request|not_found)"\}$/);
    expect(capture.text()).not.toMatch(/user-name|pass-word-1|evil\.example|abs-token-2|frag-3/);
  });

  it("logs a network-path target without its authority", async () => {
    const { app, db, capture } = setup();
    try {
      const socket = await listening(app);
      await getOverSocket(socket, "//user-name:pass-word-1@evil.example/x?token=net-token-2");
    } finally {
      await app.close();
      db.close();
    }
    expect(capture.text()).not.toMatch(/user-name|pass-word-1|evil\.example|net-token-2/);
  });

  it("logs a Referer as origin and path only: no userinfo, query or fragment", async () => {
    const { app, db, capture } = setup();
    try {
      await app.inject({
        method: "GET",
        url: "/healthz",
        headers: {
          referer:
            "https://ref-user:ref-pass-1@holt.example.ts.net:8443/page?code=ref-code-2#ref-frag-3",
        },
      });
      await app.inject({
        method: "GET",
        url: "/healthz",
        headers: { referer: "not a url ref-junk-4" },
      });
      await app.inject({
        method: "GET",
        url: "/healthz",
        headers: { referer: "javascript:ref-js-5" },
      });
    } finally {
      await app.close();
      db.close();
    }
    expect(capture.text()).not.toMatch(
      /ref-user|ref-pass-1|ref-code-2|ref-frag-3|ref-junk-4|ref-js-5/,
    );
    const incoming = capture.entries().filter((entry) => entry["msg"] === "incoming request") as {
      req: { headers: Record<string, string> };
    }[];
    expect(incoming[0]?.req.headers["referer"]).toBe("https://holt.example.ts.net:8443/page");
    // An unparseable or non-http Referer is dropped.
    expect(incoming[1]?.req.headers).not.toHaveProperty("referer");
    expect(incoming[2]?.req.headers).not.toHaveProperty("referer");
  });

  it("answers an undecodable URL with a fixed 400 body and logs no query string", async () => {
    const { app, db, capture } = setup();
    let response;
    try {
      const socket = await listening(app);
      response = await getOverSocket(socket, "/a%ZZ?token=PCTSECRET&code=PCTCODE");
    } finally {
      await app.close();
      db.close();
    }
    expect(response.status).toBe(400);
    expect(response.body).toBe('{"error":"bad_request"}');
    expect(response.body).not.toContain("PCTSECRET");
    expect(capture.text()).not.toMatch(/PCTSECRET|PCTCODE/);
    const line = capture.entries().find((entry) => entry["msg"] === "bad request");
    expect(line).toMatchObject({ method: "GET", path: "/a%ZZ", reason: "FST_ERR_BAD_URL" });
  });
});

describe("redactor robustness", () => {
  it("returns [Unreadable] for a toJSON that throws or cannot be read", () => {
    const throwing = {
      toJSON() {
        throw new Error("boom");
      },
    };
    const unreadable = {};
    Object.defineProperty(unreadable, "toJSON", {
      get() {
        throw new Error("getter boom");
      },
    });
    expect(redact(throwing)).toBe("[Unreadable]");
    expect(redact({ nested: unreadable, token: "x" })).toEqual({
      nested: "[Unreadable]",
      token: "[redacted]",
    });

    const capture = createLogCapture();
    createLogger("info", capture.stream).info({ throwing, unreadable }, "x");
    expect(capture.entries()[0]).toMatchObject({
      throwing: "[Unreadable]",
      unreadable: "[Unreadable]",
    });
  });

  it("redacts own enumerable properties of a Map or a Set", () => {
    const map = new Map([["a", 1]]);
    Object.assign(map, { token: "map-secret-1", info: "map-info" });
    const set = new Set([1]);
    Object.assign(set, { password: "set-secret-2" });
    expect(redact({ map, set })).toEqual({
      map: { token: "[redacted]", info: "map-info" },
      set: { password: "[redacted]" },
    });
  });

  it("does not throw when req or res is null or not an object", () => {
    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    logger.info({ req: null, res: null }, "nulls");
    logger.info({ req: "text", res: 5 }, "primitives");
    logger.info({ req: { url: 7, method: {}, headers: "x", socket: null }, res: {} }, "odd fields");
    const entries = capture.entries();
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ req: { headers: {} }, res: {} });
    expect(entries[2]).toMatchObject({ req: { url: "[unparseable]", headers: {} } });
  });
});

describe("/api path prefix", () => {
  it("answers 401 for a route registered at the root under /api/, or anywhere else", async () => {
    const { app, db } = setup({ signedIn: false });
    app.get("/elsewhere", async () => ({ leaked: true }));
    app.get("/api/x", async () => ({ leaked: true }));
    app.get("/api", async () => ({ leaked: true }));
    try {
      for (const url of [
        "/api/x",
        "/api",
        "/api/x?y=1",
        "/api/not-a-route",
        "/API/x",
        "/%61pi/x",
        "/elsewhere",
        "/not-a-route",
        "/audit",
        "/pair",
        "/pair.js",
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(401);
        expect(response.body).not.toContain("leaked");
      }
      expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    } finally {
      await app.close();
      db.close();
    }
  });
});
