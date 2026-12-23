import { USAGE_PUSH_RULES } from "@holt/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createAudit, verifyAuditChain, type AuditFn } from "../src/audit.js";
import { insertSession, SESSION_COOKIE, type SessionScope } from "../src/auth/sessions.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { queryLimits } from "../src/limits/analysis.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { parsePriceCatalog } from "../src/usage/prices.js";
import { PushRateLimiter } from "../src/usage/push.js";
import { allowEveryone, createLogCapture, makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const NOW = Date.parse("2026-12-20T12:00:00.000Z");

const catalog = parsePriceCatalog(`schema = 1
version = 1

[[model]]
provider = "claude"
id = "fictional-sonnet"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 3
output_per_mtok = 15
cache_read_per_mtok = 0
source = "https://example.invalid/prices"
checked = "2026-12-17"
`);

interface Harness {
  app: HoltApp;
  db: Db;
  clock: { now: number };
  session: (label?: string, scope?: SessionScope) => string;
  ingest: (
    cookie: string,
    body: unknown,
    raw?: string,
  ) => Promise<{ status: number; body: Record<string, number> }>;
  failAudit: { on: boolean };
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function harness(): Promise<Harness> {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const clock = { now: NOW };
  const logger = createLogger("error", createLogCapture().stream);
  const failAudit = { on: false };
  const real = createAudit({ db, logger, now: () => new Date(clock.now) });
  const audit: AuditFn = (entry) =>
    failAudit.on && entry.action === "usage.ingest" ? { ok: false } : real(entry);
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit, now: () => clock.now },
    usage: { db, catalog, audit, now: () => clock.now },
  });
  open.push(async () => {
    await app.close();
    db.close();
  });
  return {
    app,
    db,
    clock,
    failAudit,
    session: (label = "laptop", scope = "usage:push") =>
      `${SESSION_COOKIE}=${insertSession(db, label, clock.now, scope).secret}`,
    ingest: async (cookie, body, raw) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/usage/ingest",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-forwarded-for": "100.64.0.2",
          cookie,
        },
        payload: raw ?? JSON.stringify(body),
      });
      return { status: response.statusCode, body: response.json<Record<string, number>>() };
    },
  };
}

function claude(id: string, output = 10, ts = NOW - 60_000) {
  return {
    ts,
    provider: "claude",
    model: "fictional-sonnet",
    native_session_id: "11111111-1111-4111-8111-111111111111",
    dedupe_id: id,
    service_tier: "standard",
    input_tokens: 100,
    cache_read_tokens: 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    output_tokens: output,
    reasoning_tokens: 0,
    web_search_requests: 0,
    cache_split_assumed: false,
    parser_version: 1,
  };
}

function reading(percent: number, observedAt = NOW - 30_000) {
  return {
    observed_at: observedAt,
    window: "5h",
    window_minutes: 300,
    used_percent: percent,
    resets_at: Math.floor((NOW + 3_600_000) / 1000),
    plan_type: "pro",
  };
}

describe("POST /api/usage/ingest", () => {
  it("stores rows under the device label, then counts a repeat as duplicate", async () => {
    const h = await harness();
    const cookie = h.session("laptop");
    const body = { records: [claude("msg_a"), claude("msg_b")], limits: [reading(12)] };
    const first = await h.ingest(cookie, body);
    expect(first).toEqual({
      status: 200,
      body: { inserted: 3, updated: 0, duplicate: 0, rejected: 0 },
    });
    const second = await h.ingest(cookie, body);
    expect(second.body).toEqual({ inserted: 0, updated: 0, duplicate: 3, rejected: 0 });
    const rows = h.db
      .prepare("SELECT source, session_id, dedupe_id FROM usage_events ORDER BY dedupe_id")
      .all();
    expect(rows).toEqual([
      { source: "laptop", session_id: null, dedupe_id: "msg_a" },
      { source: "laptop", session_id: null, dedupe_id: "msg_b" },
    ]);
    expect(h.db.prepare("SELECT source FROM limit_snapshots").pluck().all()).toEqual(["laptop"]);
  });

  it("replaces a Claude message only with a larger output, and keeps the first source", async () => {
    const h = await harness();
    const laptop = h.session("laptop");
    const desk = h.session("desk");
    await h.ingest(laptop, { records: [claude("msg_a", 10)], limits: [] });
    expect((await h.ingest(desk, { records: [claude("msg_a", 5)], limits: [] })).body).toEqual({
      inserted: 0,
      updated: 0,
      duplicate: 1,
      rejected: 0,
    });
    expect((await h.ingest(desk, { records: [claude("msg_a", 40)], limits: [] })).body).toEqual({
      inserted: 0,
      updated: 1,
      duplicate: 0,
      rejected: 0,
    });
    expect(h.db.prepare("SELECT source, output_tokens FROM usage_events").get()).toEqual({
      source: "laptop",
      output_tokens: 40,
    });
  });

  it("counts a row the box already logged as a duplicate", async () => {
    const h = await harness();
    h.db
      .prepare(
        "INSERT INTO usage_events (ts, provider, model, native_session_id, dedupe_id, output_tokens) " +
          "VALUES (?, 'claude', 'fictional-sonnet', 's', 'msg_box', 10)",
      )
      .run(NOW - 1000);
    const result = await h.ingest(h.session(), { records: [claude("msg_box")], limits: [] });
    expect(result.body.duplicate).toBe(1);
    expect(h.db.prepare("SELECT source FROM usage_events").pluck().all()).toEqual(["box"]);
  });

  it("rejects records and readings from the future, beyond the clock skew", async () => {
    const h = await harness();
    const late = NOW + 10 * 60_000;
    const result = await h.ingest(h.session(), {
      records: [claude("msg_future", 1, late), claude("msg_now", 1, NOW + 60_000)],
      limits: [reading(5, late)],
    });
    expect(result.body).toEqual({ inserted: 1, updated: 0, duplicate: 0, rejected: 2 });
  });

  it("refuses unknown fields, a source in the body, bad counts and too many records", async () => {
    const h = await harness();
    const cookie = h.session();
    const bad: [string, unknown][] = [
      ["unknown top-level field", { records: [], limits: [], cwd: "x" }],
      ["source in the body", { records: [], limits: [], source: "box" }],
      ["source on a record", { records: [{ ...claude("a"), source: "box" }], limits: [] }],
      ["unknown record field", { records: [{ ...claude("a"), prompt: "x" }], limits: [] }],
      ["unknown limit field", { records: [], limits: [{ ...reading(1), credits: null }] }],
      ["negative count", { records: [{ ...claude("a"), input_tokens: -1 }], limits: [] }],
      ["fractional count", { records: [{ ...claude("a"), output_tokens: 1.5 }], limits: [] }],
      ["string count", { records: [{ ...claude("a"), output_tokens: "1" }], limits: [] }],
      ["missing limits", { records: [] }],
      [
        "501 records",
        { records: Array.from({ length: 501 }, (_, i) => claude(`m${i}`)), limits: [] },
      ],
      ["101 limits", { records: [], limits: Array.from({ length: 101 }, () => reading(1)) }],
    ];
    for (const [name, body] of bad) {
      expect((await h.ingest(cookie, body)).status, name).toBe(400);
    }
    expect(h.db.prepare("SELECT count(*) FROM usage_events").pluck().get()).toBe(0);
    const accepted = await h.ingest(cookie, {
      records: Array.from({ length: 500 }, (_, i) => claude(`m${i}`)),
      limits: [],
    });
    expect(accepted.body.inserted).toBe(500);
  });

  it("answers 413 to a body over 256 KiB", async () => {
    const h = await harness();
    const raw = JSON.stringify({ records: [], limits: [], pad: "x".repeat(256 * 1024) });
    expect((await h.ingest(h.session(), undefined, raw)).status).toBe(413);
  });

  it("allows 60 requests an hour per device", async () => {
    const h = await harness();
    const laptop = h.session("laptop");
    const empty = { records: [], limits: [] };
    for (let i = 0; i < USAGE_PUSH_RULES.maxRequestsPerHour; i += 1) {
      expect((await h.ingest(laptop, empty)).status).toBe(200);
    }
    expect((await h.ingest(laptop, empty)).status).toBe(429);
    // Another device has its own budget.
    expect((await h.ingest(h.session("desk"), empty)).status).toBe(200);
    h.clock.now += 60 * 60_000;
    expect((await h.ingest(laptop, empty)).status).toBe(200);
  });

  it("audits counts and the label, never a record, and stores nothing when it cannot", async () => {
    const h = await harness();
    const cookie = h.session("laptop");
    await h.ingest(cookie, { records: [claude("msg_secretish")], limits: [] });
    const rows = h.db.prepare("SELECT * FROM audit WHERE action = 'usage.ingest'").all() as {
      actor: string;
      detail: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor).toBe("device:laptop");
    expect(JSON.parse(rows[0]!.detail)).toEqual({
      device_label: "laptop",
      inserted: 1,
      updated: 0,
      duplicate: 0,
      rejected: 0,
    });
    expect(JSON.stringify(rows)).not.toContain("msg_secretish");
    expect(verifyAuditChain(h.db).ok).toBe(true);

    h.failAudit.on = true;
    const failed = await h.ingest(cookie, { records: [claude("msg_c")], limits: [] });
    expect(failed.status).toBe(503);
    expect(h.db.prepare("SELECT count(*) FROM usage_events").pluck().get()).toBe(1);
  });

  it("is refused to a full session", async () => {
    const h = await harness();
    const result = await h.ingest(h.session("phone", "full"), { records: [], limits: [] });
    expect(result.status).toBe(403);
  });
});

describe("devices", () => {
  it("lists paired and pushing devices, and warns after 24 hours", async () => {
    const h = await harness();
    const laptop = h.session("laptop");
    h.session("desk");
    await h.ingest(laptop, { records: [claude("msg_a")], limits: [] });
    const owner = h.session("phone", "full");
    const list = async () => {
      const response = await h.app.inject({
        url: "/api/usage/devices",
        headers: { "x-forwarded-for": "100.64.0.2", cookie: owner },
      });
      return response.json() as { devices: { label: string; stale: boolean; rows: number }[] };
    };
    expect((await list()).devices).toMatchObject([
      { label: "desk", paired: true, last_push_at: null, rows: 0, stale: true },
      { label: "laptop", paired: true, pushes: 1, received: 1, inserted: 1, rows: 1, stale: false },
    ]);
    // The phone is not a usage device.
    expect((await list()).devices.map((device) => device.label)).not.toContain("phone");
    h.clock.now += USAGE_PUSH_RULES.staleAfterMs + 1;
    expect((await list()).devices.find((device) => device.label === "laptop")?.stale).toBe(true);
  });

  it("feeds the limits report, which counts every device recent only when all pushed", async () => {
    const h = await harness();
    expect(queryLimits(h.db, catalog, h.clock.now).devices).toEqual([]);
    const laptop = h.session("laptop");
    await h.ingest(laptop, { records: [], limits: [] });
    expect(queryLimits(h.db, catalog, h.clock.now).devices).toEqual([
      { label: "laptop", last_push_at: new Date(NOW).toISOString(), recent: true },
    ]);
    h.session("desk");
    expect(queryLimits(h.db, catalog, h.clock.now).devices?.map((device) => device.recent)).toEqual(
      [false, true],
    );
    // A revoked device is no longer waited for, but one whose session ran out is.
    h.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE device_label = 'desk'")
      .run("2026-12-20");
    expect(queryLimits(h.db, catalog, h.clock.now).devices?.map((device) => device.label)).toEqual([
      "laptop",
    ]);
    h.clock.now += 100 * 24 * 60 * 60 * 1000;
    expect(queryLimits(h.db, catalog, h.clock.now).devices).toMatchObject([
      { label: "laptop", recent: false },
    ]);
    h.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE device_label = 'laptop'")
      .run("2027-03-30");
    expect(queryLimits(h.db, catalog, h.clock.now).devices).toEqual([]);
  });
});

describe("PushRateLimiter", () => {
  it("tells how long to wait", () => {
    let now = 0;
    const limiter = new PushRateLimiter(2, () => now);
    expect(limiter.take("a")).toBe(0);
    now = 1000;
    expect(limiter.take("a")).toBe(0);
    expect(limiter.take("a")).toBe(3599);
    now = 3_600_000;
    expect(limiter.take("a")).toBe(0);
  });
});
