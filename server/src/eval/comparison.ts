import type { EvaluationGroup, EvaluationsResponse } from "@holt/shared";
import type { Db } from "../db.js";
import { canonicalItemKey } from "../dispatch/contract.js";
import { formatCsvCell } from "../usage/store.js";
import type { SessionOutcome } from "./fields.js";
import { MIN_COMPARISON_SAMPLES, MIN_MEDIAN_SAMPLES, quantile, wilsonInterval } from "./stats.js";

function outcomes(db: Db): SessionOutcome[] {
  return db.prepare("SELECT * FROM session_outcomes ORDER BY session_id").all() as SessionOutcome[];
}

function rate(values: readonly boolean[]) {
  const n = values.length;
  const count = values.filter(Boolean).length;
  return { n, count, interval: n < MIN_COMPARISON_SAMPLES ? null : wilsonInterval(count, n) };
}

function median(values: readonly (number | null)[]) {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  const n = sorted.length;
  if (n < MIN_MEDIAN_SAMPLES) return { n, value: null, iqr: null };
  return {
    n,
    value: quantile(sorted, 0.5),
    iqr: { lower: quantile(sorted, 0.25), upper: quantile(sorted, 0.75) },
  };
}

function totalTokens(row: SessionOutcome): number | null {
  const { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens } = row;
  return input_tokens === null ||
    output_tokens === null ||
    cache_read_tokens === null ||
    cache_write_tokens === null
    ? null
    : input_tokens + output_tokens + cache_read_tokens + cache_write_tokens;
}

type GroupKeys = Pick<EvaluationGroup, "provider" | "model" | "mode" | "task_kind">;

export interface OutcomeMetricSamples {
  group: EvaluationGroup;
  reviewRounds: number[];
  costs: number[];
  tokens: number[];
  durationMinutes: number[];
  daysToMerge: number[];
}

function nonNull(values: readonly (number | null)[]): number[] {
  return values.filter((value): value is number => value !== null);
}

export function summarizeOutcomes(
  keys: GroupKeys,
  rows: readonly SessionOutcome[],
  excludedPrKeys: ReadonlySet<string> = new Set(),
): OutcomeMetricSamples {
  const opened = new Map<string, boolean>();
  const prs = new Map<string, SessionOutcome>();
  const mergedCosts = new Map<string, number | null>();
  for (const row of rows) {
    if (row.pr_opened === "no") opened.set(`issue:${canonicalItemKey(row.key)}`, false);
    if (row.pr_key === null || excludedPrKeys.has(row.pr_key)) continue;
    opened.set(`pr:${row.pr_key}`, true);
    prs.set(row.pr_key, row);
    if (row.pr_status === "merged") {
      const previous = mergedCosts.get(row.pr_key);
      mergedCosts.set(
        row.pr_key,
        previous === null || row.cost_usd === null ? null : (previous ?? 0) + row.cost_usd,
      );
    }
  }
  const prRows = [...prs.values()];
  const statuses = prRows.map((row) => row.pr_status).filter((status) => status !== "unknown");
  const knownCosts = [...mergedCosts.values()].filter((cost) => cost !== null);
  const tests = rows.filter((row) => row.tests_result !== "unknown");
  const reviewRounds = nonNull(prRows.map((row) => row.review_rounds));
  const costs = nonNull(rows.map((row) => row.cost_usd));
  const tokens = nonNull(rows.map(totalTokens));
  const durations = nonNull(rows.map((row) => row.duration_seconds));
  const daysToMerge = nonNull(prRows.map((row) => row.days_to_merge));
  const cost = median(costs);
  return {
    group: {
      ...keys,
      sessions: rows.length,
      tests_passed: rate(tests.map((row) => row.tests_result === "passed")),
      pr_opened: rate([...opened.values()]),
      pr_merged: rate(statuses.map((status) => status === "merged")),
      pr_closed: rate(statuses.map((status) => status === "closed")),
      changes_requested: rate(
        prRows
          .filter((row) => row.changes_requested !== null)
          .map((row) => row.changes_requested === 1),
      ),
      review_rounds: median(reviewRounds),
      cost,
      unknown_cost: rows.length - cost.n,
      tokens: median(tokens),
      duration_seconds: median(durations),
      days_to_merge: median(daysToMerge),
      cost_per_merge: {
        n: knownCosts.length,
        value:
          knownCosts.length === 0
            ? null
            : knownCosts.reduce((sum, cost) => sum + cost, 0) / knownCosts.length,
        excluded: mergedCosts.size - knownCosts.length,
      },
    },
    reviewRounds,
    costs,
    tokens,
    durationMinutes: durations.map((seconds) => seconds / 60),
    daysToMerge,
  };
}

function comparisonRow(
  keys: GroupKeys,
  rows: readonly SessionOutcome[],
  excludedPrKeys: ReadonlySet<string>,
): EvaluationGroup {
  return summarizeOutcomes(keys, rows, excludedPrKeys).group;
}

function group(rows: readonly SessionOutcome[], split: boolean): EvaluationGroup[] {
  const buckets = new Map<string, { keys: GroupKeys; rows: SessionOutcome[] }>();
  const prBuckets = new Map<string, Set<string>>();
  for (const row of rows) {
    const keys = {
      provider: row.provider,
      model: row.model,
      mode: split ? row.mode : null,
      task_kind: split ? row.task_kind : null,
    };
    const id = JSON.stringify(keys);
    const bucket = buckets.get(id) ?? { keys, rows: [] };
    bucket.rows.push(row);
    buckets.set(id, bucket);
    if (row.pr_key !== null) {
      const seen = prBuckets.get(row.pr_key) ?? new Set<string>();
      seen.add(id);
      prBuckets.set(row.pr_key, seen);
    }
  }
  const sharedPrKeys = new Set<string>();
  for (const [prKey, seen] of prBuckets) {
    if (seen.size > 1) sharedPrKeys.add(prKey);
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, bucket]) => comparisonRow(bucket.keys, bucket.rows, sharedPrKeys));
}

export function queryEvaluations(db: Db): EvaluationsResponse {
  const rows = outcomes(db);
  return {
    min_comparison_samples: MIN_COMPARISON_SAMPLES,
    by_model: group(rows, false),
    by_mode_and_task_kind: group(rows, true),
  };
}

export function evaluationsCsv(db: Db): { csv: string; count: number } {
  const rows = outcomes(db);
  const header = [
    "session_id",
    "key",
    "provider",
    "model",
    "model_mixed",
    "mode",
    "task_kind",
    "tests_passed",
    "tests_failed",
    "tests_not_run",
    "pr_key",
    "pr_opened",
    "pr_merged",
    "pr_closed",
    "changes_requested",
    "review_rounds",
    "cost_usd",
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "duration_seconds",
    "waiting_minutes",
    "days_to_merge",
    "approvals",
    "denials",
  ];
  const indicator = (value: string, expected: string) =>
    value === "unknown" ? null : Number(value === expected);
  const lines = rows.map((row) =>
    [
      row.session_id,
      row.key,
      row.provider,
      row.model,
      row.model_mixed,
      row.mode,
      row.task_kind,
      indicator(row.tests_result, "passed"),
      indicator(row.tests_result, "failed"),
      indicator(row.tests_result, "not_run"),
      row.pr_key,
      indicator(row.pr_opened, "yes"),
      indicator(row.pr_status, "merged"),
      indicator(row.pr_status, "closed"),
      row.changes_requested,
      row.review_rounds,
      row.cost_usd,
      row.input_tokens,
      row.output_tokens,
      row.cache_read_tokens,
      row.cache_write_tokens,
      row.duration_seconds,
      row.waiting_minutes,
      row.days_to_merge,
      row.approvals,
      row.denials,
    ]
      .map(formatCsvCell)
      .join(","),
  );
  return { csv: [header.join(","), ...lines, ""].join("\r\n"), count: rows.length };
}
