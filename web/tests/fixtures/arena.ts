/**
 * Arena answers as the server sends them, for tests and screenshots: four setups on three
 * providers, tasks of three kinds, and matches in every state. Results are added up from the
 * matches, so that the pages agree with each other.
 */
import {
  arenaRunVerdict,
  type ArenaComparisonMetricName,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
  type ArenaLimitMetricSummaryDto,
  type ArenaMatchDetailDto,
  type ArenaMatchSummaryDto,
  type ArenaMetricSummaryDto,
  type ArenaRecipeDto,
  type ArenaResultsResponse,
  type ArenaRunDto,
  type ArenaRunEvidenceDto,
  type ArenaTaskSummaryDto,
  type ChatModelsResponse,
} from "@holt/shared";

export const hash = (digit: string) => digit.repeat(64);
export const matchId = (digit: string) => `match-${digit.repeat(16)}`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function task(id: string, title: string, summary: string, over: Partial<ArenaTaskSummaryDto> = {}) {
  return {
    id,
    title,
    summary,
    tier: "S",
    kind: "bulk-implementation",
    source: "starter",
    has_check: true,
    cases: 16,
    time_limit_seconds: 300,
    version: hash("a"),
    ...over,
  } satisfies ArenaTaskSummaryDto;
}

export const TASKS: ArenaTaskSummaryDto[] = [
  task(
    "s-env-template",
    "Env file parser",
    "Write a small tool that reads .env files and checks them against a schema.",
  ),
  task("s-log-rollup", "Request log summary", "Turn a request log into totals for each route.", {
    cases: 12,
    version: hash("b"),
  }),
  task(
    "m-mini-kv",
    "Key-value store that survives a crash",
    "Build a store that loses nothing when it is killed.",
    {
      tier: "M",
      cases: 24,
      time_limit_seconds: 900,
      version: hash("c"),
    },
  ),
  task(
    "s-date-bug",
    "Report shows the wrong day",
    "Find out why sales after midnight land on the day before, and fix it.",
    {
      kind: "debugging",
      cases: 9,
      version: hash("d"),
    },
  ),
  task(
    "own-settings-page",
    "Rewrite the settings page intro",
    "Make the first screen of the settings easier to read.",
    {
      kind: "refactor",
      source: "own",
      has_check: false,
      cases: null,
      time_limit_seconds: 600,
      version: hash("e"),
    },
  ),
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
  recipe("opus-high", "Opus 5.6"),
  recipe("sonnet-team", "Sonnet 5.6 with a reviewer", {
    version: 2,
    model: "sonnet",
    effort: "medium",
    prompt: "Ask the reviewer to read the code before you finish.",
    skill_files: [{ path: "review/SKILL.md", content: "Read the diff twice." }],
    helper_agents: [{ name: "reviewer", model: "haiku", role: "Reviews finished code" }],
  }),
  recipe("codex", "GPT-6.3 Astra", {
    tool: "codex",
    model: "gpt-6.3-astra",
    effort: "medium",
    provider_account: "codex",
  }),
  recipe("gemini", "Gemini 3.5 Flash", {
    tool: "gemini",
    model: "gemini-3.5-flash",
    effort: null,
    provider_account: "gemini",
  }),
];

const efforts = ["low", "medium", "high"] as const;
const provider = (id: string, label: string, models: [string, string][]) => ({
  provider: id,
  label,
  default_model: models[0]![0],
  default_effort: null,
  source: "default" as const,
  models: models.map(([model, name]) => ({
    id: model,
    display_name: name,
    supported_efforts: id === "gemini" ? [] : [...efforts],
  })),
});

export const MODELS: ChatModelsResponse = {
  last_choice: null,
  providers: [
    provider("claude", "Claude Code", [
      ["default", "Default"],
      ["opus", "Opus 5.6"],
      ["sonnet", "Sonnet 5.6"],
      ["haiku", "Haiku 5.5"],
    ]),
    provider("codex", "Codex", [["gpt-6.3-astra", "GPT-6.3 Astra"]]),
    provider("gemini", "Gemini", [["gemini-3.5-flash", "Gemini 3.5 Flash"]]),
  ],
};

/** What a setup typically spends, and the share of its limits. */
const TYPICAL: Record<string, { cost: number; minutes: number; share: number | null }> = {
  "opus-high": { cost: 1.4, minutes: 3.6, share: 4 },
  "sonnet-team": { cost: 0.47, minutes: 2.4, share: 1.5 },
  codex: { cost: 0.92, minutes: 4.2, share: 2.6 },
  gemini: { cost: 0.61, minutes: 3.1, share: null },
};

export function run(
  setup: string,
  repeat: number,
  over: Partial<ArenaRunDto> & { cost?: number | null; of?: ArenaTaskSummaryDto } = {},
): ArenaRunDto {
  const { of: made = TASKS[0]!, cost: given, ...rest } = over;
  const typical = TYPICAL[setup] ?? TYPICAL["opus-high"]!;
  const wobble = 1 + ((repeat * 7) % 5) * 0.06 - 0.12;
  const cost = given === undefined ? Number((typical.cost * wobble).toFixed(2)) : given;
  const written = Math.round((cost ?? 1) * 9_000);
  const usage = {
    input_tokens: written * 2,
    cache_read_tokens: written * 38,
    cache_write_5m_tokens: written * 3,
    cache_write_1h_tokens: 0,
    output_tokens: written,
    reasoning_tokens: Math.round(written / 2),
  };
  const account = RECIPES.find(({ id }) => id === setup)?.provider_account ?? "claude";
  const limit = (share: number | null) =>
    share === null
      ? {
          before_percent: null,
          after_percent: null,
          delta_percent: null,
          blank_reason: "unsupported_provider" as const,
        }
      : {
          before_percent: 20,
          after_percent: 20 + share,
          delta_percent: share,
          blank_reason: null,
        };
  return {
    id: `run-${setup}-${repeat}`,
    match_id: matchId("1"),
    task_id: made.id,
    task_version: made.version,
    recipe_id: setup,
    recipe_version: RECIPES.find(({ id }) => id === setup)?.version ?? 1,
    provider_account: account,
    provider_accounts: [account],
    repeat_number: repeat,
    schedule_order: repeat,
    status: "finished",
    failure: null,
    phase: null,
    session_id: "holt-0123abcd",
    check_passed: made.has_check ? true : null,
    check_exit_code: made.has_check ? 0 : null,
    cases_passed: made.cases,
    cases_total: made.cases,
    files_changed: 3,
    lines_added: 150 + repeat * 9,
    lines_removed: 6,
    has_evidence: true,
    started_at: "2026-12-22T10:00:00.000Z",
    ended_at: "2026-12-22T10:02:10.000Z",
    duration_ms: Math.round(typical.minutes * wobble * 60_000),
    questions: 0,
    refusals: 0,
    stops: 0,
    usage: {
      usage_events: 14,
      ...usage,
      total_tokens: Object.values(usage).reduce((sum, value) => sum + value, 0),
      web_search_requests: 0,
      cost_usd: cost,
      unpriced_events: cost === null ? 14 : 0,
    },
    limit_5h: limit(typical.share),
    limit_7d: limit(typical.share === null ? null : typical.share / 8),
    ...rest,
  };
}

/** A run that missed some test cases. */
export const missed = (cases_passed: number): Partial<ArenaRunDto> => ({
  check_passed: false,
  check_exit_code: 1,
  cases_passed,
});

/** A run without a result: broken, waiting, going or stopped. */
export function unfinished(
  setup: string,
  repeat: number,
  over: Partial<ArenaRunDto> & { of?: ArenaTaskSummaryDto },
): ArenaRunDto {
  const whole = run(setup, repeat);
  return run(setup, repeat, {
    check_passed: null,
    check_exit_code: null,
    cases_passed: null,
    cases_total: null,
    files_changed: null,
    lines_added: null,
    lines_removed: null,
    has_evidence: false,
    started_at: null,
    ended_at: null,
    duration_ms: null,
    usage: { ...whole.usage, usage_events: 0, total_tokens: 0, cost_usd: 0 },
    ...over,
  });
}

export function match(
  digit: string,
  runs: ArenaRunDto[],
  over: Partial<ArenaMatchDetailDto> = {},
): ArenaMatchDetailDto {
  const count = (...statuses: ArenaRunDto["status"][]) =>
    runs.filter((entry) => statuses.includes(entry.status)).length;
  const id = matchId(digit);
  const own = runs.map((entry) => ({
    ...entry,
    match_id: id,
    id: `run-${digit}-${entry.recipe_id}-${entry.repeat_number}`,
  }));
  const setups = [...new Map(own.map((entry) => [entry.recipe_id, entry])).values()];
  return {
    id,
    task_id: own[0]!.task_id,
    task_version: own[0]!.task_version,
    repeats: Math.max(...own.map((entry) => entry.repeat_number)),
    status: "completed",
    estimate_hash: hash("e"),
    created_at: "2026-12-22T10:00:00.000Z",
    started_at: "2026-12-22T10:00:00.000Z",
    ended_at: "2026-12-22T10:14:20.000Z",
    total_runs: own.length,
    completed_runs: count("finished", "timed_out", "failed"),
    running_runs: count("running"),
    queued_runs: count("queued"),
    cancelled_runs: count("cancelled"),
    interrupted_runs: count("interrupted"),
    contenders: setups.map((setup) => {
      const mine = own.filter((entry) => entry.recipe_id === setup.recipe_id);
      const of = (...verdicts: string[]) =>
        mine.filter((entry) => verdicts.includes(arenaRunVerdict(entry)));
      const scores = of("passed", "failed")
        .filter((entry) => entry.cases_total !== null)
        .map((entry) => entry.cases_passed! / entry.cases_total!);
      return {
        recipe_id: setup.recipe_id,
        recipe_version: setup.recipe_version,
        recipe_name:
          RECIPES.find(({ id: known }) => known === setup.recipe_id)?.name ?? setup.recipe_id,
        passed_runs: of("passed").length,
        counted_runs: of("passed", "failed").length,
        ungraded_runs: of("ungraded").length,
        broken_runs: of("broken").length,
        score: mean(scores),
      };
    }),
    active_runs: own
      .filter((entry) => entry.status === "running")
      .map(({ recipe_id, recipe_version, phase }) => ({ recipe_id, recipe_version, phase })),
    runs: own,
    ...over,
  };
}

const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

export function summary(entry: ArenaMatchDetailDto): ArenaMatchSummaryDto {
  const { runs, ...rest } = entry;
  return { ...rest, total_runs: runs.length };
}

export const FINISHED = match("1", [
  run("opus-high", 1),
  run("sonnet-team", 1, missed(14)),
  run("codex", 1, missed(12)),
  run("opus-high", 2, missed(13)),
  run("sonnet-team", 2, missed(13)),
  run("codex", 2, { status: "timed_out", duration_ms: 300_000, ...missed(9) }),
  run("opus-high", 3, missed(15)),
  run("sonnet-team", 3, missed(14)),
  run("codex", 3),
]);

const DATES = TASKS[3]!;
export const RUNNING = match(
  "2",
  [
    run("opus-high", 1, { of: DATES }),
    run("codex", 1, { of: DATES, ...missed(7) }),
    unfinished("opus-high", 2, {
      of: DATES,
      status: "running",
      phase: "working",
      started_at: ago(2.2),
    }),
    unfinished("codex", 2, { of: DATES, status: "running", phase: "checking", started_at: ago(4) }),
    unfinished("opus-high", 3, { of: DATES, status: "queued" }),
    unfinished("codex", 3, { of: DATES, status: "queued" }),
  ],
  { status: "running", started_at: ago(9), ended_at: null },
);

const LOGS = TASKS[1]!;
const broke = { of: LOGS, status: "failed", failure: "login_unavailable" } as const;
export const BROKEN = match(
  "3",
  [
    run("opus-high", 1, { of: LOGS }),
    unfinished("codex", 1, broke),
    run("gemini", 1, { of: LOGS, ...missed(8) }),
    run("opus-high", 2, { of: LOGS, ...missed(11) }),
    unfinished("codex", 2, broke),
    run("gemini", 2, { of: LOGS, ...missed(6) }),
  ],
  { started_at: "2026-12-26T18:00:00.000Z", ended_at: "2026-12-26T18:21:00.000Z" },
);

const OWN = TASKS[4]!;
export const UNCHECKED = match(
  "4",
  [
    run("opus-high", 1, { of: OWN }),
    run("sonnet-team", 1, { of: OWN }),
    run("opus-high", 2, { of: OWN }),
    run("sonnet-team", 2, { of: OWN }),
  ],
  { started_at: "2026-12-28T09:00:00.000Z", ended_at: "2026-12-28T09:17:00.000Z" },
);

export const MATCHES = [RUNNING, UNCHECKED, BROKEN, FINISHED];

function metric(values: (number | null)[]): ArenaMetricSummaryDto {
  const known = values.filter((value) => value !== null).sort((a, b) => a - b);
  return {
    n: known.length,
    mean: mean(known),
    median: known.length === 0 ? null : known[Math.floor((known.length - 1) / 2)]!,
    iqr: null,
    unknown_count: values.length - known.length,
  };
}

function limitMetric(values: (number | null)[]): ArenaLimitMetricSummaryDto {
  const { unknown_count: blank_count, ...rest } = metric(values);
  return {
    ...rest,
    blank_count,
    blank_reasons: blank_count === 0 ? {} : { unsupported_provider: blank_count },
  };
}

function troubleOf(runs: readonly ArenaRunDto[]) {
  const affected = runs.filter(
    (entry) => entry.status === "timed_out" || entry.refusals > 0 || entry.files_changed === 0,
  );
  const latest = affected.at(-1);
  return {
    timed_out_runs: runs.filter((entry) => entry.status === "timed_out").length,
    refusal_runs: runs.filter((entry) => entry.refusals > 0).length,
    refusals: runs.reduce((sum, entry) => sum + entry.refusals, 0),
    no_change_runs: runs.filter((entry) => entry.files_changed === 0).length,
    sample_run: latest === undefined ? null : { match_id: latest.match_id, run_id: latest.id },
  };
}

type Better = Partial<Record<ArenaComparisonMetricName, readonly (readonly [string, string])[]>>;

/** Adds matches up. `better` says, per pair, which setup the server names on a metric. */
export function results(matches: ArenaMatchDetailDto[], better: Better = {}): ArenaResultsResponse {
  const tasks = [...new Set(matches.map(({ task_id }) => task_id))];
  const groups = tasks.map((id): ArenaResultsResponse["groups"][number] => {
    const runs = matches.filter((entry) => entry.task_id === id).flatMap((entry) => entry.runs);
    const ids = [...new Set(runs.map((entry) => entry.recipe_id))];
    const excluded = (own: ArenaRunDto[]) => ({
      interrupted: own.filter(({ status }) => status === "interrupted").length,
      cancelled: own.filter(({ status }) => status === "cancelled").length,
      in_progress: own.filter((entry) => arenaRunVerdict(entry) === "active").length,
      broken: own.filter((entry) => arenaRunVerdict(entry) === "broken").length,
    });
    const setups = ids.map((setup) => {
      const own = runs.filter((entry) => entry.recipe_id === setup);
      const counted = own.filter((entry) =>
        ["passed", "failed", "ungraded"].includes(arenaRunVerdict(entry)),
      );
      const graded = counted.filter((entry) => arenaRunVerdict(entry) !== "ungraded");
      const passed = graded.filter((entry) => arenaRunVerdict(entry) === "passed").length;
      return {
        recipe_id: setup,
        recipe_version: own[0]!.recipe_version,
        recipe_name: RECIPES.find((entry) => entry.id === setup)?.name ?? setup,
        provider_account: own[0]!.provider_account,
        runs: counted.length,
        excluded: excluded(own),
        trouble: troubleOf(counted),
        pass_rate: {
          n: graded.length,
          passed,
          rate: graded.length === 0 ? null : passed / graded.length,
          interval: null,
        },
        score: metric(
          graded.map((entry) =>
            entry.cases_total === null
              ? Number(entry.check_passed)
              : entry.cases_passed! / entry.cases_total,
          ),
        ),
        lines_changed: metric(counted.map((entry) => entry.lines_added)),
        tokens: metric(counted.map((entry) => entry.usage.total_tokens)),
        cost_usd: metric(counted.map((entry) => entry.usage.cost_usd)),
        limit_5h_percent: limitMetric(counted.map((entry) => entry.limit_5h.delta_percent)),
        limit_7d_percent: limitMetric(counted.map((entry) => entry.limit_7d.delta_percent)),
        duration_ms: metric(counted.map((entry) => entry.duration_ms)),
        questions: metric(counted.map((entry) => entry.questions)),
        stops: metric(counted.map((entry) => entry.stops)),
      };
    });
    const pairs = setups.flatMap((left, index) =>
      setups.slice(index + 1).map((right) => ({ left, right })),
    );
    return {
      task_id: id,
      task_version: runs[0]!.task_version,
      task_title: TASKS.find((entry) => entry.id === id)?.title ?? null,
      excluded: excluded(runs),
      setups,
      comparisons: pairs.map(({ left, right }) => {
        const least = Math.min(left.runs, right.runs);
        const key = (setup: typeof left) => ({
          recipe_id: setup.recipe_id,
          recipe_version: setup.recipe_version,
        });
        const metrics = (["pass_rate", "score", "cost_usd"] as const).map((name) => {
          const winner = [left, right].find((setup) =>
            better[name]?.some(
              ([a, b]) => a === setup.recipe_id && [left.recipe_id, right.recipe_id].includes(b),
            ),
          );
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
            better_setup: winner === undefined || least < 10 ? null : key(winner),
          };
        });
        return {
          left: key(left),
          right: key(right),
          min_runs: least,
          status: metrics[1]!.status,
          label: "comparison",
          metrics,
        };
      }),
    };
  });
  return { min_comparison_samples: 10, min_difference_samples: 30, groups, rankings: [] };
}

/** A ranking over two tasks, next to the results of each task. */
export const RESULTS: ArenaResultsResponse = {
  ...results(MATCHES),
  rankings: [
    {
      kind: "bulk-implementation",
      tier: "S",
      task_ids: ["s-env-template", "s-log-rollup"],
      rows: (
        [
          ["opus-high", 0.92, 0.5, 1.4],
          ["sonnet-team", 0.85, 0.2, 0.47],
          ["codex", 0.77, 0.25, 0.92],
          ["gemini", 0.58, 0, 0.61],
        ] as const
      ).map(([id, score, pass_rate, cost_usd]) => {
        const { minutes, share } = TYPICAL[id]!;
        return {
          recipe_id: id,
          recipe_version: RECIPES.find((entry) => entry.id === id)!.version,
          recipe_name: RECIPES.find((entry) => entry.id === id)!.name,
          tasks: 2,
          runs: 10,
          trouble: {
            timed_out_runs: 0,
            refusal_runs: 0,
            refusals: 0,
            no_change_runs: 0,
            sample_run: null,
          },
          score,
          pass_rate,
          tokens: cost_usd * 409_000,
          cost_usd,
          duration_ms: minutes * 60_000,
          limit_5h_percent: share,
          limit_7d_percent: share === null ? null : share / 8,
        };
      }),
      missing: [],
    },
  ],
};

/** Many runs of two setups that passed `a` and `b` in every hundred cases. */
export const many = (a: number, b: number, runs = 32) =>
  match(
    "5",
    (
      [
        ["opus-high", a],
        ["sonnet-team", b],
      ] as const
    ).flatMap(([setup, passed]) =>
      Array.from({ length: runs }, (_, index) =>
        run(setup, index + 1, {
          cases_total: 100,
          cases_passed: passed,
          check_passed: passed === 100,
        }),
      ),
    ),
  );

export function estimate(
  { task_id, setups, repeats }: ArenaEstimateRequest,
  reasons: Record<string, string> = {},
): ArenaEstimateResponse {
  const rows = setups.map(({ recipe_id, recipe_version = 1 }) => {
    // One that a test made is like the first.
    const made = RECIPES.find(({ id }) => id === recipe_id) ?? RECIPES[0]!;
    const typical = TYPICAL[made.id]!;
    const isKnown = recipe_id !== "gemini";
    const per = (value: number) => (isKnown ? value : null);
    return {
      recipe_id,
      recipe_version,
      recipe_name: made.name,
      provider_account: made.provider_account,
      provider_accounts: [made.provider_account],
      sample_count: isKnown ? 3 : 0,
      cost_sample_count: isKnown ? 3 : 0,
      status: isKnown ? ("known" as const) : ("unknown" as const),
      tokens_per_run: per(typical.cost * 409_000),
      cost_usd_per_run: per(typical.cost),
      duration_ms_per_run: per(typical.minutes * 60_000),
      limit_5h_percent_per_run: isKnown ? typical.share : null,
      estimated_tokens: per(typical.cost * 409_000 * repeats),
      estimated_cost_usd: per(typical.cost * repeats),
      estimated_duration_ms: per(typical.minutes * 60_000 * repeats),
      unavailable_reason: reasons[recipe_id] ?? null,
    };
  });
  const sum = (values: (number | null)[]) =>
    values.includes(null) ? null : values.reduce<number>((all, value) => all + value!, 0);
  return {
    task_id,
    task_version: TASKS.find(({ id }) => id === task_id)?.version ?? hash("a"),
    repeats,
    total_runs: setups.length * repeats,
    estimate_hash: hash("e"),
    status: rows.every(({ status }) => status === "known") ? "known" : "unknown",
    setups: rows,
    total_tokens: sum(rows.map((row) => row.estimated_tokens)),
    total_cost_usd: sum(rows.map((row) => row.estimated_cost_usd)),
  };
}

export const DIFF = `diff --git a/src/parse.mjs b/src/parse.mjs
new file mode 100644
index 0000000..3f1c2ab
--- /dev/null
+++ b/src/parse.mjs
@@ -0,0 +1,16 @@
+/** Reads the lines of an env file into names and values. */
+export function parseEnv(text) {
+  const values = new Map();
+  for (const line of text.split(/\\r?\\n/)) {
+    const trimmed = line.trim();
+    if (trimmed === "" || trimmed.startsWith("#")) continue;
+    const at = trimmed.indexOf("=");
+    if (at < 1) throw new Error(\`not a setting: \${trimmed}\`);
+    values.set(trimmed.slice(0, at), unquote(trimmed.slice(at + 1)));
+  }
+  return values;
+}
+
+function unquote(value) {
+  return /^(["']).*\\1$/.test(value) ? value.slice(1, -1) : value;
+}
diff --git a/src/cli.mjs b/src/cli.mjs
index 1d2f3a4..9b8c7d6 100644
--- a/src/cli.mjs
+++ b/src/cli.mjs
@@ -1,6 +1,9 @@
 import { readFileSync } from "node:fs";
+import { parseEnv } from "./parse.mjs";

 const [file] = process.argv.slice(2);
-console.log(readFileSync(file, "utf8"));
+for (const [name, value] of parseEnv(readFileSync(file, "utf8"))) {
+  console.log(\`\${name}=\${value}\`);
+}
`;

export const ANSWER =
  "The parser reads names and values, skips comments and takes quotes away. The tool prints one setting on each line and stops with an error on a line it cannot read.";

export const evidence = (runId: string): ArenaRunEvidenceDto => ({
  run_id: runId,
  diff: DIFF,
  diff_cut: false,
  answer: ANSWER,
  steps: [
    { at: 2, kind: "text", text: "I will look at the starting files first." },
    { at: 5, kind: "tool", text: "Read src/cli.mjs" },
    { at: 21, kind: "tool", text: "Write src/parse.mjs" },
    { at: 58, kind: "refused", text: "npm install dotenv" },
    { at: 74, kind: "tool", text: "node --test" },
    { at: 131, kind: "text", text: ANSWER },
  ],
  steps_cut: false,
  cases: [
    { name: "reads a plain setting", passed: true },
    { name: "skips comments and empty lines", passed: true },
    { name: "keeps a # inside quotes", passed: false },
    { name: "takes double quotes away", passed: true },
    { name: "refuses a name that starts with a digit", passed: false },
    { name: "stops with an error on a line it cannot read", passed: true },
  ],
  check_output:
    "\u001b[31mnot ok 3 - keeps a # inside quotes\u001b[0m\n  expected: 'a#b'\n  actual:   'a'\n# tests 6\n# pass 4\n# fail 2\n",
  check_output_cut: false,
  error: null,
});

export const INSTRUCTIONS = `# Env file parser

Write \`src/cli.mjs\`, a tool that reads an env file and prints its settings.

## Rules

- One setting on each line, as \`NAME=value\`.
- Lines that start with \`#\` are comments.
- Quotes around a value are not part of it.

Stop with exit code 2 and a message when a line cannot be read.
`;

/** Every answer the pages ask for, by method and path. */
export function answers(matches: ArenaMatchDetailDto[] = MATCHES): Record<string, unknown> {
  const all = matches.flatMap((entry) => entry.runs);
  return {
    "GET /api/chat/models": MODELS,
    "GET /api/projects": {
      projects: [
        { id: "p1", name: "tidecal", repo: "otterpoint/tidecal", dir: "/x", created_at: ago(9000) },
      ],
    },
    "GET /api/arena/tasks": { tasks: TASKS },
    "GET /api/arena/recipes": { recipes: RECIPES },
    "GET /api/arena/matches": { matches: matches.map(summary), waiting: [], leftover: true },
    "GET /api/arena/results": RESULTS,
    ...Object.fromEntries(
      TASKS.map((entry) => [
        `GET /api/arena/tasks/${entry.id}`,
        {
          task: entry,
          instructions: INSTRUCTIONS,
          files: ["package.json", "README.md", "src/cli.mjs", "test/cli.test.mjs"],
        },
      ]),
    ),
    ...Object.fromEntries(
      RECIPES.map((entry) => [
        `GET /api/arena/recipes/${entry.id}`,
        {
          recipe: entry,
          versions:
            entry.version === 1
              ? [entry]
              : [
                  recipe(entry.id, "Sonnet 5.6", { model: "sonnet", effort: "low" }),
                  { ...entry, created_at: "2026-12-20T10:00:00.000Z" },
                ],
        },
      ]),
    ),
    ...Object.fromEntries(
      matches.map((entry) => [`GET /api/arena/matches/${entry.id}`, { match: entry }]),
    ),
    ...Object.fromEntries(
      all
        .filter((entry) => entry.has_evidence)
        .map((entry) => [`GET /api/arena/runs/${entry.id}/evidence`, evidence(entry.id)]),
    ),
  };
}
