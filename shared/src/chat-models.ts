import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/** The longest message a viewer may send, in UTF-8 bytes. */
export const CHAT_MAX_USER_MESSAGE_BYTES = 16 * 1024;

/** Allowed effort levels across chat providers. */
export const CHAT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const chatEffortSchema = z.enum(CHAT_EFFORTS);
export type ChatEffort = z.infer<typeof chatEffortSchema>;

/**
 * Tight model name pattern: starts with a letter or digit (never a dash, so it
 * cannot read as a flag), no whitespace or shell characters. The one suffix
 * allowed is Claude Code's `[1m]`, which names a long-context variant.
 * agent-runner/runner.mjs holds the same pattern.
 */
export const CHAT_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?$/;

export const CHAT_PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function isSafeModelName(value: unknown): value is string {
  return typeof value === "string" && CHAT_MODEL_RE.test(value);
}

export function isChatEffort(value: unknown): value is ChatEffort {
  return typeof value === "string" && (CHAT_EFFORTS as readonly string[]).includes(value);
}

/** One selectable model offered by a chat provider. */
export const chatModelOptionSchema = z.object({
  id: z.string().refine(isSafeModelName, { error: "must be a safe model name" }),
  display_name: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
  resolved_model: z.string().max(160).optional(),
  overflow: z.boolean().optional(),
  supported_efforts: z.array(chatEffortSchema),
});
export type ChatModelOption = z.infer<typeof chatModelOptionSchema>;

/** Models grouped by a single chat-capable provider. */
export const chatProviderModelsSchema = z.object({
  provider: z.string().refine((v) => CHAT_PROVIDER_NAME_RE.test(v)),
  /** Underlying CLI driver kind, useful when `provider` is a custom account name. */
  kind: z.enum(["claude", "codex", "gemini"]).optional(),
  label: z.string().min(1).max(80),
  models: z.array(chatModelOptionSchema),
  default_model: z.string().refine(isSafeModelName),
  default_effort: chatEffortSchema.nullable(),
  source: z.enum(["cli", "config", "default"]),
  /** Why the chat this list is for cannot use the provider. */
  unavailable: z.string().max(300).optional(),
});
export type ChatProviderModelsDto = z.infer<typeof chatProviderModelsSchema>;

/** Provider-neutral model and effort choice. */
export const chatModelChoiceSchema = z.strictObject({
  provider: z.string().refine((v) => CHAT_PROVIDER_NAME_RE.test(v), {
    error: "must be a provider name",
  }),
  model: z.string().refine(isSafeModelName, { error: "must be a safe model name" }),
  effort: chatEffortSchema.nullable().optional(),
});
export type ChatModelChoice = z.infer<typeof chatModelChoiceSchema>;

/** Active and queued model choices plus the catalog of chat-capable providers. */
export const chatModelStateSchema = z.object({
  active: chatModelChoiceSchema,
  pending: chatModelChoiceSchema.nullable().optional(),
  providers: z.array(chatProviderModelsSchema),
});
export type ChatModelState = z.infer<typeof chatModelStateSchema>;

/** `GET /api/chat/models`. */
export const chatModelsResponseSchema = z.object({
  providers: z.array(chatProviderModelsSchema),
  last_choice: chatModelChoiceSchema.nullable(),
});
export type ChatModelsResponse = z.infer<typeof chatModelsResponseSchema>;
