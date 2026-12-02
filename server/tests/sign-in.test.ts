import { describe, expect, it } from "vitest";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { createAudit, type AuditRow } from "../src/audit.js";
import { AUDIT_PAGE_CSP } from "../src/audit-routes.js";
import { formatPairingCode } from "../src/auth/codes.js";
import {
  createPairingCode,
  PAIRING_CODE_TTL_MS,
  PAIRING_LOCKOUT_MS,
  PAIRING_WINDOW_MS,
} from "../src/auth/pairing.js";
import { sessionOf } from "../src/auth/rules.js";
import {
  LAST_SEEN_WRITE_MS,
  revokeAllSessions,
  revokeSession,
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE,
  SESSION_IDLE_MS,
} from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { CONTENT_SECURITY_POLICY } from "../src/security-headers.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody, type FakeLocalApi } from "./fake-localapi.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const OTHER = "100.64.0.3";
const TAGGED = "100.64.0.4";
const BOX = "100.64.0.1";
const START = Date.parse("2026-11-29T08:00:00.000Z");

interface SignIn {
  app: HoltApp;
  db: Db;
  fake: FakeLocalApi;
  /** Moves the shared clock forward. */
  advance: (ms: number) => void;
  /** A fresh pairing code, as holt-admin pair prints it. */
  newCode: () => string;
  /** POST /api/pair from the owner's phone with the right Origin. */
  pair: (body: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  /** Pairs and returns the Cookie header value for the new session. */
  signIn: () => Promise<string>;
  /** A request from the owner's phone (identity passes) with extra headers. */
  request: (options: InjectOptions & { url: string }) => Promise<LightMyRequestResponse>;
  rows: () => AuditRow[];
}

async function withSignIn(test: (s: SignIn) => Promise<void>): Promise<void> {
  const fake = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${OTHER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
      [`${TAGGED}:0`]: whoisBody("tagged-devices", { tags: ["tag:server"], stableId: "nTAG" }),
    },
  });
  const db = openDatabase(makeTempDir());
  migrate(db);
  let clock = START;
  const now = (): number => clock;
  const logger = createLogger("info", createLogCapture().stream);
  const audit = createAudit({ db, logger, now: () => new Date(clock) });
  const identity = createTailnetIdentity({
    ownerLogin: OWNER_LOGIN,
    socketPath: fake.socketPath,
    now,
  });
  const app = buildApp({ db, logger, signIn: { publicOrigin: ORIGIN, identity, audit, now } });
  const request: SignIn["request"] = (options) =>
    app.inject({
      ...options,
      headers: { "x-forwarded-for": PHONE, ...(options.headers as Record<string, string>) },
    });
  const pair: SignIn["pair"] = (body, headers = {}) =>
    request({
      method: "POST",
      url: "/api/pair",
      headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
      payload: JSON.stringify(body),
    });
  const s: SignIn = {
    app,
    db,
    fake,
    advance: (ms) => {
      clock += ms;
    },
    newCode: () => formatPairingCode(createPairingCode(db, audit, "admin:test", {}, clock).code),
    pair,
    signIn: async () => {
      const response = await pair({ code: s.newCode(), device_label: "phone" });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers["set-cookie"]);
      return cookie.split(";")[0] ?? "";
    },
    request,
    rows: () => db.prepare("SELECT * FROM audit ORDER BY id").all() as AuditRow[],
  };
  try {
    await test(s);
  } finally {
    await app.close();
    db.close();
    await fake.close();
  }
}

describe("identity", () => {
  it("lets the owner's login through to the cookie check", async () => {
    await withSignIn(async (s) => {
      const response = await s.request({ url: "/api/status" });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "unauthorized" });
    });
  });

  it.each([
    ["another login", { "x-forwarded-for": OTHER }],
    ["a node with no user (tagged)", { "x-forwarded-for": TAGGED }],
    ["the box's own tailnet address", { "x-forwarded-for": BOX }],
    ["an address whois does not know", { "x-forwarded-for": "100.64.0.99" }],
    ["no X-Forwarded-For", {}],
    ["a forwarded list", { "x-forwarded-for": `${PHONE}, ${PHONE}` }],
    [
      "forged Tailscale-User-Login headers",
      { "x-forwarded-for": OTHER, "tailscale-user-login": OWNER_LOGIN },
    ],
  ])("answers 403 to %s, even with a valid cookie", async (_label, headers) => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      for (const url of ["/api/status", "/audit", "/pair", "/pair.js", "/not-a-route"]) {
        const response = await s.app.inject({ url, headers: { ...headers, cookie } });
        expect(response.statusCode, url).toBe(403);
        expect(response.json()).toEqual({ error: "forbidden" });
      }
      const pairing = await s.app.inject({
        method: "POST",
        url: "/api/pair",
        headers: { ...headers, origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ code: s.newCode() }),
      });
      expect(pairing.statusCode).toBe(403);
    });
  });

  it("leaves /healthz open to everyone", async () => {
    await withSignIn(async (s) => {
      const response = await s.app.inject({ url: "/healthz" });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('{"ok":true}');
    });
  });
});

describe("the session cookie", () => {
  it("answers 401 without a cookie, with a wrong one, and with a malformed one", async () => {
    await withSignIn(async (s) => {
      await s.signIn();
      const wrongSecret = "A".repeat(43);
      for (const cookie of [
        undefined,
        `${SESSION_COOKIE}=${wrongSecret}`,
        `${SESSION_COOKIE}=short`,
        `holt_session=${wrongSecret}`,
      ]) {
        const headers: Record<string, string> = cookie === undefined ? {} : { cookie };
        for (const url of ["/api/status", "/api/audit", "/audit", "/not-a-route"]) {
          const response = await s.request({ url, headers });
          expect(response.statusCode, `${url} ${String(cookie)}`).toBe(401);
          expect(response.json()).toEqual({ error: "unauthorized" });
        }
      }
    });
  });

  it("opens the signed-in routes, the audit log from #5 included", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      for (const url of ["/api/status", "/api/audit", "/audit"]) {
        const response = await s.request({ url, headers: { cookie: `other=1; ${cookie}` } });
        expect(response.statusCode, url).toBe(200);
      }
      const page = await s.request({ url: "/audit", headers: { cookie } });
      expect(page.body).toContain("pair.ok");
      expect((await s.request({ url: "/nope", headers: { cookie } })).statusCode).toBe(404);
    });
  });

  it("refuses a cookie that is sent twice", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      const response = await s.request({
        url: "/api/status",
        headers: { cookie: `${cookie}; ${cookie}` },
      });
      expect(response.statusCode).toBe(401);
    });
  });

  it("sets the cookie HttpOnly, Secure, SameSite=Strict, Path=/ and without Domain", async () => {
    await withSignIn(async (s) => {
      const response = await s.pair({ code: s.newCode(), device_label: "phone" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ paired: true });
      const header = String(response.headers["set-cookie"]);
      const [pair, ...attributes] = header.split(";").map((part) => part.trim());
      expect(pair).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}$`));
      expect(attributes.sort()).toEqual(
        ["HttpOnly", "Max-Age=7776000", "Path=/", "SameSite=Strict", "Secure"].sort(),
      );
      expect(header.toLowerCase()).not.toContain("domain");
    });
  });

  it("ends after 30 idle days and after 90 days in all, and records use at most once a minute", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      const lastSeen = (): unknown =>
        s.db.prepare("SELECT last_seen_at FROM sessions").pluck().get();
      const first = lastSeen();
      s.advance(LAST_SEEN_WRITE_MS - 1);
      expect((await s.request({ url: "/api/status", headers: { cookie } })).statusCode).toBe(200);
      expect(lastSeen()).toBe(first);
      s.advance(1);
      expect((await s.request({ url: "/api/status", headers: { cookie } })).statusCode).toBe(200);
      expect(lastSeen()).not.toBe(first);

      // Used every 29 days, it lives until 90 days after it was created.
      let age = LAST_SEEN_WRITE_MS;
      while (age + 29 * 24 * 3600 * 1000 < SESSION_ABSOLUTE_MS) {
        s.advance(29 * 24 * 3600 * 1000);
        age += 29 * 24 * 3600 * 1000;
        expect((await s.request({ url: "/api/status", headers: { cookie } })).statusCode).toBe(200);
      }
      s.advance(SESSION_ABSOLUTE_MS - age);
      expect((await s.request({ url: "/api/status", headers: { cookie } })).statusCode).toBe(401);

      const idle = await s.signIn();
      s.advance(SESSION_IDLE_MS - 1);
      expect((await s.request({ url: "/api/status", headers: { cookie: idle } })).statusCode).toBe(
        200,
      );
      s.advance(SESSION_IDLE_MS);
      expect((await s.request({ url: "/api/status", headers: { cookie: idle } })).statusCode).toBe(
        401,
      );
    });
  });

  it("stops working at once when revoked", async () => {
    await withSignIn(async (s) => {
      const first = await s.signIn();
      const second = await s.signIn();
      const ok = async (cookie: string): Promise<number> =>
        (await s.request({ url: "/api/status", headers: { cookie } })).statusCode;
      expect(await ok(first)).toBe(200);
      expect(revokeSession(s.db, 1, START)).toBe(true);
      expect(await ok(first)).toBe(401);
      expect(await ok(second)).toBe(200);
      expect(revokeAllSessions(s.db, START)).toBe(1);
      expect(await ok(second)).toBe(401);
    });
  });
});

describe("pairing", () => {
  it("serves a static page whose only script is same-origin", async () => {
    await withSignIn(async (s) => {
      const page = await s.request({ url: "/pair" });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.body).toContain('<script src="/pair.js" defer></script>');
      // No inline script: every <script> has a src.
      expect(page.body.match(/<script/g)).toHaveLength(1);
      expect(page.body).not.toMatch(/\son[a-z]+=/i);
      expect(page.body.match(/<input /g)).toHaveLength(2);
      const script = await s.request({ url: "/pair.js" });
      expect(script.statusCode).toBe(200);
      expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(script.body).toContain('fetch("/api/pair"');
      expect(script.body).not.toContain("innerHTML");
    });
  });

  it("accepts the code in any case, with or without dashes, and with look-alike letters", async () => {
    await withSignIn(async (s) => {
      const variants = [
        (code: string) => code,
        (code: string) => code.toLowerCase(),
        (code: string) => code.replace(/-/g, ""),
        (code: string) => ` ${code.replace(/-/g, " ")} `,
        (code: string) => code.replace(/1/g, "l").replace(/0/g, "O"),
      ];
      for (const variant of variants) {
        const response = await s.pair({ code: variant(s.newCode()), device_label: "x" });
        expect(response.statusCode).toBe(200);
      }
    });
  });

  it("fails the same way for a wrong, an expired, a reused and a malformed code", async () => {
    await withSignIn(async (s) => {
      const reused = s.newCode();
      expect((await s.pair({ code: reused })).statusCode).toBe(200);
      const expired = s.newCode();
      s.advance(PAIRING_CODE_TTL_MS);
      const wrong = "ZZZZ-ZZZZ-ZZZZ";
      const answers: { status: number; body: string; headers: string[] }[] = [];
      for (const code of [wrong, expired, reused, "short", "UUUU-UUUU-UUUU"]) {
        const response = await s.pair({ code, device_label: "phone" });
        answers.push({
          status: response.statusCode,
          body: response.body,
          headers: Object.keys(response.headers)
            .filter((name) => name !== "date")
            .sort(),
        });
      }
      for (const answer of answers) {
        expect(answer).toEqual(answers[0]);
      }
      expect(answers[0]?.status).toBe(401);
      expect(answers[0]?.body).toBe('{"error":"pairing_failed"}');
      expect(answers[0]?.headers).not.toContain("set-cookie");
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(1);
    });
  });

  it("locks out the 7th attempt, even with a correct code, after 6 wrong ones in a minute", async () => {
    await withSignIn(async (s) => {
      const good = s.newCode();
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        s.advance(1000);
        statuses.push((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode);
      }
      // Five failures are allowed; the limit then refuses every attempt.
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      const seventh = await s.pair({ code: good });
      expect(seventh.statusCode).toBe(429);
      expect(seventh.json()).toEqual({ error: "too_many_attempts" });
      expect(Number(seventh.headers["retry-after"])).toBeGreaterThan(0);
      expect(seventh.headers["set-cookie"]).toBeUndefined();
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);

      // Refusal lasts 10 minutes from the fifth failure.
      s.advance(PAIRING_LOCKOUT_MS - 2000);
      expect((await s.pair({ code: good })).statusCode).toBe(429);
      s.advance(1000);
      // The code was never looked at while locked; it still has to be fresh.
      const fresh = s.newCode();
      expect((await s.pair({ code: fresh })).statusCode).toBe(200);
    });
  });

  it("counts failures from every caller together, and forgets them after a minute", async () => {
    await withSignIn(async (s) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      }
      s.advance(PAIRING_WINDOW_MS);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      }
      expect((await s.pair({ code: s.newCode() })).statusCode).toBe(200);
    });
  });

  it("refuses bad bodies with 400 and does not count them as attempts", async () => {
    await withSignIn(async (s) => {
      for (const body of [
        {},
        { code: 1 },
        { code: "x", extra: true },
        { code: "x", device_label: 5 },
        { code: "x", device_label: "a\u0007b" },
        { code: "x", device_label: "a‮b" },
        { code: "x", device_label: "x".repeat(65) },
        [],
        "text",
      ]) {
        const response = await s.pair(body);
        expect(response.statusCode, JSON.stringify(body)).toBe(400);
      }
      expect((await s.pair({ code: s.newCode() })).statusCode).toBe(200);
    });
  });

  it("requires Content-Type: application/json (415)", async () => {
    await withSignIn(async (s) => {
      const code = s.newCode();
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data",
      ]) {
        const response = await s.pair({ code }, { "content-type": type });
        expect(response.statusCode, type).toBe(415);
      }
      const none = await s.request({
        method: "POST",
        url: "/api/pair",
        headers: { origin: ORIGIN },
        payload: "",
      });
      expect(none.statusCode).toBe(415);
      expect(
        (await s.pair({ code }, { "content-type": "application/json; charset=utf-8" })).statusCode,
      ).toBe(200);
    });
  });

  it("stores only 64-character hex digests of codes and session secrets", async () => {
    await withSignIn(async (s) => {
      const codes = [s.newCode(), s.newCode()];
      const response = await s.pair({ code: codes[0], device_label: "phone" });
      const secret = String(response.headers["set-cookie"]).split(";")[0]?.split("=")[1] ?? "";
      expect(secret).toHaveLength(43);

      const codeRows = s.db.prepare("SELECT * FROM pairing_codes").all() as Record<
        string,
        unknown
      >[];
      const sessionRows = s.db.prepare("SELECT * FROM sessions").all() as Record<string, unknown>[];
      expect(codeRows).toHaveLength(2);
      expect(sessionRows).toHaveLength(1);
      for (const row of codeRows) {
        expect(row["code_hash"]).toMatch(/^[0-9a-f]{64}$/);
      }
      for (const row of sessionRows) {
        expect(row["secret_hash"]).toMatch(/^[0-9a-f]{64}$/);
      }
      const everything = JSON.stringify([codeRows, sessionRows, s.rows()]);
      for (const code of codes) {
        expect(everything).not.toContain(code);
        expect(everything).not.toContain(code.replace(/-/g, ""));
      }
      expect(everything).not.toContain(secret);
      // The schema refuses anything else in those columns.
      expect(() =>
        s.db
          .prepare(
            "INSERT INTO pairing_codes (code_hash, created_at, expires_at) VALUES ('ABCD', 'x', 'y')",
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        s.db
          .prepare(
            "INSERT INTO sessions (secret_hash, device_label, created_at, last_seen_at, expires_at) " +
              `VALUES ('${"G".repeat(64)}', 'x', 'x', 'x', 'x')`,
          )
          .run(),
      ).toThrow(/CHECK/);
    });
  });

  it("records pairing in the audit log without the code or the secret", async () => {
    await withSignIn(async (s) => {
      const code = s.newCode();
      await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ", device_label: "phone" });
      const ok = await s.pair({ code, device_label: "phone" });
      const secret = String(ok.headers["set-cookie"]).split(";")[0]?.split("=")[1] ?? "";
      const rows = s.rows();
      expect(rows.map((row) => [row.action, row.result])).toEqual([
        ["pair.create", "ok"],
        ["pair.failed", "refused"],
        ["pair.ok", "ok"],
      ]);
      expect(rows[1]).toMatchObject({ actor: "owner:phone", peer: PHONE });
      expect(JSON.parse(rows[1]?.detail ?? "")).toEqual({ reason: "invalid_code", locked: false });
      expect(rows[2]).toMatchObject({ actor: "owner:phone", peer: PHONE, target: "session:1" });
      const text = JSON.stringify(rows);
      expect(text).not.toContain(code.replace(/-/g, ""));
      expect(text).not.toContain(secret);
      expect(text).not.toContain("ZZZZ");
    });
  });
});

describe("the Origin rule", () => {
  it("refuses POST /api/pair with a wrong or missing Origin, and changes nothing", async () => {
    await withSignIn(async (s) => {
      const code = s.newCode();
      for (const origin of [
        "https://evil.example",
        "https://holt.example.ts.net.evil.example",
        `${ORIGIN}/`,
        "HTTPS://HOLT.EXAMPLE.TS.NET",
        "null",
        "",
        undefined,
      ]) {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (origin !== undefined) {
          headers["origin"] = origin;
        }
        const response = await s.request({
          method: "POST",
          url: "/api/pair",
          headers,
          payload: JSON.stringify({ code, device_label: "evil" }),
        });
        expect(response.statusCode, String(origin)).toBe(403);
        expect(response.json()).toEqual({ error: "forbidden" });
        expect(response.headers["set-cookie"]).toBeUndefined();
      }
      // Nothing changed: the code is unused, no session exists, and no attempt was counted.
      expect(s.db.prepare("SELECT used_at FROM pairing_codes").pluck().get()).toBeNull();
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
      expect((await s.pair({ code, device_label: "phone" })).statusCode).toBe(200);
    });
  });

  it("refuses a signed-in POST with a wrong Origin before the route runs, and leaves the session untouched", async () => {
    await withSignIn(async (s) => {
      let ran = 0;
      s.app.post("/api/test-write", async () => {
        ran += 1;
        return { ok: true };
      });
      const cookie = await s.signIn();
      s.advance(LAST_SEEN_WRITE_MS * 2);
      const before = s.db.prepare("SELECT last_seen_at FROM sessions").pluck().get();
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
        for (const origin of [undefined, "https://evil.example"]) {
          const headers: Record<string, string> = { cookie, "content-type": "application/json" };
          if (origin !== undefined) {
            headers["origin"] = origin;
          }
          const response = await s.request({
            method,
            url: "/api/test-write",
            headers,
            payload: "{}",
          });
          expect(response.statusCode, `${method} ${String(origin)}`).toBe(403);
        }
      }
      expect(ran).toBe(0);
      expect(s.db.prepare("SELECT last_seen_at FROM sessions").pluck().get()).toBe(before);

      const allowed = await s.request({
        method: "POST",
        url: "/api/test-write",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        payload: "{}",
      });
      expect(allowed.statusCode).toBe(200);
      expect(ran).toBe(1);
    });
  });

  it("refuses a WebSocket upgrade with a wrong or missing Origin, even as GET", async () => {
    await withSignIn(async (s) => {
      let reached = 0;
      s.app.get("/api/test-socket", async (request) => {
        reached += 1;
        return { session: sessionOf(request)?.id ?? null };
      });
      const cookie = await s.signIn();
      const upgrade = {
        cookie,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      };
      for (const origin of [undefined, "https://evil.example"]) {
        const headers: Record<string, string> = { ...upgrade };
        if (origin !== undefined) {
          headers["origin"] = origin;
        }
        const response = await s.request({ url: "/api/test-socket", headers });
        expect(response.statusCode).toBe(403);
      }
      expect(reached).toBe(0);
      const allowed = await s.request({
        url: "/api/test-socket",
        headers: { ...upgrade, origin: ORIGIN },
      });
      expect(allowed.json()).toEqual({ session: 1 });
      // Without the cookie the upgrade is refused too.
      const noCookie = await s.request({
        url: "/api/test-socket",
        headers: { ...upgrade, cookie: "", origin: ORIGIN },
      });
      expect(noCookie.statusCode).toBe(401);
    });
  });

  it("does not require an Origin on GET and HEAD", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      for (const method of ["GET", "HEAD"] as const) {
        const response = await s.request({ method, url: "/api/status", headers: { cookie } });
        expect(response.statusCode).toBe(200);
      }
    });
  });
});

describe("refused requests in the audit log", () => {
  it("records identity and Origin refusals, at most once a minute per reason and peer", async () => {
    await withSignIn(async (s) => {
      for (let index = 0; index < 50; index += 1) {
        await s.app.inject({ url: "/api/status", headers: { "x-forwarded-for": OTHER } });
      }
      await s.app.inject({ url: "/api/status" });
      for (let index = 0; index < 3; index += 1) {
        await s.request({
          method: "POST",
          url: "/api/pair",
          headers: { origin: "https://evil.example", "content-type": "application/json" },
          payload: "{}",
        });
      }
      let rows = s.rows().filter((row) => row.action === "request.refused");
      expect(rows.map((row) => [row.peer, JSON.parse(row.detail)])).toEqual([
        [
          OTHER,
          {
            check: "identity",
            reason: "wrong_login",
            method: "GET",
            route: "/api/status",
            suppressed: 0,
          },
        ],
        [
          "",
          {
            check: "identity",
            reason: "no_peer",
            method: "GET",
            route: "/api/status",
            suppressed: 0,
          },
        ],
        [
          PHONE,
          {
            check: "origin",
            reason: "origin_mismatch",
            method: "POST",
            route: "/api/pair",
            suppressed: 0,
          },
        ],
      ]);
      expect(rows.every((row) => row.result === "refused" && row.actor === "system")).toBe(true);

      // A minute later the next one is written, counting the ones left out.
      s.advance(60_000);
      await s.app.inject({ url: "/audit", headers: { "x-forwarded-for": OTHER } });
      rows = s.rows().filter((row) => row.action === "request.refused");
      expect(JSON.parse(rows.at(-1)?.detail ?? "")).toMatchObject({
        reason: "wrong_login",
        route: "/audit",
        suppressed: 49,
      });
    });
  });

  it("writes at most 20 refusal rows a minute in all, however many peers", async () => {
    await withSignIn(async (s) => {
      for (let index = 0; index < 60; index += 1) {
        await s.app.inject({
          url: "/api/status",
          headers: { "x-forwarded-for": `100.64.1.${index}` },
        });
      }
      expect(s.rows().filter((row) => row.action === "request.refused")).toHaveLength(20);
    });
  });
});

/** The sources each CSP directive allows, with fetch directives falling back to default-src. */
function effectiveSources(policy: string, directive: string): Set<string> | undefined {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name !== undefined && name !== "") {
      directives.set(name, values);
    }
  }
  const fallsBack = !["base-uri", "form-action", "frame-ancestors"].includes(directive);
  const values =
    directives.get(directive) ?? (fallsBack ? directives.get("default-src") : undefined);
  if (values === undefined) {
    return undefined;
  }
  return new Set(values.filter((value) => value !== "'none'"));
}

describe("response headers", () => {
  const expectHeaders = (response: LightMyRequestResponse, api: boolean, label: string): void => {
    expect(response.headers["content-security-policy"], label).toBeDefined();
    expect(response.headers["strict-transport-security"], label).toMatch(/^max-age=\d{7,}/);
    expect(response.headers["x-content-type-options"], label).toBe("nosniff");
    expect(response.headers["referrer-policy"], label).toBe("no-referrer");
    expect(response.headers["cross-origin-opener-policy"], label).toBe("same-origin");
    expect(response.headers["cross-origin-resource-policy"], label).toBe("same-origin");
    if (api) {
      expect(response.headers["cache-control"], label).toBe("no-store");
    }
  };

  it("are on every response from a sample of routes and outcomes", async () => {
    await withSignIn(async (s) => {
      s.app.get("/api/test-boom", async () => {
        throw new Error("boom");
      });
      const cookie = await s.signIn();
      const samples: [string, InjectOptions & { url: string }, boolean, number][] = [
        ["healthz", { url: "/healthz" }, false, 200],
        ["status signed in", { url: "/api/status", headers: { cookie } }, true, 200],
        ["status no cookie", { url: "/api/status" }, true, 401],
        ["audit api", { url: "/api/audit", headers: { cookie } }, true, 200],
        ["pair page", { url: "/pair" }, false, 200],
        ["pair script", { url: "/pair.js" }, false, 200],
        ["not found", { url: "/nope", headers: { cookie } }, false, 404],
        ["api not found", { url: "/api/nope", headers: { cookie } }, true, 404],
        ["error", { url: "/api/test-boom", headers: { cookie } }, true, 500],
        ["bad url", { url: "/a%ZZ" }, false, 400],
        ["upper-case api", { url: "/API/status" }, true, 401],
        [
          "pair 415",
          { method: "POST", url: "/api/pair", headers: { origin: ORIGIN }, payload: "x" },
          true,
          415,
        ],
        [
          "pair 403 origin",
          { method: "POST", url: "/api/pair", headers: { origin: "https://evil.example" } },
          true,
          403,
        ],
      ];
      for (const [label, options, api, status] of samples) {
        const response = await s.request(options);
        expect(response.statusCode, label).toBe(status);
        expectHeaders(response, api, label);
        if (label !== "audit page") {
          expect(response.headers["content-security-policy"], label).toBe(CONTENT_SECURITY_POLICY);
        }
      }
      // Identity refusals carry them too.
      const refused = await s.app.inject({
        url: "/api/status",
        headers: { "x-forwarded-for": OTHER },
      });
      expect(refused.statusCode).toBe(403);
      expectHeaders(refused, true, "identity refused");
      expect(refused.headers["content-security-policy"]).toBe(CONTENT_SECURITY_POLICY);
    });
  });

  it("uses exactly the policy from the issue", () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; " +
        "form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    );
  });

  it("gives /audit its own stricter policy, which allows nothing the global one forbids", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      const response = await s.request({ url: "/audit", headers: { cookie } });
      expect(response.statusCode).toBe(200);
      expectHeaders(response, false, "audit page");
      expect(response.headers["content-security-policy"]).toBe(AUDIT_PAGE_CSP);
      const directives = [
        "default-src",
        "script-src",
        "style-src",
        "img-src",
        "font-src",
        "connect-src",
        "manifest-src",
        "worker-src",
        "base-uri",
        "form-action",
        "frame-ancestors",
        "object-src",
      ];
      for (const directive of directives) {
        const strict = effectiveSources(AUDIT_PAGE_CSP, directive);
        const global = effectiveSources(CONTENT_SECURITY_POLICY, directive);
        expect(strict, directive).toBeDefined();
        for (const source of strict ?? []) {
          // A hash is narrower than 'unsafe-inline' for styles.
          const allowed =
            (global?.has(source) ?? false) ||
            (directive === "style-src" &&
              source.startsWith("'sha256-") &&
              (global?.has("'unsafe-inline'") ?? false));
          expect(allowed, `${directive} ${source}`).toBe(true);
        }
      }
    });
  });
});
