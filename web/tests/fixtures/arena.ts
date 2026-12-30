/** Arena answers as the server sends them, for tests and screenshots. */
import type {
  ArenaEstimateResponse,
  ArenaMatchDetailDto,
  ArenaMatchSummaryDto,
  ArenaMetricSummaryDto,
  ArenaRecipeDto,
  ArenaResultsResponse,
  ArenaRunDto,
  ArenaSetupResultDto,
  ArenaTaskSummaryDto,
  ChatModelsResponse,
} from "@holt/shared";

export const hash = (digit: string) => digit.repeat(64);
export const matchId = (digit: string) => `match-${digit.repeat(16)}`;

export const TASKS: ArenaTaskSummaryDto[] = [
  {
    id: "s-env-template",
    title: "Env file parser and schema validator CLI",
    tier: "S",
    kind: "bulk-implementation",
    time_limit_seconds: 300,
    version: hash("a"),
  },
  {
    id: "m-mini-kv",
    title: "Append-only WAL key-value store with TTL, snapshots, and crash recovery",
    tier: "M",
    kind: "bulk-implementation",
    time_limit_seconds: 900,
    version: hash("b"),
  },
];

export function recipe(id: string, name: string, over: Partial<ArenaRecipeDto> = {}) {
  return {
    schema_version: 1,
    id,
    version: 1,
    created_at: "2026-12-10T10:00:00.000Z",
    content_hash: hash("c"),
    name,
    tool: "claude",
    model: "opus",
    effort: "high",
    provider_account: "claude",
    skill_files: [],
    helper_agents: [],
    ...over,
  } satisfies ArenaRecipeDto;
}

export const RECIPES: ArenaRecipeDto[] = [
  recipe("opus-high", "Opus on its own"),
  recipe("sonnet-team", "Sonnet with a Haiku helper", {
    model: "sonnet",
    effort: "medium",
    helper_agents: [{ name: "coder", model: "haiku" }],
  }),
  recipe("codex", "Codex", {
    tool: "codex",
    model: "gpt-5.4",
    effort: null,
    provider_account: "codex",
  }),
];

export const MODELS: ChatModelsResponse = {
  last_choice: null,
  providers: [
    {
      provider: "claude",
      label: "Claude Code",
      default_model: "opus",
      default_effort: null,
      source: "default",
      models: [
        { id: "default", display_name: "Default", supported_efforts: [] },
        {
          id: "opus",
          display_name: "Opus 5.5",
          supported_efforts: ["low", "medium", "high"],
        },
        { id: "sonnet", display_name: "Sonnet 5.5", supported_efforts: ["low", "medium", "high"] },
      ],
    },
    {
      provider: "codex",
      label: "Codex",
      default_model: "gpt-5.4",
      default_effort: null,
      source: "default",
      models: [{ id: "gpt-5.4", display_name: "GPT-5.4", supported_efforts: ["medium", "high"] }],
    },
  ],
};

export function run(
  setup: string,
  repeat: number,
  over: Partial<ArenaRunDto> & { cost?: number | null } = {},
): ArenaRunDto {
  const { cost = 0.42, ...rest } = over;
  const unread = {
    before_percent: null,
    after_percent: null,
    delta_percent: null,
    blank_reason: "missing_before_reading",
  } as const;
  return {
    id: `run-${setup}-${repeat}`,
    match_id: matchId("1"),
    task_id: "s-env-template",
    task_version: hash("a"),
    recipe_id: setup,
    recipe_version: 1,
    provider_account: "claude",
    provider_accounts: ["claude"],
    repeat_number: repeat,
    schedule_order: repeat,
    status: "finished",
    failure: null,
    session_id: "holt-0123abcd",
    check_passed: true,
    check_exit_code: 0,
    started_at: "2026-12-22T10:00:00.000Z",
    ended_at: "2026-12-22T10:02:10.000Z",
    duration_ms: 130_000 + repeat * 7000,
    questions: 0,
    stops: 0,
    usage: {
      usage_events: 14,
      total_tokens: 412_380,
      input_tokens: 21_400,
      cache_read_tokens: 361_000,
      cache_write_5m_tokens: 18_300,
      cache_write_1h_tokens: 0,
      output_tokens: 11_680,
      reasoning_tokens: 0,
      web_search_requests: 0,
      cost_usd: cost,
      unpriced_events: cost === null ? 14 : 0,
    },
    limit_5h: unread,
    limit_7d: unread,
    ...rest,
  };
}

const idle = {
  status: "queued",
  check_passed: null,
  check_exit_code: null,
  started_at: null,
  ended_at: null,
  duration_ms: null,
} as const;

/** A run that has not started, or is going. */
export const waitingRun = (setup: string, repeat: number, running = false): ArenaRunDto => ({
  ...run(setup, repeat, {
    ...idle,
    usage: { ...run(setup, repeat).usage, usage_events: 0, total_tokens: 0, cost_usd: 0 },
    ...(running ? { status: "running" } : {}),
  }),
});

export const failedTests = { check_passed: false, check_exit_code: 1 } as const;

export function match(
  runs: ArenaRunDto[],
  over: Partial<ArenaMatchDetailDto> = {},
): ArenaMatchDetailDto {
  const count = (...statuses: ArenaRunDto["status"][]) =>
    runs.filter((entry) => statuses.includes(entry.status)).length;
  return {
    id: matchId("1"),
    task_id: "s-env-template",
    task_version: hash("a"),
    repeats: 3,
    status: "completed",
    estimate_hash: hash("e"),
    created_at: "2026-12-22T10:00:00.000Z",
    started_at: "2026-12-22T10:00:00.000Z",
    ended_at: "2026-12-22T10:14:20.000Z",
    total_runs: runs.length,
    completed_runs: count("finished", "timed_out", "failed"),
    running_runs: count("running"),
    queued_runs: count("queued"),
    cancelled_runs: count("cancelled"),
    interrupted_runs: count("interrupted"),
    runs,
    ...over,
  };
}

export const FINISHED = match([
  run("opus-high", 1),
  run("sonnet-team", 1, { cost: 0.18 }),
  run("opus-high", 2),
  run("sonnet-team", 2, { cost: 0.21, ...failedTests }),
  run("opus-high", 3),
  run("sonnet-team", 3, {
    cost: null,
    status: "timed_out",
    duration_ms: 300_000,
    ...failedTests,
  }),
]);

export const RUNNING = match(
  [
    run("opus-high", 1),
    run("codex", 1, failedTests),
    waitingRun("opus-high", 2, true),
    waitingRun("codex", 2, true),
    waitingRun("opus-high", 3),
    waitingRun("codex", 3),
  ],
  { id: matchId("2"), status: "running", ended_at: null },
);

export function summary({ runs, ...rest }: ArenaMatchDetailDto): ArenaMatchSummaryDto {
  const bySetup = new Map<
    string,
    {
      recipe_id: string;
      recipe_version: number;
      passed_runs: number;
      counted_runs: number;
      failed_runs: number;
    }
  >();
  for (const entry of runs) {
    const key = `${entry.recipe_id}\0${entry.recipe_version}`;
    let bucket = bySetup.get(key);
    if (bucket === undefined) {
      bucket = {
        recipe_id: entry.recipe_id,
        recipe_version: entry.recipe_version,
        passed_runs: 0,
        counted_runs: 0,
        failed_runs: 0,
      };
      bySetup.set(key, bucket);
    }
    if (entry.status === "finished" || entry.status === "timed_out" || entry.status === "failed") {
      bucket.counted_runs += 1;
      if (entry.status === "finished" && entry.check_passed === true) bucket.passed_runs += 1;
      if (entry.status === "failed") bucket.failed_runs += 1;
    }
  }
  return { ...rest, contenders: [...bySetup.values()] };
}

const metric = (n: number, median: number, spread = 0.2): ArenaMetricSummaryDto => ({
  n,
  mean: median,
  median,
  iqr: n < 10 ? null : { lower: median * (1 - spread), upper: median * (1 + spread) },
  unknown_count: 0,
});

export function setupResult(
  id: string,
  name: string,
  runs: number,
  passed: number,
  { cost = 0.42, minutes = 2.2 }: { cost?: number; minutes?: number } = {},
): ArenaSetupResultDto {
  const rate = passed / runs;
  const blank = {
    n: 0,
    mean: null,
    median: null,
    iqr: null,
    blank_count: runs,
    blank_reasons: { missing_before_reading: runs },
  };
  return {
    recipe_id: id,
    recipe_version: 1,
    recipe_name: name,
    provider_account: "claude",
    runs,
    excluded: { interrupted: 0, cancelled: 1, in_progress: 0 },
    pass_rate: {
      n: runs,
      passed,
      rate: runs === 0 ? null : rate,
      interval:
        runs < 10 ? null : { lower: Math.max(0, rate - 0.14), upper: Math.min(1, rate + 0.08) },
    },
    tokens: metric(runs, cost * 1_000_000),
    cost_usd: metric(runs, cost),
    limit_5h_percent: blank,
    limit_7d_percent: blank,
    duration_ms: metric(runs, minutes * 60_000),
    questions: metric(runs, 0),
    stops: metric(runs, 0),
  };
}

const METRICS = [
  "pass_rate",
  "tokens",
  "cost_usd",
  "limit_5h_percent",
  "limit_7d_percent",
  "duration_ms",
  "questions",
  "stops",
] as const;

/** Results of one task. `better` says, per pair, which setup the server names on a metric. */
export function results(
  setups: ArenaSetupResultDto[],
  better: Partial<Record<(typeof METRICS)[number], readonly (readonly [string, string])[]>> = {},
): ArenaResultsResponse {
  const pairs = setups.flatMap((left, index) =>
    setups.slice(index + 1).map((right) => ({ left, right })),
  );
  return {
    min_comparison_samples: 10,
    min_difference_samples: 30,
    groups: [
      {
        task_id: "s-env-template",
        task_version: hash("a"),
        task_title: TASKS[0]!.title,
        excluded: { interrupted: 0, cancelled: 0, in_progress: 0 },
        setups,
        comparisons: pairs.map(({ left, right }) => {
          const least = Math.min(left.runs, right.runs);
          const metrics = METRICS.map((name) => {
            const winner = better[name]?.find(
              ([a, b]) =>
                (a === left.recipe_id && b === right.recipe_id) ||
                (b === left.recipe_id && a === right.recipe_id),
            )?.[0];
            const status =
              least < 10
                ? ("too_few_to_compare" as const)
                : winner === undefined
                  ? ("inconclusive" as const)
                  : ("difference_found" as const);
            return {
              metric: name,
              left_n: left.runs,
              right_n: right.runs,
              status,
              label: status,
              interval: null,
              better_setup: winner === undefined ? null : { recipe_id: winner, recipe_version: 1 },
            };
          });
          return {
            left: { recipe_id: left.recipe_id, recipe_version: 1 },
            right: { recipe_id: right.recipe_id, recipe_version: 1 },
            min_runs: least,
            status: metrics.some(({ status }) => status === "difference_found")
              ? "difference_found"
              : least < 10
                ? "too_few_to_compare"
                : "inconclusive",
            label: "comparison",
            metrics,
          };
        }),
      },
    ],
  };
}

export const WON = results(
  [
    setupResult("opus-high", "Opus on its own", 32, 30),
    setupResult("sonnet-team", "Sonnet with a Haiku helper", 32, 20, { cost: 0.19, minutes: 3.6 }),
    setupResult("codex", "Codex", 30, 18, { cost: 0.31, minutes: 2.9 }),
  ],
  {
    pass_rate: [
      ["opus-high", "sonnet-team"],
      ["opus-high", "codex"],
    ],
    cost_usd: [
      ["sonnet-team", "opus-high"],
      ["sonnet-team", "codex"],
      ["codex", "opus-high"],
    ],
  },
);

export const FEW = results([
  setupResult("opus-high", "Opus on its own", 3, 3),
  setupResult("sonnet-team", "Sonnet with a Haiku helper", 3, 1, { cost: 0.19 }),
]);

export const ESTIMATE: ArenaEstimateResponse = {
  task_id: "s-env-template",
  task_version: hash("a"),
  repeats: 3,
  total_runs: 6,
  estimate_hash: hash("e"),
  status: "known",
  total_tokens: 1_840_000,
  total_cost_usd: 1.83,
  setups: [
    {
      recipe_id: "opus-high",
      recipe_version: 1,
      recipe_name: "Opus on its own",
      provider_account: "claude",
      provider_accounts: ["claude"],
      sample_count: 12,
      status: "known",
      tokens_per_run: 420_000,
      cost_usd_per_run: 0.42,
      duration_ms_per_run: 132_000,
      estimated_tokens: 1_260_000,
      estimated_cost_usd: 1.26,
      estimated_duration_ms: 396_000,
      unavailable_reason: null,
    },
    {
      recipe_id: "sonnet-team",
      recipe_version: 1,
      recipe_name: "Sonnet with a Haiku helper",
      provider_account: "claude",
      provider_accounts: ["claude"],
      sample_count: 12,
      status: "known",
      tokens_per_run: 193_000,
      cost_usd_per_run: 0.19,
      duration_ms_per_run: 216_000,
      estimated_tokens: 580_000,
      estimated_cost_usd: 0.57,
      estimated_duration_ms: 648_000,
      unavailable_reason: null,
    },
  ],
};
