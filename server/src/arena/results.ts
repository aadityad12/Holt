/**
 * Arena results aggregation and pairwise setup comparison.
 *
 * Reuses statistical primitives from `../eval/stats.ts` without modifying them:
 * - Under 10 runs per setup: "too few to compare", no setup named as better.
 * - 10 to 29 runs per setup: "inconclusive", no setup named as better.
 * - 30 or more runs per setup: "difference found in this sample" only when the
 *   95% interval for the difference excludes zero.
 * - Results are grouped strictly by `(task_id, task_version)`; two task versions
 *   are never mixed. Interrupted and cancelled runs are excluded with visible counts.
 */
import { createHash } from "node:crypto";
import {
  ARENA_COMPARISON_LABELS,
  type ArenaComparisonMetricName,
  type ArenaExcludedCountsDto,
  type ArenaIntervalDto,
  type ArenaLimitMetricSummaryDto,
  type ArenaMetricComparisonDto,
  type ArenaMetricSummaryDto,
  type ArenaPairComparisonDto,
  type ArenaPassRateDto,
  type ArenaResultsResponse,
  type ArenaSetupKeyDto,
  type ArenaSetupResultDto,
  type ArenaTaskVersionResultsDto,
} from "@holt/shared";
import type { Db } from "../db.js";
import {
  MIN_COMPARISON_SAMPLES,
  MIN_DIFFERENCE_SAMPLES,
  MIN_MEDIAN_SAMPLES,
  bootstrapMedianDifference,
  quantile,
  wilsonInterval,
} from "../eval/stats.js";
import type { PriceCatalog } from "../usage/prices.js";
import type { RecipeStore } from "./recipes.js";
import { ArenaStore, emptyRunUsage, queryRunsUsage, type ArenaRunRow } from "./store.js";

function deterministicSeed(...parts: string[]): number {
  const digest = createHash("sha256").update(parts.join("\0"), "utf8").digest();
  return digest.readUInt32BE(0);
}

function summarizeNumbers(values: readonly (number | null)[]): ArenaMetricSummaryDto {
  const known = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  const n = known.length;
  const unknownCount = values.length - n;
  if (n === 0) {
    return { n: 0, mean: null, median: null, iqr: null, unknown_count: unknownCount };
  }
  const mean = known.reduce((sum, value) => sum + value, 0) / n;
  const median = quantile(known, 0.5);
  const iqr: ArenaIntervalDto | null =
    n < MIN_MEDIAN_SAMPLES ? null : { lower: quantile(known, 0.25), upper: quantile(known, 0.75) };
  return { n, mean, median, iqr, unknown_count: unknownCount };
}

function summarizeLimitNumbers(
  entries: readonly { delta: number | null; reason: string | null }[],
): ArenaLimitMetricSummaryDto {
  const known: number[] = [];
  const blankReasons: Record<string, number> = {};
  let blankCount = 0;

  for (const entry of entries) {
    if (entry.delta !== null) {
      known.push(entry.delta);
    } else {
      blankCount += 1;
      const reason = entry.reason ?? "missing_reading";
      blankReasons[reason] = (blankReasons[reason] ?? 0) + 1;
    }
  }
  known.sort((a, b) => a - b);
  const n = known.length;
  if (n === 0) {
    return {
      n: 0,
      mean: null,
      median: null,
      iqr: null,
      blank_count: blankCount,
      blank_reasons: blankReasons,
    };
  }
  const mean = known.reduce((sum, value) => sum + value, 0) / n;
  const median = quantile(known, 0.5);
  const iqr: ArenaIntervalDto | null =
    n < MIN_MEDIAN_SAMPLES ? null : { lower: quantile(known, 0.25), upper: quantile(known, 0.75) };
  return { n, mean, median, iqr, blank_count: blankCount, blank_reasons: blankReasons };
}

function summarizePassRate(passedFlags: readonly boolean[]): ArenaPassRateDto {
  const n = passedFlags.length;
  const passed = passedFlags.filter(Boolean).length;
  return {
    n,
    passed,
    rate: n === 0 ? null : passed / n,
    interval: n < MIN_COMPARISON_SAMPLES ? null : wilsonInterval(passed, n),
  };
}

/**
 * Two-sided 95% Newcombe-Wilson interval for `p_right - p_left`, built directly
 * from `wilsonInterval` in `../eval/stats.ts`.
 */
function wilsonRateDifference(
  leftPassed: number,
  leftTotal: number,
  rightPassed: number,
  rightTotal: number,
): ArenaIntervalDto | null {
  const leftCi = wilsonInterval(leftPassed, leftTotal);
  const rightCi = wilsonInterval(rightPassed, rightTotal);
  if (leftCi === null || rightCi === null) return null;
  const pLeft = leftPassed / leftTotal;
  const pRight = rightPassed / rightTotal;
  const diff = pRight - pLeft;
  const lowerDelta = Math.hypot(pRight - rightCi.lower, leftCi.upper - pLeft);
  const upperDelta = Math.hypot(rightCi.upper - pRight, pLeft - leftCi.lower);
  return {
    lower: Math.max(-1, diff - lowerDelta),
    upper: Math.min(1, diff + upperDelta),
  };
}

interface SetupBucket {
  key: ArenaSetupKeyDto;
  recipeName: string;
  providerAccount: string;
  excluded: ArenaExcludedCountsDto;
  passedFlags: boolean[];
  tokens: (number | null)[];
  costUsd: (number | null)[];
  limit5h: { delta: number | null; reason: string | null }[];
  limit7d: { delta: number | null; reason: string | null }[];
  durationMs: (number | null)[];
  questions: number[];
  stops: number[];
}

function compareMetric(params: {
  metric: ArenaComparisonMetricName;
  left: ArenaSetupKeyDto;
  right: ArenaSetupKeyDto;
  leftN: number;
  rightN: number;
  higherIsBetter: boolean;
  computeInterval: () => ArenaIntervalDto | null;
}): ArenaMetricComparisonDto {
  const minN = Math.min(params.leftN, params.rightN);
  if (minN < MIN_COMPARISON_SAMPLES) {
    return {
      metric: params.metric,
      left_n: params.leftN,
      right_n: params.rightN,
      status: "too_few_to_compare",
      label: ARENA_COMPARISON_LABELS.too_few_to_compare,
      interval: null,
      better_setup: null,
    };
  }
  const interval = params.computeInterval();
  if (minN < MIN_DIFFERENCE_SAMPLES || interval === null) {
    return {
      metric: params.metric,
      left_n: params.leftN,
      right_n: params.rightN,
      status: "inconclusive",
      label: ARENA_COMPARISON_LABELS.inconclusive,
      interval,
      better_setup: null,
    };
  }
  const excludesZero = interval.lower > 0 || interval.upper < 0;
  if (!excludesZero) {
    return {
      metric: params.metric,
      left_n: params.leftN,
      right_n: params.rightN,
      status: "inconclusive",
      label: ARENA_COMPARISON_LABELS.inconclusive,
      interval,
      better_setup: null,
    };
  }
  // Interval is for (right - left).
  const rightIsHigher = interval.lower > 0;
  const betterSetup = params.higherIsBetter
    ? rightIsHigher
      ? params.right
      : params.left
    : rightIsHigher
      ? params.left
      : params.right;
  return {
    metric: params.metric,
    left_n: params.leftN,
    right_n: params.rightN,
    status: "difference_found",
    label: ARENA_COMPARISON_LABELS.difference_found,
    interval,
    better_setup: betterSetup,
  };
}

function comparePair(
  taskVersion: string,
  left: SetupBucket,
  right: SetupBucket,
): ArenaPairComparisonDto {
  const minRuns = Math.min(left.passedFlags.length, right.passedFlags.length);
  const seedBase = `${taskVersion}:${left.key.recipe_id}@${left.key.recipe_version}:${right.key.recipe_id}@${right.key.recipe_version}`;

  const leftKnown = (values: readonly (number | null)[]): number[] =>
    values.filter((value): value is number => value !== null);
  const leftLimits = (entries: readonly { delta: number | null }[]): number[] =>
    entries.map((entry) => entry.delta).filter((value): value is number => value !== null);

  const metrics: ArenaMetricComparisonDto[] = [
    compareMetric({
      metric: "pass_rate",
      left: left.key,
      right: right.key,
      leftN: left.passedFlags.length,
      rightN: right.passedFlags.length,
      higherIsBetter: true,
      computeInterval: () =>
        wilsonRateDifference(
          left.passedFlags.filter(Boolean).length,
          left.passedFlags.length,
          right.passedFlags.filter(Boolean).length,
          right.passedFlags.length,
        ),
    }),
    compareMetric({
      metric: "tokens",
      left: left.key,
      right: right.key,
      leftN: leftKnown(left.tokens).length,
      rightN: leftKnown(right.tokens).length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          leftKnown(left.tokens),
          leftKnown(right.tokens),
          deterministicSeed(seedBase, "tokens"),
        ),
    }),
    compareMetric({
      metric: "cost_usd",
      left: left.key,
      right: right.key,
      leftN: leftKnown(left.costUsd).length,
      rightN: leftKnown(right.costUsd).length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          leftKnown(left.costUsd),
          leftKnown(right.costUsd),
          deterministicSeed(seedBase, "cost_usd"),
        ),
    }),
    compareMetric({
      metric: "limit_5h_percent",
      left: left.key,
      right: right.key,
      leftN: leftLimits(left.limit5h).length,
      rightN: leftLimits(right.limit5h).length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          leftLimits(left.limit5h),
          leftLimits(right.limit5h),
          deterministicSeed(seedBase, "limit_5h_percent"),
        ),
    }),
    compareMetric({
      metric: "limit_7d_percent",
      left: left.key,
      right: right.key,
      leftN: leftLimits(left.limit7d).length,
      rightN: leftLimits(right.limit7d).length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          leftLimits(left.limit7d),
          leftLimits(right.limit7d),
          deterministicSeed(seedBase, "limit_7d_percent"),
        ),
    }),
    compareMetric({
      metric: "duration_ms",
      left: left.key,
      right: right.key,
      leftN: leftKnown(left.durationMs).length,
      rightN: leftKnown(right.durationMs).length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          leftKnown(left.durationMs),
          leftKnown(right.durationMs),
          deterministicSeed(seedBase, "duration_ms"),
        ),
    }),
    compareMetric({
      metric: "questions",
      left: left.key,
      right: right.key,
      leftN: left.questions.length,
      rightN: right.questions.length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(
          left.questions,
          right.questions,
          deterministicSeed(seedBase, "questions"),
        ),
    }),
    compareMetric({
      metric: "stops",
      left: left.key,
      right: right.key,
      leftN: left.stops.length,
      rightN: right.stops.length,
      higherIsBetter: false,
      computeInterval: () =>
        bootstrapMedianDifference(left.stops, right.stops, deterministicSeed(seedBase, "stops")),
    }),
  ];

  let status: ArenaPairComparisonDto["status"];
  if (minRuns < MIN_COMPARISON_SAMPLES) {
    status = "too_few_to_compare";
  } else if (
    minRuns >= MIN_DIFFERENCE_SAMPLES &&
    metrics.some((metric) => metric.status === "difference_found")
  ) {
    status = "difference_found";
  } else {
    status = "inconclusive";
  }

  return {
    left: left.key,
    right: right.key,
    min_runs: minRuns,
    status,
    label: ARENA_COMPARISON_LABELS[status],
    metrics,
  };
}

/** Failure codes caused by host/sandbox/harness issues rather than the agent's attempt. */
const INFRA_FAILURES = new Set([
  "start_failed",
  "unavailable",
  "task_permissions",
  "login_unavailable",
  "login_too_close_to_expiry",
  "sandbox_unavailable",
  "hidden_tests",
  "cleanup_failed",
  "aborted",
  "runner_error",
]);

function isInfraFailure(run: ArenaRunRow): boolean {
  return run.status === "failed" && run.failure !== null && INFRA_FAILURES.has(run.failure);
}

export interface QueryArenaResultsOptions {
  db: Db;
  catalog: PriceCatalog;
  recipes: RecipeStore;
  taskTitles?: ReadonlyMap<string, string>;
  taskId?: string;
  taskVersion?: string;
}

const ARENA_RESULTS_CACHE_MAX = 16;
const arenaResultsCache = new WeakMap<
  Db,
  Map<string, { revisionKey: string; response: ArenaResultsResponse }>
>();

function arenaResultsRevisionKey(options: QueryArenaResultsOptions): string {
  const row = options.db
    .prepare(
      "SELECT " +
        "COUNT(*) AS n, " +
        "COALESCE(MAX(ended_at), '') AS max_end, " +
        "COALESCE(SUM(CASE WHEN status IN ('finished','timed_out','failed','cancelled','interrupted') THEN 1 ELSE 0 END), 0) AS done, " +
        "COALESCE(SUM(COALESCE(check_passed, -1)), 0) AS pass_sum, " +
        "COALESCE(SUM(COALESCE(duration_ms, 0)), 0) AS dur_sum, " +
        "COALESCE((SELECT SUM(revision) FROM usage_revisions), 0) AS usage_rev " +
        "FROM arena_runs",
    )
    .get() as {
    n: number;
    max_end: string;
    done: number;
    pass_sum: number;
    dur_sum: number;
    usage_rev: number;
  };
  let recipeStamp = "";
  try {
    recipeStamp = options.recipes
      .list()
      .map((r) => `${r.id}@${r.version}:${r.name}`)
      .join("|");
  } catch {
    // Recipe directory absent or unreadable.
  }
  const titleStamp =
    options.taskTitles === undefined
      ? ""
      : [...options.taskTitles.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join("|");
  return `${options.catalog.hash}|${row.n}|${row.max_end}|${row.done}|${row.pass_sum}|${row.dur_sum}|${row.usage_rev}|${recipeStamp}|${titleStamp}`;
}

export function queryArenaResults(options: QueryArenaResultsOptions): ArenaResultsResponse {
  const cacheKey = `${options.taskId ?? ""}\0${options.taskVersion ?? ""}`;
  const revisionKey = arenaResultsRevisionKey(options);
  let dbCache = arenaResultsCache.get(options.db);
  const cached = dbCache?.get(cacheKey);
  if (cached !== undefined && cached.revisionKey === revisionKey) {
    return cached.response;
  }

  const store = new ArenaStore(options.db);
  const runs = store.listAllRuns({
    ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
    ...(options.taskVersion === undefined ? {} : { taskVersion: options.taskVersion }),
  });

  const usageBySession = queryRunsUsage(
    options.db,
    options.catalog,
    runs.map((run) => run.session_id),
  );

  // Group strictly by (task_id, task_version); two versions are never mixed.
  const versionGroups = new Map<
    string,
    { taskId: string; taskVersion: string; runs: ArenaRunRow[] }
  >();
  for (const run of runs) {
    const groupKey = `${run.task_id}\0${run.task_version}`;
    let group = versionGroups.get(groupKey);
    if (group === undefined) {
      group = { taskId: run.task_id, taskVersion: run.task_version, runs: [] };
      versionGroups.set(groupKey, group);
    }
    group.runs.push(run);
  }

  const recipeNameCache = new Map<string, string>();
  const resolveRecipeName = (recipeId: string, recipeVersion: number): string => {
    const cacheKey = `${recipeId}\0${recipeVersion}`;
    const cached = recipeNameCache.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
      const stored = options.recipes.get(recipeId, recipeVersion);
      const name = stored?.name ?? recipeId;
      recipeNameCache.set(cacheKey, name);
      return name;
    } catch {
      recipeNameCache.set(cacheKey, recipeId);
      return recipeId;
    }
  };

  const groups: ArenaTaskVersionResultsDto[] = [];
  for (const group of [...versionGroups.values()].sort(
    (a, b) => a.taskId.localeCompare(b.taskId) || a.taskVersion.localeCompare(b.taskVersion),
  )) {
    const groupExcluded: ArenaExcludedCountsDto = { interrupted: 0, cancelled: 0, in_progress: 0 };
    const setupBuckets = new Map<string, SetupBucket>();

    for (const run of group.runs) {
      const setupKey = `${run.recipe_id}\0${String(run.recipe_version).padStart(10, "0")}`;
      let bucket = setupBuckets.get(setupKey);
      if (bucket === undefined) {
        bucket = {
          key: { recipe_id: run.recipe_id, recipe_version: run.recipe_version },
          recipeName: resolveRecipeName(run.recipe_id, run.recipe_version),
          providerAccount: run.provider_account,
          excluded: { interrupted: 0, cancelled: 0, in_progress: 0 },
          passedFlags: [],
          tokens: [],
          costUsd: [],
          limit5h: [],
          limit7d: [],
          durationMs: [],
          questions: [],
          stops: [],
        };
        setupBuckets.set(setupKey, bucket);
      }

      if (run.status === "interrupted" || isInfraFailure(run)) {
        groupExcluded.interrupted += 1;
        bucket.excluded.interrupted += 1;
        continue;
      }
      if (run.status === "cancelled") {
        groupExcluded.cancelled += 1;
        bucket.excluded.cancelled += 1;
        continue;
      }
      if (run.status === "queued" || run.status === "running") {
        groupExcluded.in_progress += 1;
        bucket.excluded.in_progress += 1;
        continue;
      }

      // Evaluable run: finished, timed_out, or failed.
      const passed = run.status === "finished" && run.check_passed === 1;
      bucket.passedFlags.push(passed);
      const usage = usageBySession.get(run.session_id) ?? emptyRunUsage();
      bucket.tokens.push(usage.total_tokens);
      bucket.costUsd.push(usage.cost_usd);
      bucket.limit5h.push({ delta: run.limit_5h_delta, reason: run.limit_5h_blank_reason });
      bucket.limit7d.push({ delta: run.limit_7d_delta, reason: run.limit_7d_blank_reason });
      bucket.durationMs.push(run.duration_ms);
      bucket.questions.push(run.questions);
      bucket.stops.push(run.stops);
    }

    const orderedBuckets = [...setupBuckets.values()].sort(
      (a, b) =>
        a.key.recipe_id.localeCompare(b.key.recipe_id) ||
        a.key.recipe_version - b.key.recipe_version,
    );

    const setups: ArenaSetupResultDto[] = orderedBuckets.map((bucket) => ({
      recipe_id: bucket.key.recipe_id,
      recipe_version: bucket.key.recipe_version,
      recipe_name: bucket.recipeName,
      provider_account: bucket.providerAccount,
      runs: bucket.passedFlags.length,
      excluded: bucket.excluded,
      pass_rate: summarizePassRate(bucket.passedFlags),
      tokens: summarizeNumbers(bucket.tokens),
      cost_usd: summarizeNumbers(bucket.costUsd),
      limit_5h_percent: summarizeLimitNumbers(bucket.limit5h),
      limit_7d_percent: summarizeLimitNumbers(bucket.limit7d),
      duration_ms: summarizeNumbers(bucket.durationMs),
      questions: summarizeNumbers(bucket.questions),
      stops: summarizeNumbers(bucket.stops),
    }));

    const comparisons: ArenaPairComparisonDto[] = [];
    for (let i = 0; i < orderedBuckets.length; i += 1) {
      for (let j = i + 1; j < orderedBuckets.length; j += 1) {
        comparisons.push(comparePair(group.taskVersion, orderedBuckets[i]!, orderedBuckets[j]!));
      }
    }

    groups.push({
      task_id: group.taskId,
      task_version: group.taskVersion,
      task_title: options.taskTitles?.get(group.taskId) ?? null,
      excluded: groupExcluded,
      setups,
      comparisons,
    });
  }

  const response: ArenaResultsResponse = {
    min_comparison_samples: MIN_COMPARISON_SAMPLES,
    min_difference_samples: MIN_DIFFERENCE_SAMPLES,
    groups,
  };
  if (dbCache === undefined) {
    dbCache = new Map();
    arenaResultsCache.set(options.db, dbCache);
  }
  if (dbCache.size >= ARENA_RESULTS_CACHE_MAX && !dbCache.has(cacheKey)) {
    const oldest = dbCache.keys().next();
    if (!oldest.done) dbCache.delete(oldest.value);
  }
  dbCache.set(cacheKey, { revisionKey, response });
  return response;
}
