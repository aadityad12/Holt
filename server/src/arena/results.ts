/**
 * What the runs say about each setup: per task version, setup against setup, and over the tasks
 * of a kind and tier. Two versions of a task are never mixed, and only runs that did their work
 * to an end count (`arenaRunVerdict`); the others are shown as left out. How many runs it takes
 * to compare is decided in `../eval/stats.ts`.
 */
import {
  ARENA_COMPARISON_LABELS,
  ARENA_TASK_KINDS,
  ARENA_TASK_TIERS,
  arenaRunVerdict,
  type ArenaComparisonStatus,
  type ArenaExcludedCountsDto,
  type ArenaIntervalDto,
  type ArenaLimitMetricSummaryDto,
  type ArenaMetricComparisonDto,
  type ArenaMetricSummaryDto,
  type ArenaPairComparisonDto,
  type ArenaPassRateDto,
  type ArenaRankingDto,
  type ArenaRankingRowDto,
  type ArenaResultsResponse,
  type ArenaRunDto,
  type ArenaSetupKeyDto,
  type ArenaSetupResultDto,
  type ArenaTaskSummaryDto,
  type ArenaTroubleCountsDto,
} from "@holt/shared";
import type { Db } from "../db.js";
import {
  MIN_COMPARISON_SAMPLES,
  MIN_DIFFERENCE_SAMPLES,
  MIN_MEDIAN_SAMPLES,
  comparisonVerdict,
  differenceInterval,
  mean,
  meanEstimate,
  median,
  medianEstimate,
  newcombeInterval,
  quantile,
  wilsonInterval,
} from "../eval/stats.js";
import type { PriceCatalog } from "../usage/prices.js";
import {
  ArenaStore,
  caseShare,
  groupBy,
  isMeasured,
  queryRunsUsage,
  runRowToDto,
  verdictOf,
  type ArenaRunRow,
} from "./store.js";

type Values = readonly (number | null)[];

const knownOf = (values: Values): number[] => values.filter((value) => value !== null);

/** The median of the known values; null when none is known. */
export function medianOf(values: Values): number | null {
  const known = knownOf(values);
  return known.length === 0 ? null : median(known);
}

/** All or nothing for a run whose cases are not known. */
function scoreOf(run: ArenaRunDto): number | null {
  const verdict = arenaRunVerdict(run);
  return caseShare(run) ?? (verdict === "ungraded" ? null : Number(verdict === "passed"));
}

const METRICS = {
  score: scoreOf,
  tokens: (run) => run.usage.total_tokens,
  cost_usd: (run) => run.usage.cost_usd,
  limit_5h_percent: (run) => run.limit_5h.delta_percent,
  limit_7d_percent: (run) => run.limit_7d.delta_percent,
  duration_ms: (run) => run.duration_ms,
  questions: (run) => run.questions,
  stops: (run) => run.stops,
} satisfies Record<string, (run: ArenaRunDto) => number | null>;
type Metric = keyof typeof METRICS;

/** The runs of one setup on one version of a task. */
interface SetupRuns {
  key: ArenaSetupKeyDto;
  account: string;
  excluded: ArenaExcludedCountsDto;
  measured: ArenaRunDto[];
  passRate: ArenaPassRateDto;
}

const valuesOf = ({ measured }: SetupRuns, metric: Metric) => measured.map(METRICS[metric]);
const isSame = (a: ArenaSetupKeyDto, b: ArenaSetupKeyDto) =>
  a.recipe_id === b.recipe_id && a.recipe_version === b.recipe_version;
const byKey = (a: ArenaSetupKeyDto, b: ArenaSetupKeyDto) =>
  a.recipe_id.localeCompare(b.recipe_id) || a.recipe_version - b.recipe_version;

function setupsOf(runs: readonly ArenaRunRow[], dtoOf: (run: ArenaRunRow) => ArenaRunDto) {
  const groups = groupBy(runs, (run) => `${run.recipe_id}\0${run.recipe_version}`);
  return [...groups.values()]
    .map((own): SetupRuns => {
      const [{ recipe_id, recipe_version, provider_account }] = own as [ArenaRunRow];
      const having = (test: (run: ArenaRunRow) => boolean) => own.filter(test).length;
      const passed = having((run) => verdictOf(run) === "passed");
      const n = passed + having((run) => verdictOf(run) === "failed");
      return {
        key: { recipe_id, recipe_version },
        account: provider_account,
        excluded: {
          interrupted: having((run) => run.status === "interrupted"),
          cancelled: having((run) => run.status === "cancelled"),
          in_progress: having((run) => verdictOf(run) === "active"),
          broken: having((run) => verdictOf(run) === "broken"),
        },
        measured: own.filter(isMeasured).map(dtoOf),
        passRate: {
          n,
          passed,
          rate: n === 0 ? null : passed / n,
          interval: n < MIN_COMPARISON_SAMPLES ? null : wilsonInterval(passed, n),
        },
      };
    })
    .sort((a, b) => byKey(a.key, b.key));
}

function summarize(values: Values): ArenaMetricSummaryDto {
  const known = knownOf(values).sort((a, b) => a - b);
  const n = known.length;
  return {
    n,
    mean: n === 0 ? null : mean(known),
    median: n === 0 ? null : quantile(known, 0.5),
    iqr:
      n < MIN_MEDIAN_SAMPLES
        ? null
        : { lower: quantile(known, 0.25), upper: quantile(known, 0.75) },
    unknown_count: values.length - n,
  };
}

function summarizeTrouble(runs: readonly ArenaRunDto[]): ArenaTroubleCountsDto {
  let timed_out_runs = 0;
  let refusal_runs = 0;
  let refusals = 0;
  let no_change_runs = 0;
  let latest: ArenaRunDto | undefined;
  const stamp = (run: ArenaRunDto) => run.ended_at ?? run.started_at ?? "";
  for (const run of runs) {
    const timedOut = run.status === "timed_out";
    const refused = run.refusals > 0;
    const unchanged = run.files_changed === 0;
    if (timedOut) timed_out_runs += 1;
    if (refused) {
      refusal_runs += 1;
      refusals += run.refusals;
    }
    if (unchanged) no_change_runs += 1;
    if (
      (timedOut || refused || unchanged) &&
      (latest === undefined ||
        stamp(run) > stamp(latest) ||
        (stamp(run) === stamp(latest) && run.id > latest.id))
    ) {
      latest = run;
    }
  }
  return {
    timed_out_runs,
    refusal_runs,
    refusals,
    no_change_runs,
    sample_run: latest === undefined ? null : { match_id: latest.match_id, run_id: latest.id },
  };
}

function summarizeLimit(
  { measured }: SetupRuns,
  window: "limit_5h" | "limit_7d",
): ArenaLimitMetricSummaryDto {
  const { unknown_count, ...summary } = summarize(measured.map((run) => run[window].delta_percent));
  const blank_reasons: Record<string, number> = {};
  for (const run of measured) {
    if (run[window].delta_percent !== null) continue;
    const reason = run[window].blank_reason ?? "missing_after_reading";
    blank_reasons[reason] = (blank_reasons[reason] ?? 0) + 1;
  }
  return { ...summary, blank_count: unknown_count, blank_reasons };
}

// --- one setup against another --------------------------------------------------

function comparePair(left: SetupRuns, right: SetupRuns): ArenaPairComparisonDto {
  const compare = (
    metric: ArenaMetricComparisonDto["metric"],
    left_n: number,
    right_n: number,
    intervalOf: () => ArenaIntervalDto | null,
  ): ArenaMetricComparisonDto => {
    // Of right minus left.
    const interval = Math.min(left_n, right_n) < MIN_COMPARISON_SAMPLES ? null : intervalOf();
    const verdict = comparisonVerdict(left_n, right_n, interval);
    const status: ArenaComparisonStatus =
      verdict === "too_few"
        ? "too_few_to_compare"
        : verdict === "difference_found"
          ? verdict
          : "inconclusive";
    const isHigherBetter = metric === "pass_rate" || metric === "score";
    const isRightHigher = interval !== null && interval.lower > 0;
    return {
      metric,
      left_n,
      right_n,
      status,
      label: ARENA_COMPARISON_LABELS[status],
      interval,
      better_setup:
        status !== "difference_found"
          ? null
          : isRightHigher === isHigherBetter
            ? right.key
            : left.key,
    };
  };
  const [a, b] = [left.passRate, right.passRate];
  const metrics = [
    compare("pass_rate", a.n, b.n, () => newcombeInterval(a.passed, a.n, b.passed, b.n)),
    ...(Object.keys(METRICS) as Metric[]).map((metric) => {
      const [ours, theirs] = [knownOf(valuesOf(left, metric)), knownOf(valuesOf(right, metric))];
      const estimate = metric === "score" ? meanEstimate : medianEstimate;
      return compare(metric, ours.length, theirs.length, () =>
        differenceInterval(estimate(ours)!, estimate(theirs)!),
      );
    }),
  ];
  const min_runs = Math.min(left.measured.length, right.measured.length);
  const status: ArenaComparisonStatus =
    min_runs < MIN_COMPARISON_SAMPLES
      ? "too_few_to_compare"
      : metrics.some((metric) => metric.status === "difference_found")
        ? "difference_found"
        : "inconclusive";
  return {
    left: left.key,
    right: right.key,
    min_runs,
    status,
    label: ARENA_COMPARISON_LABELS[status],
    metrics,
  };
}

// --- setups over the tasks of a kind and tier -----------------------------------

interface RankedTask {
  task: ArenaTaskSummaryDto;
  /** Those with measured runs. */
  setups: SetupRuns[];
}

/** Each task weighs the same. Null unless there is a value for every one of them. */
function meanOverTasks(values: Values): number | null {
  const known = knownOf(values);
  return known.length === 0 || known.length < values.length ? null : mean(known);
}

const highestFirst = (a: number | null, b: number | null) => (b ?? -1) - (a ?? -1);

function rank(
  tasks: readonly RankedTask[],
  nameOf: NameOf,
): Pick<ArenaRankingDto, "task_ids" | "rows" | "missing"> | undefined {
  const countRuns = ({ setups }: RankedTask) =>
    setups.reduce((sum, setup) => sum + setup.measured.length, 0);
  const kept = [...tasks].sort(
    (a, b) =>
      b.setups.length - a.setups.length ||
      countRuns(b) - countRuns(a) ||
      a.task.id.localeCompare(b.task.id),
  );
  const everySetup = tasks
    .flatMap(({ setups }) => setups.map((setup) => setup.key))
    .sort(byKey)
    .filter((key, index, all) => index === 0 || !isSame(key, all[index - 1]!));
  const ranEveryKept = (key: ArenaSetupKeyDto) =>
    kept.every(({ setups }) => setups.some((setup) => isSame(setup.key, key)));
  while (kept.length > 0 && everySetup.filter(ranEveryKept).length < 2) kept.pop();
  if (kept.length === 0) return undefined;

  const rows = everySetup.filter(ranEveryKept).map((key): ArenaRankingRowDto => {
    const own = kept.map(({ task, setups }) => ({
      hasCheck: task.has_check,
      setup: setups.find((setup) => isSame(setup.key, key))!,
    }));
    const graded = own.filter((one) => one.hasCheck);
    const runs = own.flatMap(({ setup }) => setup.measured);
    const typical = (metric: Metric) =>
      meanOverTasks(own.map(({ setup }) => medianOf(valuesOf(setup, metric))));
    return {
      ...key,
      recipe_name: nameOf(key.recipe_id, key.recipe_version),
      tasks: own.length,
      runs: runs.length,
      trouble: summarizeTrouble(runs),
      score: meanOverTasks(graded.map(({ setup }) => summarize(valuesOf(setup, "score")).mean)),
      pass_rate: meanOverTasks(graded.map(({ setup }) => setup.passRate.rate)),
      tokens: typical("tokens"),
      cost_usd: typical("cost_usd"),
      duration_ms: typical("duration_ms"),
      limit_5h_percent: typical("limit_5h_percent"),
      limit_7d_percent: typical("limit_7d_percent"),
    };
  });
  return {
    task_ids: kept.map(({ task }) => task.id),
    rows: rows.sort(
      (a, b) =>
        highestFirst(a.score, b.score) || highestFirst(a.pass_rate, b.pass_rate) || byKey(a, b),
    ),
    missing: everySetup
      .filter((key) => !ranEveryKept(key))
      .map((key) => ({
        ...key,
        recipe_name: nameOf(key.recipe_id, key.recipe_version),
        missing_task_ids: kept
          .filter(({ setups }) => !setups.some((setup) => isSame(setup.key, key)))
          .map(({ task }) => task.id),
      })),
  };
}

type NameOf = (recipeId: string, version: number) => string;

export interface QueryArenaResultsOptions {
  db: Db;
  catalog: PriceCatalog;
  /** The tasks as they are now. */
  tasks: readonly ArenaTaskSummaryDto[];
  nameOf: NameOf;
  taskId?: string;
  taskVersion?: string;
}

/** Rankings are over all tasks, so an answer about one task has none. */
export function queryArenaResults(options: QueryArenaResultsOptions): ArenaResultsResponse {
  const { db, catalog, tasks, nameOf, taskId, taskVersion } = options;
  const store = new ArenaStore(db);
  const runs = store.listRuns({
    ...(taskId === undefined ? {} : { task_id: taskId }),
    ...(taskVersion === undefined ? {} : { task_version: taskVersion }),
  });
  const usage = queryRunsUsage(
    db,
    catalog,
    runs.map((run) => run.session_id),
  );
  const versions = [...groupBy(runs, (run) => `${run.task_id}\0${run.task_version}`).values()].map(
    (own) => {
      const [{ task_id, task_version }] = own as [ArenaRunRow];
      const setups = setupsOf(own, (run) => runRowToDto(run, usage.get(run.session_id)!));
      return { task_id, task_version, setups };
    },
  );

  const groups = versions
    .sort(
      (a, b) => a.task_id.localeCompare(b.task_id) || a.task_version.localeCompare(b.task_version),
    )
    .map(({ setups, ...version }) => {
      const excluded = (reason: keyof ArenaExcludedCountsDto) =>
        setups.reduce((sum, setup) => sum + setup.excluded[reason], 0);
      return {
        ...version,
        task_title: tasks.find((task) => task.id === version.task_id)?.title ?? null,
        excluded: {
          interrupted: excluded("interrupted"),
          cancelled: excluded("cancelled"),
          in_progress: excluded("in_progress"),
          broken: excluded("broken"),
        },
        setups: setups.map((setup): ArenaSetupResultDto => {
          const summary = (metric: Metric) => summarize(valuesOf(setup, metric));
          return {
            ...setup.key,
            recipe_name: nameOf(setup.key.recipe_id, setup.key.recipe_version),
            provider_account: setup.account,
            runs: setup.measured.length,
            excluded: setup.excluded,
            trouble: summarizeTrouble(setup.measured),
            pass_rate: setup.passRate,
            score: summary("score"),
            lines_changed: summarize(
              setup.measured.map(({ lines_added, lines_removed }) =>
                lines_added === null || lines_removed === null ? null : lines_added + lines_removed,
              ),
            ),
            tokens: summary("tokens"),
            cost_usd: summary("cost_usd"),
            limit_5h_percent: summarizeLimit(setup, "limit_5h"),
            limit_7d_percent: summarizeLimit(setup, "limit_7d"),
            duration_ms: summary("duration_ms"),
            questions: summary("questions"),
            stops: summary("stops"),
          };
        }),
        comparisons: setups.flatMap((left, index) =>
          setups.slice(index + 1).map((right) => comparePair(left, right)),
        ),
      };
    });

  const current = tasks.flatMap((task): RankedTask[] => {
    const version = versions.find(
      (one) => one.task_id === task.id && one.task_version === task.version,
    );
    const setups = version?.setups.filter((setup) => setup.measured.length > 0) ?? [];
    return setups.length === 0 ? [] : [{ task, setups }];
  });
  const rankings =
    taskId !== undefined || taskVersion !== undefined
      ? []
      : ARENA_TASK_KINDS.flatMap((kind) =>
          ARENA_TASK_TIERS.flatMap((tier) => {
            const ranking = rank(
              current.filter(({ task }) => task.kind === kind && task.tier === tier),
              nameOf,
            );
            return ranking === undefined ? [] : [{ kind, tier, ...ranking }];
          }),
        );
  return {
    min_comparison_samples: MIN_COMPARISON_SAMPLES,
    min_difference_samples: MIN_DIFFERENCE_SAMPLES,
    groups,
    rankings,
  };
}
