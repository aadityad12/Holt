import { z } from "zod";

/** Usage import from other devices (#36): the limits of POST /api/usage/ingest. */
export const USAGE_PUSH_RULES = {
  maxRecords: 500,
  maxLimits: 100,
  maxBodyBytes: 256 * 1024,
  maxRequestsPerHour: 60,
  /** A device that has not pushed for this long is shown as stale. */
  staleAfterMs: 24 * 60 * 60 * 1000,
} as const;

const count = z.number().int().nonnegative();

export const usageIngestResponseSchema = z.object({
  inserted: count,
  updated: count,
  duplicate: count,
  rejected: count,
});

export type UsageIngestResponse = z.infer<typeof usageIngestResponseSchema>;

export const usageDeviceSchema = z.object({
  label: z.string(),
  /** A live `usage:push` session holds this label. */
  paired: z.boolean(),
  /** The owner revoked its session, so no more pushes are expected. */
  revoked: z.boolean(),
  last_seen_at: z.string().nullable(),
  first_push_at: z.string().nullable(),
  last_push_at: z.string().nullable(),
  pushes: count,
  received: count,
  inserted: count,
  updated: count,
  duplicate: count,
  rejected: count,
  /** Usage rows stored with this label as their source. */
  rows: count,
  /** Never pushed, or not within USAGE_PUSH_RULES.staleAfterMs. */
  stale: z.boolean(),
});

export type UsageDevice = z.infer<typeof usageDeviceSchema>;

export const usageDevicesResponseSchema = z.object({
  stale_after_hours: z.number().positive(),
  devices: z.array(usageDeviceSchema),
});

export type UsageDevicesResponse = z.infer<typeof usageDevicesResponseSchema>;
