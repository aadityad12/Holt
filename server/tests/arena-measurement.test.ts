import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  arenaRunVerdict,
  type ArenaBallotResponse,
  type ArenaRunPhase,
  type LimitProvider,
} from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArenaRunResult, ArenaRunner } from "../src/arena/runner.js";
import { storeCodexReadings } from "../src/limits/store.js";
import { querySessionUsage } from "../src/usage/store.js";
import {
  ACTOR,
  auditOf,
  createSampleTask,
  estimateOf,
  evidence,
  finished,
  insertLimitSnapshot,
  insertUsageEvent,
  makeRecipe,
  openHarness,
  play,
  runnerOf,
  start,
} from "./arena-fixtures.js";

const MINUTE = 60_000;
const open: ReturnType<typeof openHarness>[] = [];

afterEach(async () => {
  for (const h of open.splice(0)) {
    await h.service.shutdown();
    h.db.close();
  }
});

function harness(options: Parameters<typeof openHarness>[0], manifest = {}) {
  const h = openHarness(options);
  open.push(h);
  createSampleTask(h.tasksDir, "s-demo", "v1", manifest);
  for (const id of ["setup-a", "setup-b"]) {
    const made = h.service.createRecipe(id, makeRecipe({ name: `Name of ${id}` }), ACTOR);
    if (!made.ok) throw new Error(made.message);
  }
  return h;
}

const cases = (...passed: boolean[]) =>
  passed.map((one, index) => ({ name: `case ${index}`, passed: one }));

describe("ending a match that never got a slot", () => {
  it.each(["cancel", "shutdown"])("settles at once on %s", async (how) => {
    let isFree = false;
    const h = harness({
      runner: runnerOf(() => finished()),
      hasCapacity: () => isFree,
      capacityPollMs: 5,
    });
    const id = await start(h, ["setup-a", "setup-b"]);
    expect(h.service.getMatch(id)).toMatchObject({ status: "running", queued_runs: 2 });
    if (how === "shutdown") {
      await h.service.shutdown();
      expect(h.service.getMatch(id)).toMatchObject({ status: "interrupted", interrupted_runs: 2 });
      return;
    }
    expect(await h.service.cancelMatch(id, ACTOR)).toMatchObject({
      ok: true,
      match: { status: "cancelled", cancelled_runs: 2 },
    });
    isFree = true;
    expect(await play(h, ["setup-a"])).toMatchObject({ status: "completed", completed_runs: 1 });
    // The poll for a slot of the first match is over too.
    expect(h.service.getMatch(id)).toMatchObject({ status: "cancelled", cancelled_runs: 2 });
  });
});

describe("what a run is recorded as", () => {
  it("keeps cases, change size, refusals and evidence", async () => {
    const h = harness(
      {
        runner: runnerOf(() =>
          finished({
            check: { passed: false, exitCode: 1, casesPassed: 3 },
            durationMs: 1234,
            refusals: 3,
            changes: { files: 2, added: 40, removed: 5 },
            evidence: evidence({ cases: cases(true, true, true, false) }),
          }),
        ),
      },
      { cases: 4 },
    );
    const match = await play(h, ["setup-a"]);
    const [run] = match.runs;
    expect(run).toMatchObject({
      status: "finished",
      phase: null,
      check_passed: false,
      cases_passed: 3,
      cases_total: 4,
      duration_ms: 1234,
      files_changed: 2,
      lines_added: 40,
      lines_removed: 5,
      refusals: 3,
      has_evidence: true,
    });
    expect(match.contenders).toEqual([
      {
        recipe_id: "setup-a",
        recipe_version: 1,
        recipe_name: "Name of setup-a",
        passed_runs: 0,
        counted_runs: 1,
        ungraded_runs: 0,
        broken_runs: 0,
        score: 0.75,
      },
    ]);
    expect(h.service.listMatches()[0]!.contenders).toEqual(match.contenders);
  });

  it.each([
    ["a check that passed without its cases", 1, true, false, 1],
    ["every case and a check that failed", 2, false, false, 2],
    ["more cases than the task counts", 3, true, true, 2],
    ["a check that failed before any case", 0, false, false, 0],
    ["a passed check that reports no case", 0, true, false, 0],
  ])("grades %s by the cases", async (_name, casesPassed, passed, isPassed, count) => {
    // Without evidence: a score does not hang on whether that could be kept.
    const result = finished({ check: { passed, exitCode: passed ? 0 : 1, casesPassed } });
    const h = harness({ runner: runnerOf(() => result) }, { cases: 2 });
    const [run] = (await play(h, ["setup-a"])).runs;
    expect(run).toMatchObject({
      check_passed: isPassed,
      cases_passed: count,
      cases_total: 2,
      has_evidence: false,
    });
    const { groups } = await h.service.results();
    expect(groups[0]!.setups[0]!.score.mean).toBe(count / 2);
  });

  it("is free again at once when a match is cancelled while it signs in", async () => {
    const run = vi.fn(() => finished());
    let isHeld = true;
    const notReady = vi.fn<ArenaRunner["notReady"]>((_recipe, _seconds, starting) =>
      starting === undefined || !isHeld
        ? Promise.resolve(null)
        : new Promise((resolve) => starting.addEventListener("abort", () => resolve(null))),
    );
    const h = harness({ runner: runnerOf(run, notReady) });
    const id = await start(h, ["setup-a"]);
    // The estimate may not renew a sign-in, so it hands over no signal.
    expect(notReady.mock.calls[0]).toEqual([expect.anything(), 120]);
    expect(h.service.getMatch(id)!.runs[0]!.phase).toBe("signing_in");
    expect(await h.service.cancelMatch(id, ACTOR)).toMatchObject({
      match: { status: "cancelled", runs: [{ status: "cancelled" }] },
    });
    expect(run).not.toHaveBeenCalled();
    isHeld = false;
    expect(await play(h, ["setup-a"])).toMatchObject({ status: "completed" });
  });

  it("shows what a running run does, in memory only", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const isReady = new Promise<null>((resolve) => (ready = () => resolve(null)));
    let phase!: (phase: ArenaRunPhase) => void;
    const h = harness({
      runner: runnerOf(
        async (request) => {
          phase = request.onPhase!;
          phase("working");
          await held;
          return finished();
        },
        () => (h.service.activeRunCount() === 0 ? Promise.resolve(null) : isReady),
      ),
    });
    const id = await start(h, ["setup-a", "setup-b"]);
    const phases = () => h.service.getMatch(id)!.runs.map((run) => run.phase);
    expect(phases()).toEqual(["signing_in", null]);
    ready();
    await vi.waitFor(() => expect(phases()).toEqual(["working", null]));
    phase("checking");
    expect(phases()).toEqual(["checking", null]);
    const late = phase;
    release();
    await h.service.waitForIdle();
    late("working");
    expect(phases()).toEqual([null, null]);
    expect(h.service.activeRunCount()).toBe(0);
  });

  it("counts by one rule everywhere", async () => {
    const results: Partial<ArenaRunResult>[] = [
      {},
      { check: { passed: false, exitCode: 1, casesPassed: 0 } },
      // Out of time is failed, whatever the check says of what it left.
      { outcome: "timed_out" },
      { outcome: "failed", failure: "agent_error", check: null },
      { check: null },
      { outcome: "timed_out", check: null },
    ];
    let next = 0;
    const h = harness({ runner: runnerOf(() => finished(results[next++])) });
    const match = await play(h, ["setup-a"], results.length);
    expect(match.runs.map(arenaRunVerdict)).toEqual([
      "passed",
      "failed",
      "failed",
      "broken",
      "ungraded",
      "ungraded",
    ]);
    expect(match.contenders[0]).toMatchObject({
      passed_runs: 1,
      counted_runs: 3,
      ungraded_runs: 2,
      broken_runs: 1,
      score: null,
    });
    const { groups } = await h.service.results();
    expect(groups[0]).toMatchObject({
      excluded: { interrupted: 0, cancelled: 0, in_progress: 0, broken: 1 },
      setups: [{ runs: 5, pass_rate: { n: 3, passed: 1 }, score: { n: 3, unknown_count: 2 } }],
    });
    const { estimate } = await estimateOf(h, ["setup-a"]);
    expect(estimate.setups[0]!.sample_count).toBe(5);
  });
});

describe("evidence", () => {
  it("is a private file, without secrets, read back by its run", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const h = harness({
      runner: runnerOf(() =>
        finished({
          evidence: evidence({
            diff: `+const key = "${token}";\n`,
            answer: `I used ${token}.`,
            steps: [{ at: 1, kind: "tool", text: `curl -H ${token}` }],
            check_output: token,
            cases: [{ name: token, passed: true }],
          }),
        }),
      ),
    });
    const [run] = (await play(h, ["setup-a"])).runs;
    const path = join(h.dataDir, "arena", "runs", `${run!.id}.json`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.dataDir, "arena", "runs")).mode & 0o777).toBe(0o700);
    const kept = h.service.evidence(run!.id);
    expect(kept).toMatchObject({ run_id: run!.id, steps: [{ at: 1, kind: "tool" }] });
    expect(JSON.stringify(kept)).not.toContain(token);

    writeFileSync(path, JSON.stringify({ ...kept, extra: 1 }));
    expect(h.service.evidence(run!.id)).toBeUndefined();
    writeFileSync(path, "{");
    expect(h.service.evidence(run!.id)).toBeUndefined();
    expect(h.service.evidence("run-0000000000000000")).toBeUndefined();
    expect(h.service.evidence("../recipes/setup-a/v1")).toBeUndefined();
  });

  it("does not fail a run when it cannot be written", async () => {
    const h = harness({ runner: runnerOf(() => finished({ evidence: evidence() })) });
    writeFileSync(join(h.dataDir, "arena", "runs"), "in the way");
    const [run] = (await play(h, ["setup-a"])).runs;
    expect(run).toMatchObject({ status: "finished", check_passed: true, has_evidence: false });
  });
});

describe("a tool that is not ready", () => {
  it("ends every run of its setup, asked once, and lets the others go on", async () => {
    const started: string[] = [];
    const notReady = vi.fn<ArenaRunner["notReady"]>((recipe) =>
      Promise.resolve(recipe.id === "setup-a" ? "Sign in to Codex again." : null),
    );
    const h = harness({
      runner: runnerOf((request) => {
        started.push(request.recipe.id);
        return finished();
      }, notReady),
    });
    // The estimate asked about one of the two only: they share a tool.
    const { request, estimate } = await estimateOf(h, ["setup-b", "setup-a"], 3);
    expect(notReady).toHaveBeenCalledTimes(1);
    notReady.mockClear();
    const { estimate_hash } = estimate;
    const created = await h.service.createMatch({ ...request, estimate_hash }, ACTOR);
    if (!created.ok) throw new Error(created.message);
    await h.service.waitForIdle();
    const match = h.service.getMatch(created.match.id)!;
    expect(started).toEqual(["setup-b", "setup-b", "setup-b"]);
    expect(notReady.mock.calls.filter(([recipe]) => recipe.id === "setup-a")).toHaveLength(1);
    expect(notReady).toHaveBeenCalledWith(expect.anything(), 120, expect.any(AbortSignal));
    expect(match.status).toBe("completed");
    const broken = match.runs.filter((run) => run.recipe_id === "setup-a");
    expect(broken).toHaveLength(3);
    for (const run of broken) {
      expect(run).toMatchObject({ status: "failed", failure: "not_ready", has_evidence: true });
      expect(h.service.evidence(run.id)?.error).toBe("Sign in to Codex again.");
    }
    expect(broken.map((run) => run.started_at !== null)).toEqual([true, false, false]);
    expect(match.contenders.find((one) => one.recipe_id === "setup-a")!.broken_runs).toBe(3);
  });

  it("is said in the estimate, without a new hash, for each tool once and side by side", async () => {
    let answer: string | null = null;
    let waiting = 0;
    let most = 0;
    const h = harness({
      runner: runnerOf(
        () => finished(),
        async (recipe) => {
          most = Math.max(most, (waiting += 1));
          await new Promise((resolve) => setImmediate(resolve));
          waiting -= 1;
          if (recipe.tool === "gemini") throw new Error("boom");
          return recipe.tool === "codex" ? answer : null;
        },
      ),
    });
    for (const [id, tool] of [
      ["claude-a", "claude"],
      ["gemini-a", "gemini"],
    ] as const) {
      const made = h.service.createRecipe(id, makeRecipe({ tool, provider_account: tool }), ACTOR);
      expect(made.ok).toBe(true);
    }
    const setups = ["setup-a", "setup-b", "claude-a", "gemini-a"];
    const before = await estimateOf(h, setups);
    expect(most).toBe(3);
    answer = "Sign in to Codex again.";
    const after = await estimateOf(h, setups);
    expect(after.estimate.setups.map((setup) => setup.unavailable_reason)).toEqual([
      answer,
      answer,
      null,
      "Holt could not check whether this tool is ready.",
    ]);
    expect(after.estimate.estimate_hash).toBe(before.estimate.estimate_hash);

    // Refused as changed, the new estimate says it too.
    expect(
      await h.service.createMatch({ ...after.request, estimate_hash: "0".repeat(64) }, ACTOR),
    ).toMatchObject({
      error: "estimate_changed",
      estimate: { setups: [{ unavailable_reason: answer }, {}, {}, {}] },
    });
  });

  it("does not start the agent of a match cancelled meanwhile", async () => {
    let answer!: (value: string | null) => void;
    const run = vi.fn(() => finished());
    let isAsked = false;
    const h = harness({
      runner: runnerOf(run, () => {
        if (h.service.activeRunCount() === 0) return Promise.resolve(null);
        isAsked = true;
        return new Promise((resolve) => (answer = resolve));
      }),
    });
    const id = await start(h, ["setup-a"]);
    await vi.waitFor(() => expect(isAsked).toBe(true));
    const cancelled = h.service.cancelMatch(id, ACTOR);
    answer(null);
    expect(await cancelled).toMatchObject({ match: { status: "cancelled", cancelled_runs: 1 } });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("estimates", () => {
  /** One earlier match whose runs used these tokens; null is a model without a price. */
  async function after(uses: (number | null)[], outcomes: Partial<ArenaRunResult>[] = []) {
    let next = 0;
    const h = harness({
      runner: runnerOf(({ sessionId }) => {
        const index = next++;
        const used = uses[index];
        insertUsageEvent(h.db, {
          ts: Date.now(),
          provider: "codex",
          model: used === null ? "no-price" : "gpt-5.3-codex",
          sessionId,
          dedupeId: sessionId,
          inputTokens: used ?? 1_000_000,
          outputTokens: 0,
        });
        return finished(outcomes[index]);
      }),
    });
    await play(h, ["setup-a"], uses.length);
    return h;
  }

  it("takes the median, and the cost of the runs whose cost is known", async () => {
    const h = await after([1_000_000, 2_000_000, 30_000_000, null]);
    const { estimate } = await estimateOf(h, ["setup-a"], 3);
    expect(estimate).toMatchObject({
      status: "known",
      total_tokens: 4_500_000,
      total_cost_usd: 12,
      setups: [
        { sample_count: 4, cost_sample_count: 3, tokens_per_run: 1_500_000, cost_usd_per_run: 4 },
      ],
    });
    const { groups } = await h.service.results();
    expect(groups[0]!.setups[0]).toMatchObject({
      tokens: { median: 1_500_000 },
      cost_usd: { median: 4, n: 3, unknown_count: 1 },
    });
  });

  it("goes by runs out of time too, and not by broken ones", async () => {
    const h = await after(
      [1_000_000, 90_000_000],
      [{ outcome: "timed_out" }, { outcome: "failed", failure: "agent_error" }],
    );
    expect((await estimateOf(h, ["setup-a"])).estimate.setups[0]).toMatchObject({
      sample_count: 1,
      tokens_per_run: 1_000_000,
    });
  });

  it("does not know a cost when no run has one", async () => {
    const h = await after([null, null]);
    expect((await estimateOf(h, ["setup-a"])).estimate).toMatchObject({
      status: "known",
      total_cost_usd: null,
      setups: [{ sample_count: 2, cost_sample_count: 0, cost_usd_per_run: null }],
    });
  });

  it.each([
    [1.2, null],
    [1.3, "changed"],
  ])("lets a waiting match grow by a quarter, not more: %s", async (growth, reason) => {
    const h = await after([1_000_000]);
    h.quota.saveSettings({ ...h.quota.settings(), leftover: true });
    const { request, estimate } = await estimateOf(h, ["setup-a"], 2);
    const { estimate_hash } = estimate;
    expect(await h.service.waitForLeftover({ ...request, estimate_hash }, ACTOR)).toEqual({
      ok: true,
    });
    h.db.prepare("UPDATE usage_events SET input_tokens = input_tokens * ?").run(growth);
    await h.service.startLeftover();
    const [waiting] = h.service.overview().waiting!;
    // Within the quarter it goes on to the limits, which nobody has read here.
    expect(waiting!.reason).toBe(reason ?? "no_reading");
  });
});

describe("setups of a match", () => {
  it("may be one, and keep the version that was asked for", async () => {
    const ran: number[] = [];
    const h = harness({
      runner: runnerOf(({ recipe }) => {
        ran.push(recipe.version);
        return finished();
      }),
    });
    h.service.updateRecipe("setup-a", makeRecipe({ name: "Second" }), ACTOR);
    const request = {
      task_id: "s-demo",
      setups: [{ recipe_id: "setup-a", recipe_version: 1 }],
      repeats: 1,
    };
    const answer = await h.service.estimateMatch(request);
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.estimate.setups[0]).toMatchObject({
      recipe_version: 1,
      recipe_name: "Name of setup-a",
    });
    const { estimate_hash } = answer.estimate;
    expect((await h.service.createMatch({ ...request, estimate_hash }, ACTOR)).ok).toBe(true);
    await h.service.waitForIdle();
    expect(ran).toEqual([1]);
    expect(
      await h.service.estimateMatch({
        ...request,
        setups: [{ recipe_id: "setup-a", recipe_version: 9 }],
      }),
    ).toMatchObject({ status: 404, error: "recipe_not_found" });
  });
});

describe("percent of plan", () => {
  const base = Date.parse("2026-06-01T12:00:00.000Z");
  const resetsAt = Math.floor(base / 1_000) + 4 * 3_600;

  function limitHarness(
    account: string,
    kindOf?: (name: string) => LimitProvider | undefined,
    onRun?: (index: number, sessionId: string) => void,
  ) {
    let clock = base;
    let index = 0;
    const h = harness({
      now: () => clock,
      ...(kindOf === undefined ? {} : { kindOf }),
      runner: runnerOf(({ sessionId }) => {
        const startedAt = new Date(clock).toISOString();
        clock += MINUTE;
        use(sessionId, clock - 1_000);
        onRun?.(index++, sessionId);
        return finished({ startedAt, endedAt: new Date(clock).toISOString() });
      }),
    });
    const use = (sessionId: string | null, ts: number) =>
      insertUsageEvent(h.db, {
        ts,
        provider: "codex",
        model: "gpt-5.3-codex",
        sessionId,
        dedupeId: `${sessionId}-${ts}`,
      });
    const read = (usedPercent: number, observedAt = clock) => {
      for (const window of ["5h", "7d"] as const) {
        insertLimitSnapshot(h.db, { observedAt, provider: "codex", window, usedPercent, resetsAt });
      }
    };
    h.service.updateRecipe("setup-a", makeRecipe({ provider_account: account }), ACTOR);
    return { h, read, use, now: () => clock, pass: (ms: number) => (clock += ms) };
  }

  it("takes a reading from after the last use, also when it comes later", async () => {
    const t = limitHarness("codex-main", undefined, () => {
      // Taken while the agent still worked: it misses the rest.
      t.read(12, t.now() - 30_000);
    });
    t.read(10, base - 1_000);
    const { id } = await play(t.h, ["setup-a"]);
    const limit = () => t.h.service.getMatch(id)!.runs[0]!.limit_5h;
    expect(limit()).toMatchObject({ delta_percent: null, blank_reason: "missing_after_reading" });
    t.pass(2 * MINUTE);
    t.read(15);
    expect(limit()).toEqual({
      before_percent: 10,
      after_percent: 15,
      delta_percent: 5,
      blank_reason: null,
    });
    // A measured run does not change any more.
    t.use(null, t.now() - 1_000);
    t.read(40);
    expect(limit().delta_percent).toBe(5);
    const { groups } = await t.h.service.results();
    expect(groups[0]!.setups[0]!.limit_5h_percent).toMatchObject({ n: 1, median: 5 });
  });

  it("looks for a later reading for a day only", async () => {
    const t = limitHarness("codex-main");
    t.read(10, base - 1_000);
    const { id } = await play(t.h, ["setup-a"]);
    const inTime = t.now() + 1_000;
    const limit = () => t.h.service.getMatch(id)!.runs[0]!.limit_5h;
    expect(limit().blank_reason).toBe("missing_after_reading");
    t.pass(25 * 60 * MINUTE);
    t.read(15, inTime);
    expect(limit().blank_reason).toBe("missing_after_reading");
    t.pass(-2 * 60 * MINUTE);
    expect(limit().delta_percent).toBe(5);
  });

  it("knows a reading that only repeats the last one", async () => {
    const t = limitHarness("codex-main");
    const repeat = (observedAt: number) =>
      storeCodexReadings(
        t.h.db,
        [
          {
            observed_at: observedAt,
            window: "5h",
            used_percent: 10,
            resets_at: resetsAt,
            window_minutes: 300,
            plan_type: null,
          },
        ],
        observedAt,
        "codex_log",
      );
    repeat(base - 1_000);
    const { id } = await play(t.h, ["setup-a"]);
    repeat(t.now() + 1_000);
    expect(t.h.db.prepare("SELECT COUNT(*) AS n FROM limit_snapshots").get()).toEqual({ n: 1 });
    expect(t.h.service.getMatch(id)!.runs[0]!.limit_5h).toMatchObject({
      delta_percent: 0,
      blank_reason: null,
    });
  });

  it("does not take an earlier run of Arena for other use, but takes anything else for it", async () => {
    const t = limitHarness("codex-main", undefined, (index, sessionId) => {
      t.read(20 + index);
      // Its last event is stamped a moment after that reading.
      t.use(sessionId, t.now() + 5);
      t.pass(10);
      t.read(20 + index);
    });
    t.read(10, base - 1_000);
    const { id } = await play(t.h, ["setup-a"], 2);
    const deltas = () => t.h.service.getMatch(id)!.runs.map((run) => run.limit_5h.delta_percent);
    expect(deltas()).toEqual([10, 1]);

    const other = limitHarness("codex-main", undefined, () => {
      other.use("holt-ffffffff", other.now() - 500);
      other.read(20);
    });
    other.read(10, base - 1_000);
    const blank = await play(other.h, ["setup-a"]);
    expect(blank.runs[0]!.limit_5h.blank_reason).toBe("other_account_usage");
  });

  it("takes a run between its two readings for other use, unless a third shows it used nothing", async () => {
    const t = limitHarness("codex-main");
    t.read(10, base - 1_000);
    const { id } = await play(t.h, ["setup-a"], 2);
    t.read(15);
    const reasons = () => t.h.service.getMatch(id)!.runs.map((run) => run.limit_5h.blank_reason);
    expect(reasons()).toEqual(["other_account_usage", "other_account_usage"]);

    // A reading in the second run says that the first moved nothing.
    const idle = limitHarness("codex-main", undefined, (index) => {
      if (index === 0) return;
      idle.read(10, idle.now() - 30_000);
      idle.read(13);
    });
    idle.read(10, base - 1_000);
    const { runs } = await play(idle.h, ["setup-a"], 2);
    expect(runs.map((run) => run.limit_5h.delta_percent)).toEqual([null, 3]);
  });

  it("counts an earlier run that a reading from its last use already has", async () => {
    // Each run ends a moment after its last use, and no reading comes between that and the next.
    for (const [age, first] of [
      [1_000, 10],
      [20 * MINUTE, null],
    ] as const) {
      const t = limitHarness("codex-main", undefined, (index) =>
        t.read(20 + index, t.now() - 1_000),
      );
      t.read(10, base - age);
      const { runs } = await play(t.h, ["setup-a"], 2);
      expect(runs.map((run) => run.limit_5h.delta_percent)).toEqual([first, 1]);
      if (first === null) expect(runs[0]!.limit_5h.blank_reason).toBe("stale_before_reading");
    }
  });

  it("resolves an account by its provider, whatever its name", async () => {
    const read = () => t.read(12);
    const kindOf = (name: string) => (name === "work" ? ("codex" as const) : undefined);
    const t = limitHarness("work", kindOf, read);
    t.read(10, base - 1_000);
    const known = await play(t.h, ["setup-a"]);
    expect(known.runs[0]!.limit_5h.delta_percent).toBe(2);

    const unknown = await play(limitHarness("work").h, ["setup-a"]);
    expect(unknown.runs[0]!.limit_5h.blank_reason).toBe("unsupported_provider");
  });

  it("is blank for a run that broke", async () => {
    const h = harness({
      runner: runnerOf(() => finished({ outcome: "failed", failure: "agent_error" })),
    });
    const [run] = (await play(h, ["setup-a"])).runs;
    expect(run!.limit_5h.blank_reason).toBe("run_not_finished");
  });
});

describe("blind votes", () => {
  async function voted(repeats = 1) {
    const h = harness({
      runner: runnerOf(({ recipe, sessionId }) =>
        finished({
          check: null,
          evidence: evidence({
            diff: `+${sessionId}\n`,
            answer: recipe.id === "setup-a" ? "A!" : "B!",
          }),
        }),
      ),
    });
    const match = await play(h, ["setup-a", "setup-b"], repeats);
    return { h, match };
  }
  type Open = NonNullable<ArenaBallotResponse["ballot"]>;

  it("show two results of one repeat without a word on who made them", async () => {
    const { h, match } = await voted(2);
    expect(match.votes_open).toBe(2);
    const answer = h.service.ballot(match.id)!;
    expect(answer.remaining).toBe(2);
    const ballot = answer.ballot as Open;
    expect(Object.keys(ballot).sort()).toEqual(["id", "left", "right"]);
    expect(Object.keys(ballot.left).sort()).toEqual(["answer", "diff", "diff_cut"]);
    const text = JSON.stringify(answer);
    for (const run of match.runs) expect(text).not.toContain(run.id);
    expect(text).not.toMatch(/setup-|Name of|codex/);

    // The same again on a reload.
    expect(h.service.ballot(match.id)).toEqual(answer);
    const pair = match.runs.filter(({ session_id }) => text.includes(session_id));
    expect(pair).toHaveLength(2);
    expect(pair[0]!.repeat_number).toBe(pair[1]!.repeat_number);

    const outcome = h.service.vote(ballot.id, "left", ACTOR);
    if (!outcome.ok) throw new Error(outcome.message);
    const left = pair.find(({ session_id }) => ballot.left.diff.includes(session_id))!;
    const right = pair.find((run) => run !== left)!;
    expect(outcome.result).toEqual({
      vote: "left",
      left_run_id: left.id,
      right_run_id: right.id,
      remaining: 1,
    });
    expect(h.service.vote(ballot.id, "right", ACTOR)).toMatchObject({
      status: 409,
      error: "already_voted",
    });
    expect(auditOf(h, "arena.vote")).toEqual([
      { actor: ACTOR.actor, target: ballot.id, detail: JSON.stringify({ match_id: match.id }) },
    ]);

    const second = h.service.ballot(match.id)!.ballot as Open;
    expect(second.id).not.toBe(ballot.id);
    expect(h.service.vote(second.id, "tie", ACTOR)).toMatchObject({ result: { remaining: 0 } });
    expect(h.service.ballot(match.id)).toEqual({ ballot: null, remaining: 0 });
    expect(h.service.getMatch(match.id)!.votes_open).toBe(0);

    const { groups } = await h.service.results();
    const votes = new Map(groups[0]!.setups.map((setup) => [setup.recipe_id, setup.votes]));
    expect(votes.get(left.recipe_id)).toEqual({ won: 1, lost: 0, tied: 1 });
    expect(votes.get(right.recipe_id)).toEqual({ won: 0, lost: 1, tied: 1 });
  });

  it("name nobody while one of the two is in a pair still to be voted on", async () => {
    const h = harness({
      runner: runnerOf(({ sessionId }) =>
        finished({ check: null, evidence: evidence({ diff: `+${sessionId}\n` }) }),
      ),
    });
    h.service.createRecipe("setup-c", makeRecipe({ name: "Name of setup-c" }), ACTOR);
    const match = await play(h, ["setup-a", "setup-b", "setup-c"]);
    const vote = () => {
      const { ballot } = h.service.ballot(match.id)!;
      const outcome = h.service.vote(ballot!.id, "left", ACTOR);
      if (!outcome.ok) throw new Error(outcome.message);
      return outcome.result;
    };
    const unnamed = { left_run_id: null, right_run_id: null };
    expect(vote()).toMatchObject({ ...unnamed, remaining: 2 });
    expect(vote()).toMatchObject({ ...unnamed, remaining: 1 });
    const ids = match.runs.map(({ id }) => id);
    const { left_run_id, right_run_id, remaining } = vote();
    expect(ids).toContain(left_run_id);
    expect(ids).toContain(right_run_id);
    expect(remaining).toBe(0);
  });

  it.each([
    ["is still at work", null],
    ["was cancelled", "cancelled"],
  ] as const)("name the two by whether a third run %s", async (_name, status) => {
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      runner: runnerOf(async ({ recipe }) => {
        if (recipe.id === "setup-c") await blocked;
        return finished({ check: null, evidence: evidence() });
      }),
    });
    h.service.createRecipe(
      "setup-c",
      makeRecipe({ name: "Name of setup-c", provider_account: "codex-other" }),
      ACTOR,
    );
    const id = await start(h, ["setup-a", "setup-b", "setup-c"]);
    await vi.waitFor(() => expect(h.service.getMatch(id)!.votes_open).toBe(1));
    const { ballot } = h.service.ballot(id)!;
    if (status !== null) {
      const cancelled = h.service.cancelMatch(id, ACTOR);
      release();
      await cancelled;
      await h.service.waitForIdle();
    }
    const outcome = h.service.vote(ballot!.id, "tie", ACTOR);
    release();
    if (!outcome.ok) throw new Error(outcome.message);
    const { left_run_id, right_run_id, remaining } = outcome.result;
    expect(remaining).toBe(0);
    expect([left_run_id, right_run_id].map((run) => run === null)).toEqual(
      status === null ? [true, true] : [false, false],
    );
  });

  it("put each setup on both sides over many pairs", async () => {
    const { h, match } = await voted(40);
    const sides = new Set<string>();
    for (;;) {
      const { ballot } = h.service.ballot(match.id)!;
      if (ballot === null) break;
      sides.add(ballot.left.answer);
      h.service.vote(ballot.id, "tie", ACTOR);
    }
    expect([...sides].sort()).toEqual(["A!", "B!"]);
  });

  it("leave out runs that broke, left nothing or belong to one setup", async () => {
    const results: Partial<ArenaRunResult>[] = [
      { evidence: evidence() },
      { outcome: "failed", failure: "agent_error", evidence: evidence() },
      { evidence: evidence() },
      { evidence: null },
      { evidence: evidence() },
      { outcome: "timed_out", evidence: evidence() },
    ];
    let next = 0;
    const h = harness({ runner: runnerOf(() => finished(results[next++])) });
    const match = await play(h, ["setup-a", "setup-b"], 3);
    expect(match.votes_open).toBe(1);

    // Its file is gone: the pair is no longer offered.
    const last = match.runs.at(-1)!;
    const { ballot } = h.service.ballot(match.id)!;
    writeFileSync(join(h.dataDir, "arena", "runs", `${last.id}.json`), "");
    expect(h.service.ballot(match.id)).toEqual({ ballot: null, remaining: 0 });
    expect(h.service.getMatch(match.id)!.runs.at(-1)!.has_evidence).toBe(false);
    expect(ballot).not.toBeNull();
    expect(h.service.ballot("match-0000000000000000")).toBeUndefined();
    expect(h.service.vote("ballot-0000000000000000", "left", ACTOR)).toMatchObject({
      status: 404,
      error: "ballot_not_found",
    });
  });
});

describe("deleting a match", () => {
  it("takes its runs, evidence and votes, and keeps the usage", async () => {
    const h = harness({
      runner: runnerOf(({ sessionId }) => {
        h.db
          .prepare(
            "INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, " +
              "dedupe_id, service_tier, input_tokens, output_tokens, app) VALUES " +
              "(?, 'codex', 'gpt-5.3-codex', ?, 'native', ?, 'standard', 1, 1, 'arena')",
          )
          .run(Date.now(), sessionId, sessionId);
        return finished({ evidence: evidence() });
      }),
    });
    const match = await play(h, ["setup-a", "setup-b"]);
    const kept = await play(h, ["setup-a"]);
    h.service.vote(h.service.ballot(match.id)!.ballot!.id, "tie", ACTOR);
    expect(h.service.deleteMatch(match.id, ACTOR)).toEqual({ ok: true });
    expect(h.service.getMatch(match.id)).toBeUndefined();
    expect(h.service.listMatches().map(({ id }) => id)).toEqual([kept.id]);
    expect(readdirSync(join(h.dataDir, "arena", "runs"))).toEqual([`${kept.runs[0]!.id}.json`]);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM arena_ballots").get()).toEqual({ n: 0 });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get()).toEqual({ n: 3 });
    expect(auditOf(h, "arena.match_delete")).toMatchObject([
      { target: match.id, detail: JSON.stringify({ run_count: 2 }) },
    ]);
    // What its sessions used can still be looked up.
    const [run] = match.runs;
    expect(querySessionUsage(h.db, h.catalog, run!.session_id)).toBeDefined();
    expect(h.service.deleteMatch(match.id, ACTOR)).toMatchObject({ status: 404 });
  });

  it("is refused while the match runs or a cancelled run is still ending", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      runner: runnerOf(async () => {
        await held;
        return finished();
      }),
    });
    const id = await start(h, ["setup-a"]);
    const refused = { status: 409, error: "match_running" };
    expect(h.service.deleteMatch(id, ACTOR)).toMatchObject(refused);
    // The runner does not listen to the abort, so the cancel answers before it is over.
    expect(await h.service.cancelMatch(id, ACTOR)).toMatchObject({
      match: { status: "cancelled" },
    });
    expect(h.service.deleteMatch(id, ACTOR)).toMatchObject(refused);
    release();
    await h.service.waitForIdle();
    expect(h.service.deleteMatch(id, ACTOR)).toEqual({ ok: true });
  });
});

describe("without the audit log", () => {
  it("nothing is deleted or voted", async () => {
    let isBroken = false;
    const h = harness({
      runner: runnerOf(() => finished({ evidence: evidence() })),
      audit: () => (isBroken ? { ok: false } : { ok: true }) as never,
    });
    const match = await play(h, ["setup-a", "setup-b"]);
    const { id } = h.service.ballot(match.id)!.ballot!;
    isBroken = true;
    const refused = { status: 503, error: "audit_unavailable" };
    expect(h.service.vote(id, "left", ACTOR)).toMatchObject(refused);
    expect(h.service.deleteMatch(match.id, ACTOR)).toMatchObject(refused);
    expect(h.service.getMatch(match.id)!.votes_open).toBe(1);
  });
});
