import { z } from "zod";

export const APPLIER_CONTEXT_LIMIT = 32;
export const APPLIER_DOCUMENT_BYTES = 64 * 1024;
export const APPLIER_BODY_LIMIT = 768 * 1024;
export const applierDocumentNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}\.md$/);
export const applierIdSchema = z.string().uuid();
const markdown = z.string().max(APPLIER_DOCUMENT_BYTES);
const draftText = markdown.refine((text) => text.trim() !== "");
const date = z.iso.date();

export const applierContextDocumentSchema = z.strictObject({
  name: applierDocumentNameSchema,
  text: markdown,
});
/** Why a file in the library cannot be read into a draft. */
export const applierContextIssueSchema = z.enum(["too_large", "not_utf8", "unsafe", "too_many"]);
export const applierContextFlaggedSchema = z.strictObject({
  name: applierDocumentNameSchema,
  error: applierContextIssueSchema,
});
export const applierContextEntrySchema = z.union([
  applierContextDocumentSchema,
  applierContextFlaggedSchema,
]);
export const applierContextSchema = z.object({
  documents: z.array(applierContextEntrySchema),
  /** The bytes a draft request needs for the library with an empty posting, and its cap. */
  size: z.object({ bytes: z.number().int().nonnegative(), limit: z.number().int().positive() }),
});
export const applierStatusSchema = z.enum(["drafting", "sent", "closed"]);
export const applierCreateSchema = z.strictObject({
  company: z.string().trim().min(1).max(160),
  role: z.string().trim().min(1).max(160),
  date,
  posting: draftText,
});
export const applierStatusUpdateSchema = z.strictObject({ status: applierStatusSchema });
export const applierApplicationSummarySchema = applierCreateSchema.omit({ posting: true }).extend({
  id: applierIdSchema,
  status: applierStatusSchema,
});
export const applierIndexSchema = z.object({
  applications: z.array(applierApplicationSummarySchema),
  providers: z.array(z.string()),
});
export const applierRunRequestSchema = z.strictObject({
  provider: z.string().min(1).max(64),
});
/** Why a run did not complete. Never carries provider output or document text. */
export const applierRunReasonSchema = z.enum([
  "timeout",
  "cleanup_unconfirmed",
  "parse",
  "provider",
  "too_large",
  "interrupted",
]);
export const applierRunSchema = z.object({
  id: applierIdSchema,
  state: z.enum(["running", "completed", "failed", "interrupted"]),
  provider: z.string(),
  reason: applierRunReasonSchema.nullable(),
});
export const applierChoiceSchema = z.strictObject({
  document: z.string().trim().min(1).max(160),
  item: z.string().trim().min(1).max(300),
  reason: z.string().trim().min(1).max(1200),
});
export const applierDraftSchema = z.strictObject({
  resume: draftText,
  cover_letter: draftText,
  choices: z.array(applierChoiceSchema).max(20),
});
export const applierVersionSchema = applierDraftSchema.extend({
  version: z.number().int().positive(),
  created_at: z.iso.datetime(),
  source: z.enum(["agent", "owner"]),
  missing_documents: z.array(z.string()),
});
export const applierApplicationSchema = applierApplicationSummarySchema.extend({
  posting: draftText,
  versions: z.array(applierVersionSchema),
  latest_run: applierRunSchema.nullable(),
});

export type ApplierApplication = z.infer<typeof applierApplicationSchema>;
export type ApplierContextDocument = z.infer<typeof applierContextDocumentSchema>;
export type ApplierContextEntry = z.infer<typeof applierContextEntrySchema>;
export type ApplierContextFlagged = z.infer<typeof applierContextFlaggedSchema>;
export type ApplierContextIssue = z.infer<typeof applierContextIssueSchema>;
export type ApplierContext = z.infer<typeof applierContextSchema>;
export type ApplierRunReason = z.infer<typeof applierRunReasonSchema>;
export type ApplierCreate = z.infer<typeof applierCreateSchema>;
export type ApplierDraft = z.infer<typeof applierDraftSchema>;
export type ApplierIndex = z.infer<typeof applierIndexSchema>;
export type ApplierRun = z.infer<typeof applierRunSchema>;
export type ApplierStatus = z.infer<typeof applierStatusSchema>;
export type ApplierVersion = z.infer<typeof applierVersionSchema>;
