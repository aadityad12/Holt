import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LIMIT_RULES } from "@holt/shared";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit, verifyAuditChain } from "../src/audit.js";
import { Secret } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import { createHoltMetrics } from "../src/holt-metrics.js";
import { createLimitAlerts } from "../src/limits/alerts.js";
import {
  analyzeCompletedWindows,
  limitHistoryStats,
  projectRunway,
  queryLimits,
  queryMonthlyValue,
} from "../src/limits/analysis.js";
import {
  latestLimit,
  saveLimitPlan,
  saveLimitSettings,
  storeCodexLimits,
  storeManualLimit,
  type ExtractedLimit,
} from "../src/limits/store.js";
import { migrate } from "../src/migrate.js";
import {
  MAX_APPROVALS_PER_HOUR,
  MAX_LIMIT_ALERTS_PER_HOUR,
  MAX_PER_HOUR,
  NtfyNotifier,
} from "../src/notify/ntfy.js";
import { recordDocumentUsage } from "../src/usage/document-usage.js";
import { UsageCollector, type UsageReadOutput } from "../src/usage/ingest.js";
import { parsePriceCatalog } from "../src/usage/prices.js";
import { registerUsageApi } from "../src/usage/routes.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-17T10:04:00Z");
const RESET = Date.parse("2026-12-17T14:35:00Z");
const logger = { warn: vi.fn(), error: vi.fn() };
const disposers: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.clearAllMocks();
});

const catalogText =
  "schema = 1\nversion = 1\n" +
  [
    ["codex", "fictional-alpha"],
    ["codex", "fictional-beta"],
    ["claude", "fictional-sonnet"],
  ]
    .map(
      ([provider, model]) => `
[[model]]
provider = "${provider}"
id = "${model}"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 1000000
output_per_mtok = 1000000
cache_read_per_mtok = 0
source = "https://example.invalid/prices"
checked = "2026-12-17"
`,
    )
    .join("");
const catalog = parsePriceCatalog(catalogText);

function database(): Db {
  const directory = mkdtempSync(join(tmpdir(), "holt-limits-"));
  const db = openDatabase(directory);
  migrate(db);
  disposers.push(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

function reading(time: number, percent: number, reset = RESET): ExtractedLimit {
  return {
    observed_at: time,
    window: "5h",
    window_minutes: 300,
    used_percent: percent,
    resets_at: reset / 1_000,
    plan_type: null,
    credits: null,
  };
}

function addUsage(
  db: Db,
  ts: number,
  tokens: number,
  model = "fictional-alpha",
  provider = "codex",
  cache = 0,
) {
  db.prepare(
    "INSERT INTO usage_events (ts, provider, model, native_session_id, dedupe_id, input_tokens, cache_read_tokens) " +
      "VALUES (?, ?, ?, 'fixture', ?, ?, ?)",
  ).run(ts, provider, model, `${ts}:${model}`, tokens, cache);
}

function addCompleted(
  db: Db,
  end: number,
  options: { percent?: number; gap?: number; alpha?: number; beta?: number } = {},
) {
  const ts = end - 30 * MINUTE;
  addUsage(db, ts, options.alpha ?? 100);
  if (options.beta !== undefined) addUsage(db, ts, options.beta, "fictional-beta");
  storeCodexLimits(
    db,
    [reading(ts + (options.gap ?? 3) * MINUTE, options.percent ?? 50, end)],
    NOW,
  );
}

describe("subscription readings", () => {
  it("ingests the Codex fixture with null windows, replay, and a two-second reset drift", async () => {
    const db = database();
    const extract = fileURLToPath(
      new URL("../../deploy/agentctl/usage_extract.py", import.meta.url),
    );
    const fixture = fileURLToPath(new URL("./fixtures/codex-limits.jsonl", import.meta.url));
    const stdout = execFileSync("python3", [extract, fixture], { encoding: "utf8" });
    expect(stdout).not.toContain("CANARY");
    const { records, limits } = JSON.parse(stdout) as UsageReadOutput;
    expect(records).toHaveLength(1);
    expect(limits).toHaveLength(6);
    db.prepare(
      "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by) " +
        "VALUES ('holt-0a1b2c3d', 'example/repo#1', 'example__repo__1', 'example/repo', 'draft', 'codex', " +
        "'holt-0a1b2c3d', 'running', '/fictional-dir', '/fictional-briefing', '2026-12-17T08:00:00Z', 'owner')",
    ).run();
    const onLimits = vi.fn();
    const collector = new UsageCollector({
      db,
      catalog,
      now: () => NOW,
      onLimits,
      reader: {
        readUsage: async () => ({
          records,
          limits,
          cursor: "fixture",
          skipped_unparsed: 0,
          skipped_unknown_shape: 0,
        }),
      },
    });
    await collector.pollOnce();
    await collector.pollOnce();
    expect(
      db.prepare("SELECT window, used_percent, source FROM limit_snapshots ORDER BY id").all(),
    ).toEqual([
      { window: "5h", used_percent: 81.25, source: "codex_log" },
      { window: "7d", used_percent: 45, source: "codex_log" },
      { window: "7d", used_percent: 46.5, source: "codex_log" },
      { window: "5h", used_percent: 101, source: "codex_log" },
    ]);
    expect(db.prepare("SELECT plan_type, credits FROM limit_snapshots WHERE id = 1").get()).toEqual(
      {
        plan_type: "plus",
        credits: '{"has_credits":true,"unlimited":false,"balance":12}',
      },
    );
    expect(onLimits).toHaveBeenCalledTimes(1);
    expect(onLimits.mock.calls[0]?.[0]).toMatchObject([
      { used_percent: 101 },
      { used_percent: 46.5 },
    ]);
    const view = queryLimits(db, catalog, NOW);
    expect(JSON.stringify(view)).not.toContain("credits");
    expect(view.windows[0]).toMatchObject({
      end: RESET,
      latest: { used_percent: 101 },
      readings: [{ used_percent: 81.25 }, { used_percent: 101 }],
    });
    expect(analyzeCompletedWindows(db, catalog, "codex", "5h", RESET).estimate.windows).toEqual([
      expect.objectContaining({ resets_at: RESET / 1_000, used_percent: 101 }),
    ]);

    const nextReset = RESET + 5 * 60 * MINUTE;
    const nextReadingAt = RESET + MINUTE;
    storeCodexLimits(db, [reading(nextReadingAt, 8, nextReset)], nextReadingAt);
    expect(queryLimits(db, catalog, nextReadingAt).windows[0]).toMatchObject({
      end: nextReset,
      readings: [{ used_percent: 8 }],
    });
  });

  it("samples unchanged rows every ten minutes, retains every change, and hides an expired percentage", () => {
    const db = database();
    const start = NOW - 60 * MINUTE;
    const nextReset = RESET + 5 * 60 * MINUTE;
    const samples = [
      reading(start, 30),
      reading(start + 9 * MINUTE, 30),
      reading(start + 10 * MINUTE, 30),
      reading(start + 11 * MINUTE, 32),
      reading(start + 13 * MINUTE, 32, nextReset),
      reading(start + 22 * MINUTE, 32, nextReset),
      reading(start + 23 * MINUTE, 32, nextReset),
    ];
    storeCodexLimits(db, samples, NOW);
    expect(
      db
        .prepare("SELECT observed_at, used_percent, resets_at FROM limit_snapshots ORDER BY id")
        .all(),
    ).toEqual(
      [0, 2, 3, 4, 6].map((index) => {
        const { observed_at, used_percent, resets_at } = samples[index]!;
        return { observed_at, used_percent, resets_at };
      }),
    );
    const expired = queryLimits(db, catalog, nextReset).windows[0]!;
    expect(expired).toMatchObject({
      latest: null,
      readings: [],
      last_reset_at: nextReset / 1_000,
      runway_at: null,
    });
  });

  it("keeps one window through 7 hours of steady two-second reset drift", () => {
    const db = database();
    const end = NOW + 6 * 24 * 60 * MINUTE;
    const start = NOW - 7 * 60 * MINUTE;
    // A reading every minute, each reporting a reset two seconds later than the one before.
    const drifting = Array.from({ length: 420 }, (_, index) => ({
      ...reading(start + index * MINUTE, 10 + index / 10, end + index * 2_000),
      window: "7d" as const,
      window_minutes: 10_080 as const,
    }));
    storeCodexLimits(db, drifting, NOW);
    expect(
      db
        .prepare("SELECT DISTINCT resets_at FROM limit_snapshots WHERE window = '7d'")
        .pluck()
        .all(),
    ).toEqual([end / 1_000]);
    expect(queryLimits(db, catalog, NOW).windows[1]?.readings).toHaveLength(420);
  });

  it("rejects malformed broker records without advancing the cursor", async () => {
    const db = database();
    db.prepare(
      "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at, started_by) " +
        "VALUES ('holt-01234567', 'example/repo#1', 'fixture', 'example/repo', 'draft', 'codex', 'holt-01234567', 'running', '/', '/', '2026-12-17T08:00:00Z', 'owner')",
    ).run();
    const collector = new UsageCollector({
      db,
      catalog,
      logger,
      now: () => NOW,
      reader: {
        readUsage: async () => ({
          limits: [{ ...reading(NOW, 80), credits: { note: "CANARY-DO-NOT-LEAK" } }],
          records: [],
          cursor: "fixture",
          skipped_unparsed: 0,
          skipped_unknown_shape: 0,
        }),
      },
    });
    await collector.pollOnce();
    expect(db.prepare("SELECT cursor FROM usage_cursors").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM limit_snapshots").all()).toEqual([]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("CANARY");
  });
});

describe("subscription estimates", () => {
  it("requires three qualifying readings and excludes gaps of 20 minutes, readings before usage and 9 percent", () => {
    const db = database();
    for (const [index, options] of [{}, {}, { gap: 20 }, { gap: -1 }, { percent: 9 }].entries())
      addCompleted(db, NOW - (index + 1) * 6 * 60 * MINUTE, options);
    const result = analyzeCompletedWindows(db, catalog, "codex", "5h", NOW);
    expect(result.estimate.windows).toHaveLength(2);
    expect(result.estimate).toMatchObject({ tokens: null, dollars: null, confidence: "low" });
  });

  it("returns the constant median and zero IQR, with high confidence only when all devices are recent", () => {
    const db = database();
    for (let index = 1; index <= 8; index += 1) addCompleted(db, NOW - index * 6 * 60 * MINUTE);
    const allDevices = analyzeCompletedWindows(db, catalog, "codex", "5h", NOW, true).estimate;
    expect(allDevices.confidence).toBe("high");
    expect(allDevices.windows).toHaveLength(8);
    expect(allDevices.tokens).toEqual({ median: 2, q1: 2, q3: 2, spread: 0, samples: 8 });
    expect(allDevices.dollars).toEqual(allDevices.tokens);
    expect(allDevices.better_proxy).toBeNull();
    expect(queryLimits(db, catalog, NOW).windows[0]?.estimate.confidence).toBe("medium");
  });

  it("shows inferred resets in the current chart but excludes them from estimates and model samples", () => {
    const db = database();
    const week = 7 * 24 * 60 * MINUTE;
    for (let index = 1; index <= 3; index += 1) {
      const reset = NOW - index * week;
      const observed = reset - MINUTE;
      addUsage(db, observed - MINUTE, 120, "fictional-sonnet", "claude");
      storeManualLimit(
        db,
        {
          provider: "claude",
          window: "7d",
          used_percent: 60,
          observed_at: observed,
          resets_at: reset / 1_000,
        },
        NOW,
      );
    }
    const inferred = { provider: "claude", window: "7d", used_percent: 60 } as const;
    storeManualLimit(db, inferred, NOW);
    expect(queryLimits(db, catalog, NOW).windows[3]).toMatchObject({
      reset_inferred: true,
      readings: [{ used_percent: 60, source: "manual" }],
    });
    addUsage(db, NOW + MINUTE, 6, "fictional-sonnet", "claude");
    storeManualLimit(db, { ...inferred, used_percent: 61 }, NOW + 2 * MINUTE);
    const result = analyzeCompletedWindows(db, catalog, "claude", "7d", NOW + week);
    expect(result.estimate.windows).toHaveLength(3);
    expect(result.estimate).toMatchObject({
      tokens: { median: 2, q1: 2, q3: 2, samples: 3 },
      dollars: { median: 2, q1: 2, q3: 2, samples: 3 },
      confidence: "low",
    });
    expect(result.models).toEqual([
      { model: "fictional-sonnet", windows: 3, tokens: 200, cost_usd: 200 },
    ]);
  });

  it("keeps an explicit confirmation of the same inferred reading", () => {
    const db = database();
    const request = {
      provider: "claude",
      window: "5h",
      used_percent: 82,
      observed_at: NOW,
    } as const;
    const end = NOW + 5 * 60 * MINUTE;
    expect(storeManualLimit(db, request, NOW)?.latest?.reset_inferred).toBe(1);
    const confirmed = { ...request, resets_at: (end - 2_000) / 1_000 };
    expect(storeManualLimit(db, confirmed, NOW)?.latest?.reset_inferred).toBe(0);
    expect(storeManualLimit(db, confirmed, NOW)).toEqual({ saved: false });
    expect(queryLimits(db, catalog, NOW).windows[2]?.readings).toHaveLength(1);
  });

  it("moves inferred readings onto a later confirmed reset and counts the window", async () => {
    const db = database();
    // The window began 30 seconds before the first reading, which has no reset.
    const end = NOW - 10 * MINUTE - 30_000 + 5 * 60 * MINUTE;
    const notifyLimit = vi.fn(async () => "sent" as const);
    const alert = createLimitAlerts({
      db,
      notifier: { enabled: true, notifyLimit },
      logger,
      now: () => NOW,
    });
    const manual = (percent: number, minutesAgo: number, resetsAt?: number) => {
      const saved = storeManualLimit(
        db,
        {
          provider: "claude",
          window: "5h",
          used_percent: percent,
          observed_at: NOW - minutesAgo * MINUTE,
          ...(resetsAt === undefined ? {} : { resets_at: resetsAt / 1_000 }),
        },
        NOW,
      );
      alert(saved?.latest === undefined ? [] : [saved.latest]);
      return saved;
    };
    const claims = () =>
      db.prepare("SELECT resets_at, threshold FROM limit_alerts ORDER BY resets_at").all();

    expect(manual(85, 10)?.latest).toMatchObject({
      resets_at: end / 1_000 + 30,
      reset_inferred: 1,
    });
    expect(claims()).toEqual([]);
    addUsage(db, NOW - 6 * MINUTE, 172, "fictional-sonnet", "claude");
    expect(manual(86, 5, end)?.latest).toMatchObject({ resets_at: end / 1_000, reset_inferred: 0 });
    expect(manual(87, 2, end)?.saved).toBe(true);
    await Promise.resolve();
    expect(
      db.prepare("SELECT used_percent, resets_at, reset_inferred FROM limit_snapshots").all(),
    ).toEqual(
      [85, 86, 87].map((used_percent) => ({
        used_percent,
        resets_at: end / 1_000,
        reset_inferred: 0,
      })),
    );
    expect(notifyLimit).toHaveBeenCalledTimes(1);
    expect(notifyLimit).toHaveBeenCalledWith(
      expect.objectContaining({ resets_at: end / 1_000, used_percent: 86 }),
    );
    expect(claims()).toEqual([{ resets_at: end / 1_000, threshold: 80 }]);
    expect(queryLimits(db, catalog, NOW).windows[2]).toMatchObject({
      end,
      reset_inferred: false,
      readings: [{ used_percent: 85 }, { used_percent: 86 }, { used_percent: 87 }],
    });
    const after = analyzeCompletedWindows(db, catalog, "claude", "5h", end + MINUTE);
    expect(after.estimate.windows).toEqual([
      {
        observed_at: NOW - 2 * MINUTE,
        used_percent: 87,
        resets_at: end / 1_000,
        source: "manual",
        priced: true,
      },
    ]);
  });

  it("never moves a confirmed reset onto a nearby inferred one", () => {
    const db = database();
    const end = NOW + 60 * MINUTE;
    // Observed 30 seconds before this window began, so inferred 30 seconds before its reset.
    const early = { provider: "codex", window: "5h", used_percent: 90 } as const;
    storeManualLimit(db, { ...early, observed_at: end - 300 * MINUTE - 30_000 }, NOW);
    storeCodexLimits(db, [reading(NOW - MINUTE, 20, end)], NOW);
    expect(
      db.prepare("SELECT resets_at, reset_inferred FROM limit_snapshots ORDER BY id").all(),
    ).toEqual([
      { resets_at: end / 1_000 - 30, reset_inferred: 1 },
      { resets_at: end / 1_000, reset_inferred: 0 },
    ]);
  });

  it("only estimates completed windows that reset within the 90-day lookback", () => {
    const db = database();
    const cutoff = NOW - LIMIT_RULES.estimateHistoryDays * 24 * 60 * MINUTE;
    addCompleted(db, cutoff - 12 * 60 * MINUTE, { alpha: 0, beta: 800 });
    addCompleted(db, cutoff - 6 * 60 * MINUTE, { alpha: 900 });
    for (const end of [cutoff, cutoff + 6 * 60 * MINUTE, NOW - 6 * 60 * MINUTE]) {
      addCompleted(db, end);
    }
    const { estimate, models } = analyzeCompletedWindows(db, catalog, "codex", "5h", NOW);
    expect(estimate.windows.map((window) => window.resets_at)).toEqual(
      [NOW - 6 * 60 * MINUTE, cutoff + 6 * 60 * MINUTE, cutoff].map((end) => end / 1_000),
    );
    expect(estimate.tokens).toMatchObject({ median: 2, samples: 3 });
    expect(models).toEqual([{ model: "fictional-alpha", windows: 3, tokens: 200, cost_usd: 200 }]);
  });

  it("counts a model at 80 percent of known dollars and excludes it at 79 percent", () => {
    const db = database();
    addCompleted(db, NOW - 6 * 60 * MINUTE, { alpha: 79, beta: 21 });
    const models = () => analyzeCompletedWindows(db, catalog, "codex", "5h", NOW).models;
    expect(models()[0]).toMatchObject({ model: "fictional-alpha", windows: 0, tokens: null });
    addCompleted(db, NOW - 12 * 60 * MINUTE, { alpha: 80, beta: 20 });
    expect(models()[0]).toMatchObject({ model: "fictional-alpha", windows: 1, tokens: null });
    addCompleted(db, NOW - 18 * 60 * MINUTE, { alpha: 85, beta: 15, percent: 40 });
    addCompleted(db, NOW - 24 * 60 * MINUTE, { alpha: 90, beta: 10, percent: 20 });
    expect(models()[0]).toEqual({
      model: "fictional-alpha",
      windows: 3,
      tokens: 250,
      cost_usd: 250,
    });
  });

  it("compares known UTC month-to-date usage against the effective $20 plan and projects month end", () => {
    const db = database();
    const now = Date.parse("2026-12-16T12:00:00Z");
    saveLimitPlan(db, {
      provider: "codex",
      name: "Example earlier plan",
      price_usd: 10,
      effective_date: "2026-11-01",
    });
    saveLimitPlan(db, {
      provider: "codex",
      name: "Example plan",
      price_usd: 20,
      effective_date: "2026-12-04",
    });
    saveLimitPlan(db, {
      provider: "codex",
      name: "Example future plan",
      price_usd: 30,
      effective_date: "2026-12-17",
    });
    saveLimitPlan(db, {
      provider: "claude",
      name: "Example plan",
      price_usd: 10,
      effective_date: "2026-12-04",
    });
    addUsage(db, Date.parse("2026-11-30T23:59:59.999Z"), 99);
    addUsage(db, Date.parse("2026-12-01T00:00:00Z"), 40);
    addUsage(db, now, 900, "fictional-unknown");
    addUsage(db, now, 10, "fictional-sonnet", "claude");
    addUsage(db, now + 1, 100);
    const month = queryMonthlyValue(db, catalog, now);
    expect(month.month).toBe("2026-12");
    expect(month.projection_deferred).toBe(false);
    expect(month.providers[0]).toMatchObject({
      plan_usd: 20,
      cost_usd: 40,
      unpriced: 1,
      ratio: 2,
      projected_usd: 80,
      projected_ratio: 4,
    });
    expect(month.total).toMatchObject({
      cost_usd: 50,
      plan_usd: 30,
      unpriced: 1,
      projected_usd: 100,
    });
  });

  it("defers month-end projections until exactly 24 hours into the UTC month", () => {
    const db = database();
    const cutoff = Date.parse("2026-12-02T00:00:00Z");
    addUsage(db, cutoff - MINUTE, 10);
    saveLimitPlan(db, {
      provider: "codex",
      name: "Example plan",
      price_usd: 20,
      effective_date: "2026-12-01",
    });

    const early = queryMonthlyValue(db, catalog, cutoff - 1);
    expect(early.projection_deferred).toBe(true);
    for (const value of [...early.providers, early.total]) {
      expect(value).toMatchObject({ projected_usd: null, projected_ratio: null });
    }
    expect(early.providers[0]).toMatchObject({ cost_usd: 10, ratio: 0.5 });

    const ready = queryMonthlyValue(db, catalog, cutoff);
    expect(ready.projection_deferred).toBe(false);
    expect(ready.providers[0]).toMatchObject({ projected_usd: 310, projected_ratio: 15.5 });
    expect(ready.total.projected_usd).toBe(310);
  });

  it("projects the cap only within the active window from fresh rising readings", () => {
    const sample = (offset: number, used_percent: number) => ({
      observed_at: NOW + offset * MINUTE,
      used_percent,
      source: "manual",
    });
    const readings = [sample(-20, 10), sample(-10, 30), sample(0, 50)];
    expect(projectRunway(readings, NOW, NOW + 60 * MINUTE)).toBe(NOW + 25 * MINUTE);
    expect(projectRunway(readings, NOW, NOW + 25 * MINUTE)).toBeNull();
    expect(projectRunway(readings, NOW + 31 * MINUTE, NOW + 60 * MINUTE)).toBeNull();
    expect(projectRunway([...readings, sample(1, 45)], NOW + MINUTE, NOW + 60 * MINUTE)).toBeNull();
    expect(projectRunway([...readings, sample(1, 100)], NOW + MINUTE, NOW + 60 * MINUTE)).toBe(
      NOW + MINUTE,
    );
  });
});

describe("completed window cache", () => {
  function poll(db: Db, prices = catalog) {
    const before = limitHistoryStats.reads;
    const result = queryLimits(db, prices, NOW);
    return {
      result,
      reads: limitHistoryStats.reads - before,
      q3: result.windows[0]?.estimate.tokens?.q3,
    };
  }

  it("answers an unchanged poll without reading history and rereads after any change", () => {
    const db = database();
    for (let index = 1; index <= 4; index += 1) addCompleted(db, NOW - index * 6 * 60 * MINUTE);
    const cold = poll(db);
    expect(cold.reads).toBeGreaterThan(0);
    expect(cold.q3).toBe(2);
    expect(poll(db)).toEqual({ ...cold, reads: 0 });

    // A late usage row inside a completed window. That window, the model lists for both
    // durations and the month to date are read again.
    const late = NOW - 6 * 60 * MINUTE - 40 * MINUTE;
    addUsage(db, late, 100);
    expect(poll(db)).toMatchObject({ reads: 4, q3: 2.5 });
    expect(poll(db).reads).toBe(0);

    // An upsert that changes a row in place keeps MAX(id) but still counts.
    db.prepare(
      "INSERT INTO usage_events (ts, provider, model, native_session_id, dedupe_id, input_tokens) " +
        "VALUES (?, 'codex', 'fictional-alpha', 'fixture', ?, 300) " +
        "ON CONFLICT (provider, dedupe_id) DO UPDATE SET input_tokens = excluded.input_tokens",
    ).run(late, `${late}:fictional-alpha`);
    expect(poll(db)).toMatchObject({ reads: 4, q3: 3.5 });

    db.prepare("DELETE FROM usage_events WHERE ts = ?").run(late);
    expect(poll(db)).toMatchObject({ reads: 4, q3: 2 });
    expect(poll(db).reads).toBe(0);

    // A manual edit of a completed window's reading, then a new reading. Only the readings are
    // read again.
    db.prepare("UPDATE limit_snapshots SET used_percent = 25 WHERE resets_at = ?").run(
      (NOW - 6 * 60 * MINUTE) / 1_000,
    );
    expect(poll(db)).toMatchObject({ reads: 1, q3: 2.5 });
    storeCodexLimits(db, [reading(NOW - MINUTE, 12)], NOW);
    expect(poll(db).reads).toBe(1);
    expect(poll(db).reads).toBe(0);

    // A different price catalog starts again.
    const reloaded = parsePriceCatalog(`${catalogText}\n# reloaded\n`);
    expect(poll(db, reloaded).reads).toBe(cold.reads);
    expect(poll(db, reloaded).reads).toBe(0);
  });

  it("counts an Applier draft as Claude usage and rereads after one is recorded or replayed", () => {
    const db = database();
    for (let index = 1; index <= 2; index += 1) addCompleted(db, NOW - index * 6 * 60 * MINUTE);
    poll(db);
    expect(poll(db).reads).toBe(0);

    const result = {
      session_id: "00000000-0000-4000-8000-000000000001",
      usage: { service_tier: "standard" },
      modelUsage: {
        "fictional-sonnet": {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    };
    const draftAt = NOW - 2 * 60 * MINUTE;
    recordDocumentUsage(db, catalog, "applier", result, draftAt);
    expect(
      db.prepare("SELECT provider, session_id, app FROM usage_events WHERE app = 'applier'").all(),
    ).toEqual([{ provider: "claude", session_id: null, app: "applier" }]);
    const revision = (hour: number) =>
      db
        .prepare("SELECT revision FROM usage_revisions WHERE provider = 'claude' AND hour = ?")
        .get(hour) as { revision: number } | undefined;
    expect(revision(Math.floor(draftAt / 3_600_000))?.revision).toBe(1);
    expect(poll(db).reads).toBeGreaterThan(0);
    expect(poll(db).reads).toBe(0);

    // A replay with a later timestamp moves the row: both hours are marked changed.
    const replayAt = draftAt + 3 * 60 * MINUTE;
    recordDocumentUsage(
      db,
      catalog,
      "applier",
      {
        ...result,
        modelUsage: {
          "fictional-sonnet": { ...result.modelUsage["fictional-sonnet"], outputTokens: 6 },
        },
      },
      replayAt,
    );
    expect(revision(Math.floor(draftAt / 3_600_000))?.revision).toBe(2);
    expect(revision(Math.floor(replayAt / 3_600_000))?.revision).toBe(1);
  });

  it("answers a warm poll over 90 days of history much faster than a cold one", () => {
    const db = database();
    const start = NOW - 91 * 24 * 60 * MINUTE;
    const usage = db.prepare(
      "INSERT INTO usage_events (ts, provider, model, native_session_id, dedupe_id, input_tokens) " +
        "VALUES (?, ?, ?, 'fixture', ?, 100)",
    );
    const snapshot = db.prepare(
      "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, resets_at, " +
        "window_minutes, reset_inferred) VALUES (?, ?, 'manual', ?, ?, ?, ?, 0)",
    );
    db.transaction(() => {
      for (const [provider, model] of [
        ["codex", "fictional-alpha"],
        ["claude", "fictional-sonnet"],
      ] as const) {
        for (let ts = start; ts < NOW; ts += 2 * MINUTE)
          usage.run(ts, provider, model, `${provider}${ts}`);
        for (const [window, minutes] of [
          ["5h", 300],
          ["7d", 10_080],
        ] as const) {
          const duration = minutes * MINUTE;
          for (let end = start + duration; end < NOW + duration; end += duration) {
            for (let at = end - duration + 10 * MINUTE; at <= Math.min(end, NOW); at += 10 * MINUTE)
              snapshot.run(
                at,
                provider,
                window,
                (100 * (at - end + duration)) / duration,
                end / 1_000,
                minutes,
              );
          }
        }
      }
    })();
    const timed = () => {
      const began = performance.now();
      const result = queryLimits(db, catalog, NOW);
      return { result, elapsed: performance.now() - began };
    };
    const cold = timed();
    const warm = [timed(), timed(), timed()];
    expect(cold.result.windows[0]?.estimate.windows.length).toBeGreaterThan(400);
    for (const run of warm) expect(run.result).toEqual(cold.result);
    expect(Math.min(...warm.map((run) => run.elapsed))).toBeLessThan(cold.elapsed / 5);
  }, 60_000);
});

describe("subscription notifications", () => {
  it("sends one push per threshold and reset, ignores old snapshots, persists claims, and emits only the fixed message", async () => {
    const db = database();
    const received: { body: string; link?: string }[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      req.setEncoding("utf8");
      let body = "";
      req.on("data", (data: string) => {
        body += data;
      });
      req.on("end", () => {
        received.push({ body, link: String(req.headers["click"]) });
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposers.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("test server has no port");
    const notifier = new NtfyNotifier({
      baseUrl: `http://127.0.0.1:${address.port}`,
      topic: "fixture",
      publicOrigin: "https://holt.example",
      token: new Secret("fixture-notification-credential"),
      logger,
      now: () => NOW,
    });
    const metrics = createHoltMetrics({ db, now: () => NOW, priceCatalog: catalog });
    const options = { db, notifier, logger, onSent: metrics.recordLimitAlert, now: () => NOW };
    const alert = createLimitAlerts(options);
    const ingest = (percent: number, reset = RESET, age = 0) =>
      storeCodexLimits(db, [reading(NOW - age * MINUTE, percent, reset)], NOW);
    alert(ingest(79, RESET, 4));
    alert(ingest(82, RESET, 3));
    alert(ingest(85, RESET + 2_000, 2));
    await notifier.idle();
    expect(received).toEqual([
      {
        body: "Codex 5-hour window at 82%, resets 14:35 UTC",
        link: "https://holt.example/usage/limits",
      },
    ]);
    // Recreating the alert service uses the same durable claim, even with a higher reading.
    createLimitAlerts(options)(ingest(86, RESET, 1));
    await notifier.idle();
    expect(received).toHaveLength(1);
    const nextReset = RESET + 5 * 60 * MINUTE;
    alert(ingest(99, RESET - 60 * MINUTE, 31));
    await notifier.idle();
    expect(received).toHaveLength(1);
    alert(ingest(90, nextReset));
    await notifier.idle();
    expect(received).toHaveLength(2);
    expect(received[1]?.body).toBe("Codex 5-hour window at 90%, resets 19:35 UTC");
    expect(metrics.registry.render()).toContain(
      'holt_limit_used_percent{provider="codex",window="5h"} 90',
    );
    expect(metrics.registry.render()).toContain(
      'holt_limit_snapshot_age_seconds{provider="codex",window="5h"} 0',
    );
    expect(metrics.registry.render()).toContain(
      'holt_limit_alerts_total{provider="codex",window="5h"} 2',
    );
    expect(createHoltMetrics({ db, priceCatalog: catalog }).registry.render()).toContain(
      'holt_limit_alerts_total{provider="codex",window="5h"} 2',
    );
    // Exercise the stale guard directly with a fresh key older than 30 minutes.
    const latest = latestLimit(db, "codex", "5h")!;
    alert([{ ...latest, observed_at: NOW - 31 * MINUTE, resets_at: nextReset / 1_000 + 1 }]);
    await notifier.idle();
    expect(received).toHaveLength(2);
    saveLimitSettings(db, { provider: "codex", window: "5h", threshold: 80, second_threshold: 95 });
    alert(ingest(96, nextReset));
    await notifier.idle();
    expect(received[2]?.body).toContain("96%");
    status = 503;
    const failure = ingest(82, nextReset + 60 * MINUTE);
    alert(failure);
    expect(latestLimit(db, "codex", "5h")?.used_percent).toBe(82);
    await notifier.idle();
    expect(logger.warn).toHaveBeenCalledWith(
      { kind: "subscription_limit", status: 503 },
      "ntfy did not accept a notification",
    );
    expect(metrics.registry.render()).toContain(
      'holt_limit_alerts_total{provider="codex",window="5h"} 3',
    );
    status = 200;
    const weeklyReset = Date.parse("2026-12-22T14:35:00Z");
    alert(
      storeCodexLimits(
        db,
        [{ ...reading(NOW, 88, weeklyReset), window: "7d", window_minutes: 10_080 }],
        NOW,
      ),
    );
    await notifier.idle();
    expect(received.at(-1)).toEqual({
      body: "Codex weekly window at 88%, resets Tue 14:35 UTC",
      link: "https://holt.example/usage/limits",
    });
  });

  it("keeps routine, approval and subscription hourly budgets independent", async () => {
    const notifier = new NtfyNotifier({
      baseUrl: "http://127.0.0.1:2586",
      topic: "fixture",
      publicOrigin: "https://holt.example",
      token: new Secret("fictional-notification-credential"),
      logger,
      fetchFn: async () => new Response(null, { status: 200 }),
      now: () => NOW,
    });
    const push = () =>
      notifier.notifyLimit({
        provider: "codex",
        window: "5h",
        used_percent: 90,
        resets_at: RESET / 1_000,
      });
    for (let index = 0; index < MAX_PER_HOUR; index += 1) {
      expect(await notifier.notify({ kind: "waiting", sessionId: String(index) })).toBe("sent");
    }
    for (let index = 0; index < MAX_APPROVALS_PER_HOUR; index += 1) {
      expect(await notifier.notify({ kind: "approval", sessionId: String(index) })).toBe("sent");
    }
    for (let index = 0; index < MAX_LIMIT_ALERTS_PER_HOUR; index += 1)
      expect(await push()).toBe("sent");
    expect(await push()).toBe("dropped");
    expect(await notifier.notify({ kind: "waiting", sessionId: "routine" })).toBe("dropped");
    expect(await notifier.notify({ kind: "approval", sessionId: "approval" })).toBe("dropped");
    expect(await notifier.notify({ kind: "send_failed" })).toBe("sent");
  });
});

describe("owner limit routes", () => {
  it("serves rolling Claude usage and stores manual readings, prices and settings with an audit chain", async () => {
    const db = database();
    addUsage(db, NOW - 2 * MINUTE, 120, "fictional-sonnet", "claude", 500);
    addUsage(db, NOW - 310 * MINUTE, 80, "fictional-sonnet", "claude");
    const server = Fastify();
    disposers.push(() => server.close());
    registerUsageApi(server, {
      db,
      catalog,
      audit: createAudit({ db, logger }),
      now: () => NOW,
      publicOrigin: "https://holt.example",
      isAgentRequest: (request) => request.headers["x-test-agent"] === "yes",
    });
    const before = await server.inject({ method: "GET", url: "/usage/limits" });
    expect(before.statusCode).toBe(200);
    expect(before.headers["cache-control"]).toBe("no-store");
    expect(
      before.json().windows.filter(({ provider }: { provider: string }) => provider === "claude"),
    ).toMatchObject([
      { window: "5h", latest: null, usage: { tokens: 120, cache_read_tokens: 500 } },
      { window: "7d", latest: null, usage: { tokens: 200, cache_read_tokens: 500 } },
    ]);
    const snapshot = {
      provider: "claude",
      window: "5h",
      used_percent: 40,
      resets_at: RESET / 1_000,
    };
    const send = (payload: object, headers?: Record<string, string>) =>
      server.inject({
        method: "POST",
        url: "/usage/limits/snapshots",
        payload,
        ...(headers === undefined ? {} : { headers }),
      });
    expect((await send(snapshot, { "x-test-agent": "yes" })).statusCode).toBe(403);
    expect((await send(snapshot, { origin: "https://example.invalid" })).statusCode).toBe(403);
    expect((await send({ ...snapshot, token: "CANARY" })).statusCode).toBe(400);
    expect((await send({ ...snapshot, observed_at: NOW + 1 })).statusCode).toBe(400);
    expect((await send(snapshot)).json()).toEqual({ saved: true });
    expect((await send(snapshot)).json()).toEqual({ saved: false });
    expect(
      (
        await server.inject({
          method: "PUT",
          url: "/usage/limits/plan",
          payload: {
            provider: "claude",
            name: "Fictional plan",
            price_usd: 20,
            effective_date: "2026-12-01",
          },
        })
      ).statusCode,
    ).toBe(200);
    const settings = { provider: "claude", window: "5h", threshold: 80, second_threshold: 95 };
    expect(
      (await server.inject({ method: "PUT", url: "/usage/limits/alerts", payload: settings }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: "PUT",
          url: "/usage/limits/alerts",
          payload: { ...settings, second_threshold: 79 },
        })
      ).statusCode,
    ).toBe(400);
    const unattended = (payload: object, headers?: Record<string, string>) =>
      server.inject({
        method: "PUT",
        url: "/usage/limits/unattended",
        payload,
        ...(headers === undefined ? {} : { headers }),
      });
    const numbers = { reserve_percent: 40, alert_hours: 3 };
    expect((await unattended(numbers, { "x-test-agent": "yes" })).statusCode).toBe(403);
    expect((await unattended(numbers, { origin: "https://example.invalid" })).statusCode).toBe(403);
    for (const bad of [
      { reserve_percent: 91, alert_hours: 3 },
      { reserve_percent: 40, alert_hours: 0 },
      { reserve_percent: 40, alert_hours: 25 },
      { reserve_percent: 40 },
      { ...numbers, off: true },
    ])
      expect((await unattended(bad)).statusCode).toBe(400);
    const unset = await server.inject({ method: "GET", url: "/usage/limits" });
    expect(unset.json().unattended).toEqual({ reserve_percent: 25, alert_hours: 2 });
    expect((await unattended(numbers)).json()).toEqual({ saved: true });
    expect(
      db
        .prepare("SELECT detail FROM audit WHERE action = 'usage.unattended_settings'")
        .pluck()
        .all(),
    ).toEqual([JSON.stringify(numbers)]);
    const after = await server.inject({ method: "GET", url: "/usage/limits" });
    expect(after.json().unattended).toEqual(numbers);
    expect(after.json().windows[2].latest).toEqual({
      observed_at: NOW,
      used_percent: 40,
      source: "manual",
    });
    expect(after.json().settings[2]).toEqual(settings);
    expect(verifyAuditChain(db)).toEqual({ ok: true, rows: 5 });
  });
});
