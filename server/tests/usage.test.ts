import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkPricesFile } from "../../scripts/check-prices.js";
import { createAudit } from "../src/audit.js";
import { openDatabase, type Db } from "../src/db.js";
import { createHoltMetrics } from "../src/holt-metrics.js";
import { buildApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { UsageCollector } from "../src/usage/ingest.js";
import { loadPriceCatalog, parsePriceCatalog, priceForRecord } from "../src/usage/prices.js";
import { formatCsvCell } from "../src/usage/store.js";

const SYNTHETIC_PRICES_TOML = `
schema = 1
version = 7

[[model]]
provider = "claude"
id = "test-claude-1"
aliases = ["test-claude-1-alias"]
service_tier = "standard"
effective_from = "2026-01-01"
effective_to = "2026-12-31"
input_per_mtok = 2.0
output_per_mtok = 10.0
cache_write_5m_per_mtok = 2.5
cache_write_1h_per_mtok = 4.0
cache_read_per_mtok = 0.1
web_search_per_1000 = 10.0
source = "https://example.invalid/claude"
checked = "2026-12-17"

[[model]]
provider = "codex"
id = "example-model-1"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 1.0
output_per_mtok = 5.0
cache_read_per_mtok = 0.05
reasoning_per_mtok = 7.0
source = "https://example.invalid/codex"
checked = "2026-12-17"

[[model]]
provider = "codex"
id = "free-model-1"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 0.0
output_per_mtok = 0.0
cache_read_per_mtok = 0.0
source = "https://example.invalid/free"
checked = "2026-12-17"
`;

function openTestDb(): { db: Db; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "holt-usage-test-"));
  const db = openDatabase(dir);
  migrate(db);
  return { db, dir };
}

function insertSession(
  db: Db,
  id: string,
  opts: {
    key?: string;
    repo?: string;
    provider?: string;
    status?: string;
    ended_at?: string | null;
  } = {},
): void {
  const key = opts.key ?? "acme/widget#42";
  const repo = opts.repo ?? "acme/widget";
  db.prepare(
    "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, ended_at, started_by) " +
      "VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, '/srv/holt/oss-contrib/acme__widget', '/srv/holt/briefings/acme__widget__42', '2026-12-17T00:00:00.000Z', ?, 'owner:phone')",
  ).run(
    id,
    key,
    key.replace("/", "__").replace("#", "__"),
    repo,
    opts.provider ?? "claude",
    id,
    opts.status ?? "running",
    opts.ended_at ?? null,
  );
}

describe("usage pricing catalog and check-prices", () => {
  it("validates the real repository prices/models.toml", () => {
    const res = checkPricesFile();
    expect(res.version).toBeGreaterThanOrEqual(1);
    expect(res.count).toBeGreaterThan(20);
    expect(res.newestChecked).toBe("2026-12-17");

    const real = loadPriceCatalog();
    expect(real.models.length).toBe(res.count);
  });

  it("rejects missing source/checked, invalid dates, reversed ranges, overlaps, and negative prices", () => {
    const badCases = [
      SYNTHETIC_PRICES_TOML.replace('source = "https://example.invalid/free"\n', ""),
      SYNTHETIC_PRICES_TOML.replace('checked = "2026-12-17"', 'checked = "2026-02-30"'),
      SYNTHETIC_PRICES_TOML.replace('effective_to = "2026-12-31"', 'effective_to = "2025-12-31"'),
      SYNTHETIC_PRICES_TOML.replace("input_per_mtok = 2.0", "input_per_mtok = -0.1"),
      SYNTHETIC_PRICES_TOML +
        `\n[[model]]\nprovider = "claude"\nid = "test-claude-1-alias"\nservice_tier = "standard"\neffective_from = "2026-06-01"\ninput_per_mtok = 1.0\noutput_per_mtok = 2.0\nsource = "https://example.invalid"\nchecked = "2026-12-17"\n`,
    ];
    for (const bad of badCases) {
      expect(() => parsePriceCatalog(bad)).toThrow();
    }
  });

  it("prices exact matches, aliases, free 0.0, optional reasoning, and unknown gaps", () => {
    const catalog = parsePriceCatalog(SYNTHETIC_PRICES_TOML);

    // Alias match within effective range
    const claudeOk = priceForRecord(catalog, {
      ts: Date.parse("2026-12-17T12:00:00Z"),
      provider: "claude",
      model: "test-claude-1-alias",
      service_tier: "standard",
      input_tokens: 500_000,
      cache_read_tokens: 1_000_000,
      cache_write_5m_tokens: 200_000,
      cache_write_1h_tokens: 100_000,
      output_tokens: 100_000,
      reasoning_tokens: 50_000, // defaults to output_per_mtok = 10
      web_search_requests: 500,
    });
    expect(claudeOk.priceStatus).toBe("known");
    expect(claudeOk.costUsd).toBeCloseTo(1.0 + 0.1 + 0.5 + 0.4 + 1.0 + 0.5 + 5.0, 6);

    // Date out of range -> unknown (never guesses)
    const outOfDate = priceForRecord(catalog, {
      ts: Date.parse("2027-01-01T00:00:00Z"),
      provider: "claude",
      model: "test-claude-1",
      service_tier: "standard",
      input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 100,
      reasoning_tokens: 0,
      web_search_requests: 0,
    });
    expect(outOfDate).toEqual({ priceStatus: "unknown", costUsd: null });

    // Similar model name -> unknown (never guesses)
    const unknownModel = priceForRecord(catalog, {
      ts: Date.parse("2026-12-17T00:00:00Z"),
      provider: "claude",
      model: "test-claude-1-beta",
      service_tier: "standard",
      input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 100,
      reasoning_tokens: 0,
      web_search_requests: 0,
    });
    expect(unknownModel).toEqual({ priceStatus: "unknown", costUsd: null });

    // Nonzero bucket missing price on codex entry (cache_write_5m omitted) -> unknown
    const unpricedBucket = priceForRecord(catalog, {
      ts: Date.parse("2026-12-17T00:00:00Z"),
      provider: "codex",
      model: "example-model-1",
      service_tier: "standard",
      input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_5m_tokens: 10,
      cache_write_1h_tokens: 0,
      output_tokens: 100,
      reasoning_tokens: 0,
      web_search_requests: 0,
    });
    expect(unpricedBucket).toEqual({ priceStatus: "unknown", costUsd: null });

    // Explicit 0.0 -> free (0)
    const free = priceForRecord(catalog, {
      ts: Date.parse("2026-12-17T00:00:00Z"),
      provider: "codex",
      model: "free-model-1",
      service_tier: "standard",
      input_tokens: 1_000_000,
      cache_read_tokens: 500_000,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 500_000,
      reasoning_tokens: 0,
      web_search_requests: 0,
    });
    expect(free).toEqual({ priceStatus: "known", costUsd: 0 });
  });
});

describe("usage collector, SQLite upsert, routes, CSV export, and metrics", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ingests incrementally, resumes cursors across restart, deduplicates, and updates Prometheus metrics", async () => {
    const { db, dir } = openTestDb();
    dirs.push(dir);
    const catalog = parsePriceCatalog(SYNTHETIC_PRICES_TOML);
    const nowMs = Date.parse("2026-12-17T12:00:00Z");

    insertSession(db, "holt-0a1b2c3d", { key: "org/app#7", repo: "org/app", provider: "claude" });
    insertSession(db, "holt-11223344", {
      key: "org/lib#9",
      repo: "org/lib",
      provider: "codex",
      status: "exited",
      ended_at: new Date(nowMs - 20_000).toISOString(),
    });
    insertSession(db, "holt-deadbeef", {
      key: "org/old#1",
      repo: "org/old",
      provider: "claude",
      status: "ended",
      ended_at: new Date(nowMs - 60_000).toISOString(),
    });
    db.prepare(
      "INSERT INTO usage_cursors (session_id, provider, cursor, skipped_unparsed, skipped_unknown_shape, updated_at) " +
        "VALUES ('holt-deadbeef', 'claude', 'done', 0, 0, ?)",
    ).run(new Date(nowMs - 59_000).toISOString());

    const calls: Array<{ id8: string; cursor: string }> = [];
    const reader = {
      readUsage: vi.fn(async (id8: string, cursor: string) => {
        calls.push({ id8, cursor });
        if (id8 === "0a1b2c3d" && cursor === "") {
          return {
            records: [
              {
                ts: nowMs - 1000,
                provider: "claude",
                model: "test-claude-1",
                native_session_id: "nat-1",
                dedupe_id: "msg-stream",
                service_tier: "standard",
                input_tokens: 100,
                cache_read_tokens: 0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                output_tokens: 20,
                reasoning_tokens: 5,
                web_search_requests: 0,
                cache_split_assumed: false,
                parser_version: 1,
              },
            ],
            cursor: "1|c1:1:50|",
            skipped_unparsed: 1,
            skipped_unknown_shape: 2,
          };
        }
        if (id8 === "0a1b2c3d" && cursor === "1|c1:1:50|") {
          return {
            records: [
              {
                ts: nowMs,
                provider: "claude",
                model: "test-claude-1",
                native_session_id: "nat-1",
                dedupe_id: "msg-stream",
                service_tier: "standard",
                input_tokens: 100,
                cache_read_tokens: 0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                output_tokens: 60, // larger output_tokens updates existing claude row
                reasoning_tokens: 5,
                web_search_requests: 0,
                cache_split_assumed: false,
                parser_version: 1,
              },
            ],
            cursor: "1|c1:1:120|",
            skipped_unparsed: 0,
            skipped_unknown_shape: 0,
          };
        }
        if (id8 === "11223344") {
          return {
            records: [
              {
                ts: nowMs - 25_000,
                provider: "codex",
                model: "unknown-model-xyz",
                native_session_id: "rollout-1",
                dedupe_id: "rollout-1:500",
                service_tier: "standard",
                input_tokens: 400,
                cache_read_tokens: 0,
                cache_write_5m_tokens: 0,
                cache_write_1h_tokens: 0,
                output_tokens: 100,
                reasoning_tokens: 0,
                web_search_requests: 0,
                cache_split_assumed: false,
                parser_version: 1,
              },
            ],
            cursor: "1|x1:2:90|",
            skipped_unparsed: 0,
            skipped_unknown_shape: 0,
          };
        }
        return { records: [], cursor, skipped_unparsed: 0, skipped_unknown_shape: 0 };
      }),
    };

    const metrics1 = createHoltMetrics({ db, priceCatalog: catalog });
    const collector1 = new UsageCollector({
      db,
      reader,
      catalog,
      onIngest: (s) => metrics1.recordUsageIngest(s),
      now: () => nowMs,
    });
    await collector1.pollOnce();

    // holt-deadbeef was ended > 30s ago and already polled after end -> skipped
    expect(calls.map((c) => c.id8)).toEqual(["0a1b2c3d", "11223344"]);

    // Second poll (new collector simulates server restart) resumes from stored cursor
    const metrics2 = createHoltMetrics({ db, priceCatalog: catalog });
    const collector2 = new UsageCollector({
      db,
      reader,
      catalog,
      onIngest: (s) => metrics2.recordUsageIngest(s),
      now: () => nowMs + 5000,
    });
    await collector2.pollOnce();
    expect(calls.filter((c) => c.id8 === "0a1b2c3d").map((c) => c.cursor)).toEqual([
      "",
      "1|c1:1:50|",
    ]);

    // Verify Claude row updated to output_tokens=60 (not duplicated)
    const claudeRows = db.prepare("SELECT * FROM usage_events WHERE provider = 'claude'").all() as {
      output_tokens: number;
    }[];
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]?.output_tokens).toBe(60);

    // Seeded + live metrics match SQLite totals without double-counting
    const metricSamples = (family: string) =>
      metrics2.registry
        .render()
        .split("\n")
        .filter((line) => line.startsWith(`${family}{`) || line.startsWith(`${family} `))
        .map((line) => {
          const spaceIdx = line.lastIndexOf(" ");
          const value = Number(line.slice(spaceIdx + 1));
          const braceStart = line.indexOf("{");
          const braceEnd = line.lastIndexOf("}");
          const labels: Record<string, string> = {};
          if (braceStart !== -1 && braceEnd > braceStart) {
            for (const pair of line.slice(braceStart + 1, braceEnd).split(",")) {
              const eq = pair.indexOf("=");
              if (eq !== -1) {
                labels[pair.slice(0, eq)] = pair.slice(eq + 1).replace(/^"|"$/g, "");
              }
            }
          }
          return { labels, value };
        });

    const claudeOutput = metricSamples("holt_usage_tokens_total").find(
      (s) => s.labels["model"] === "test-claude-1" && s.labels["type"] === "output",
    );
    expect(claudeOutput?.value).toBe(60);
    const unpriced = metricSamples("holt_usage_unpriced_messages_total").find(
      (s) => s.labels["model"] === "unknown-model-xyz",
    );
    expect(unpriced?.value).toBe(1);
    const skippedUnparsed = metricSamples("holt_usage_skipped_lines_total").find(
      (s) => s.labels["provider"] === "claude" && s.labels["reason"] === "unparsed",
    );
    expect(skippedUnparsed?.value).toBe(1);
    expect(metricSamples("holt_usage_last_ingest_timestamp_seconds")[0]?.value).toBeGreaterThan(0);

    db.close();
  });

  it("logs only safe redacted summary on invalid helper output and never advances cursor", async () => {
    const { db, dir } = openTestDb();
    dirs.push(dir);
    const catalog = parsePriceCatalog(SYNTHETIC_PRICES_TOML);
    insertSession(db, "holt-aaaaaaaa");
    const warned: unknown[] = [];
    const secretLike = ["ghp", "TestSecretValue12345678901"].join("_");
    const collector = new UsageCollector({
      db,
      reader: {
        readUsage: async () => {
          throw new Error(`helper failed with ${secretLike}`);
        },
      },
      catalog,
      logger: {
        warn: (fields, msg) => warned.push({ fields, msg }),
      },
    });
    await collector.pollOnce();
    expect(warned).toHaveLength(1);
    expect(JSON.stringify(warned)).not.toContain(secretLike);
    expect(db.prepare("SELECT * FROM usage_cursors").all()).toEqual([]);

    // Also test invalid Zod payload
    const badShapeCollector = new UsageCollector({
      db,
      reader: {
        readUsage: async () => ({
          records: [{ provider: "claude", bad_field: "PROMPT_LEAK" }],
          cursor: "bad",
          skipped_unparsed: 0,
          skipped_unknown_shape: 0,
        }),
      },
      catalog,
      logger: {
        warn: (fields, msg) => warned.push({ fields, msg }),
      },
    });
    await badShapeCollector.pollOnce();
    expect(warned).toHaveLength(2);
    expect(JSON.stringify(warned[1])).not.toContain("PROMPT_LEAK");
    expect(db.prepare("SELECT * FROM usage_cursors").all()).toEqual([]);
    db.close();
  });

  it("serves /api/usage*, neutralizes CSV formula injection, audits exports, and enforces auth", async () => {
    const { db, dir } = openTestDb();
    dirs.push(dir);
    const catalog = parsePriceCatalog(SYNTHETIC_PRICES_TOML);
    const logger = createLogger("error");
    const audit = createAudit({ db, logger });
    const nowMs = Date.parse("2026-12-17T12:00:00Z");

    insertSession(db, "holt-11111111", { key: "=CMD()!A1", repo: "acme/one" });
    db.prepare(
      "INSERT INTO usage_events (ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests) " +
        "VALUES (?, 'claude', 'test-claude-1', 'holt-11111111', 'box', 'ns1', 'd1', 'standard', 1000000, 0, 0, 0, 100000, 0, 0)",
    ).run(Date.parse("2026-12-17T01:00:00Z"));
    // Unlinked row from another machine (key is null -> "other devices")
    db.prepare(
      "INSERT INTO usage_events (ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests) " +
        "VALUES (?, 'codex', 'unpriced-model', NULL, 'laptop', 'ns2', 'd2', 'standard', 500, 0, 0, 0, 100, 0, 0)",
    ).run(Date.parse("2026-12-16T23:00:00Z"));

    const app = buildApp({
      db,
      logger,
      signInGate: async () => undefined,
      usage: { db, catalog, audit, now: () => nowMs },
      signIn: {
        publicOrigin: "https://holt.example.ts.net",
        identity: { check: async () => ({ ok: true, peer: "100.64.0.2" }) },
        audit,
        now: () => nowMs,
      },
    });
    await app.ready();

    const summaryRes = await app.inject({ method: "GET", url: "/api/usage" });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.headers["cache-control"]).toBe("no-store");
    const summary = summaryRes.json();
    expect(summary.disclaimer).toBe(
      "API-equivalent estimate at public per-token prices. Not your bill.",
    );
    expect(summary.prices.version).toBe(7);
    expect(summary.prices.stale).toBe(false);
    expect(summary.summary.cost_usd).toBeCloseTo(3.0, 6);
    expect(summary.summary.unknown_count).toBe(1);
    expect(summary.by_day.map((d: { period: string }) => d.period)).toEqual([
      "2026-12-17",
      "2026-12-16",
    ]);
    expect(summary.by_key.map((k: { label: string }) => k.label)).toContain("other devices");

    const sessionRes = await app.inject({ method: "GET", url: "/api/usage/session/holt-11111111" });
    expect(sessionRes.statusCode).toBe(200);
    expect(sessionRes.json().summary.cost_usd).toBeCloseTo(3.0, 6);

    const missingSession = await app.inject({
      method: "GET",
      url: "/api/usage/session/holt-99999999",
    });
    expect(missingSession.statusCode).toBe(404);

    const byKeyRes = await app.inject({ method: "GET", url: "/api/usage/by-key" });
    expect(byKeyRes.statusCode).toBe(200);
    expect(byKeyRes.json().keys).toHaveLength(2);

    const csvRes = await app.inject({ method: "GET", url: "/api/usage.csv" });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers["cache-control"]).toBe("no-store");
    expect(csvRes.headers["content-type"]).toContain("text/csv");
    const csvLines = csvRes.body.trim().split("\n");
    expect(csvLines[0]).toMatch(/^# prices_version=7 prices_hash=[0-9a-f]{12}$/);
    expect(csvLines[1]).toBe(
      "ts,session_id,key,provider,model,source,tier,input,cache_read,cache_write_5m,cache_write_1h,output,reasoning,web_searches,cost_usd,price_status",
    );
    expect(csvLines[3]).toContain("'=CMD()!A1");

    const auditRows = db.prepare("SELECT * FROM audit WHERE action = 'usage.export'").all() as {
      detail: string;
    }[];
    expect(auditRows).toHaveLength(1);
    expect(JSON.parse(auditRows[0]!.detail)).toEqual({
      row_count: 2,
      from: null,
      to: null,
    });

    // Foreign Origin refused with 403
    const evilCsv = await app.inject({
      method: "GET",
      url: "/api/usage.csv",
      headers: { origin: "https://evil.example" },
    });
    expect(evilCsv.statusCode).toBe(403);

    expect(formatCsvCell("+SUM(A1)")).toBe("'+SUM(A1)");
    expect(formatCsvCell("-1+1")).toBe("'-1+1");
    expect(formatCsvCell("@cmd")).toBe("'@cmd");

    await app.close();
    db.close();
  });

  it("flags price catalog as stale after > 90 days", () => {
    const catalog = parsePriceCatalog(SYNTHETIC_PRICES_TOML);
    const after91Days = Date.parse("2027-03-19T00:00:00Z");
    const appCatalogMs = after91Days;
    expect(
      priceForRecord(catalog, {
        ts: Date.parse("2026-12-17T00:00:00Z"),
        provider: "codex",
        model: "example-model-1",
        service_tier: "standard",
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        web_search_requests: 0,
      }).priceStatus,
    ).toBe("known");
    const { db, dir } = openTestDb();
    dirs.push(dir);
    const logger = createLogger("error");
    const audit = createAudit({ db, logger });
    const app = buildApp({
      db,
      logger,
      signInGate: async () => undefined,
      usage: { db, catalog, audit, now: () => appCatalogMs },
    });
    return app.inject({ method: "GET", url: "/api/usage" }).then(async (res) => {
      expect(res.json().prices.stale).toBe(true);
      await app.close();
      db.close();
    });
  });
});
