/**
 * What an event goes through before it is stored or sent to a viewer: values
 * that look like a credential are removed, and long text is cut. Nothing reaches
 * SQLite or a WebSocket without it (service.ts calls it once, for both).
 */
import {
  APPROVAL_COMMAND_MAX_BYTES,
  APPROVAL_PATH_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_NAME_CHARS,
  CHAT_DIFF_MAX_BYTES,
  CHAT_INPUT_SUMMARY_MAX_BYTES,
  CHAT_OUTPUT_SUMMARY_MAX_BYTES,
  CHAT_TEXT_MAX_BYTES,
  chatEventSchema,
  chatModelOptionSchema,
  chatPermissionSchema,
  permissionCancelledSchema,
  truncateUtf8,
  type ChatEvent,
  type ChatModelOption,
  type ChatPermission,
} from "@holt/shared";
import { z } from "zod";
import { redact, redactText, REDACTED } from "../redact.js";

/** Cut text here after the cut: the longest an event's string may be, however long it came. */
const PRE_CUT_BYTES = 256 * 1024;
/** What ends a text that was cut (also written by `deploy/files/holt-hook`). */
export const CUT_MARK = "…[truncated]";
const MARK = CUT_MARK;
const MAX_ERROR_BYTES = 4096;
const MAX_SHORT_BYTES = 200;

/**
 * More values than `redactText` knows: a private key block, the API keys of the
 * agent providers, AWS and Slack keys, and a bearer token in a header line.
 */
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(Authorization:\s*Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];

/** `text` without anything that looks like a credential. */
export function scrub(text: string): string {
  let result = redactText(text.length > PRE_CUT_BYTES ? text.slice(0, PRE_CUT_BYTES) : text);
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    result = result.replace(pattern, (_whole, prefix: unknown) =>
      typeof prefix === "string" ? `${prefix} ${REDACTED}` : REDACTED,
    );
  }
  return result;
}

/**
 * `scrub` for a name the agent chooses (a tool's): the keys of the providers are found even
 * inside a longer name (`mcp__sk-...`), where `\b` would see no boundary.
 */
export function scrubName(text: string): string {
  return scrub(text)
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, REDACTED)
    .replace(/AKIA[0-9A-Z]{16}/g, REDACTED)
    .replace(/xox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED);
}

/** `text` cleaned of credentials, then cut to `maxBytes` of UTF-8, the cut marked. */
export function clean(text: string, maxBytes: number): string {
  return cutMarked(scrub(text), maxBytes);
}

function cleanName(text: string, maxBytes: number): string {
  return cutMarked(scrubName(text), maxBytes);
}

function cutMarked(scrubbed: string, maxBytes: number): string {
  const cut = truncateUtf8(scrubbed, maxBytes);
  if (!cut.truncated) {
    return scrubbed;
  }
  const room = Math.max(0, maxBytes - new TextEncoder().encode(MARK).length);
  return truncateUtf8(scrubbed, room).text + MARK;
}

/** A last token shorter than this is held back from a partial text. */
const PARTIAL_HOLD_CHARS = 64;

/**
 * `clean` for text that is still being written. A secret is only recognised once it
 * is long enough, so a short last token waits for what follows it. Every pattern
 * matches well before `PARTIAL_HOLD_CHARS`, so a longer one is checked already.
 */
export function cleanPartial(text: string, maxBytes: number): string {
  const tail = /\S*$/.exec(text)?.[0] ?? "";
  return clean(
    tail.length < PARTIAL_HOLD_CHARS ? text.slice(0, -tail.length || undefined) : text,
    maxBytes,
  );
}

/** True when `text` was cut by `clean`: it ends in the mark. */
export function wasCut(text: string): boolean {
  return text.endsWith(CUT_MARK);
}

/**
 * The event as it may be kept and shown: every string through `redact` and the
 * credential patterns, the summaries cut to 2 KiB (input) and 4 KiB (output),
 * other text to 64 KiB, a diff to 16 KiB.
 */
export function sanitizeEvent(event: ChatEvent): ChatEvent {
  // `redact` also drops the value of any key named token, secret, password or code.
  const safe = chatEventSchema.parse(redact(event));
  switch (safe.type) {
    case "user_message":
      return {
        ...safe,
        text: clean(safe.text, CHAT_TEXT_MAX_BYTES),
        ...(safe.attachments === undefined
          ? {}
          : {
              attachments: safe.attachments.map((att) => ({
                ...att,
                name: clean(att.name, CHAT_ATTACHMENT_MAX_NAME_CHARS),
              })),
            }),
      };
    case "note":
      return { ...safe, text: clean(safe.text, CHAT_TEXT_MAX_BYTES) };
    case "chat_message":
      return {
        ...safe,
        title: clean(safe.title, MAX_SHORT_BYTES),
        text: clean(safe.text, CHAT_TEXT_MAX_BYTES),
      };
    case "assistant_text":
      return {
        ...safe,
        text: clean(safe.text, CHAT_TEXT_MAX_BYTES),
        ...(safe.model === undefined ? {} : { model: clean(safe.model, 160) }),
        ...(safe.provider === undefined ? {} : { provider: clean(safe.provider, 40) }),
      };
    case "assistant_thinking_summary":
      return { ...safe, summary: clean(safe.summary, CHAT_TEXT_MAX_BYTES) };
    case "tool_use": {
      const { diff, ...rest } = safe;
      return {
        ...rest,
        id: clean(safe.id, MAX_SHORT_BYTES),
        name: cleanName(safe.name, MAX_SHORT_BYTES),
        input_summary: clean(safe.input_summary, CHAT_INPUT_SUMMARY_MAX_BYTES),
        ...(diff === undefined ? {} : { diff: clean(diff, CHAT_DIFF_MAX_BYTES) }),
      };
    }
    case "tool_result":
      return {
        ...safe,
        id: clean(safe.id, MAX_SHORT_BYTES),
        output_summary: clean(safe.output_summary, CHAT_OUTPUT_SUMMARY_MAX_BYTES),
      };
    case "permission_request": {
      // Holt names the request itself (service.ts); one the runner names is dropped.
      const { command, file_path: path, diff } = safe;
      return {
        type: safe.type,
        id: clean(safe.id, MAX_SHORT_BYTES),
        tool: cleanName(safe.tool, MAX_SHORT_BYTES),
        input_summary: clean(safe.input_summary, CHAT_INPUT_SUMMARY_MAX_BYTES),
        ...(command === undefined ? {} : { command: clean(command, APPROVAL_COMMAND_MAX_BYTES) }),
        ...(path === undefined ? {} : { file_path: clean(path, APPROVAL_PATH_MAX_BYTES) }),
        ...(diff === undefined ? {} : { diff: clean(diff, CHAT_DIFF_MAX_BYTES) }),
        ...(safe.full_runs === true ? { full_runs: true } : {}),
      };
    }
    case "status":
      return { ...safe, state: clean(safe.state, 40) };
    case "error":
      return { ...safe, message: clean(safe.message, MAX_ERROR_BYTES) };
    case "result":
      return {
        ...safe,
        ...(safe.model === undefined ? {} : { model: clean(safe.model, 160) }),
        ...(safe.provider === undefined ? {} : { provider: clean(safe.provider, 40) }),
      };
  }
}

const assistantDeltaSchema = z.strictObject({
  type: z.literal("assistant_delta"),
  text: z.string(),
});

const runnerModelsSchema = z.strictObject({
  type: z.literal("models"),
  provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  models: z.array(chatModelOptionSchema).max(64),
});

/** How a model change ended. Holt knows what it asked for, so only the reason is read. */
const modelAppliedSchema = z.object({
  type: z.literal("model_applied"),
  /** After a change of provider: whether its earlier conversation was picked up. */
  resumed: z.boolean().optional(),
});
/** The level the runner now holds. `queued`: the turn that runs keeps its earlier sandbox. */
const permissionAppliedSchema = z.object({
  type: z.literal("permission_applied"),
  level: chatPermissionSchema,
  queued: z.boolean(),
});
/** The CLI's own conversation. Holt only stores the id and hands it back to the runner. */
const conversationSchema = z.object({
  type: z.literal("conversation"),
  provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/),
});
const conversationResumedSchema = z.object({
  type: z.literal("conversation_resumed"),
  resumed: z.boolean(),
});
/** The runner can tell its agent of other chats; `tool`: the agent can also ask and write. */
const coordinatingSchema = z.object({ type: z.literal("coordinating"), tool: z.boolean() });
/** The agent used the tool. What it asked is checked where it is answered (coordination.ts). */
const projectChatsSchema = z.object({
  type: z.literal("project_chats"),
  id: z.string().min(1).max(200),
  input: z.unknown(),
});
const chatMessageTakenSchema = z.object({
  type: z.literal("chat_message_taken"),
  ids: z.array(z.number().int().positive()).max(100),
});
const modelRejectedSchema = z.object({ type: z.literal("model_rejected"), message: z.string() });

export type RunnerLine =
  | { kind: "permission_applied"; level: ChatPermission; queued: boolean }
  | { kind: "event"; event: ChatEvent }
  /** Ephemeral partial assistant text; broadcast live, never stored. */
  | { kind: "delta"; text: string }
  /** Live model list reported by the CLI's initialize response. */
  | { kind: "models"; provider: string; models: ChatModelOption[] }
  /** The model or effort change took effect. */
  | { kind: "model_applied"; resumed: boolean }
  /** The CLI's own conversation, to continue the chat with after it ended. */
  | { kind: "conversation"; provider: string; id: string }
  /** Whether the CLI of a continued chat picked its conversation up. */
  | { kind: "conversation_resumed"; resumed: boolean }
  | { kind: "coordinating"; tool: boolean }
  | { kind: "project_chats"; id: string; input: unknown }
  /** The agent was given these messages of other chats between two steps. */
  | { kind: "chat_message_taken"; ids: number[] }
  /** The CLI refused the change and runs what it ran before. `message` is cleaned. */
  | { kind: "model_rejected"; message: string }
  /** The runner withdrew a request for permission (`id` is the runner's request id). */
  | { kind: "cancelled"; id: string }
  /** Not an event Holt knows. Only its type name (cut, plain) is kept for the log. */
  | { kind: "unknown"; type: string };

/** One line of the runner's output. A line that is not an event Holt knows is `unknown`. */
export function parseRunnerLine(line: string): RunnerLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "unknown", type: "not-json" };
  }
  const name =
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
      ? (value as { type: string }).type
      : "none";
  const shown = name.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 40);
  // The runner never reports a user's message, one of another chat or a Holt note: Holt is the
  // only source of those.
  if (name === "user_message" || name === "chat_message" || name === "note") {
    return { kind: "unknown", type: shown };
  }
  if (name === "permission_cancelled") {
    const cancelled = permissionCancelledSchema.safeParse(value);
    return cancelled.success
      ? { kind: "cancelled", id: clean(cancelled.data.id, MAX_SHORT_BYTES) }
      : { kind: "unknown", type: shown };
  }
  if (name === "assistant_delta") {
    const delta = assistantDeltaSchema.safeParse(value);
    return delta.success
      ? { kind: "delta", text: delta.data.text }
      : { kind: "unknown", type: shown };
  }
  if (name === "models") {
    const models = runnerModelsSchema.safeParse(value);
    return models.success
      ? { kind: "models", provider: models.data.provider, models: models.data.models }
      : { kind: "unknown", type: shown };
  }
  if (name === "model_applied") {
    const applied = modelAppliedSchema.safeParse(value);
    return applied.success
      ? { kind: "model_applied", resumed: applied.data.resumed === true }
      : { kind: "unknown", type: shown };
  }
  if (name === "permission_applied") {
    const applied = permissionAppliedSchema.safeParse(value);
    return applied.success
      ? { kind: "permission_applied", level: applied.data.level, queued: applied.data.queued }
      : { kind: "unknown", type: shown };
  }
  if (name === "conversation") {
    const named = conversationSchema.safeParse(value);
    return named.success
      ? { kind: "conversation", provider: named.data.provider, id: named.data.id }
      : { kind: "unknown", type: shown };
  }
  if (name === "conversation_resumed") {
    const answered = conversationResumedSchema.safeParse(value);
    return answered.success
      ? { kind: "conversation_resumed", resumed: answered.data.resumed }
      : { kind: "unknown", type: shown };
  }
  if (name === "coordinating") {
    const said = coordinatingSchema.safeParse(value);
    return said.success
      ? { kind: "coordinating", tool: said.data.tool }
      : { kind: "unknown", type: shown };
  }
  if (name === "project_chats") {
    const asked = projectChatsSchema.safeParse(value);
    return asked.success
      ? { kind: "project_chats", id: asked.data.id, input: asked.data.input }
      : { kind: "unknown", type: shown };
  }
  if (name === "chat_message_taken") {
    const taken = chatMessageTakenSchema.safeParse(value);
    return taken.success
      ? { kind: "chat_message_taken", ids: taken.data.ids }
      : { kind: "unknown", type: shown };
  }
  if (name === "model_rejected") {
    const rejected = modelRejectedSchema.safeParse(value);
    return rejected.success
      ? { kind: "model_rejected", message: clean(rejected.data.message, MAX_SHORT_BYTES * 2) }
      : { kind: "unknown", type: shown };
  }
  const parsed = chatEventSchema.safeParse(value);
  return parsed.success ? { kind: "event", event: parsed.data } : { kind: "unknown", type: shown };
}
