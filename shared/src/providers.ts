/**
 * Whether each chat provider's CLI is ready on the box. A status is a state and a
 * sentence about it: never a token, an email address, an account name or CLI output.
 */
import { z } from "zod";

export const PROVIDER_READINESS_STATES = [
  "ready",
  "signed_out",
  "sign_in_expired",
  "not_installed",
  "unsupported_account",
  "unknown",
] as const;

export const providerReadinessStateSchema = z.enum(PROVIDER_READINESS_STATES);
export type ProviderReadinessState = z.infer<typeof providerReadinessStateSchema>;

export const providerKindSchema = z.enum(["claude", "codex", "gemini"]);
export type ProviderKind = z.infer<typeof providerKindSchema>;

export const providerStatusSchema = z.object({
  provider: z.string(),
  kind: providerKindSchema.optional(),
  label: z.string(),
  state: providerReadinessStateSchema,
  detail: z.string().max(300).optional(),
  /** What the owner runs as the agent user to sign in. */
  sign_in_command: z.string().max(100).optional(),
  checked_at: z.iso.datetime(),
  models_count: z.number().int().nonnegative(),
});
export type ProviderStatusDto = z.infer<typeof providerStatusSchema>;

export const providersStatusResponseSchema = z.object({
  providers: z.array(providerStatusSchema),
});
export type ProvidersStatusResponseDto = z.infer<typeof providersStatusResponseSchema>;

export const providerCheckResultSchema = z.object({
  provider: z.string(),
  ok: z.boolean(),
  state: providerReadinessStateSchema,
  detail: z.string().max(300),
  duration_ms: z.number().int().nonnegative(),
  models_count: z.number().int().nonnegative().optional(),
});
export type ProviderCheckResultDto = z.infer<typeof providerCheckResultSchema>;
