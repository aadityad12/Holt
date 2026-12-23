import { z } from "zod";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
z.config({ jitless: true });

/** Maximum size of a single attached file (25 MB). */
export const CHAT_ATTACHMENT_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Maximum number of files attached to one chat message. */
export const CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE = 10;
/** Maximum combined size of attachments in a single chat session (100 MB). */
export const CHAT_ATTACHMENT_MAX_CHAT_BYTES = 100 * 1024 * 1024;
/** Maximum length of a stored original filename, in characters. */
export const CHAT_ATTACHMENT_MAX_NAME_CHARS = 255;
/** How long unsent staged uploads are retained before sweeping (24 hours). */
export const CHAT_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

/** Safe server-generated attachment identifier: `att_` and 24 lowercase hex digits. */
export const CHAT_ATTACHMENT_ID_RE = /^att_[0-9a-f]{24}$/;

export function isAttachmentId(value: unknown): value is string {
  return typeof value === "string" && CHAT_ATTACHMENT_ID_RE.test(value);
}

export const CHAT_ATTACHMENT_KINDS = ["pdf", "image", "text"] as const;
export const chatAttachmentKindSchema = z.enum(CHAT_ATTACHMENT_KINDS);
export type ChatAttachmentKind = z.infer<typeof chatAttachmentKindSchema>;

/** Checked raster image media types allowed for native image input and optional thumbnails. */
export const CHAT_ATTACHMENT_RASTER_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

export const chatAttachmentSchema = z.strictObject({
  id: z.string().refine(isAttachmentId, { error: "must be a valid attachment id" }),
  name: z.string().min(1).max(CHAT_ATTACHMENT_MAX_NAME_CHARS),
  size_bytes: z.number().int().positive().max(CHAT_ATTACHMENT_MAX_FILE_BYTES),
  media_type: z.string().min(1).max(100),
  kind: chatAttachmentKindSchema,
});
export type ChatAttachmentDto = z.infer<typeof chatAttachmentSchema>;

export const uploadAttachmentResponseSchema = z.object({
  attachment: chatAttachmentSchema,
});
export type UploadAttachmentResponse = z.infer<typeof uploadAttachmentResponseSchema>;

export const deleteAttachmentResponseSchema = z.object({
  deleted: z.literal(true),
});
export type DeleteAttachmentResponse = z.infer<typeof deleteAttachmentResponseSchema>;

export const sendChatMessageResponseSchema = z.object({
  ok: z.literal(true),
  queued: z.boolean(),
});
export type SendChatMessageResponse = z.infer<typeof sendChatMessageResponseSchema>;

/** Download URL for an attached file (always served with Content-Disposition: attachment). */
export function chatAttachmentUrl(id: string): string {
  return `/api/chat/attachments/${encodeURIComponent(id)}`;
}

/** Human-readable byte size for chips, messages, and archived transcripts. */
export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
