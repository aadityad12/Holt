import { z } from "zod";

export const LIMIT_PROVIDERS = ["codex", "claude", "gemini"] as const;
export const LIMIT_WINDOWS = ["5h", "7d"] as const;
export const LIMIT_WINDOW_MINUTES = { "5h": 300, "7d": 10_080 } as const;
export const LIMIT_PROVIDER_NAMES = {
  codex: "Codex",
  claude: "Claude Code",
  gemini: "Gemini",
} as const;
export const LIMIT_WINDOW_NAMES = { "5h": "5-hour", "7d": "weekly" } as const;
export const LIMIT_RULES = {
  // Reported resets jitter and drift by seconds. A different window always resets at least
  // 5 hours (or 7 days) after the previous one, so 15 minutes can't merge two real windows.
  resetToleranceSeconds: 15 * 60,
  snapshotIntervalMs: 10 * 60_000,
  maxUsageGapMs: 10 * 60_000,
  minFinalPercent: 10,
  observedPercentCap: 105,
  alertFreshForMs: 30 * 60_000,
  defaultThreshold: 80,
  minThreshold: 1,
  maxThreshold: 99,
  minEstimateWindows: 3,
  estimateHistoryDays: 90,
  mediumWindows: 4,
  mediumSpread: 0.5,
  highWindows: 8,
  highSpread: 0.25,
  modelShare: 0.8,
} as const;

const provider = z.enum(LIMIT_PROVIDERS);
const window = z.enum(LIMIT_WINDOWS);
const identity = z.object({ provider, window });
const number = z.number().nonnegative();
const timestamp = number.int().max(253_402_300_799_999);
const resetTime = number.int().max(253_402_300_799);
const percent = number.max(LIMIT_RULES.observedPercentCap);
const threshold = number.int().min(LIMIT_RULES.minThreshold).max(LIMIT_RULES.maxThreshold);
const date = z.iso.date();

export type LimitProvider = z.infer<typeof provider>;
export type LimitWindow = z.infer<typeof window>;

export const manualLimitRequestSchema = z.strictObject({
  ...identity.shape,
  used_percent: number.max(100),
  observed_at: timestamp.optional(),
  resets_at: resetTime.optional(),
});

export const limitPlanRequestSchema = z.strictObject({
  provider,
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 .+()_-]{0,39}$/),
  price_usd: number.max(100_000),
  effective_date: date,
});

export const limitAlertRequestSchema = z
  .strictObject({ ...identity.shape, threshold, second_threshold: threshold.nullable() })
  .refine((value) => value.second_threshold === null || value.second_threshold > value.threshold);

/** When work nobody watches pauses, or is told of (docs/operations.md, "Unattended work"). */
export const unattendedSettingsSchema = z.strictObject({
  /** Less than this left in a window of its subscription pauses the work. */
  reserve_percent: number.int().max(90),
  /** After this long unwatched the owner is told, or the work pauses when no quota is known. */
  alert_hours: number.int().min(1).max(24),
});
export type UnattendedSettings = z.infer<typeof unattendedSettingsSchema>;
export const UNATTENDED_DEFAULTS: UnattendedSettings = { reserve_percent: 25, alert_hours: 2 };

const reading = z.object({
  observed_at: timestamp,
  used_percent: percent,
  source: z.string(),
});

const usage = z.object({
  tokens: number,
  cache_read_tokens: number,
  cost_usd: number.nullable(),
  unpriced: number.int(),
});

const statisticalRange = z.object({
  median: number,
  q1: number,
  q3: number,
  spread: number.nullable(),
  samples: number.int(),
});

const estimate = z.object({
  windows: z.array(z.object({ resets_at: resetTime, ...reading.shape, priced: z.boolean() })),
  tokens: statisticalRange.nullable(),
  dollars: statisticalRange.nullable(),
  better_proxy: z.enum(["tokens", "dollars"]).nullable(),
  confidence: z.enum(["high", "medium", "low"]),
});

const dominantModel = z.object({
  model: z.string(),
  windows: number.int(),
  tokens: number.nullable(),
  cost_usd: number.nullable(),
});

const limitWindowView = z.object({
  ...identity.shape,
  start: timestamp,
  end: timestamp,
  latest: reading.nullable(),
  last_reset_at: resetTime.nullable(),
  reset_inferred: z.boolean(),
  readings: z.array(reading),
  cumulative_usage: z.array(z.object({ ts: timestamp, ...usage.shape })),
  usage,
  runway_at: timestamp.nullable(),
  estimate,
  models: z.array(dominantModel),
});

const monthlyValue = z.object({
  cost_usd: number.nullable(),
  unpriced: number.int(),
  projected_usd: number.nullable(),
  plan_usd: number.nullable(),
  ratio: number.nullable(),
  projected_ratio: number.nullable(),
});

export const limitsResponseSchema = z.object({
  windows: z.array(limitWindowView),
  // Devices that push usage (#36). A device that pushed recently removes the "mini PC only" notice.
  devices: z
    .array(
      z.object({ label: z.string(), last_push_at: z.string().nullable(), recent: z.boolean() }),
    )
    .optional(),
  settings: z.array(limitAlertRequestSchema),
  /** Absent in an answer of an older server. */
  unattended: unattendedSettingsSchema.optional(),
  monthly: z.object({
    month: z.string(),
    projection_deferred: z.boolean(),
    providers: z.array(
      z.object({ provider, plan: limitPlanRequestSchema.nullable(), ...monthlyValue.shape }),
    ),
    total: monthlyValue,
  }),
});

export const limitMutationResponseSchema = z.object({ saved: z.boolean() });

export type ManualLimitRequest = z.infer<typeof manualLimitRequestSchema>;
export type LimitPlanRequest = z.infer<typeof limitPlanRequestSchema>;
export type LimitAlertRequest = z.infer<typeof limitAlertRequestSchema>;
export type LimitWindowView = z.infer<typeof limitWindowView>;
export type LimitReading = z.infer<typeof reading>;
export type LimitUsage = z.infer<typeof usage>;
export type LimitEstimate = z.infer<typeof estimate>;
export type LimitModel = z.infer<typeof dominantModel>;
export type LimitMonthlyValue = z.infer<typeof monthlyValue>;
export type LimitsResponse = z.infer<typeof limitsResponseSchema>;
