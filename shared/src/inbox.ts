import { z } from "zod";
import { isSessionId } from "./sessions.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

export const INBOX_ID_RE = /^inb_[0-9a-f]{24}$/;

export function isInboxId(value: unknown): value is string {
  return typeof value === "string" && INBOX_ID_RE.test(value);
}

export const INBOX_TEXT_MAX_CHARS = 16_000;
export const INBOX_NOTE_MAX_CHARS = 4_000;
export const INBOX_URL_MAX_CHARS = 2_048;
export const INBOX_TITLE_MAX_CHARS = 120;
export const INBOX_SUMMARY_MAX_CHARS = 600;
export const INBOX_BODY_LIMIT = 32 * 1024;
export const INBOX_ARCHIVE_AFTER_DAYS = 30;
export const INBOX_ARCHIVE_AFTER_MS = INBOX_ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000;

export const INBOX_STATUSES = ["new", "kept", "done", "archived"] as const;
export const inboxEntryStatusSchema = z.enum(INBOX_STATUSES);
export type InboxEntryStatus = z.infer<typeof inboxEntryStatusSchema>;

export const INBOX_SUMMARY_STATUSES = [
  "pending",
  "running",
  "ready",
  "failed",
  "unavailable",
] as const;
export const inboxSummaryStatusSchema = z.enum(INBOX_SUMMARY_STATUSES);
export type InboxSummaryStatus = z.infer<typeof inboxSummaryStatusSchema>;

export const INBOX_SUGGESTED_ACTIONS = ["chat", "idea", "apply", "paper", "skill"] as const;
export const inboxSuggestedActionSchema = z.enum(INBOX_SUGGESTED_ACTIONS);
export type InboxSuggestedAction = z.infer<typeof inboxSuggestedActionSchema>;

export const INBOX_SUMMARY_ERRORS = [
  "timeout",
  "cleanup_unconfirmed",
  "parse",
  "provider",
  "too_large",
  "interrupted",
  "busy",
  "unavailable",
] as const;
export const inboxSummaryErrorSchema = z.enum(INBOX_SUMMARY_ERRORS);
export type InboxSummaryError = z.infer<typeof inboxSummaryErrorSchema>;

/** Strict schema for the model's structured JSON reply. Extra fields are rejected. */
export const inboxModelSummarySchema = z.strictObject({
  title: z.string().trim().min(1).max(INBOX_TITLE_MAX_CHARS),
  summary: z.string().trim().min(1).max(INBOX_SUMMARY_MAX_CHARS),
  suggested_action: inboxSuggestedActionSchema,
});
export type InboxModelSummary = z.infer<typeof inboxModelSummarySchema>;

export const inboxIdSchema = z
  .string()
  .refine(isInboxId, { error: "must be a valid inbox item id" });

export const inboxCreateSchema = z.strictObject({
  text: z.string().trim().min(1).max(INBOX_TEXT_MAX_CHARS),
  note: z.string().trim().max(INBOX_NOTE_MAX_CHARS).optional().default(""),
  url: z.string().trim().max(INBOX_URL_MAX_CHARS).nullable().optional(),
});
export type InboxCreateRequest = z.input<typeof inboxCreateSchema>;
export type InboxCreateParsed = z.infer<typeof inboxCreateSchema>;

export const inboxUpdateSchema = z
  .strictObject({
    status: inboxEntryStatusSchema.optional(),
    note: z.string().trim().max(INBOX_NOTE_MAX_CHARS).optional(),
    chat_session_id: z
      .string()
      .refine(isSessionId, { error: "must be a valid session id" })
      .nullable()
      .optional(),
  })
  .refine(
    (value) =>
      value.status !== undefined || value.note !== undefined || value.chat_session_id !== undefined,
    { error: "at least one field is required" },
  );
export type InboxUpdateRequest = z.infer<typeof inboxUpdateSchema>;

export const inboxEntrySchema = z.strictObject({
  id: inboxIdSchema,
  text: z.string().min(1).max(INBOX_TEXT_MAX_CHARS),
  note: z.string().max(INBOX_NOTE_MAX_CHARS),
  url: z.string().max(INBOX_URL_MAX_CHARS).nullable(),
  status: inboxEntryStatusSchema,
  summary_status: inboxSummaryStatusSchema,
  summary_title: z.string().max(INBOX_TITLE_MAX_CHARS).nullable(),
  summary_text: z.string().max(INBOX_SUMMARY_MAX_CHARS).nullable(),
  suggested_action: inboxSuggestedActionSchema.nullable(),
  summary_error: inboxSummaryErrorSchema.nullable(),
  chat_session_id: z.string().nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  archived_at: z.string().nullable(),
});
export type InboxEntry = z.infer<typeof inboxEntrySchema>;

export const inboxCountsSchema = z.strictObject({
  new: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
});
export type InboxCounts = z.infer<typeof inboxCountsSchema>;

export const inboxListResponseSchema = z.strictObject({
  items: z.array(inboxEntrySchema),
  counts: inboxCountsSchema,
  summarizer_available: z.boolean(),
  /** The items whose summary waits for room in a subscription. */
  held: z.array(z.string()).optional(),
});
export type InboxListResponse = z.infer<typeof inboxListResponseSchema>;

export const inboxEntryResponseSchema = z.strictObject({
  item: inboxEntrySchema,
  counts: inboxCountsSchema.optional(),
});
export type InboxEntryResponse = z.infer<typeof inboxEntryResponseSchema>;

export const inboxDeleteResponseSchema = z.strictObject({
  deleted: z.literal(true),
  counts: inboxCountsSchema,
});
export type InboxDeleteResponse = z.infer<typeof inboxDeleteResponseSchema>;

/**
 * Validates an untrusted URL string as a plain `http:` or `https:` URL with no embedded
 * credentials, returning its normalized href and real host for display.
 */
export function safeHttpUrl(raw: string | null | undefined): { href: string; host: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > INBOX_URL_MAX_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") return null;
  return { href: parsed.href, host: parsed.host };
}

const HTTP_URL_CANDIDATE_RE = /https?:\/\/[^\s<>()[\]{}"'`]+/gi;

/** Extracts the first safe `http:` or `https:` URL from captured text, or null. */
export function extractFirstHttpUrl(text: string): string | null {
  const direct = safeHttpUrl(text);
  if (direct !== null) return direct.href;
  for (const match of text.matchAll(HTTP_URL_CANDIDATE_RE)) {
    const candidate = match[0].replace(/[.,;:!?)]+$/, "");
    const safe = safeHttpUrl(candidate);
    if (safe !== null) return safe.href;
  }
  return null;
}

/** True when the captured text is solely a link with no additional context. */
export function isLinkOnlyText(text: string, url: string | null): boolean {
  if (url === null) return false;
  const parsed = safeHttpUrl(text);
  return parsed !== null && parsed.href === url;
}

/** Marked line by line, so that none of it reads as the owner's own words. */
const quoted = (text: string): string =>
  text
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

/**
 * The message of a chat about an inbox item: the owner's note as their request, then what was
 * captured, as a quote that says where it comes from. Holt never opens a saved link.
 */
export function buildInboxChatDraft(
  item: Pick<InboxEntry, "text" | "note" | "url" | "summary_status" | "summary_text">,
): string {
  const text = item.text.trim();
  const captured = item.url === null || text.includes(item.url) ? text : `${text}\n${item.url}`;
  const source =
    item.url === null
      ? "Saved in my Inbox."
      : text === "" || text === item.url
        ? "Saved in my Inbox. Only the link was saved: the page behind it was not read."
        : "Saved in my Inbox. The page behind the link was not read.";
  const parts = [item.note.trim(), quoted(captured.trim()), source];
  if (item.summary_status === "ready" && item.summary_text) {
    parts.push(
      `Summary that my Inbox made, written by a model:\n\n${quoted(item.summary_text.trim())}`,
    );
  }
  return parts.filter((part) => part !== "").join("\n\n");
}

/** Combines Web Share Target GET query parameters into a clean prefill string for the capture box. */
export function buildSharePrefill(params: {
  title?: string | null;
  text?: string | null;
  url?: string | null;
}): string {
  const title = (params.title ?? "").trim();
  const text = (params.text ?? "").trim();
  const rawUrl = (params.url ?? "").trim();
  const safeUrl = safeHttpUrl(rawUrl)?.href ?? "";
  const parts: string[] = [];
  if (title !== "") parts.push(title);
  if (text !== "" && text !== title) parts.push(text);
  const combined = parts.join("\n");
  if (safeUrl !== "" && !combined.includes(safeUrl) && !combined.includes(rawUrl)) {
    parts.push(safeUrl);
  }
  return parts.join("\n").slice(0, INBOX_TEXT_MAX_CHARS);
}
