import { describe, expect, it } from "vitest";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { createAudit, type AuditFn, type AuditRow } from "../src/audit.js";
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
import { CONTENT_SECURITY_POLICY, enforcedPolicies } from "../src/security-headers.js";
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
  /** Audit actions whose writes fail (as if the disk were full) while they are in this set. */
  failingAudit: Set<string>;
}

async function withSignIn(
  test: (s: SignIn) => Promise<void>,
  localBrowserEnabled = false,
): Promise<void> {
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
  const failingAudit = new Set<string>();
  const realAudit = createAudit({ db, logger, now: () => new Date(clock) });
  const audit: AuditFn = (entry) =>
    failingAudit.has(entry.action) ? { ok: false } : realAudit(entry);
  const identity = createTailnetIdentity({
    ownerLogin: OWNER_LOGIN,
    socketPath: fake.socketPath,
    now,
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity, audit, now, localBrowserEnabled },
  });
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
    failingAudit,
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
  it.each([false, true])(
    "explains own-node navigations when local access is enabled=%s",
    async (enabled) => {
      await withSignIn(async ({ app }) => {
        const headers = { "x-forwarded-for": BOX, "sec-fetch-mode": "navigate" };
        const page = await app.inject({ url: "/work/example?q=private", headers });
        expect(page.statusCode).toBe(403);
        expect(page.headers["cache-control"]).toBe("no-store");
        expect(page.headers["content-type"]).toContain("text/html");
        expect(page.body).toContain("This is the computer Holt runs on");
        expect(page.body).toContain(enabled ? "https://holt.internal:844/" : "another device");
        expect(page.body).not.toContain("q=private");
        expect(page.body).not.toContain(BOX);
        for (const url of ["/api/status", "/ws/chat/example", "/metrics", "/sw.js"]) {
          const response = await app.inject({ url, headers });
          expect(response.statusCode).toBe(403);
          expect(response.json()).toEqual({ error: "forbidden" });
        }
        const other = await app.inject({
          url: "/",
          headers: { ...headers, "x-forwarded-for": OTHER },
        });
        expect(other.statusCode).toBe(403);
        expect(other.headers["content-type"]).toContain("text/html");
        expect(other.body).toContain("This device uses another tailnet login");
      }, enabled);
    },
  );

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

  it("sets the cookie HttpOnly, Secure, SameSite=Lax, Path=/ and without Domain", async () => {
    await withSignIn(async (s) => {
      const response = await s.pair({ code: s.newCode(), device_label: "phone" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ paired: true, scope: "full" });
      const header = String(response.headers["set-cookie"]);
      const [pair, ...attributes] = header.split(";").map((part) => part.trim());
      expect(pair).toMatch(new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}$`));
      expect(attributes.sort()).toEqual(
        ["HttpOnly", "Max-Age=7776000", "Path=/", "SameSite=Lax", "Secure"].sort(),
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
      expect(page.body).toContain('<svg role="img" aria-label="Holt"');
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

  it("cannot send a code in a GET query string: the form posts, and its button waits for the script", async () => {
    await withSignIn(async (s) => {
      const page = await s.request({ url: "/pair" });
      const form = /<form [^>]*>/.exec(page.body)?.[0] ?? "";
      expect(form).toContain('id="pair"');
      expect(form).toContain('method="post"');
      expect(form).toContain('action="/api/pair"');
      expect(form).not.toMatch(/method="get"/i);
      // Disabled in the HTML, so neither a click nor Enter submits before the script runs.
      const buttons = page.body.match(/<button [^>]*>/g) ?? [];
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toContain("disabled");
      // The script turns it on only once its own submit listener is attached.
      const script = (await s.request({ url: "/pair.js" })).body;
      const listener = script.indexOf('form.addEventListener("submit"');
      const enable = script.indexOf("button.disabled = false");
      expect(listener).toBeGreaterThan(-1);
      expect(enable).toBeGreaterThan(listener);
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

  it("refuses every attempt, even with a correct code, once 5 wrong ones in a minute have locked it", async () => {
    await withSignIn(async (s) => {
      const good = s.newCode();
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        s.advance(1000);
        statuses.push((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode);
      }
      // Five failures are allowed; the limit then refuses every attempt.
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      const correct = await s.pair({ code: good });
      expect(correct.statusCode).toBe(429);
      expect(correct.json()).toEqual({ error: "too_many_attempts" });
      expect(Number(correct.headers["retry-after"])).toBeGreaterThan(0);
      expect(correct.headers["set-cookie"]).toBeUndefined();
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
        null,
        {},
        { code: "x".repeat(65) },
        { code: 1 },
        { code: "x", extra: true },
        { code: "x", device_label: 5 },
        { code: "x", device_label: "a\u0007b" },
        { code: "x", device_label: "a‮b" },
        { code: "x", device_label: "x".repeat(65) },
        { code: "x", scope: "admin" },
        { code: "x", scope: 1 },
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
      // The actor is fixed; the device name the caller sent is not in a failed attempt's row.
      expect(rows[1]).toMatchObject({ actor: "owner", peer: PHONE });
      expect(JSON.parse(rows[1]?.detail ?? "")).toEqual({ reason: "invalid_code", locked: false });
      expect(rows[1]?.detail).not.toContain("phone");
      expect(rows[2]).toMatchObject({ actor: "owner", peer: PHONE, target: "session:1" });
      expect(JSON.parse(rows[2]?.detail ?? "")).toEqual({
        session_id: 1,
        device_label: "phone",
        scope: "full",
      });
      const text = JSON.stringify(rows);
      expect(text).not.toContain(code.replace(/-/g, ""));
      expect(text).not.toContain(secret);
      expect(text).not.toContain("ZZZZ");
    });
  });
});

/** Every row of the sign-in tables and the audit log, every column, as one string. */
function everything(db: Db): string {
  const tables = ["sessions", "pairing_codes", "audit"];
  return JSON.stringify(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
}

describe("pairing without leaking a code", () => {
  const plain = (code: string): string => code.replace(/-/g, "");

  it("never stores a live pairing code sent as the device label, whether the attempt works or not", async () => {
    await withSignIn(async (s) => {
      const live = s.newCode();
      const other = s.newCode();
      const spellings = [
        live,
        plain(live),
        live.toLowerCase(),
        ` ${live.replace(/-/g, " ")} `,
        `phone ${plain(live)}`,
        live.replace(/1/g, "l").replace(/0/g, "O"),
      ].map((label) => label.slice(0, 64));

      // Invalid attempts (a wrong code field): nothing of the label is kept anywhere.
      for (const label of spellings.slice(0, 4)) {
        const failed = await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ", device_label: label });
        expect(failed.statusCode).toBe(401);
      }
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
      expect(everything(s.db)).not.toContain(plain(live));
      expect(everything(s.db)).not.toContain(plain(live).toLowerCase());
      expect(s.rows().filter((row) => row.action === "pair.failed")).toHaveLength(4);
      expect(s.rows().find((row) => row.action === "pair.failed")?.actor).toBe("owner");

      // The live code, as its own label: stored as a placeholder, in the session and the audit row.
      const ok = await s.pair({ code: live, device_label: live });
      expect(ok.statusCode).toBe(200);
      const secret = String(ok.headers["set-cookie"]).split(";")[0]?.split("=")[1] ?? "";
      expect(s.db.prepare("SELECT device_label FROM sessions").pluck().get()).toBe(
        "unnamed device",
      );
      // A spelling of the first code as the label of a session paired with the second.
      const second = await s.pair({ code: other, device_label: spellings[2] });
      expect(second.statusCode).toBe(200);
      expect(s.db.prepare("SELECT device_label FROM sessions WHERE id = 2").pluck().get()).toBe(
        "unnamed device",
      );

      const text = everything(s.db);
      expect(text).not.toContain(plain(live));
      expect(text).not.toContain(plain(live).toLowerCase());
      expect(text).not.toContain(live);
      expect(text).not.toContain(secret);
      const okRow = s.rows().find((row) => row.action === "pair.ok");
      expect(okRow).toMatchObject({ actor: "owner" });
      expect(JSON.parse(okRow?.detail ?? "")).toEqual({
        session_id: 1,
        device_label: "unnamed device",
        scope: "full",
      });
    });
  });

  it("redacts a second live code inside a longer label, and stores neither anywhere", async () => {
    await withSignIn(async (s) => {
      const a = s.newCode();
      const b = s.newCode();
      const response = await s.pair({ code: a, device_label: `my phone ${b}` });
      expect(response.statusCode).toBe(200);
      expect(s.db.prepare("SELECT device_label FROM sessions").pluck().get()).toBe(
        "unnamed device",
      );
      const text = everything(s.db).toLowerCase();
      expect(text).not.toContain(plain(a).toLowerCase());
      expect(text).not.toContain(plain(b).toLowerCase());
      expect(text).not.toContain(b.toLowerCase());
      // A label with no stored code is kept.
      const c = s.newCode();
      expect((await s.pair({ code: c, device_label: "kitchen tablet 2" })).statusCode).toBe(200);
      expect(s.db.prepare("SELECT device_label FROM sessions WHERE id = 2").pluck().get()).toBe(
        "kitchen tablet 2",
      );
    });
  });

  it("redacts every spelling of the code it redeems, and any label that reads as a code", async () => {
    await withSignIn(async (s) => {
      const labelOf = async (
        label: string,
        codeFor: (code: string) => string,
      ): Promise<unknown> => {
        const code = s.newCode();
        const response = await s.pair({ code: codeFor(code), device_label: label });
        expect(response.statusCode).toBe(200);
        return s.db.prepare("SELECT device_label FROM sessions ORDER BY id DESC").pluck().get();
      };
      const spellings: ((code: string) => string)[] = [
        (code) => code,
        (code) => plain(code),
        (code) => code.toLowerCase(),
        (code) => `my ${code.toLowerCase()} phone`,
        (code) => code.replace(/-/g, "/"),
      ];
      for (const spell of spellings) {
        const code = s.newCode();
        const response = await s.pair({ code, device_label: spell(code) });
        expect(response.statusCode).toBe(200);
        expect(
          s.db.prepare("SELECT device_label FROM sessions ORDER BY id DESC").pluck().get(),
        ).toBe("unnamed device");
      }
      // Another live code as the label is redacted too, and a normal label is kept.
      const other = s.newCode();
      expect(await labelOf(other, (code) => code)).toBe("unnamed device");
      expect(await labelOf("Aadi's phone", (code) => code)).toBe("Aadi's phone");
      expect(await labelOf("device", (code) => plain(code))).toBe("device");
      expect(everything(s.db)).not.toContain(plain(other));
    });
  });

  it("records an invalid attempt under the fixed actor owner, never what the caller sent", async () => {
    await withSignIn(async (s) => {
      await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ", device_label: "root; DROP" });
      await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ", device_label: "system" });
      const failed = s.rows().filter((row) => row.action === "pair.failed");
      expect(failed.map((row) => row.actor)).toEqual(["owner", "owner"]);
      expect(JSON.stringify(failed)).not.toContain("DROP");
      expect(JSON.stringify(failed)).not.toContain("system");
    });
  });
});

describe("pairing when the audit log cannot be written", () => {
  it("answers 401 like any wrong code, with no cookie and no session, and leaves the code unused", async () => {
    await withSignIn(async (s) => {
      const wrong = await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ", device_label: "phone" });
      const code = s.newCode();
      s.failingAudit.add("pair.ok");
      const response = await s.pair({ code, device_label: "phone" });
      expect(response.statusCode).toBe(401);
      expect(response.body).toBe(wrong.body);
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(Object.keys(response.headers).sort()).toEqual(Object.keys(wrong.headers).sort());
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(0);
      expect(s.db.prepare("SELECT used_at FROM pairing_codes").pluck().get()).toBeNull();
      expect(s.rows().some((row) => row.action === "pair.ok")).toBe(false);
      expect(s.rows().filter((row) => row.action === "pair.failed")).toHaveLength(2);

      // Once the audit log works again the same code still redeems: nothing was spent.
      s.failingAudit.clear();
      expect((await s.pair({ code, device_label: "phone" })).statusCode).toBe(200);
      expect(s.db.prepare("SELECT count(*) FROM sessions").pluck().get()).toBe(1);
    });
  });

  it("counts that attempt as a failure, so it can lock the limit like a wrong code", async () => {
    await withSignIn(async (s) => {
      const code = s.newCode();
      s.failingAudit.add("pair.ok");
      expect((await s.pair({ code })).statusCode).toBe(401);
      s.failingAudit.clear();
      // That was failure 1 of 5: three more wrong codes still answer 401 ...
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      }
      // ... the fifth failure answers 401 and starts the lockout ...
      expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      // ... and the next attempt is refused with 429, a correct code included.
      expect((await s.pair({ code })).statusCode).toBe(429);
    });
  });
});

describe("the pairing lockout in the audit log", () => {
  const lockedRows = (s: SignIn) =>
    s
      .rows()
      .filter((row) => row.action === "pair.failed")
      .filter((row) => (JSON.parse(row.detail) as { reason: string }).reason === "locked_out");

  it("answers 429 to every caller first, a malformed body included, and records one row per lockout", async () => {
    await withSignIn(async (s) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        s.advance(1000);
        expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      }
      expect(lockedRows(s)).toHaveLength(0);
      // Bad bodies, a correct code and a code that is too long: all 429 while locked out.
      for (const body of [{}, null, { code: "x".repeat(65) }, { code: s.newCode() }, { code: 1 }]) {
        const response = await s.pair(body);
        expect(response.statusCode, JSON.stringify(body)).toBe(429);
        expect(response.json()).toEqual({ error: "too_many_attempts" });
      }
      // Malformed and oversized bodies are 429 too, not 400 or 413, but a bad Origin is still 403.
      const raw = (payload: string, headers: Record<string, string> = {}) =>
        s.request({
          method: "POST",
          url: "/api/pair",
          headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
          payload,
        });
      expect((await raw("{not json")).statusCode).toBe(429);
      expect((await raw(JSON.stringify({ code: "x".repeat(2000) }))).statusCode).toBe(429);
      expect((await raw("{not json", { origin: "https://evil.example" })).statusCode).toBe(403);
      expect(
        (await raw(JSON.stringify({ code: "x".repeat(2000) }), { origin: "https://evil.example" }))
          .statusCode,
      ).toBe(403);
      const refused = lockedRows(s);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ actor: "owner", result: "refused", peer: PHONE });
      expect(JSON.parse(refused[0]?.detail ?? "")).toEqual({ reason: "locked_out", locked: true });

      // A second lockout is a second row.
      s.advance(PAIRING_LOCKOUT_MS);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await s.pair({ code: "ZZZZ-ZZZZ-ZZZZ" })).statusCode).toBe(401);
      }
      await s.pair({});
      await s.pair({});
      expect(lockedRows(s)).toHaveLength(2);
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

  it("does not require an Origin on GET", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      const response = await s.request({ url: "/api/status", headers: { cookie } });
      expect(response.statusCode).toBe(200);
    });
  });

  it("requires the exact Origin on HEAD, as on every request that is not GET", async () => {
    await withSignIn(async (s) => {
      const cookie = await s.signIn();
      const head = (origin?: string): Promise<LightMyRequestResponse> =>
        s.request({
          method: "HEAD",
          url: "/api/status",
          headers: origin === undefined ? { cookie } : { cookie, origin },
        });
      expect((await head()).statusCode).toBe(403);
      expect((await head("https://evil.example")).statusCode).toBe(403);
      expect((await head(`${ORIGIN}/`)).statusCode).toBe(403);
      expect((await head(ORIGIN)).statusCode).toBe(200);
      // Refused before the cookie is looked at: it makes no difference to the answer.
      const noCookie = await s.request({ method: "HEAD", url: "/api/status" });
      expect(noCookie.statusCode).toBe(403);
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

  it("sends the baseline policy however a route sets its own, so none can weaken it", async () => {
    await withSignIn(async (s) => {
      s.app.get("/api/test-csp-loose", async (_request, reply) => {
        void reply.header("content-security-policy", "default-src *");
        return { ok: true };
      });
      s.app.get("/api/test-csp-list", async (_request, reply) => {
        void reply.header("content-security-policy", [
          "default-src * 'unsafe-inline' 'unsafe-eval'",
          CONTENT_SECURITY_POLICY,
        ]);
        return { ok: true };
      });
      s.app.get("/api/test-csp-empty", async (_request, reply) => {
        void reply.header("content-security-policy", "");
        return { ok: true };
      });
      s.app.get("/api/test-csp-removed", async (_request, reply) => {
        void reply.removeHeader("content-security-policy");
        return { ok: true };
      });
      s.app.get("/api/test-csp-error", async (_request, reply) => {
        void reply.header("content-security-policy", "default-src *");
        throw new Error("boom");
      });
      const cookie = await s.signIn();
      const policies = (response: LightMyRequestResponse): string[] =>
        [response.headers["content-security-policy"] ?? []].flat();
      const loose = await s.request({ url: "/api/test-csp-loose", headers: { cookie } });
      expect(loose.statusCode).toBe(200);
      // Both are sent: a browser enforces each, so the looser one adds nothing.
      expect(policies(loose)).toEqual([CONTENT_SECURITY_POLICY, "default-src *"]);
      const list = await s.request({ url: "/api/test-csp-list", headers: { cookie } });
      expect(policies(list)).toEqual([
        CONTENT_SECURITY_POLICY,
        "default-src * 'unsafe-inline' 'unsafe-eval'",
      ]);
      for (const route of ["empty", "removed"]) {
        const response = await s.request({ url: `/api/test-csp-${route}`, headers: { cookie } });
        expect(response.statusCode, route).toBe(200);
        expect(response.headers["content-security-policy"], route).toBe(CONTENT_SECURITY_POLICY);
      }
      const failed = await s.request({ url: "/api/test-csp-error", headers: { cookie } });
      expect(failed.statusCode).toBe(500);
      expect(policies(failed)[0]).toBe(CONTENT_SECURITY_POLICY);
    });
  });

  it("keeps the baseline policy and fixed headers when a route-scoped onSend hook or a raw reply changes them", async () => {
    await withSignIn(async (s) => {
      s.app.get(
        "/api/test-onsend-overwrite",
        {
          onSend: async (_request, reply, payload) => {
            void reply.header("content-security-policy", "default-src *");
            void reply.header("x-content-type-options", "sniff");
            return payload;
          },
        },
        async () => ({ ok: true }),
      );
      s.app.get(
        "/api/test-onsend-remove",
        {
          onSend: async (_request, reply, payload) => {
            void reply.removeHeader("content-security-policy");
            void reply.removeHeader("strict-transport-security");
            void reply.removeHeader("cache-control");
            return payload;
          },
        },
        async () => ({ ok: true }),
      );
      s.app.get("/api/test-raw", async (_request, reply) => {
        reply.hijack();
        reply.raw.writeHead(200, { "Content-Type": "text/plain", "Content-Security-Policy": "x" });
        reply.raw.end("raw");
      });
      const frozenHeaders = Object.freeze({
        "Content-Type": "text/plain",
        "Content-Security-Policy": "default-src *",
        "X-Custom": "kept",
      });
      const frozenArray = Object.freeze([
        "Content-Type",
        "text/plain",
        "Content-Security-Policy",
        "default-src *",
        "X-Custom",
        "kept",
      ]);
      s.app.get("/api/test-raw-frozen-obj", async (_request, reply) => {
        reply.hijack();
        reply.raw.writeHead(200, frozenHeaders);
        reply.raw.end("frozen-obj");
      });
      s.app.get("/api/test-raw-frozen-arr", async (_request, reply) => {
        reply.hijack();
        reply.raw.writeHead(200, frozenArray as unknown as Record<string, string>);
        reply.raw.end("frozen-arr");
      });
      const cookie = await s.signIn();
      const policies = (response: LightMyRequestResponse): string[] =>
        [response.headers["content-security-policy"] ?? []].flat();
      const overwritten = await s.request({
        url: "/api/test-onsend-overwrite",
        headers: { cookie },
      });
      expect(overwritten.statusCode).toBe(200);
      expect(policies(overwritten)).toEqual([CONTENT_SECURITY_POLICY, "default-src *"]);
      expect(overwritten.headers["x-content-type-options"]).toBe("nosniff");
      const removed = await s.request({ url: "/api/test-onsend-remove", headers: { cookie } });
      expect(removed.statusCode).toBe(200);
      expect(removed.headers["content-security-policy"]).toBe(CONTENT_SECURITY_POLICY);
      expect(removed.headers["strict-transport-security"]).toBeDefined();
      expect(removed.headers["cache-control"]).toBe("no-store");
      const raw = await s.request({ url: "/api/test-raw", headers: { cookie } });
      expect(raw.body).toBe("raw");
      expect(policies(raw)).toEqual([CONTENT_SECURITY_POLICY, "x"]);
      expect(raw.headers["x-content-type-options"]).toBe("nosniff");
      for (const route of ["/api/test-raw-frozen-obj", "/api/test-raw-frozen-arr"]) {
        const res = await s.request({ url: route, headers: { cookie } });
        expect(res.statusCode, route).toBe(200);
        expect(policies(res), route).toEqual([CONTENT_SECURITY_POLICY, "default-src *"]);
        expect(res.headers["x-custom"], route).toBe("kept");
        expect(res.headers["x-content-type-options"], route).toBe("nosniff");
      }
      expect(frozenHeaders["Content-Security-Policy"]).toBe("default-src *");
      expect(frozenArray).toContain("Content-Security-Policy");
    });
  });

  it("lists the baseline first, once, and each route policy once", () => {
    expect(enforcedPolicies(undefined)).toEqual([CONTENT_SECURITY_POLICY]);
    expect(enforcedPolicies(CONTENT_SECURITY_POLICY)).toEqual([CONTENT_SECURITY_POLICY]);
    expect(enforcedPolicies(["a", "a", CONTENT_SECURITY_POLICY, "b", 5, ""])).toEqual([
      CONTENT_SECURITY_POLICY,
      "a",
      "b",
    ]);
    expect(enforcedPolicies(7)).toEqual([CONTENT_SECURITY_POLICY]);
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
      expect(response.headers["content-security-policy"]).toEqual([
        CONTENT_SECURITY_POLICY,
        AUDIT_PAGE_CSP,
      ]);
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

  it("keeps 401 and /audit redirect when webDistDir is not configured", async () => {
    await withSignIn(async (s) => {
      const navAudit = await s.request({
        url: "/audit",
        headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
      });
      expect(navAudit.statusCode).toBe(401);
      expect(navAudit.json()).toEqual({ error: "unauthorized" });

      const pairJs = await s.request({ url: "/pair.js" });
      expect(pairJs.statusCode).toBe(200);
      expect(pairJs.body).toContain(': "/audit";');
      expect(pairJs.body).toContain('window.location.assign(dest + (window.location.hash || ""))');
    });
  });
});
