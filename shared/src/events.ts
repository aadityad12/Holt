import { z } from "zod";
import { approvalSchema } from "./approvals.js";
import { chatPermissionStateSchema } from "./permissions.js";
import {
  CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE,
  chatAttachmentSchema,
  isAttachmentId,
} from "./attachments.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/**
 * The chat's event model and its WebSocket protocol (`GET /ws/chat/:sessionId`).
 *
 * Nothing here knows what the chat is about: a coding session of an app and a
 * general-purpose chat share these events, the same store and the same view.
 * The runner (agent-runner/runner.mjs) turns what the agent CLI prints into
 * `ChatEvent`s, one JSON line each, and the server stores and broadcasts them.
 */

/** A tool's input is kept to this many UTF-8 bytes (2 KiB). */
export const CHAT_INPUT_SUMMARY_MAX_BYTES = 2048;
/** A tool's output is kept to this many UTF-8 bytes (4 KiB). */
export const CHAT_OUTPUT_SUMMARY_MAX_BYTES = 4096;
/** Text of a message, a thinking summary or a diff is kept to this many bytes (64 KiB). */
export const CHAT_TEXT_MAX_BYTES = 64 * 1024;
/** A diff is kept to this many UTF-8 bytes (16 KiB). */
export const CHAT_DIFF_MAX_BYTES = 16 * 1024;
/** Events kept per session; the oldest are deleted as new ones arrive. */
export const CHAT_MAX_STORED_EVENTS = 5000;
/** The longest message a viewer may send, in UTF-8 bytes. */
export const CHAT_MAX_USER_MESSAGE_BYTES = 16 * 1024;
/** The largest frame the server accepts from a viewer, in bytes. */
export const CHAT_MAX_FRAME_BYTES = 32 * 1024;
/** Messages that may wait while the agent works on a turn. */
export const CHAT_MAX_QUEUED_MESSAGES = 10;

/** What a viewer reads as the state of the chat. */
export const CHAT_STATES = ["starting", "idle", "working", "waiting", "ended", "error"] as const;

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

const CHAT_PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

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

export const chatEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("user_message"),
    text: z.string(),
    attachments: z
      .array(chatAttachmentSchema)
      .max(CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE)
      .optional(),
  }),
  z.strictObject({
    type: z.literal("assistant_text"),
    text: z.string(),
    model: z.string().max(160).optional(),
    provider: z.string().max(40).optional(),
    effort: chatEffortSchema.optional(),
  }),
  z.strictObject({ type: z.literal("assistant_thinking_summary"), summary: z.string() }),
  z.strictObject({
    type: z.literal("tool_use"),
    id: z.string().max(200),
    name: z.string().max(200),
    input_summary: z.string(),
    /** A unified diff, when the tool is an edit that carries one. */
    diff: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal("tool_result"),
    id: z.string().max(200),
    ok: z.boolean(),
    output_summary: z.string(),
  }),
  /**
   * Asked of the owner. The runner's `id` is the one `permission_response` answers;
   * Holt adds `approval_id` (its own record of the request) before it stores the event.
   * `command`, `file_path` and `diff` show the request the way the owner decides on it.
   */
  z.strictObject({
    type: z.literal("permission_request"),
    id: z.string().max(200),
    tool: z.string().max(200),
    input_summary: z.string(),
    command: z.string().optional(),
    file_path: z.string().optional(),
    diff: z.string().optional(),
    /** The chat is at Can edit and Full access would run this without asking. */
    full_runs: z.boolean().optional(),
    approval_id: z.string().max(200).optional(),
  }),
  z.strictObject({ type: z.literal("status"), state: z.string().max(40) }),
  z.strictObject({
    type: z.literal("result"),
    cost: z.number().nonnegative().optional(),
    /** How long the turn took, in milliseconds. */
    duration: z.number().nonnegative(),
    turns: z.number().int().nonnegative(),
    model: z.string().max(160).optional(),
    provider: z.string().max(40).optional(),
    effort: chatEffortSchema.optional(),
  }),
  z.strictObject({ type: z.literal("error"), message: z.string() }),
  /** Short status line recorded by Holt, such as when a session begins on a target. */
  z.strictObject({
    type: z.literal("note"),
    text: z.string(),
    /** The chat the note is about: a helper that was started, or the other end of `message`. */
    session_id: z.string().max(40).optional(),
    /** How that helper ended. Without it the note says that it was started. */
    outcome: z.enum(["done", "failed", "stopped"]).optional(),
    /** `text` was written by the agent of one chat to that of another, whose title this is. */
    message: z.strictObject({ direction: z.enum(["in", "out"]), title: z.string() }).optional(),
    /**
     * What Holt put before a message of the owner's for the agent. Nobody in the chat said it: it
     * is there for the owner to read, and no handoff or other chat is given it.
     */
    given: z
      .strictObject({
        /** Exactly as it was sent. */
        text: z.string(),
        provider: z.string().max(40),
        /** Which state of the owner's notes its conversation holds since: a hash, "" for none. */
        notes: z.string().max(64),
        /** Messages and steps of the chat that did not fit in it. */
        left_out: z.number().int().nonnegative(),
      })
      .optional(),
  }),
]);
export type ChatEvent = z.infer<typeof chatEventSchema>;

/**
 * The agent withdrew a request for permission (it was cancelled, or its turn ended). Not a
 * chat event: Holt closes the request and neither stores nor shows this line.
 */
export const permissionCancelledSchema = z.strictObject({
  type: z.literal("permission_cancelled"),
  id: z.string().max(200),
});
export type PermissionCancelled = z.infer<typeof permissionCancelledSchema>;
export type ChatEventType = ChatEvent["type"];

export const CHAT_EVENT_TYPES: readonly ChatEventType[] = [
  "user_message",
  "assistant_text",
  "assistant_thinking_summary",
  "tool_use",
  "tool_result",
  "permission_request",
  "status",
  "result",
  "error",
  "note",
];

/** One stored event: `seq` counts from 1 within a session and never repeats. */
export const storedChatEventSchema = z
  .strictObject({
    session_id: z.string(),
    seq: z.number().int().positive(),
    ts: z.string(),
    type: z.enum(CHAT_EVENT_TYPES as [ChatEventType, ...ChatEventType[]]),
    event: chatEventSchema,
  })
  .refine((stored) => stored.type === stored.event.type, { error: "type must match event.type" });
export type StoredChatEvent = z.infer<typeof storedChatEventSchema>;

/** Messages the server sends as text frames. */
export const chatServerMessageSchema = z.discriminatedUnion("type", [
  /** The first frame: the newest stored events that fit, in `seq` order, then the live state. */
  z.strictObject({
    type: z.literal("replay"),
    session_id: z.string(),
    events: z.array(storedChatEventSchema),
    /** True when older stored events were left out to keep the frame small. */
    truncated: z.boolean().optional(),
    status: z.string(),
    queued_count: z.number().int().nonnegative(),
    queued_messages: z.array(z.string().max(160)).max(50).optional(),
    /** The requests of the session and where each stands, so a card never shows a stale button. */
    approvals: z.array(approvalSchema).optional(),
    /** Live partial assistant output in progress, never stored in history. */
    streaming: z
      .strictObject({
        text: z.string(),
        model: z.string().max(160).optional(),
      })
      .optional(),
    /** Active/pending model choice and available chat providers. */
    model_state: chatModelStateSchema.optional(),
    permission: chatPermissionStateSchema.optional(),
  }),
  z.strictObject({ type: z.literal("event"), event: storedChatEventSchema }),
  /** Ephemeral partial assistant text as it arrives; never stored. */
  z.strictObject({
    type: z.literal("stream"),
    text: z.string(),
    model: z.string().max(160).optional(),
  }),
  /** Incremental suffix appended to the current partial assistant text; never stored. */
  z.strictObject({
    type: z.literal("stream_delta"),
    delta: z.string(),
    model: z.string().max(160).optional(),
  }),
  /** Updated model/effort selection or refreshed provider model list. */
  z.strictObject({
    type: z.literal("model_state"),
    active: chatModelChoiceSchema,
    pending: chatModelChoiceSchema.nullable().optional(),
    providers: z.array(chatProviderModelsSchema),
  }),
  /** The owner changed the permission level, or a change that waited is in force. */
  z.strictObject({ type: z.literal("permission"), state: chatPermissionStateSchema }),
  /** A request was made, answered or expired. */
  z.strictObject({ type: z.literal("approval"), approval: approvalSchema }),
  z.strictObject({
    type: z.literal("status"),
    state: z.string(),
    queued_count: z.number().int().nonnegative(),
    queued_messages: z.array(z.string().max(160)).max(50).optional(),
  }),
  z.strictObject({ type: z.literal("error"), reason: z.string().max(100) }),
]);
export type ChatServerMessage = z.infer<typeof chatServerMessageSchema>;

/** Messages a viewer sends as text frames. */
export const chatClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("user_message"), text: z.string().min(1) }),
  z.strictObject({ type: z.literal("cancel") }),
  z.strictObject({ type: z.literal("clear_queue") }),
  z.strictObject({
    type: z.literal("set_model"),
    provider: z.string().refine((v) => CHAT_PROVIDER_NAME_RE.test(v)),
    model: z.string().refine(isSafeModelName),
    effort: chatEffortSchema.nullable().optional(),
  }),
]);
export type ChatClientMessage = z.infer<typeof chatClientMessageSchema>;

/** `POST /api/sessions/:id/messages`. */
export const sendChatMessageRequestSchema = z
  .strictObject({
    text: z.string().max(CHAT_MAX_USER_MESSAGE_BYTES),
    attachment_ids: z
      .array(z.string().refine(isAttachmentId, { error: "must be a valid attachment id" }))
      .max(CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE),
  })
  .refine((data) => new Set(data.attachment_ids).size === data.attachment_ids.length, {
    error: "duplicate attachment id",
  })
  .refine((data) => data.text.trim() !== "" || data.attachment_ids.length > 0, {
    error: "message text or at least one attachment is required",
  });
export type SendChatMessageRequest = z.infer<typeof sendChatMessageRequestSchema>;

/** The path of a chat session's socket. */
export function chatPath(sessionId: string): string {
  return `/ws/chat/${encodeURIComponent(sessionId)}`;
}

/** Cuts `text` to at most `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; bytes: number } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) {
    return { text, truncated: false, bytes: bytes.length };
  }
  let end = maxBytes;
  // A continuation byte is 10xxxxxx: back up to the start of the character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: new TextDecoder().decode(bytes.subarray(0, end)),
    truncated: true,
    bytes: bytes.length,
  };
}
