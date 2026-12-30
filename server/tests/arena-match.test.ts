import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { ArenaService } from "../src/arena/match.js";
import type { ArenaRunRequest, ArenaRunResult, ArenaRunner } from "../src/arena/runner.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { QuotaSaver } from "../src/limits/quota.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { parsePriceCatalog, type PriceCatalog } from "../src/usage/prices.js";
import { allowEveryone, createLogCapture } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const HIDDEN_SENTINEL = "SECRET_HIDDEN_ASSERTION_MARKER_98765";
const HIDDEN_TEST_FILENAME = "secret_hidden_check_xyz.test.mjs";

const TEST_PRICES_TOML = `
schema = 1
version = 1

[[model]]
provider = "claude"
id = "claude-sonnet-4-6"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 3.0
output_per_mtok = 15.0
cache_read_per_mtok = 0.3
cache_write_5m_per_mtok = 3.75
source = "https://example.invalid/claude"
checked = "2026-12-01"

[[model]]
provider = "codex"
id = "gpt-5.3-codex"
aliases = []
service_tier = "standard"
effective_from = "2026-01-01"
input_per_mtok = 2.0
output_per_mtok = 8.0
cache_read_per_mtok = 0.2
reasoning_per_mtok = 8.0
source = "https://example.invalid/codex"
checked = "2026-12-01"
`;

const testCatalog: PriceCatalog = parsePriceCatalog(TEST_PRICES_TOML);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "holt-arena-match-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleTask(tasksDir: string, id = "s-demo", extraText = "v1"): string {
  const taskDir = join(tasksDir, id);
  mkdirSync(join(taskDir, "starting-point"), { recursive: true });
  mkdirSync(join(taskDir, "hidden-tests", "test", "hidden"), { recursive: true });
  writeFileSync(
    join(taskDir, "task.json"),
    JSON.stringify({
      schema_version: 1,
      id,
      title: "Demo arena task",
      tier: "S",
      kind: "bulk-implementation",
      time_limit_seconds: 120,
      check_command: ["node", "--test", `test/hidden/${HIDDEN_TEST_FILENAME}`],
    }),
  );
  writeFileSync(join(taskDir, "instructions.md"), `# Demo task\nBuild it (${extraText}).\n`);
  writeFileSync(
    join(taskDir, "starting-point", "index.mjs"),
    `export const version = ${JSON.stringify(extraText)};\n`,
  );
  writeFileSync(
    join(taskDir, "hidden-tests", "test", "hidden", HIDDEN_TEST_FILENAME),
    `// ${HIDDEN_SENTINEL}\nimport assert from "node:assert/strict";\nassert.ok(true);\n`,
  );
  return taskDir;
}

function insertUsageEvent(
  db: Db,
  params: {
    ts: number;
    provider: "claude" | "codex";
    model: string;
    sessionId: string | null;
    dedupeId: string;
    inputTokens?: number;
    outputTokens?: number;
  },
): void {
  db.prepare(
    "INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id, " +
      "service_tier, input_tokens, output_tokens) VALUES (?, ?, ?, ?, 'native', ?, 'standard', ?, ?)",
  ).run(
    params.ts,
    params.provider,
    params.model,
    params.sessionId,
    params.dedupeId,
    params.inputTokens ?? 1_000,
    params.outputTokens ?? 500,
  );
}

function insertLimitSnapshot(
  db: Db,
  params: {
    observedAt: number;
    provider: "claude" | "codex";
    window: "5h" | "7d";
    usedPercent: number;
    resetsAt: number;
    source?: string;
  },
): void {
  const windowMinutes = params.window === "5h" ? 300 : 10_080;
  db.prepare(
    "INSERT INTO limit_snapshots (observed_at, provider, source, window, used_percent, resets_at, " +
      "window_minutes, reset_inferred) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
  ).run(
    params.observedAt,
    params.provider,
    params.source ?? (params.provider === "codex" ? "codex_log" : "manual"),
    params.window,
    params.usedPercent,
    params.resetsAt,
    windowMinutes,
  );
}

function openHarness(
  options: {
    runner?: ArenaRunner;
    hasCapacity?: () => boolean;
    capacityPollMs?: number;
    now?: () => number;
    dataDir?: string;
    tasksDir?: string;
    db?: Db;
  } = {},
) {
  const dataDir = options.dataDir ?? makeTempDir("holt-arena-data-");
  const tasksDir = options.tasksDir ?? makeTempDir("holt-arena-tasks-");
  const db = options.db ?? openDatabase(dataDir);
  if (options.db === undefined) {
    migrate(db);
  }
  const logger = createLogger("error", createLogCapture().stream);
  const audit = createAudit({ db, logger });
  const now = options.now ?? Date.now;
  const quota = QuotaSaver.open({ db, audit, now, kindOf: () => undefined })!;
  const service = new ArenaService({
    db,
    dataDir,
    tasksDir,
    catalog: testCatalog,
    audit,
    quota,
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.hasCapacity === undefined ? {} : { hasCapacity: options.hasCapacity }),
    ...(options.capacityPollMs === undefined ? {} : { capacityPollMs: options.capacityPollMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    logger,
  });
  return { db, dataDir, tasksDir, audit, logger, service, quota };
}

function makeRecipe(overrides: Record<string, unknown> = {}) {
  return {
    name: "Baseline setup",
    tool: "codex",
    model: "gpt-5.3-codex",
    provider_account: "codex-main",
    prompt: "Solve the task cleanly.",
    ...overrides,
  };
}

describe("matches that wait for quota that is left over", () => {
  const MINUTE = 60_000;
  const actor = { actor: "owner:laptop", peer: "100.64.0.2" };

  async function waitingHarness() {
    let clock = Date.parse("2026-06-01T10:00:00.000Z");
    let started = 0;
    const h = openHarness({
      now: () => clock,
      runner: {
        unavailable: () => null,
        async run(): Promise<ArenaRunResult> {
          started += 1;
          const at = new Date(clock).toISOString();
          return {
            outcome: "finished",
            failure: null,
            startedAt: at,
            endedAt: at,
            questions: 0,
            stops: 0,
            check: { passed: true, exitCode: 0 },
          };
        },
      },
    });
    createSampleTask(h.tasksDir, "s-demo");
    h.service.createRecipe("setup-a", makeRecipe(), actor);
    h.service.createRecipe("setup-b", makeRecipe({ name: "Other" }), actor);
    const request = async () => {
      const wanted = {
        task_id: "s-demo",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 2,
      };
      const answer = await h.service.estimateMatch(wanted);
      if (!answer.ok) throw new Error(answer.error);
      return { ...wanted, estimate_hash: answer.estimate.estimate_hash };
    };
    const read = (window: "5h" | "7d", usedPercent: number, resetsInMs: number) =>
      insertLimitSnapshot(h.db, {
        observedAt: clock,
        provider: "codex",
        window,
        usedPercent,
        resetsAt: Math.floor((clock + resetsInMs) / 1000),
      });
    const turnOn = (leftover: boolean) => h.quota.saveSettings({ ...h.quota.settings(), leftover });
    return {
      ...h,
      request,
      read,
      turnOn,
      started: () => started,
      pass: (ms: number) => (clock += ms),
    };
  }

  /** One earlier match, each run of which used 3% of the 5 hours and took 10 minutes. */
  async function measured(h: Awaited<ReturnType<typeof waitingHarness>>) {
    const first = await h.service.createMatch(await h.request(), actor);
    expect(first.ok).toBe(true);
    await h.service.waitForIdle();
    h.db
      .prepare(
        "UPDATE arena_runs SET limit_5h_delta = 3, limit_7d_delta = 0, duration_ms = ?, " +
          "limit_5h_blank_reason = NULL, limit_7d_blank_reason = NULL",
      )
      .run(10 * MINUTE);
    h.pass(MINUTE);
  }

  it("refuses a match while it is off, changed or one too many", async () => {
    const h = await waitingHarness();
    const request = await h.request();
    expect(await h.service.waitForLeftover(request, actor)).toMatchObject({
      status: 409,
      error: "leftover_off",
    });
    h.turnOn(true);
    expect(
      await h.service.waitForLeftover({ ...request, estimate_hash: "0".repeat(64) }, actor),
    ).toMatchObject({ status: 409, error: "estimate_changed" });
    for (let count = 0; count < 10; count += 1) {
      expect(await h.service.waitForLeftover(request, actor)).toEqual({ ok: true });
    }
    expect(await h.service.waitForLeftover(request, actor)).toMatchObject({
      status: 409,
      error: "waiting_full",
    });
    const [first] = h.service.overview().waiting!;
    expect(h.service.removeWaiting(first!.id, actor)).toBe(true);
    expect(h.service.removeWaiting(first!.id, actor)).toBe(false);
    expect(h.service.overview()).toMatchObject({ leftover: true, matches: [] });
    expect(h.service.overview().waiting).toHaveLength(9);
  });

  it("starts the one that fits before the reset, once, and only while it is on", async () => {
    const h = await waitingHarness();
    await measured(h);
    h.turnOn(true);
    await h.service.waitForLeftover(await h.request(), actor);
    await h.service.waitForLeftover(await h.request(), actor);
    const reason = () => h.service.overview().waiting![0]!.reason;
    const before = h.started();

    await h.service.startLeftover();
    expect(reason()).toBe("no_reading");
    h.read("7d", 70, 5 * 24 * 60 * MINUTE);
    // Four runs of 10 minutes on one account do not end in half an hour.
    h.read("5h", 60, 30 * MINUTE);
    await h.service.startLeftover();
    expect(reason()).toBe("too_long");
    h.pass(MINUTE);
    h.read("5h", 60, 90 * MINUTE);
    // Four runs that moved no whole percent may still take one each: 77 + 4 is over 80.
    h.read("7d", 77, 5 * 24 * 60 * MINUTE);
    await h.service.startLeftover();
    expect(reason()).toBe("too_big");
    h.pass(MINUTE);
    h.read("7d", 76, 5 * 24 * 60 * MINUTE);
    h.turnOn(false);
    await h.service.startLeftover();
    expect(h.started()).toBe(before);

    h.turnOn(true);
    const [first] = h.service.overview().waiting!;
    await Promise.all([h.service.startLeftover(), h.service.startLeftover()]);
    expect(h.service.getMatch(first!.id)).toBeDefined();
    expect(h.service.overview().waiting).toHaveLength(1);
    await h.service.waitForIdle();
    expect(h.started()).toBe(before + 4);
    // The readings are from before that match, so they say nothing of what it left.
    await h.service.startLeftover();
    expect(h.service.overview().waiting).toHaveLength(1);
    expect(reason()).toBe("no_reading");
    const made = h.db
      .prepare("SELECT actor FROM audit WHERE action = 'arena.match_create' AND target = ?")
      .get(first!.id);
    expect(made).toEqual({ actor: "system" });
  });

  it("does not start one it never measured, nor one whose task has changed", async () => {
    const h = await waitingHarness();
    h.turnOn(true);
    await h.service.waitForLeftover(await h.request(), actor);
    h.read("5h", 10, 90 * MINUTE);
    h.read("7d", 10, 24 * 60 * MINUTE);
    await h.service.startLeftover();
    expect(h.service.overview().waiting![0]!.reason).toBe("no_estimate");
    writeFileSync(join(h.tasksDir, "s-demo", "instructions.md"), "# Another task\n");
    await h.service.startLeftover();
    expect(h.service.overview().waiting![0]!.reason).toBe("changed");
    expect(h.started()).toBe(0);
  });
});

describe("Arena match engine and API", () => {
  it("runs two setups x three repeats = six runs with check results, usage, and unknown-price handling", async () => {
    let clock = Date.parse("2026-06-01T10:00:00.000Z");
    let seq = 0;
    const h = openHarness({
      now: () => clock,
      runner: {
        unavailable: () => null,
        async run(request: ArenaRunRequest): Promise<ArenaRunResult> {
          seq += 1;
          const startedAt = new Date(clock).toISOString();
          clock += 1_000;
          const endedAt = new Date(clock).toISOString();
          const isA = request.recipe.id === "setup-a";
          insertUsageEvent(h.db, {
            ts: clock,
            provider: isA ? "codex" : "claude",
            model: isA ? "gpt-5.3-codex" : "unknown-custom-model",
            sessionId: request.sessionId,
            dedupeId: `d-${seq}`,
            inputTokens: isA ? 100_000 : 200_000,
            outputTokens: isA ? 50_000 : 25_000,
          });
          return {
            outcome: "finished",
            failure: null,
            startedAt,
            endedAt,
            questions: isA ? 1 : 0,
            stops: isA ? 0 : 2,
            check: { passed: isA, exitCode: isA ? 0 : 1 },
          };
        },
      },
    });

    try {
      createSampleTask(h.tasksDir, "s-demo");
      const actor = { actor: "owner:laptop", peer: "100.64.0.2" };
      expect(h.service.createRecipe("setup-a", makeRecipe({ name: "Setup A" }), actor).ok).toBe(
        true,
      );
      expect(
        h.service.createRecipe(
          "setup-b",
          makeRecipe({
            name: "Setup B",
            tool: "claude",
            model: "claude-sonnet-4-6",
            provider_account: "claude-personal",
          }),
          actor,
        ).ok,
      ).toBe(true);

      const est = await h.service.estimateMatch({
        task_id: "s-demo",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 3,
      });
      expect(est.ok).toBe(true);
      if (!est.ok) return;
      expect(est.estimate.status).toBe("unknown");
      expect(est.estimate.total_runs).toBe(6);
      expect(est.estimate.total_tokens).toBeNull();
      expect(est.estimate.total_cost_usd).toBeNull();

      // Wrong estimate hash must be refused with 409.
      const wrongHash = await h.service.createMatch(
        {
          task_id: "s-demo",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 3,
          estimate_hash: "0".repeat(64),
        },
        actor,
      );
      expect(wrongHash.ok).toBe(false);
      if (!wrongHash.ok) {
        expect(wrongHash.status).toBe(409);
        expect(wrongHash.error).toBe("estimate_changed");
      }

      const created = await h.service.createMatch(
        {
          task_id: "s-demo",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 3,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      await h.service.waitForIdle();

      const match = h.service.getMatch(created.match.id);
      expect(match?.status).toBe("completed");
      expect(match?.runs).toHaveLength(6);
      expect(match?.completed_runs).toBe(6);

      const runsA = match!.runs.filter((run) => run.recipe_id === "setup-a");
      const runsB = match!.runs.filter((run) => run.recipe_id === "setup-b");
      expect(runsA).toHaveLength(3);
      expect(runsB).toHaveLength(3);

      for (const run of runsA) {
        expect(run.status).toBe("finished");
        expect(run.check_passed).toBe(true);
        expect(run.check_exit_code).toBe(0);
        expect(run.questions).toBe(1);
        expect(run.stops).toBe(0);
        expect(run.usage.total_tokens).toBe(150_000);
        // 100k * $2/M + 50k * $8/M = $0.2 + $0.4 = $0.6
        expect(run.usage.cost_usd).toBe(0.6);
        expect(run.usage.unpriced_events).toBe(0);
      }
      for (const run of runsB) {
        expect(run.status).toBe("finished");
        expect(run.check_passed).toBe(false);
        expect(run.check_exit_code).toBe(1);
        expect(run.questions).toBe(0);
        expect(run.stops).toBe(2);
        expect(run.usage.total_tokens).toBe(225_000);
        // Unknown price stays null, never 0.
        expect(run.usage.cost_usd).toBeNull();
        expect(run.usage.unpriced_events).toBe(1);
        // Claude readings are manual; with none entered, reason is recorded.
        expect(run.limit_5h.delta_percent).toBeNull();
        expect(run.limit_5h.blank_reason).toBe("missing_before_reading");
      }

      // Now a fresh estimate uses the earlier finished runs, and the old hash is refused with 409.
      const estAfter = await h.service.estimateMatch({
        task_id: "s-demo",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 3,
      });
      expect(estAfter.ok).toBe(true);
      if (!estAfter.ok) return;
      expect(estAfter.estimate.estimate_hash).not.toBe(est.estimate.estimate_hash);
      expect(estAfter.estimate.status).toBe("known");
      expect(estAfter.estimate.setups[0]?.sample_count).toBe(3);
      expect(estAfter.estimate.setups[0]?.tokens_per_run).toBe(150_000);
      expect(estAfter.estimate.setups[0]?.cost_usd_per_run).toBe(0.6);
      expect(estAfter.estimate.setups[0]?.estimated_cost_usd).toBe(1.8);
      // Setup B had unknown prices, so its cost estimate stays null (never 0).
      expect(estAfter.estimate.setups[1]?.tokens_per_run).toBe(225_000);
      expect(estAfter.estimate.setups[1]?.cost_usd_per_run).toBeNull();
      expect(estAfter.estimate.total_cost_usd).toBeNull();

      const staleConfirm = await h.service.createMatch(
        {
          task_id: "s-demo",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 3,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      expect(staleConfirm.ok).toBe(false);
      if (!staleConfirm.ok) expect(staleConfirm.status).toBe(409);
    } finally {
      h.db.close();
    }
  });

  it("serializes and fairly interleaves runs on the same account while overlapping different accounts and respecting helper accounts", async () => {
    const activeAccounts = new Set<string>();
    let sameAccountOverlap = false;
    let maxParallelDifferentAccounts = 0;
    let currentRunning = 0;
    const startOrder: string[] = [];

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const h = openHarness({
      runner: {
        unavailable: () => null,
        async run(request: ArenaRunRequest): Promise<ArenaRunResult> {
          const accounts = new Set<string>([request.recipe.provider_account]);
          for (const helper of request.recipe.helper_agents) {
            if (helper.provider_account !== undefined) accounts.add(helper.provider_account);
          }
          for (const account of accounts) {
            if (activeAccounts.has(account)) sameAccountOverlap = true;
            activeAccounts.add(account);
          }
          currentRunning += 1;
          if (currentRunning > maxParallelDifferentAccounts) {
            maxParallelDifferentAccounts = currentRunning;
          }
          startOrder.push(request.recipe.id);
          const startedAt = new Date().toISOString();
          await delay(25);
          const endedAt = new Date().toISOString();
          currentRunning -= 1;
          for (const account of accounts) activeAccounts.delete(account);
          return {
            outcome: "finished",
            failure: null,
            startedAt,
            endedAt,
            questions: 0,
            stops: 0,
            check: { passed: true, exitCode: 0 },
          };
        },
      },
    });

    try {
      createSampleTask(h.tasksDir, "s-sched");
      const actor = { actor: "owner", peer: "" };

      // Part 1: Two setups sharing account `codex-shared` must strictly interleave and never overlap.
      h.service.createRecipe(
        "same-a",
        makeRecipe({ name: "Same A", provider_account: "codex-shared" }),
        actor,
      );
      h.service.createRecipe(
        "same-b",
        makeRecipe({ name: "Same B", provider_account: "codex-shared" }),
        actor,
      );

      const est1 = await h.service.estimateMatch({
        task_id: "s-sched",
        setups: [{ recipe_id: "same-a" }, { recipe_id: "same-b" }],
        repeats: 3,
      });
      if (!est1.ok) throw new Error(est1.message);
      const m1 = await h.service.createMatch(
        {
          task_id: "s-sched",
          setups: [{ recipe_id: "same-a" }, { recipe_id: "same-b" }],
          repeats: 3,
          estimate_hash: est1.estimate.estimate_hash,
        },
        actor,
      );
      if (!m1.ok) throw new Error(m1.message);
      await h.service.waitForIdle();

      expect(sameAccountOverlap).toBe(false);
      expect(maxParallelDifferentAccounts).toBe(1);
      // Fair interleaving per repeat: A, B, A, B, A, B (never A, A, A, B, B, B).
      expect(startOrder).toEqual(["same-a", "same-b", "same-a", "same-b", "same-a", "same-b"]);

      // Part 2: Different accounts overlap side by side.
      startOrder.length = 0;
      maxParallelDifferentAccounts = 0;
      h.service.createRecipe(
        "diff-a",
        makeRecipe({ name: "Diff A", provider_account: "acct-one" }),
        actor,
      );
      h.service.createRecipe(
        "diff-b",
        makeRecipe({ name: "Diff B", provider_account: "acct-two" }),
        actor,
      );
      const est2 = await h.service.estimateMatch({
        task_id: "s-sched",
        setups: [{ recipe_id: "diff-a" }, { recipe_id: "diff-b" }],
        repeats: 2,
      });
      if (!est2.ok) throw new Error(est2.message);
      const m2 = await h.service.createMatch(
        {
          task_id: "s-sched",
          setups: [{ recipe_id: "diff-a" }, { recipe_id: "diff-b" }],
          repeats: 2,
          estimate_hash: est2.estimate.estimate_hash,
        },
        actor,
      );
      if (!m2.ok) throw new Error(m2.message);
      await h.service.waitForIdle();
      expect(sameAccountOverlap).toBe(false);
      expect(maxParallelDifferentAccounts).toBe(2);

      // Part 3: Helper-agent account conflict prevents overlap even when primary accounts differ.
      maxParallelDifferentAccounts = 0;
      h.service.createRecipe(
        "helper-orch",
        makeRecipe({
          name: "Orchestrator with helper",
          provider_account: "acct-alpha",
          helper_agents: [
            {
              name: "coder",
              model: "gpt-5.3-codex",
              provider_account: "acct-beta",
            },
          ],
        }),
        actor,
      );
      h.service.createRecipe(
        "beta-only",
        makeRecipe({ name: "Beta only", provider_account: "acct-beta" }),
        actor,
      );
      const est3 = await h.service.estimateMatch({
        task_id: "s-sched",
        setups: [{ recipe_id: "helper-orch" }, { recipe_id: "beta-only" }],
        repeats: 2,
      });
      if (!est3.ok) throw new Error(est3.message);
      const m3 = await h.service.createMatch(
        {
          task_id: "s-sched",
          setups: [{ recipe_id: "helper-orch" }, { recipe_id: "beta-only" }],
          repeats: 2,
          estimate_hash: est3.estimate.estimate_hash,
        },
        actor,
      );
      if (!m3.ok) throw new Error(m3.message);
      await h.service.waitForIdle();
      expect(sameAccountOverlap).toBe(false);
      expect(maxParallelDifferentAccounts).toBe(1);
    } finally {
      h.db.close();
    }
  });

  it("respects shared session capacity and waits rather than exceeding it", async () => {
    let externalActive = 1;
    const maxSessions = 1;
    let peakTotalActive = 0;
    let currentArena = 0;

    const h = openHarness({
      hasCapacity: () => externalActive + h.service.activeRunCount() < maxSessions,
      capacityPollMs: 15,
      runner: {
        unavailable: () => null,
        async run(): Promise<ArenaRunResult> {
          currentArena += 1;
          peakTotalActive = Math.max(peakTotalActive, externalActive + currentArena);
          const startedAt = new Date().toISOString();
          await new Promise((resolve) => setTimeout(resolve, 15));
          const endedAt = new Date().toISOString();
          currentArena -= 1;
          return {
            outcome: "finished",
            failure: null,
            startedAt,
            endedAt,
            questions: 0,
            stops: 0,
            check: { passed: true, exitCode: 0 },
          };
        },
      },
    });

    try {
      createSampleTask(h.tasksDir, "s-cap");
      const actor = { actor: "owner", peer: "" };
      h.service.createRecipe("cap-a", makeRecipe({ provider_account: "acct-1" }), actor);
      h.service.createRecipe("cap-b", makeRecipe({ provider_account: "acct-2" }), actor);

      const est = await h.service.estimateMatch({
        task_id: "s-cap",
        setups: [{ recipe_id: "cap-a" }, { recipe_id: "cap-b" }],
        repeats: 1,
      });
      if (!est.ok) throw new Error(est.message);

      const created = await h.service.createMatch(
        {
          task_id: "s-cap",
          setups: [{ recipe_id: "cap-a" }, { recipe_id: "cap-b" }],
          repeats: 1,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      if (!created.ok) throw new Error(created.message);

      // While external session occupies the only slot, nothing launches.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(h.service.activeRunCount()).toBe(0);
      expect(h.service.getMatch(created.match.id)?.queued_runs).toBe(2);

      // Free the external slot; runs proceed one at a time without exceeding maxSessions=1.
      externalActive = 0;
      await h.service.waitForIdle();
      expect(peakTotalActive).toBe(1);
      expect(h.service.getMatch(created.match.id)?.status).toBe("completed");
    } finally {
      h.db.close();
    }
  });

  it("computes percent-of-plan delta when clean and blanks with reason on other usage, reset, or stale/missing reading", async () => {
    const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
    const reset5h = Math.floor((baseMs + 4 * 3_600_000) / 1_000);
    const reset7d = Math.floor((baseMs + 6 * 86_400_000) / 1_000);
    let clock = baseMs;
    let runIndex = 0;

    const h = openHarness({
      now: () => clock,
      runner: {
        unavailable: () => null,
        async run(request: ArenaRunRequest): Promise<ArenaRunResult> {
          runIndex += 1;
          const startedAt = new Date(clock).toISOString();
          clock += 60_000;
          const endedAt = new Date(clock).toISOString();

          if (runIndex === 1) {
            // Clean run: only this session used codex, same reset window.
            insertUsageEvent(h.db, {
              ts: clock - 10_000,
              provider: "codex",
              model: "gpt-5.3-codex",
              sessionId: request.sessionId,
              dedupeId: `clean-${runIndex}`,
            });
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "5h",
              usedPercent: 27.5,
              resetsAt: reset5h,
            });
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "7d",
              usedPercent: 12,
              resetsAt: reset7d,
            });
          } else if (runIndex === 2) {
            // Something else used codex during the run.
            insertUsageEvent(h.db, {
              ts: clock - 20_000,
              provider: "codex",
              model: "gpt-5.3-codex",
              sessionId: null,
              dedupeId: `external-laptop-${runIndex}`,
            });
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "5h",
              usedPercent: 35,
              resetsAt: reset5h,
            });
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "7d",
              usedPercent: 15,
              resetsAt: reset7d,
            });
          } else if (runIndex === 3) {
            // Window reset happened during the run.
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "5h",
              usedPercent: 4,
              resetsAt: reset5h + 5 * 3_600,
            });
            insertLimitSnapshot(h.db, {
              observedAt: clock,
              provider: "codex",
              window: "7d",
              usedPercent: 16,
              resetsAt: reset7d,
            });
          }
          // runIndex === 4 writes no after reading -> missing_after_reading.

          return {
            outcome: "finished",
            failure: null,
            startedAt,
            endedAt,
            questions: 0,
            stops: 0,
            check: { passed: true, exitCode: 0 },
          };
        },
      },
    });

    try {
      createSampleTask(h.tasksDir, "s-limits");
      const actor = { actor: "owner", peer: "" };
      h.service.createRecipe(
        "codex-a",
        makeRecipe({ name: "Codex A", tool: "codex", provider_account: "codex-main" }),
        actor,
      );
      h.service.createRecipe(
        "codex-b",
        makeRecipe({ name: "Codex B", tool: "codex", provider_account: "codex-main" }),
        actor,
      );

      // Fresh before readings right before match start.
      insertLimitSnapshot(h.db, {
        observedAt: baseMs - 5_000,
        provider: "codex",
        window: "5h",
        usedPercent: 20,
        resetsAt: reset5h,
      });
      insertLimitSnapshot(h.db, {
        observedAt: baseMs - 5_000,
        provider: "codex",
        window: "7d",
        usedPercent: 10,
        resetsAt: reset7d,
      });

      const est = await h.service.estimateMatch({
        task_id: "s-limits",
        setups: [{ recipe_id: "codex-a" }, { recipe_id: "codex-b" }],
        repeats: 2,
      });
      if (!est.ok) throw new Error(est.message);

      const created = await h.service.createMatch(
        {
          task_id: "s-limits",
          setups: [{ recipe_id: "codex-a" }, { recipe_id: "codex-b" }],
          repeats: 2,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      if (!created.ok) throw new Error(created.message);
      await h.service.waitForIdle();

      const runs = h.service.getMatch(created.match.id)!.runs;
      expect(runs).toHaveLength(4);

      // Run 1: clean delta.
      expect(runs[0]!.limit_5h).toEqual({
        before_percent: 20,
        after_percent: 27.5,
        delta_percent: 7.5,
        blank_reason: null,
      });
      expect(runs[0]!.limit_7d).toEqual({
        before_percent: 10,
        after_percent: 12,
        delta_percent: 2,
        blank_reason: null,
      });

      // Run 2: blank with other_account_usage.
      expect(runs[1]!.limit_5h.delta_percent).toBeNull();
      expect(runs[1]!.limit_5h.blank_reason).toBe("other_account_usage");
      expect(runs[1]!.limit_7d.delta_percent).toBeNull();
      expect(runs[1]!.limit_7d.blank_reason).toBe("other_account_usage");

      // Run 3: 5h reset, 7d clean (15 -> 16).
      expect(runs[2]!.limit_5h.delta_percent).toBeNull();
      expect(runs[2]!.limit_5h.blank_reason).toBe("window_reset");
      expect(runs[2]!.limit_7d.delta_percent).toBe(1);
      expect(runs[2]!.limit_7d.blank_reason).toBeNull();

      // Run 4: no after snapshot -> missing_after_reading.
      expect(runs[3]!.limit_5h.delta_percent).toBeNull();
      expect(runs[3]!.limit_5h.blank_reason).toBe("missing_after_reading");
    } finally {
      h.db.close();
    }
  });

  it("separates results by task version when a task file changes and enforces sample-size comparison rules", async () => {
    let seq = 0;
    const h = openHarness({
      runner: {
        unavailable: () => null,
        async run(request: ArenaRunRequest): Promise<ArenaRunResult> {
          seq += 1;
          const nowIso = new Date(
            Date.parse("2026-06-01T10:00:00.000Z") + seq * 1_000,
          ).toISOString();
          const isA = request.recipe.id === "setup-a";
          insertUsageEvent(h.db, {
            ts: Date.parse(nowIso),
            provider: "codex",
            model: "gpt-5.3-codex",
            sessionId: request.sessionId,
            dedupeId: `res-${seq}`,
            inputTokens: isA ? 10_000 : 80_000,
            outputTokens: isA ? 5_000 : 40_000,
          });
          return {
            outcome: "finished",
            failure: null,
            startedAt: nowIso,
            endedAt: new Date(Date.parse(nowIso) + (isA ? 2_000 : 10_000)).toISOString(),
            questions: 0,
            stops: 0,
            check: { passed: isA, exitCode: isA ? 0 : 1 },
          };
        },
      },
    });

    try {
      const taskDir = createSampleTask(h.tasksDir, "s-ver", "v1");
      const actor = { actor: "owner", peer: "" };
      h.service.createRecipe("setup-a", makeRecipe({ name: "Setup A" }), actor);
      h.service.createRecipe("setup-b", makeRecipe({ name: "Setup B" }), actor);

      // Run 3 repeats on v1 (< 10 -> "too few to compare", no setup named as better).
      const estV1 = await h.service.estimateMatch({
        task_id: "s-ver",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 3,
      });
      if (!estV1.ok) throw new Error(estV1.message);
      const mV1 = await h.service.createMatch(
        {
          task_id: "s-ver",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 3,
          estimate_hash: estV1.estimate.estimate_hash,
        },
        actor,
      );
      if (!mV1.ok) throw new Error(mV1.message);
      await h.service.waitForIdle();

      const resUnder10 = await h.service.results({ taskId: "s-ver" });
      expect(resUnder10.groups).toHaveLength(1);
      const gV1 = resUnder10.groups[0]!;
      expect(gV1.task_version).toBe(estV1.estimate.task_version);
      expect(gV1.comparisons).toHaveLength(1);
      expect(gV1.comparisons[0]!.status).toBe("too_few_to_compare");
      expect(gV1.comparisons[0]!.label).toBe("too few to compare");
      for (const metric of gV1.comparisons[0]!.metrics) {
        expect(metric.better_setup).toBeNull();
      }

      // Edit a task file -> new task_version; results must not mix v1 and v2.
      writeFileSync(join(taskDir, "instructions.md"), "# Demo task\nBuild it (v2).\n");

      // Run 12 repeats on v2 (10..29 -> "inconclusive", no setup named as better).
      const estV2a = await h.service.estimateMatch({
        task_id: "s-ver",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 12,
      });
      if (!estV2a.ok) throw new Error(estV2a.message);
      expect(estV2a.estimate.task_version).not.toBe(estV1.estimate.task_version);
      // Estimate for v2 must NOT reuse v1's finished runs!
      expect(estV2a.estimate.status).toBe("unknown");

      const mV2a = await h.service.createMatch(
        {
          task_id: "s-ver",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 12,
          estimate_hash: estV2a.estimate.estimate_hash,
        },
        actor,
      );
      if (!mV2a.ok) throw new Error(mV2a.message);
      await h.service.waitForIdle();

      const res12 = await h.service.results({ taskId: "s-ver" });
      expect(res12.groups).toHaveLength(2);
      const gV2a = res12.groups.find((g) => g.task_version === estV2a.estimate.task_version)!;
      expect(gV2a.setups[0]!.runs).toBe(12);
      expect(gV2a.comparisons[0]!.status).toBe("inconclusive");
      expect(gV2a.comparisons[0]!.label).toBe("inconclusive");
      for (const metric of gV2a.comparisons[0]!.metrics) {
        expect(metric.better_setup).toBeNull();
      }

      // Add 18 more repeats on v2 -> 30 per setup -> "difference found in this sample" where CI excludes 0.
      const estV2b = await h.service.estimateMatch({
        task_id: "s-ver",
        setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
        repeats: 18,
      });
      if (!estV2b.ok) throw new Error(estV2b.message);
      const mV2b = await h.service.createMatch(
        {
          task_id: "s-ver",
          setups: [{ recipe_id: "setup-a" }, { recipe_id: "setup-b" }],
          repeats: 18,
          estimate_hash: estV2b.estimate.estimate_hash,
        },
        actor,
      );
      if (!mV2b.ok) throw new Error(mV2b.message);
      await h.service.waitForIdle();

      const res30 = await h.service.results({
        taskId: "s-ver",
        taskVersion: estV2a.estimate.task_version,
      });
      expect(res30.groups).toHaveLength(1);
      const cmp = res30.groups[0]!.comparisons[0]!;
      expect(cmp.min_runs).toBe(30);
      expect(cmp.status).toBe("difference_found");
      expect(cmp.label).toBe("difference found in this sample");

      const passCmp = cmp.metrics.find((m) => m.metric === "pass_rate")!;
      expect(passCmp.status).toBe("difference_found");
      expect(passCmp.better_setup).toEqual({ recipe_id: "setup-a", recipe_version: 1 });
      const tokenCmp = cmp.metrics.find((m) => m.metric === "tokens")!;
      expect(tokenCmp.status).toBe("difference_found");
      expect(tokenCmp.better_setup).toEqual({ recipe_id: "setup-a", recipe_version: 1 });
      // Both setups always had 0 questions -> interval includes 0 -> inconclusive, no better_setup.
      const questionsCmp = cmp.metrics.find((m) => m.metric === "questions")!;
      expect(questionsCmp.status).toBe("inconclusive");
      expect(questionsCmp.better_setup).toBeNull();

      // Forbidden words must never appear anywhere in results JSON.
      const serialized = JSON.stringify(res30).toLowerCase();
      expect(serialized).not.toContain("significant");
      expect(serialized).not.toContain("proves");
    } finally {
      h.db.close();
    }
  });

  it("marks in-progress runs interrupted on restart and supports cancelling a running match", async () => {
    const dataDir = makeTempDir("holt-arena-restart-data-");
    const tasksDir = makeTempDir("holt-arena-restart-tasks-");
    createSampleTask(tasksDir, "s-ctrl");
    const db = openDatabase(dataDir);
    migrate(db);

    try {
      let abortedCount = 0;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const hangingRunner: ArenaRunner = {
        unavailable: () => null,
        run(_request, signal) {
          releaseFirst();
          return new Promise<ArenaRunResult>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              abortedCount += 1;
              reject(new Error("aborted"));
            });
          });
        },
      };

      const h1 = openHarness({ db, dataDir, tasksDir, runner: hangingRunner });
      const actor = { actor: "owner", peer: "" };
      h1.service.createRecipe("ctrl-a", makeRecipe({ provider_account: "acct-same" }), actor);
      h1.service.createRecipe("ctrl-b", makeRecipe({ provider_account: "acct-same" }), actor);

      const est = await h1.service.estimateMatch({
        task_id: "s-ctrl",
        setups: [{ recipe_id: "ctrl-a" }, { recipe_id: "ctrl-b" }],
        repeats: 2,
      });
      if (!est.ok) throw new Error(est.message);

      // Start match 1 and cancel it.
      const m1 = await h1.service.createMatch(
        {
          task_id: "s-ctrl",
          setups: [{ recipe_id: "ctrl-a" }, { recipe_id: "ctrl-b" }],
          repeats: 2,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      if (!m1.ok) throw new Error(m1.message);
      await firstStarted;

      // Second concurrent match is refused with 409.
      const second = await h1.service.createMatch(
        {
          task_id: "s-ctrl",
          setups: [{ recipe_id: "ctrl-a" }, { recipe_id: "ctrl-b" }],
          repeats: 2,
          estimate_hash: est.estimate.estimate_hash,
        },
        actor,
      );
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.status).toBe(409);
        expect(second.error).toBe("match_in_progress");
      }

      const cancelled = await h1.service.cancelMatch(m1.match.id, actor);
      expect(cancelled.ok).toBe(true);
      if (!cancelled.ok) return;
      expect(cancelled.match.status).toBe("cancelled");
      expect(abortedCount).toBe(1);
      expect(cancelled.match.runs.every((run) => run.status === "cancelled")).toBe(true);

      // Simulate a crash/restart: insert an in-progress match and queued/running runs directly,
      // then instantiate a fresh ArenaService against the same database.
      const nowIso = new Date().toISOString();
      h1.service.store.createMatch(
        {
          id: "match-0123456789abcdef",
          task_id: "s-ctrl",
          task_version: est.estimate.task_version,
          repeats: 1,
          status: "running",
          estimate_hash: est.estimate.estimate_hash,
          created_at: nowIso,
          started_at: nowIso,
          ended_at: null,
        },
        [
          {
            id: "run-1",
            match_id: "match-0123456789abcdef",
            task_id: "s-ctrl",
            task_version: est.estimate.task_version,
            recipe_id: "ctrl-a",
            recipe_version: 1,
            provider_account: "acct-same",
            provider_accounts: ["acct-same"],
            repeat_number: 1,
            schedule_order: 0,
            session_id: "holt-11111111",
          },
          {
            id: "run-2",
            match_id: "match-0123456789abcdef",
            task_id: "s-ctrl",
            task_version: est.estimate.task_version,
            recipe_id: "ctrl-b",
            recipe_version: 1,
            provider_account: "acct-same",
            provider_accounts: ["acct-same"],
            repeat_number: 1,
            schedule_order: 1,
            session_id: "holt-22222222",
          },
        ],
      );
      h1.service.store.markRunRunning("run-1", nowIso);

      // Restart: a new ArenaService marks both running and queued runs as interrupted.
      const h2 = openHarness({ db, dataDir, tasksDir });
      const recovered = h2.service.getMatch("match-0123456789abcdef");
      expect(recovered?.status).toBe("interrupted");
      expect(recovered?.interrupted_runs).toBe(2);
      expect(recovered?.runs.map((run) => run.status)).toEqual(["interrupted", "interrupted"]);

      // Results exclude both cancelled and interrupted runs and expose their counts visibly.
      const res = await h2.service.results({ taskId: "s-ctrl" });
      expect(res.groups).toHaveLength(1);
      expect(res.groups[0]!.excluded).toEqual({
        interrupted: 2,
        cancelled: 4,
        in_progress: 0,
      });
      for (const setup of res.groups[0]!.setups) {
        expect(setup.runs).toBe(0);
        expect(setup.pass_rate).toEqual({ n: 0, passed: 0, rate: null, interval: null });
      }
    } finally {
      db.close();
    }
  });

  it("starts one match when two requests arrive together, and ends one whose runner throws at once", async () => {
    const tasksDir = makeTempDir("holt-arena-race-tasks-");
    createSampleTask(tasksDir, "s-race");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;
    const h = openHarness({
      tasksDir,
      runner: {
        unavailable: () => null,
        run() {
          runs += 1;
          if (runs > 1) throw new Error("broken runner");
          return held.then(() => Promise.reject(new Error("broken runner")));
        },
      },
    });
    try {
      const actor = { actor: "owner", peer: "" };
      h.service.createRecipe("race-a", makeRecipe(), actor);
      const request = { task_id: "s-race", setups: [{ recipe_id: "race-a" }], repeats: 2 };
      const est = await h.service.estimateMatch(request);
      if (!est.ok) throw new Error(est.message);
      const confirmed = { ...request, estimate_hash: est.estimate.estimate_hash };
      const outcomes = await Promise.all([
        h.service.createMatch(confirmed, actor),
        h.service.createMatch(confirmed, actor),
      ]);
      expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
      expect(outcomes.find((outcome) => !outcome.ok)).toMatchObject({ error: "match_in_progress" });
      release();
      await h.service.waitForIdle();
      expect(h.service.listMatches()).toMatchObject([{ status: "completed", completed_runs: 2 }]);

      // Infrastructure failures (e.g. runner_error, sandbox_unavailable) are excluded from pass rates.
      const res = await h.service.results({ taskId: "s-race" });
      expect(res.groups[0]!.excluded.interrupted).toBe(2);
      expect(res.groups[0]!.setups[0]!.runs).toBe(0);
    } finally {
      h.db.close();
    }
  });

  it("enforces cookie auth (401), Origin (403), agent socket refusal (403), no-store, no-runner refusal, audit rules, and hides hidden tests", async () => {
    const h = openHarness(); // no runner configured
    createSampleTask(h.tasksDir, "s-http");
    let agentSocket = false;

    const app = buildApp({
      db: h.db,
      logger: h.logger,
      signIn: {
        publicOrigin: ORIGIN,
        identity: allowEveryone,
        audit: h.audit,
      },
      arena: {
        service: h.service,
        isAgentRequest: () => agentSocket,
      },
    });
    await app.ready();

    try {
      // 401 without a session cookie.
      const noCookie = await app.inject({
        method: "GET",
        url: "/api/arena/tasks",
        headers: { "x-forwarded-for": "100.64.0.2" },
      });
      expect(noCookie.statusCode).toBe(401);

      // Pair to obtain a real session cookie.
      const { code } = createPairingCode(h.db, h.audit, "admin:test", {});
      const paired = await app.inject({
        method: "POST",
        url: "/api/pair",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ code: formatPairingCode(code), device_label: "laptop" }),
      });
      expect(paired.statusCode).toBe(200);
      const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;

      // 403 with wrong Origin on GET and POST.
      const wrongOriginGet = await app.inject({
        method: "GET",
        url: "/api/arena/tasks",
        headers: { "x-forwarded-for": "100.64.0.2", origin: "https://evil.example", cookie },
      });
      expect(wrongOriginGet.statusCode).toBe(403);

      const wrongOriginPost = await app.inject({
        method: "POST",
        url: "/api/arena/recipes",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: "https://evil.example",
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ id: "r1", ...makeRecipe() }),
      });
      expect(wrongOriginPost.statusCode).toBe(403);

      // 403 on agent socket request.
      agentSocket = true;
      const onAgent = await app.inject({
        method: "GET",
        url: "/api/arena/tasks",
        headers: { "x-forwarded-for": "100.64.0.2", cookie },
      });
      expect(onAgent.statusCode).toBe(403);
      agentSocket = false;

      // GET /api/arena/tasks returns summary only — never hidden-test names or contents.
      const tasksRes = await app.inject({
        method: "GET",
        url: "/api/arena/tasks",
        headers: { "x-forwarded-for": "100.64.0.2", cookie },
      });
      expect(tasksRes.statusCode).toBe(200);
      expect(tasksRes.headers["cache-control"]).toBe("no-store");
      expect(tasksRes.body).not.toContain(HIDDEN_SENTINEL);
      expect(tasksRes.body).not.toContain(HIDDEN_TEST_FILENAME);
      expect(tasksRes.body).not.toContain("hidden-tests");
      expect(tasksRes.body).not.toContain("instructions");
      const tasksBody = tasksRes.json<{ tasks: Record<string, unknown>[] }>();
      expect(tasksBody.tasks).toHaveLength(1);
      expect(Object.keys(tasksBody.tasks[0]!).sort()).toEqual([
        "id",
        "kind",
        "tier",
        "time_limit_seconds",
        "title",
        "version",
      ]);

      // Create & update recipes with no runner configured (works, and creates immutable v1 & v2).
      const secretPrompt = "PRIVATE_PROMPT_NEVER_IN_AUDIT_4242";
      const createA = await app.inject({
        method: "POST",
        url: "/api/arena/recipes",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ id: "rec-a", ...makeRecipe({ prompt: secretPrompt }) }),
      });
      expect(createA.statusCode).toBe(201);
      expect(createA.headers["cache-control"]).toBe("no-store");
      expect(createA.json<{ recipe: { version: number } }>().recipe.version).toBe(1);

      const updateA = await app.inject({
        method: "PUT",
        url: "/api/arena/recipes/rec-a",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify(makeRecipe({ name: "Updated A", prompt: secretPrompt })),
      });
      expect(updateA.statusCode).toBe(201);
      expect(updateA.json<{ recipe: { version: number } }>().recipe.version).toBe(2);

      const createB = await app.inject({
        method: "POST",
        url: "/api/arena/recipes",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ id: "rec-b", ...makeRecipe({ name: "Rec B" }) }),
      });
      expect(createB.statusCode).toBe(201);

      // Estimate works without a runner, reporting unavailability cleanly.
      const estRes = await app.inject({
        method: "POST",
        url: "/api/arena/estimate",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          task_id: "s-http",
          setups: [{ recipe_id: "rec-a" }, { recipe_id: "rec-b" }],
          repeats: 3,
        }),
      });
      expect(estRes.statusCode).toBe(200);
      expect(estRes.body).not.toContain(HIDDEN_SENTINEL);
      const estJson = estRes.json<{
        estimate_hash: string;
        setups: { unavailable_reason: string }[];
      }>();
      expect(estJson.setups[0]!.unavailable_reason).toContain("No Arena runner");

      // Creating a match without a runner is refused with 503 and a clear reason.
      const matchRes = await app.inject({
        method: "POST",
        url: "/api/arena/matches",
        headers: {
          "x-forwarded-for": "100.64.0.2",
          origin: ORIGIN,
          cookie,
          "content-type": "application/json",
        },
        payload: JSON.stringify({
          task_id: "s-http",
          setups: [{ recipe_id: "rec-a" }, { recipe_id: "rec-b" }],
          repeats: 3,
          estimate_hash: estJson.estimate_hash,
        }),
      });
      expect(matchRes.statusCode).toBe(503);
      expect(matchRes.json()).toMatchObject({ error: "runner_unavailable" });

      // Read endpoints work without a runner and contain no hidden-test text.
      for (const path of [
        "/api/arena/recipes",
        "/api/arena/recipes/rec-a",
        "/api/arena/matches",
        "/api/arena/results",
      ]) {
        const res = await app.inject({
          method: "GET",
          url: path,
          headers: { "x-forwarded-for": "100.64.0.2", cookie },
        });
        expect(res.statusCode, path).toBe(200);
        expect(res.headers["cache-control"], path).toBe("no-store");
        expect(res.body, path).not.toContain(HIDDEN_SENTINEL);
        expect(res.body, path).not.toContain(HIDDEN_TEST_FILENAME);
      }

      // Audit log contains recipe changes with ids & counts only — never prompt text.
      const auditRows = h.db
        .prepare("SELECT action, target, detail FROM audit WHERE action LIKE 'arena.%' ORDER BY id")
        .all() as { action: string; target: string; detail: string }[];
      expect(auditRows.map((row) => row.action)).toEqual([
        "arena.recipe_create",
        "arena.recipe_update",
        "arena.recipe_create",
      ]);
      expect(JSON.stringify(auditRows)).not.toContain(secretPrompt);
      expect(JSON.parse(auditRows[0]!.detail)).toEqual({
        recipe_id: "rec-a",
        version: 1,
        skill_file_count: 0,
        helper_agent_count: 0,
      });
    } finally {
      await app.close();
      h.db.close();
    }
  });
});
