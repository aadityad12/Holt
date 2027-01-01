import { randomBytes } from "node:crypto";
import type { ArenaResultsResponse } from "@holt/shared";
import { afterEach, describe, expect, it } from "vitest";
import { recipeRunProblems } from "../src/arena/recipes.js";
import type { EndedRun } from "../src/arena/store.js";
import {
  ACTOR,
  createSampleTask,
  insertUsageEvent,
  makeRecipe,
  openHarness,
} from "./arena-fixtures.js";

const open: ReturnType<typeof openHarness>[] = [];

afterEach(() => {
  for (const h of open.splice(0)) h.db.close();
});

type Ended = Partial<EndedRun> & { tokens?: number };

function harness(tasks: Record<string, Record<string, unknown>>) {
  const h = openHarness();
  open.push(h);
  for (const [id, manifest] of Object.entries(tasks)) {
    createSampleTask(h.tasksDir, id, id, { title: id, ...manifest });
  }
  for (const id of ["a", "b", "c"]) h.service.createRecipe(id, makeRecipe({ name: id }), ACTOR);

  /** One ended match on the current version of a task; every setup has its runs. */
  async function add(task_id: string, setups: Record<string, Ended[]>, version?: string) {
    const task = (await h.service.listTasks()).find((one) => one.id === task_id)!;
    const match_id = `match-${randomBytes(8).toString("hex")}`;
    const at = new Date().toISOString();
    const planned = Object.entries(setups).flatMap(([recipe_id, runs]) =>
      runs.map((run, index) => ({
        run,
        row: {
          id: `run-${randomBytes(8).toString("hex")}`,
          match_id,
          task_id,
          task_version: version ?? task.version,
          recipe_id,
          recipe_version: 1,
          provider_account: "codex-main",
          provider_accounts: ["codex-main"],
          repeat_number: index + 1,
          schedule_order: index,
          session_id: `holt-${randomBytes(4).toString("hex")}`,
        },
      })),
    );
    h.service.store.createMatch(
      {
        id: match_id,
        task_id,
        task_version: version ?? task.version,
        repeats: 1,
        status: "completed",
        estimate_hash: "0".repeat(64),
        created_at: at,
        started_at: at,
        ended_at: at,
      },
      planned.map(({ row }) => row),
    );
    for (const { row, run } of planned) {
      const { tokens, ...ended } = run;
      if (tokens !== undefined) {
        insertUsageEvent(h.db, {
          ts: Date.now(),
          provider: "codex",
          model: "gpt-5.3-codex",
          sessionId: row.session_id,
          dedupeId: row.id,
          inputTokens: tokens,
          outputTokens: 0,
        });
      }
      h.service.store.completeRun(row.id, {
        status: "finished",
        failure: null,
        check_passed: true,
        check_exit_code: 0,
        cases_passed: null,
        cases_total: null,
        files_changed: null,
        lines_added: null,
        lines_removed: null,
        has_evidence: true,
        started_at: at,
        ended_at: at,
        duration_ms: 1_000,
        questions: 0,
        refusals: 0,
        stops: 0,
        ...ended,
      });
    }
    return planned.map(({ row }) => row);
  }
  return { h, add };
}

const share = (cases_passed: number, cases_total = 4): Ended => ({
  check_passed: cases_passed >= cases_total,
  cases_passed,
  cases_total,
});
const times = (count: number, run: Ended) => Array.from({ length: count }, () => run);
const metricOf = ({ groups }: ArenaResultsResponse, name: string) =>
  groups[0]!.comparisons[0]!.metrics.find(({ metric }) => metric === name)!;

describe("results per setup", () => {
  it("score by cases, and by the check where there are none", async () => {
    const { h, add } = harness({ "s-one": {} });
    await add("s-one", {
      a: [
        share(4),
        share(1),
        { status: "timed_out", ...share(2) },
        { check_passed: false },
        { check_passed: null, lines_added: 7, lines_removed: 3 },
      ],
    });
    const [setup] = (await h.service.results()).groups[0]!.setups;
    expect(setup).toMatchObject({
      recipe_name: "a",
      runs: 5,
      pass_rate: { n: 4, passed: 1, rate: 0.25, interval: null },
      score: { n: 4, mean: (1 + 0.25 + 0.5 + 0) / 4, unknown_count: 1 },
      lines_changed: { n: 1, median: 10, unknown_count: 4 },
    });
  });

  it("score a run out of time by the verdict where the check lists no cases", async () => {
    const { h, add } = harness({ "s-one": {} });
    await add("s-one", {
      a: [
        { status: "timed_out", check_passed: true },
        { status: "timed_out", check_passed: null },
      ],
    });
    const [setup] = (await h.service.results()).groups[0]!.setups;
    expect(setup).toMatchObject({
      pass_rate: { n: 1, rate: 0 },
      score: { n: 1, mean: 0, unknown_count: 1 },
    });
  });

  it("are there at once for many setups with many runs", async () => {
    const { h, add } = harness({ "s-one": {} });
    const runs = (setup: number) =>
      Array.from({ length: 50 }, (_, index) => ({
        ...share((setup + index) % 5),
        tokens: 1_000 + ((setup * 37 + index * 91) % 700),
        duration_ms: 1_000 + ((setup * 53 + index * 71) % 900),
        questions: index % 3,
        stops: index % 2,
      }));
    await add(
      "s-one",
      Object.fromEntries(Array.from({ length: 16 }, (_, setup) => [`setup-${setup}`, runs(setup)])),
    );
    h.db
      .prepare("UPDATE arena_runs SET limit_5h_delta = rowid % 7, limit_7d_delta = rowid % 3")
      .run();
    const before = performance.now();
    const { groups } = await h.service.results();
    // It takes well under 0.3 seconds; the rest is for a busy machine.
    expect(performance.now() - before).toBeLessThan(2_000);
    expect(groups[0]!.comparisons).toHaveLength((16 * 15) / 2);
    expect(groups[0]!.comparisons[0]!.metrics.every(({ interval }) => interval !== null)).toBe(
      true,
    );
  });

  it("only give blank reasons of the contract", async () => {
    const { h, add } = harness({ "s-one": {} });
    await add("s-one", { a: [{}] });
    h.db.prepare("UPDATE arena_runs SET started_at = NULL, limit_5h_blank_reason = NULL").run();
    const [setup] = (await h.service.results()).groups[0]!.setups;
    expect(setup!.limit_5h_percent).toMatchObject({
      blank_count: 1,
      blank_reasons: { missing_after_reading: 1 },
    });
  });

  it("carries trouble counts and newest affected run into setup results without changing scores", async () => {
    const { h, add } = harness({ "s-one": {} });
    const first = await add("s-one", {
      a: [
        {
          ...share(0),
          refusals: 2,
          files_changed: 0,
          ended_at: "2026-12-20T10:00:00.000Z",
        },
      ],
      b: [share(4)],
    });
    const second = await add("s-one", {
      a: [
        {
          status: "timed_out",
          ...share(0),
          files_changed: 0,
          ended_at: "2026-12-21T10:00:00.000Z",
        },
      ],
    });
    const [setupA, setupB] = (await h.service.results()).groups[0]!.setups;
    expect(setupA).toMatchObject({
      recipe_id: "a",
      score: { mean: 0 },
      pass_rate: { n: 2, passed: 0, rate: 0 },
      trouble: {
        timed_out_runs: 1,
        refusal_runs: 1,
        refusals: 2,
        no_change_runs: 2,
        sample_run: { match_id: second[0]!.match_id, run_id: second[0]!.id },
      },
    });
    expect(setupB!.trouble).toEqual({
      timed_out_runs: 0,
      refusal_runs: 0,
      refusals: 0,
      no_change_runs: 0,
      sample_run: null,
    });
    // Unused variable guard
    expect(first[0]!.match_id).not.toBe(second[0]!.match_id);
  });

  it("compare the mean score by the same two thresholds, the same way each time", async () => {
    const { h, add } = harness({ "s-one": {} });
    // The medians are equal, so only the means tell them apart.
    const good = [...times(6, share(4)), ...times(3, share(3))];
    const bad = [...times(6, share(4)), ...times(3, share(0))];
    await add("s-one", { a: good, b: bad });
    const few = metricOf(await h.service.results(), "score");
    expect(few).toMatchObject({ left_n: 9, status: "too_few_to_compare", interval: null });

    await add("s-one", { a: good, b: bad });
    const some = metricOf(await h.service.results(), "score");
    expect(some).toMatchObject({ left_n: 18, status: "inconclusive", better_setup: null });
    expect(some.interval).not.toBeNull();

    await add("s-one", { a: [...good, ...good, ...good], b: [...bad, ...bad, ...bad] });
    const results = await h.service.results();
    expect(metricOf(results, "score")).toMatchObject({
      left_n: 45,
      status: "difference_found",
      better_setup: { recipe_id: "a", recipe_version: 1 },
    });
    expect(metricOf(results, "score").interval!.upper).toBeLessThan(0);
    expect(metricOf(results, "duration_ms")).toMatchObject({ status: "inconclusive" });
    expect(metricOf(results, "tokens")).toMatchObject({ left_n: 0, status: "too_few_to_compare" });
    expect(await h.service.results()).toEqual(results);
  });
});

describe("rankings", () => {
  it("weigh each task the same and put the best score first", async () => {
    const { h, add } = harness({ "s-one": {}, "s-two": {} });
    await add("s-one", {
      a: [{ ...share(4), tokens: 100 }],
      b: [...times(5, { ...share(2), tokens: 10 })],
    });
    await add("s-two", {
      a: [{ ...share(2), tokens: 300 }],
      b: [{ ...share(4), tokens: 50 }],
    });
    await add("s-two", { a: [{ ...share(3), tokens: 500 }] });
    const { rankings } = await h.service.results();
    expect(rankings).toMatchObject([
      {
        kind: "bulk-implementation",
        tier: "S",
        task_ids: ["s-two", "s-one"].sort((x, y) => (x === "s-one" ? -1 : y === "s-one" ? 1 : 0)),
        missing: [],
        rows: [
          {
            recipe_id: "a",
            tasks: 2,
            runs: 3,
            score: (1 + 0.625) / 2,
            pass_rate: 0.5,
            tokens: 250,
          },
          { recipe_id: "b", tasks: 2, runs: 6, score: 0.75, pass_rate: 0.5, tokens: 30 },
        ],
      },
    ]);
    expect((await h.service.results({ taskId: "s-one" })).rankings).toEqual([]);
  });

  it("leave out the least-run task until two setups ran all the rest, and name who is missing", async () => {
    const { h, add } = harness({ "s-one": {}, "s-two": {}, "s-three": {} });
    await add("s-one", { a: [{}], b: [{}], c: [{}] });
    await add("s-two", { a: [{}], b: [{}] });
    await add("s-three", { c: [{}] });
    // Update c to v2 with a new name; missing entry must still report v1's name and exact gap.
    h.service.updateRecipe("c", makeRecipe({ name: "c renamed" }), ACTOR);
    const [ranking] = (await h.service.results()).rankings;
    expect(ranking).toMatchObject({
      task_ids: ["s-one", "s-two"],
      rows: [{ recipe_id: "a" }, { recipe_id: "b" }],
      missing: [
        {
          recipe_id: "c",
          recipe_version: 1,
          recipe_name: "c",
          missing_task_ids: ["s-two"],
        },
      ],
    });
  });

  it("are none while no two setups share a task", async () => {
    const { h, add } = harness({ "s-one": {}, "s-two": {} });
    await add("s-one", { a: [{}] });
    await add("s-two", { b: [{}] });
    expect((await h.service.results()).rankings).toEqual([]);
  });

  it("go by kind and tier, and by the current version of a task only", async () => {
    const { h, add } = harness({
      "s-one": {},
      "m-one": { tier: "M" },
      "s-fix": { kind: "debugging" },
    });
    await add("s-one", { a: [{}], b: [{}] }, "1".repeat(64));
    await add("m-one", { a: [{}], b: [{}] });
    await add("s-fix", { a: [{}], b: [{}] });
    const results = await h.service.results();
    expect(results.groups).toHaveLength(3);
    expect(results.rankings.map(({ kind, tier }) => [kind, tier])).toEqual([
      ["bulk-implementation", "M"],
      ["debugging", "S"],
    ]);
  });

  it("know a value only when every task has one, and leave runs that broke out", async () => {
    const { h, add } = harness({
      "s-one": {},
      "s-two": {},
      "s-unchecked": { check_command: undefined, hidden_tests: undefined },
    });
    const broken: Ended = { status: "failed", check_passed: null, failure: "agent_error" };
    await add("s-one", { a: [{ tokens: 5 }, broken], b: [{ tokens: 5 }] });
    await add("s-two", { a: [{ tokens: 5 }], b: [{}] });
    await add("s-unchecked", {
      a: [{ check_passed: null, tokens: 5 }],
      b: [{ check_passed: null, tokens: 5 }],
    });
    const [ranking] = (await h.service.results()).rankings;
    expect(ranking!.rows).toMatchObject([
      // The task without a check has no part in the score.
      { recipe_id: "a", tasks: 3, runs: 3, score: 1, tokens: 5 },
      { recipe_id: "b", tasks: 3, runs: 3, score: 1, tokens: null },
    ]);
  });
});

describe("setups that can never run", () => {
  const skill = (path: string) => ({ path, content: "x" });
  it.each([
    ["a skill without a folder", { skill_files: [skill("SKILL.md")] }, "skill_files.0.path"],
    [
      "the folder a tool uses itself",
      { skill_files: [skill("synced/SKILL.md")] },
      "skill_files.0.path",
    ],
    ["that folder in any case", { skill_files: [skill("Synced/SKILL.md")] }, "skill_files.0.path"],
    ["a folder without its skill", { skill_files: [skill("x/notes.md")] }, "skill_files.0.path"],
    [
      "helpers on another tool than Claude",
      { helper_agents: [{ name: "coder", model: "m" }] },
      "helper_agents:",
    ],
    [
      "a helper with another tool",
      { tool: "claude", helper_agents: [{ name: "coder", model: "m", tool: "codex" }] },
      "helper_agents.0.tool",
    ],
    [
      "a helper with another account",
      { tool: "claude", helper_agents: [{ name: "coder", model: "m", provider_account: "other" }] },
      "helper_agents.0.provider_account",
    ],
  ])("are refused with the field named: %s", (_name, overrides, field) => {
    const { h } = harness({});
    const made = h.service.createRecipe("d", makeRecipe(overrides), ACTOR);
    expect(made).toMatchObject({ status: 400, error: "invalid_recipe" });
    if (!made.ok) expect(made.message).toContain(field);
    expect(h.service.updateRecipe("a", makeRecipe(overrides), ACTOR)).toMatchObject({
      status: 400,
    });
  });

  it("are told from those that can", () => {
    const { h } = harness({});
    const made = h.service.createRecipe(
      "d",
      makeRecipe({
        tool: "claude",
        skill_files: [skill("review/SKILL.md"), skill("review/notes/a.md")],
        helper_agents: [
          { name: "coder", model: "m", tool: "claude", provider_account: "codex-main" },
        ],
      }),
      ACTOR,
    );
    expect(made.ok).toBe(true);
    if (made.ok) expect(recipeRunProblems(made.recipe)).toEqual([]);
  });
});

describe("the list of tasks", () => {
  it("goes by size, then title", async () => {
    const { h } = harness({
      "a-large": { tier: "L", title: "Alpha" },
      "b-mid": { tier: "M", title: "Beta" },
      "c-small": { tier: "S", title: "Zeta" },
      "d-small": { tier: "S", title: "Gamma" },
    });
    expect((await h.service.listTasks()).map(({ id }) => id)).toEqual([
      "d-small",
      "c-small",
      "b-mid",
      "a-large",
    ]);
  });
});
