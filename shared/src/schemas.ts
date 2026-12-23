import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

export const databaseStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), schema_version: z.number().int().nonnegative() }),
  z.object({ state: z.literal("error") }),
]);

export const credentialProbeSchema = z.object({
  name: z.enum(["github-read", "github-dispatch", "ntfy", "ntfy-publish"]),
  state: z.enum(["pass", "fail", "warn", "skip"]),
  detail: z.string(),
});

export const credentialSummarySchema = z.object({
  state: z.enum(["pass", "fail", "warn", "unchecked"]),
  checked_at: z.string().nullable(),
  detail: z.string(),
  probes: z.array(credentialProbeSchema),
});

export type CredentialProbe = z.infer<typeof credentialProbeSchema>;
export type CredentialSummary = z.infer<typeof credentialSummarySchema>;

export const statusResponseSchema = z.object({
  version: z.string(),
  uptime_seconds: z.number().nonnegative(),
  database: databaseStatusSchema,
  credentials: credentialSummarySchema.optional(),
  /** The optional apps this server runs, such as `applier` once its migration has run. */
  apps: z.array(z.string()).optional(),
  /** Whether the owner shell is enabled on this server. Absent in answers from older servers. */
  owner_shell_enabled: z.boolean().optional(),
  /** Number of unhandled Inbox items, when the Inbox migration has run. */
  inbox_unhandled: z.number().int().nonnegative().optional(),
});

export type StatusResponse = z.infer<typeof statusResponseSchema>;

export const auditResultSchema = z.enum(["ok", "refused", "error"]);

export const auditEntrySchema = z.object({
  id: z.number().int().positive(),
  ts: z.string(),
  actor: z.string(),
  peer: z.string(),
  action: z.string(),
  target: z.string(),
  result: auditResultSchema,
  detail: z.unknown(),
  prev_hash: z.string(),
  hash: z.string(),
});

export type AuditEntryDto = z.infer<typeof auditEntrySchema>;

export const auditResponseSchema = z.object({
  entries: z.array(auditEntrySchema),
  next_before: z.number().int().positive().nullable(),
});

export type AuditResponse = z.infer<typeof auditResponseSchema>;

export const apiErrorSchema = z.object({
  error: z.string(),
});

export type ApiErrorBody = z.infer<typeof apiErrorSchema>;
