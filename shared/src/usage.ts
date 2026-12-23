import { z } from "zod";

z.config({ jitless: true });

export const USAGE_ESTIMATE_NOTICE =
  "API-equivalent estimate at public per-token prices. Not your bill.";

export const usageTotalsSchema = z.object({
  input_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  cache_write_5m_tokens: z.number().int().nonnegative(),
  cache_write_1h_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  reasoning_tokens: z.number().int().nonnegative(),
  web_search_requests: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  cost_usd: z.number().nonnegative().nullable(),
  known_count: z.number().int().nonnegative(),
  unknown_count: z.number().int().nonnegative(),
});

export type UsageTotalsDto = z.infer<typeof usageTotalsSchema>;

export const usagePriceMetadataSchema = z.object({
  version: z.number().int().positive(),
  hash: z.string(),
  newest_checked: z.string(),
  oldest_checked: z.string().optional(),
  stale: z.boolean(),
});

export type UsagePriceMetadataDto = z.infer<typeof usagePriceMetadataSchema>;

export const usageSkippedSchema = z.object({
  unparsed: z.number().int().nonnegative(),
  unknown_shape: z.number().int().nonnegative(),
});

export type UsageSkippedDto = z.infer<typeof usageSkippedSchema>;

export const usageSessionRowSchema = usageTotalsSchema.extend({
  session_id: z.string().nullable(),
  app: z.string().nullable(),
  key: z.string().nullable(),
  title: z.string().optional(),
  repo: z.string().nullable(),
  source: z.string(),
  provider: z.string(),
  status: z.string().nullable(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
});

export type UsageSessionRowDto = z.infer<typeof usageSessionRowSchema>;

export const usageModelRowSchema = usageTotalsSchema.extend({
  provider: z.string(),
  model: z.string(),
});

export type UsageModelRowDto = z.infer<typeof usageModelRowSchema>;

const usageAppRowSchema = usageTotalsSchema.extend({
  app: z.string().nullable(),
});

export const usageProviderRowSchema = usageTotalsSchema.extend({
  provider: z.string(),
});

export type UsageProviderRowDto = z.infer<typeof usageProviderRowSchema>;

export const usagePeriodRowSchema = usageTotalsSchema.extend({
  period: z.string(),
});

export type UsagePeriodRowDto = z.infer<typeof usagePeriodRowSchema>;

export const usageProjectRowSchema = usageTotalsSchema.extend({
  project: z.string(),
});

export type UsageProjectRowDto = z.infer<typeof usageProjectRowSchema>;

export const usageKeyRowSchema = usageTotalsSchema.extend({
  key: z.string().nullable(),
  label: z.string(),
});

export type UsageKeyRowDto = z.infer<typeof usageKeyRowSchema>;

export const usageResponseSchema = z.object({
  disclaimer: z.string(),
  prices: usagePriceMetadataSchema,
  has_active_sessions: z.boolean(),
  summary: usageTotalsSchema,
  skipped: usageSkippedSchema,
  by_session: z.array(usageSessionRowSchema),
  by_model: z.array(usageModelRowSchema),
  by_provider: z.array(usageProviderRowSchema),
  by_app: z.array(usageAppRowSchema),
  by_day: z.array(usagePeriodRowSchema),
  by_week: z.array(usagePeriodRowSchema),
  by_month: z.array(usagePeriodRowSchema),
  by_project: z.array(usageProjectRowSchema),
  by_key: z.array(usageKeyRowSchema),
});

export type UsageResponse = z.infer<typeof usageResponseSchema>;

export const usageSessionResponseSchema = z.object({
  disclaimer: z.string(),
  prices: usagePriceMetadataSchema,
  session_id: z.string(),
  summary: usageTotalsSchema,
  skipped: usageSkippedSchema,
  by_model: z.array(usageModelRowSchema),
});

export type UsageSessionResponse = z.infer<typeof usageSessionResponseSchema>;

export const usageByKeyResponseSchema = z.object({
  disclaimer: z.string(),
  prices: usagePriceMetadataSchema,
  keys: z.array(usageKeyRowSchema),
});

export type UsageByKeyResponse = z.infer<typeof usageByKeyResponseSchema>;
