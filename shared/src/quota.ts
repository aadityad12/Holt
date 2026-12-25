/** Which subscription the jobs of the apps use (docs/operations.md, "Saving quota"). */
import { z } from "zod";
import { LIMIT_RULES } from "./limits.js";

/** The apps that start jobs in bulk or by themselves, on a provider that may change. */
export const QUOTA_APPS = ["applier", "inbox"] as const;
export type QuotaApp = (typeof QUOTA_APPS)[number];
export const QUOTA_REASONS = [
  // It starts here:
  "under",
  "leftover",
  "no_reading",
  "all_over",
  // It waits:
  "no_room",
  "no_estimate",
  "too_big",
  "too_long",
] as const;
export type QuotaReason = (typeof QUOTA_REASONS)[number];

const providerName = z.string().min(1).max(64);

export const quotaSettingsSchema = z.strictObject({
  /** A subscription with a window at or above this is passed over. */
  threshold_percent: z.number().int().min(LIMIT_RULES.minThreshold).max(LIMIT_RULES.maxThreshold),
  /** Whether quota that is about to reset may be used up. */
  leftover: z.boolean(),
  /** How long before its reset the quota of a window counts as left over. */
  leftover_hours: z.number().int().min(1).max(24),
});
export type QuotaSettings = z.infer<typeof quotaSettingsSchema>;
export const QUOTA_DEFAULTS: QuotaSettings = {
  threshold_percent: LIMIT_RULES.defaultThreshold,
  leftover: false,
  leftover_hours: 2,
};

export const quotaRuleSchema = z.strictObject({
  app: z.enum(QUOTA_APPS),
  /** What a job does when every subscription it may use is over the threshold. */
  when_low: z.enum(["run", "wait"]),
  /** The other providers its jobs may go to, in order. The first is the one the app chose. */
  also: z
    .array(providerName)
    .max(8)
    .refine((names) => new Set(names).size === names.length),
});
export type QuotaRule = z.infer<typeof quotaRuleSchema>;

export const quotaDecisionSchema = z.object({
  at: z.iso.datetime(),
  app: z.enum([...QUOTA_APPS, "arena", "chat"]),
  outcome: z.enum(["start", "wait", "go_on"]),
  provider: z.string().nullable(),
  reason: z.enum(QUOTA_REASONS),
  /** The readings it went by, in words. */
  readings: z.string(),
});
export type QuotaDecision = z.infer<typeof quotaDecisionSchema>;

export const quotaResponseSchema = z.object({
  settings: quotaSettingsSchema,
  apps: z.array(
    z.object({
      ...quotaRuleSchema.shape,
      /** The provider the app chose, and the others it can use. */
      first: z.string().nullable(),
      others: z.array(z.string()),
      /** Its jobs that have not started, and where the next is expected to run: null waits. */
      waiting: z.number().int().nonnegative(),
      next: z.string().nullable(),
      /** When jobs that wait for room go on at the latest, in seconds; null when none does. */
      held_until: z.number().int().nullable(),
    }),
  ),
  /** Arena matches that wait for quota that is left over. */
  matches: z.number().int().nonnegative(),
  decisions: z.array(quotaDecisionSchema),
});
export type QuotaResponse = z.infer<typeof quotaResponseSchema>;
