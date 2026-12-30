import { z } from "zod";
import { chatEffortSchema, isSafeModelName } from "./events.js";

z.config({ jitless: true });

export const ARENA_DEFAULT_REPEATS = 3;
export const ARENA_MAX_REPEATS = 50;
export const ARENA_MAX_SETUPS_PER_MATCH = 16;
/** The matches that may wait for left over quota at a time. */
export const ARENA_MAX_WAITING = 10;

export const ARENA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ARENA_MATCH_ID_RE = /^match-[0-9a-f]{16}$/;
export const ARENA_SHA256_RE = /^[0-9a-f]{64}$/;

export const ARENA_MATCH_STATUSES = ["running", "completed", "cancelled", "interrupted"] as const;
export type ArenaMatchStatus = (typeof ARENA_MATCH_STATUSES)[number];

export const ARENA_RUN_STATUSES = [
  "queued",
  "running",
  "finished",
  "timed_out",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type ArenaRunStatus = (typeof ARENA_RUN_STATUSES)[number];

export const ARENA_LIMIT_BLANK_REASONS = [
  "unsupported_provider",
  "multiple_accounts",
  "missing_before_reading",
  "stale_before_reading",
  "missing_after_reading",
  "stale_after_reading",
  "window_reset",
  "other_account_usage",
  "run_not_finished",
] as const;
export type ArenaLimitBlankReason = (typeof ARENA_LIMIT_BLANK_REASONS)[number];

export const ARENA_COMPARISON_STATUSES = [
  "too_few_to_compare",
  "inconclusive",
  "difference_found",
] as const;
export type ArenaComparisonStatus = (typeof ARENA_COMPARISON_STATUSES)[number];

export const ARENA_COMPARISON_LABELS: Readonly<Record<ArenaComparisonStatus, string>> = {
  too_few_to_compare: "too few to compare",
  inconclusive: "inconclusive",
  difference_found: "difference found in this sample",
};

export const arenaTaskSummarySchema = z.strictObject({
  id: z.string().regex(ARENA_ID_RE),
  title: z.string().min(1),
  tier: z.enum(["S", "M"]),
  kind: z.literal("bulk-implementation"),
  time_limit_seconds: z.number().int().min(30).max(7200),
  version: z.string().regex(ARENA_SHA256_RE),
});
export type ArenaTaskSummaryDto = z.infer<typeof arenaTaskSummarySchema>;

export const arenaTasksResponseSchema = z.strictObject({
  tasks: z.array(arenaTaskSummarySchema),
});
export type ArenaTasksResponse = z.infer<typeof arenaTasksResponseSchema>;

export const arenaRecipeSkillFileSchema = z.strictObject({
  path: z.string().min(1),
  content: z.string(),
});

export const arenaRecipeHelperAgentSchema = z.strictObject({
  name: z.string().min(1),
  role: z.string().optional(),
  tool: z.string().optional(),
  model: z.string().refine(isSafeModelName),
  effort: chatEffortSchema.nullable().optional(),
  provider_account: z.string().optional(),
  prompt: z.string().optional(),
});

export const arenaRecipeSchema = z.strictObject({
  schema_version: z.literal(1),
  id: z.string().regex(ARENA_ID_RE),
  version: z.number().int().min(1),
  created_at: z.string().min(1),
  content_hash: z.string().regex(ARENA_SHA256_RE),
  name: z.string().min(1),
  description: z.string().optional(),
  tool: z.string().min(1),
  model: z.string().min(1),
  effort: chatEffortSchema.nullable().optional(),
  provider_account: z.string().min(1),
  prompt: z.string().optional(),
  skill_files: z.array(arenaRecipeSkillFileSchema),
  helper_agents: z.array(arenaRecipeHelperAgentSchema),
});
export type ArenaRecipeDto = z.infer<typeof arenaRecipeSchema>;

export const arenaRecipesResponseSchema = z.strictObject({
  recipes: z.array(arenaRecipeSchema),
});
export type ArenaRecipesResponse = z.infer<typeof arenaRecipesResponseSchema>;

export const arenaRecipeDetailResponseSchema = z.strictObject({
  recipe: arenaRecipeSchema,
  versions: z.array(arenaRecipeSchema),
});
export type ArenaRecipeDetailResponse = z.infer<typeof arenaRecipeDetailResponseSchema>;

export const arenaRecipeMutationResponseSchema = z.strictObject({
  recipe: arenaRecipeSchema,
});
export type ArenaRecipeMutationResponse = z.infer<typeof arenaRecipeMutationResponseSchema>;

export const arenaSetupRefSchema = z.strictObject({
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1).optional(),
});
export type ArenaSetupRef = z.infer<typeof arenaSetupRefSchema>;

export const arenaEstimateRequestSchema = z.strictObject({
  task_id: z.string().regex(ARENA_ID_RE),
  setups: z.array(arenaSetupRefSchema).min(2).max(ARENA_MAX_SETUPS_PER_MATCH),
  repeats: z.number().int().min(1).max(ARENA_MAX_REPEATS).default(ARENA_DEFAULT_REPEATS),
});
export type ArenaEstimateRequest = z.infer<typeof arenaEstimateRequestSchema>;

export const arenaSetupEstimateSchema = z.strictObject({
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1),
  recipe_name: z.string().min(1),
  provider_account: z.string().min(1),
  provider_accounts: z.array(z.string().min(1)).min(1),
  sample_count: z.number().int().nonnegative(),
  status: z.enum(["known", "unknown"]),
  tokens_per_run: z.number().nonnegative().nullable(),
  cost_usd_per_run: z.number().nonnegative().nullable(),
  duration_ms_per_run: z.number().nonnegative().nullable(),
  estimated_tokens: z.number().nonnegative().nullable(),
  estimated_cost_usd: z.number().nonnegative().nullable(),
  estimated_duration_ms: z.number().nonnegative().nullable(),
  unavailable_reason: z.string().nullable(),
});
export type ArenaSetupEstimateDto = z.infer<typeof arenaSetupEstimateSchema>;

export const arenaEstimateResponseSchema = z.strictObject({
  task_id: z.string().regex(ARENA_ID_RE),
  task_version: z.string().regex(ARENA_SHA256_RE),
  repeats: z.number().int().min(1).max(ARENA_MAX_REPEATS),
  total_runs: z.number().int().min(2),
  estimate_hash: z.string().regex(ARENA_SHA256_RE),
  status: z.enum(["known", "unknown"]),
  setups: z.array(arenaSetupEstimateSchema).min(2),
  total_tokens: z.number().nonnegative().nullable(),
  total_cost_usd: z.number().nonnegative().nullable(),
});
export type ArenaEstimateResponse = z.infer<typeof arenaEstimateResponseSchema>;

export const arenaCreateMatchRequestSchema = z.strictObject({
  task_id: z.string().regex(ARENA_ID_RE),
  setups: z.array(arenaSetupRefSchema).min(2).max(ARENA_MAX_SETUPS_PER_MATCH),
  repeats: z.number().int().min(1).max(ARENA_MAX_REPEATS).default(ARENA_DEFAULT_REPEATS),
  estimate_hash: z.string().regex(ARENA_SHA256_RE),
});
export type ArenaCreateMatchRequest = z.infer<typeof arenaCreateMatchRequestSchema>;

const count = z.number().int().nonnegative();

export const arenaRunUsageSchema = z.strictObject({
  usage_events: count,
  total_tokens: count.nullable(),
  input_tokens: count,
  cache_read_tokens: count,
  cache_write_5m_tokens: count,
  cache_write_1h_tokens: count,
  output_tokens: count,
  reasoning_tokens: count,
  web_search_requests: count,
  cost_usd: z.number().nonnegative().nullable(),
  unpriced_events: count,
});
export type ArenaRunUsageDto = z.infer<typeof arenaRunUsageSchema>;

export const arenaLimitDeltaSchema = z.strictObject({
  before_percent: z.number().min(0).max(105).nullable(),
  after_percent: z.number().min(0).max(105).nullable(),
  delta_percent: z.number().min(0).max(105).nullable(),
  blank_reason: z.enum(ARENA_LIMIT_BLANK_REASONS).nullable(),
});
export type ArenaLimitDeltaDto = z.infer<typeof arenaLimitDeltaSchema>;

export const arenaRunSchema = z.strictObject({
  id: z.string().min(1),
  match_id: z.string().regex(ARENA_MATCH_ID_RE),
  task_id: z.string().regex(ARENA_ID_RE),
  task_version: z.string().regex(ARENA_SHA256_RE),
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1),
  provider_account: z.string().min(1),
  provider_accounts: z.array(z.string().min(1)).min(1),
  repeat_number: z.number().int().min(1),
  schedule_order: count,
  status: z.enum(ARENA_RUN_STATUSES),
  failure: z.string().nullable(),
  session_id: z.string().min(1),
  check_passed: z.boolean().nullable(),
  check_exit_code: z.number().int().nullable(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  duration_ms: count.nullable(),
  questions: count,
  stops: count,
  usage: arenaRunUsageSchema,
  limit_5h: arenaLimitDeltaSchema,
  limit_7d: arenaLimitDeltaSchema,
});
export type ArenaRunDto = z.infer<typeof arenaRunSchema>;

export const arenaMatchContenderSummarySchema = z.strictObject({
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1),
  passed_runs: count,
  counted_runs: count,
  failed_runs: count,
});
export type ArenaMatchContenderSummaryDto = z.infer<typeof arenaMatchContenderSummarySchema>;

export const arenaMatchSummarySchema = z.strictObject({
  id: z.string().regex(ARENA_MATCH_ID_RE),
  task_id: z.string().regex(ARENA_ID_RE),
  task_version: z.string().regex(ARENA_SHA256_RE),
  repeats: z.number().int().min(1),
  status: z.enum(ARENA_MATCH_STATUSES),
  estimate_hash: z.string().regex(ARENA_SHA256_RE),
  created_at: z.string().min(1),
  started_at: z.string().min(1),
  ended_at: z.string().nullable(),
  total_runs: count,
  completed_runs: count,
  running_runs: count,
  queued_runs: count,
  cancelled_runs: count,
  interrupted_runs: count,
  contenders: z.array(arenaMatchContenderSummarySchema).optional(),
});
export type ArenaMatchSummaryDto = z.infer<typeof arenaMatchSummarySchema>;

export const arenaMatchDetailSchema = z.strictObject({
  ...arenaMatchSummarySchema.shape,
  runs: z.array(arenaRunSchema),
});
export type ArenaMatchDetailDto = z.infer<typeof arenaMatchDetailSchema>;

/** A confirmed match that starts when quota is left over. */
export const arenaWaitingMatchSchema = z.strictObject({
  id: z.string().regex(ARENA_MATCH_ID_RE),
  task_id: z.string().regex(ARENA_ID_RE),
  setup_count: z.number().int().min(2),
  repeats: z.number().int().min(1),
  created_at: z.string().min(1),
  /** What stood in the way when Holt last looked; null when nothing did or it has not looked. */
  reason: z
    .enum(["no_reading", "no_room", "no_estimate", "too_big", "too_long", "changed"])
    .nullable(),
});
export type ArenaWaitingMatchDto = z.infer<typeof arenaWaitingMatchSchema>;

export const arenaMatchesResponseSchema = z.strictObject({
  matches: z.array(arenaMatchSummarySchema),
  waiting: z.array(arenaWaitingMatchSchema).optional(),
  /** Whether the owner lets Holt use quota that is left over. */
  leftover: z.boolean().optional(),
});
export type ArenaMatchesResponse = z.infer<typeof arenaMatchesResponseSchema>;

export const arenaMatchResponseSchema = z.strictObject({
  match: arenaMatchDetailSchema,
});
export type ArenaMatchResponse = z.infer<typeof arenaMatchResponseSchema>;

export const arenaIntervalSchema = z.strictObject({
  lower: z.number(),
  upper: z.number(),
});
export type ArenaIntervalDto = z.infer<typeof arenaIntervalSchema>;

export const arenaPassRateSchema = z.strictObject({
  n: count,
  passed: count,
  rate: z.number().min(0).max(1).nullable(),
  interval: arenaIntervalSchema.nullable(),
});
export type ArenaPassRateDto = z.infer<typeof arenaPassRateSchema>;

export const arenaMetricSummarySchema = z.strictObject({
  n: count,
  mean: z.number().nullable(),
  median: z.number().nullable(),
  iqr: arenaIntervalSchema.nullable(),
  unknown_count: count,
});
export type ArenaMetricSummaryDto = z.infer<typeof arenaMetricSummarySchema>;

export const arenaLimitMetricSummarySchema = z.strictObject({
  n: count,
  mean: z.number().nullable(),
  median: z.number().nullable(),
  iqr: arenaIntervalSchema.nullable(),
  blank_count: count,
  blank_reasons: z.record(z.string(), count),
});
export type ArenaLimitMetricSummaryDto = z.infer<typeof arenaLimitMetricSummarySchema>;

export const arenaExcludedCountsSchema = z.strictObject({
  interrupted: count,
  cancelled: count,
  in_progress: count,
});
export type ArenaExcludedCountsDto = z.infer<typeof arenaExcludedCountsSchema>;

export const arenaSetupKeySchema = z.strictObject({
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1),
});
export type ArenaSetupKeyDto = z.infer<typeof arenaSetupKeySchema>;

export const arenaSetupResultSchema = z.strictObject({
  recipe_id: z.string().regex(ARENA_ID_RE),
  recipe_version: z.number().int().min(1),
  recipe_name: z.string().min(1),
  provider_account: z.string().min(1),
  runs: count,
  excluded: arenaExcludedCountsSchema,
  pass_rate: arenaPassRateSchema,
  tokens: arenaMetricSummarySchema,
  cost_usd: arenaMetricSummarySchema,
  limit_5h_percent: arenaLimitMetricSummarySchema,
  limit_7d_percent: arenaLimitMetricSummarySchema,
  duration_ms: arenaMetricSummarySchema,
  questions: arenaMetricSummarySchema,
  stops: arenaMetricSummarySchema,
});
export type ArenaSetupResultDto = z.infer<typeof arenaSetupResultSchema>;

export const arenaComparisonMetricNameSchema = z.enum([
  "pass_rate",
  "tokens",
  "cost_usd",
  "limit_5h_percent",
  "limit_7d_percent",
  "duration_ms",
  "questions",
  "stops",
]);
export type ArenaComparisonMetricName = z.infer<typeof arenaComparisonMetricNameSchema>;

export const arenaMetricComparisonSchema = z.strictObject({
  metric: arenaComparisonMetricNameSchema,
  left_n: count,
  right_n: count,
  status: z.enum(ARENA_COMPARISON_STATUSES),
  label: z.string().min(1),
  interval: arenaIntervalSchema.nullable(),
  better_setup: arenaSetupKeySchema.nullable(),
});
export type ArenaMetricComparisonDto = z.infer<typeof arenaMetricComparisonSchema>;

export const arenaPairComparisonSchema = z.strictObject({
  left: arenaSetupKeySchema,
  right: arenaSetupKeySchema,
  min_runs: count,
  status: z.enum(ARENA_COMPARISON_STATUSES),
  label: z.string().min(1),
  metrics: z.array(arenaMetricComparisonSchema),
});
export type ArenaPairComparisonDto = z.infer<typeof arenaPairComparisonSchema>;

export const arenaTaskVersionResultsSchema = z.strictObject({
  task_id: z.string().regex(ARENA_ID_RE),
  task_version: z.string().regex(ARENA_SHA256_RE),
  task_title: z.string().nullable(),
  excluded: arenaExcludedCountsSchema,
  setups: z.array(arenaSetupResultSchema),
  comparisons: z.array(arenaPairComparisonSchema),
});
export type ArenaTaskVersionResultsDto = z.infer<typeof arenaTaskVersionResultsSchema>;

export const arenaResultsResponseSchema = z.strictObject({
  min_comparison_samples: count,
  min_difference_samples: count,
  groups: z.array(arenaTaskVersionResultsSchema),
});
export type ArenaResultsResponse = z.infer<typeof arenaResultsResponseSchema>;
