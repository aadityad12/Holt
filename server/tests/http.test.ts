import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createLogger, REDACT_PATHS } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { collectStatus } from "../src/status.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

function setup() {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("info", capture.stream);
  const app = buildApp({ db, logger });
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
    const { app, db } = setup();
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
    const { app, db } = setup();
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
      expect(status.database).toEqual({ state: "ok", schema_version: 1 });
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
    expect(incoming.req.headers["cookie"]).toBe("[Redacted]");
    expect(incoming.req.headers["authorization"]).toBe("[Redacted]");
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
    expect(capture.text().match(/\[Redacted\]/g)).toHaveLength(4);
  });

  it("lists the paths named in the issue", () => {
    expect(REDACT_PATHS).toContain("req.headers.cookie");
    expect(REDACT_PATHS).toContain("req.headers.authorization");
  });

  it("writes JSON lines with a level name", () => {
    const capture = createLogCapture();
    createLogger("info", capture.stream).info("hello");
    expect(capture.entries()[0]).toMatchObject({ level: "info", msg: "hello", service: "holt" });
  });
});
