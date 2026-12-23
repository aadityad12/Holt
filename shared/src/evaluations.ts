import { z } from "zod";

z.config({ jitless: true });

export const EVALUATION_NAME_RE = /^[a-z0-9._-]{1,40}$/;

export const DEFAULT_TASK_KINDS = [
  "bugfix",
  "test",
  "docs",
  "build",
  "refactor",
  "feature",
] as const;

export const testsResultSchema = z.enum(["unknown", "passed", "failed", "not_run"]);
export type TestsResult = z.infer<typeof testsResultSchema>;

const count = z.number().int().nonnegative();
const interval = z.object({ lower: z.number(), upper: z.number() });
const rate = z.object({ n: count, count, interval: interval.nullable() });
const median = z.object({ n: count, value: z.number().nullable(), iqr: interval.nullable() });

const group = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
  mode: z.enum(["draft", "pair", "own"]).nullable(),
  task_kind: z.string().nullable(),
  sessions: count,
  tests_passed: rate,
  pr_opened: rate,
  pr_merged: rate,
  pr_closed: rate,
  changes_requested: rate,
  review_rounds: median,
  cost: median,
  unknown_cost: count,
  tokens: median,
  duration_seconds: median,
  days_to_merge: median,
  cost_per_merge: z.object({ n: count, value: z.number().nullable(), excluded: count }),
});

export const evaluationsResponseSchema = z.object({
  min_comparison_samples: count,
  by_model: z.array(group),
  by_mode_and_task_kind: z.array(group),
});
export type EvaluationGroup = z.infer<typeof group>;
export type EvaluationsResponse = z.infer<typeof evaluationsResponseSchema>;
