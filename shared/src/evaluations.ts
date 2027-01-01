import { z } from "zod";
import { isSafeModelName } from "./chat-models.js";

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

export const EXPERIMENT_VARIABLES = ["model", "provider"] as const;
export const experimentVariableSchema = z.enum(EXPERIMENT_VARIABLES);
export type ExperimentVariable = z.infer<typeof experimentVariableSchema>;

export const EXPERIMENT_STATUSES = ["running", "stopped"] as const;
export const experimentStatusSchema = z.enum(EXPERIMENT_STATUSES);
export type ExperimentStatus = z.infer<typeof experimentStatusSchema>;

const count = z.number().int().nonnegative();
const positiveId = z.number().int().positive();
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

export const experimentArmInputSchema = z.strictObject({
  provider: z.string().regex(EVALUATION_NAME_RE),
  model: z.string().refine(isSafeModelName).nullable().optional(),
});
export type ExperimentArmInput = z.infer<typeof experimentArmInputSchema>;

export const createExperimentRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  variable: experimentVariableSchema,
  task_kind: z.string().regex(EVALUATION_NAME_RE),
  arms: z.tuple([experimentArmInputSchema, experimentArmInputSchema]),
});
export type CreateExperimentRequest = z.infer<typeof createExperimentRequestSchema>;

export const experimentArmSchema = z.object({
  id: positiveId,
  slot: z.union([z.literal(0), z.literal(1)]),
  provider: z.string(),
  model: z.string().nullable(),
  assigned: count,
  included: count,
  excluded: count,
});
export type ExperimentArmDto = z.infer<typeof experimentArmSchema>;

export const experimentSchema = z.object({
  id: positiveId,
  name: z.string(),
  variable: experimentVariableSchema,
  task_kind: z.string(),
  seed: z.number().int().min(0).max(4_294_967_295),
  status: experimentStatusSchema,
  created_at: z.string(),
  stopped_at: z.string().nullable(),
  arms: z.tuple([experimentArmSchema, experimentArmSchema]),
  skipped: count,
});
export type ExperimentDto = z.infer<typeof experimentSchema>;

export const runningExperimentSummarySchema = z.object({
  id: positiveId,
  name: z.string(),
  variable: experimentVariableSchema,
  task_kind: z.string(),
});
export type RunningExperimentSummaryDto = z.infer<typeof runningExperimentSummarySchema>;

export const sessionExperimentSchema = z.object({
  experiment_id: positiveId,
  experiment_name: z.string(),
  arm_id: positiveId,
  arm_slot: z.union([z.literal(0), z.literal(1)]),
  variable: experimentVariableSchema,
  provider: z.string(),
  model: z.string().nullable(),
  setting_changed: z.boolean(),
});
export type SessionExperimentDto = z.infer<typeof sessionExperimentSchema>;

export const experimentsResponseSchema = z.object({
  experiments: z.array(experimentSchema),
  task_kinds: z.array(z.string().regex(EVALUATION_NAME_RE)),
});
export type ExperimentsResponse = z.infer<typeof experimentsResponseSchema>;

export const experimentResponseSchema = z.object({
  experiment: experimentSchema,
});
export type ExperimentResponse = z.infer<typeof experimentResponseSchema>;
