import { z } from "zod";
import { chatModelChoiceSchema, chatProviderModelsSchema } from "./events.js";
import { safeHttpUrl } from "./inbox.js";

export const APPLIER_CONTEXT_LIMIT = 32;
/** One file of My profile. All of them together must fit one model request (`size.limit`). */
export const APPLIER_PROFILE_FILE_BYTES = 256 * 1024;
/** A posting, or one part of a draft. */
export const APPLIER_DOCUMENT_BYTES = 64 * 1024;
export const APPLIER_BODY_LIMIT = 768 * 1024;
export const APPLIER_COLUMN_LIMIT = 20;
export const APPLIER_COLUMN_LABEL_CHARS = 40;
export const APPLIER_CELL_CHARS = 500;
export const APPLIER_FACT_CHARS = 300;
export const APPLIER_QUESTION_CHARS = 4000;
/** How many roles are prepared at the same time. */
export const APPLIER_PARALLEL = 2;
export const applierDocumentNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}\.md$/);
export const applierIdSchema = z.string().uuid();
const markdown = z.string().max(APPLIER_DOCUMENT_BYTES);
const draftText = markdown.refine((text) => text.trim() !== "");
const date = z.iso.date();

/** `about`: facts, the only ones a model may use. `instructions`: how to write. */
export const applierDocumentUseSchema = z.enum(["about", "instructions"]);
export const applierContextDocumentSchema = z.strictObject({
  name: applierDocumentNameSchema,
  text: z.string().max(APPLIER_PROFILE_FILE_BYTES),
  use: applierDocumentUseSchema,
});
/** Why a file in the library cannot be read into a draft. */
export const applierContextIssueSchema = z.enum(["too_large", "not_utf8", "unsafe", "too_many"]);
export const applierContextFlaggedSchema = z.strictObject({
  name: applierDocumentNameSchema,
  error: applierContextIssueSchema,
  use: applierDocumentUseSchema,
});
export const applierContextEntrySchema = z.union([
  applierContextDocumentSchema,
  applierContextFlaggedSchema,
]);
/** The facts that must be exact, so they are fields and not prose. */
export const applierFactsSchema = z.strictObject({
  work_authorization: z.string().trim().max(APPLIER_FACT_CHARS),
  degree: z.string().trim().max(APPLIER_FACT_CHARS),
  graduation: z.union([z.literal(""), z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)]),
});
export const applierContextSchema = z.object({
  facts: applierFactsSchema,
  documents: z.array(applierContextEntrySchema),
  /** The bytes a draft request needs for the library with an empty posting, and its cap. */
  size: z.object({ bytes: z.number().int().nonnegative(), limit: z.number().int().positive() }),
});

export const APPLIER_STAGES = [
  "queued",
  "preparing",
  "ready",
  "applied",
  "assessment",
  "interview",
  "offer",
  "rejected",
  "withdrawn",
  "dealbreaker",
] as const;
export const applierStatusSchema = z.enum(APPLIER_STAGES);

const name = z.string().trim().max(160);
const link = z
  .string()
  .trim()
  .transform((value, context) => {
    if (value === "") return null;
    const safe = safeHttpUrl(value);
    if (safe === null) context.addIssue({ code: "custom", message: "must be a web address" });
    return safe?.href ?? null;
  });

export const applierCreateSchema = z.strictObject({
  company: name.default(""),
  role: name.default(""),
  link: link.default(null),
  date,
  posting: draftText,
  /** The owner saw the role this looks like and adds it all the same. */
  allow_duplicate: z.boolean().default(false),
});
export const applierDuplicateSchema = z.object({
  error: z.literal("duplicate"),
  duplicate: z.object({
    id: applierIdSchema,
    company: z.string(),
    role: z.string(),
    status: applierStatusSchema,
  }),
});

/** What the owner may set. `preparing` is Holt's alone. */
export const applierUpdateSchema = z
  .strictObject({
    status: applierStatusSchema.exclude(["preparing"]),
    /** With a move to `applied`: the version that was sent (null: none of Holt's) and the day. */
    sent: z.strictObject({ version: z.number().int().positive().nullable(), date }),
    /** null goes back to Holt's own score. */
    score_override: z.number().int().min(0).max(100).nullable(),
    company: name,
    role: name,
    link,
    posting: draftText,
    source: z.string().trim().max(APPLIER_CELL_CHARS),
    location: z.string().trim().max(APPLIER_CELL_CHARS),
    deadline: date.nullable(),
    cells: z.record(z.string().max(64), z.string().trim().max(APPLIER_CELL_CHARS)),
  })
  .partial();

export const APPLIER_COLUMNS = [
  "company",
  "role",
  "status",
  "score",
  "sent",
  "source",
  "deadline",
  "location",
  "model",
] as const;
export const applierColumnSchema = z.object({
  id: z.string().max(64),
  /** The owner's own text column has a label; Holt's columns are named by the page. */
  label: z.string().nullable(),
  shown: z.boolean(),
});
export const applierColumnCreateSchema = z.strictObject({
  label: z.string().trim().min(1).max(APPLIER_COLUMN_LABEL_CHARS),
});
/** The columns to show, in order. The others are kept and not shown. */
export const applierColumnOrderSchema = z.strictObject({
  shown: z.array(z.string().max(64)).max(APPLIER_COLUMN_LIMIT + APPLIER_COLUMNS.length),
});

export const applierRunRequestSchema = z.strictObject({
  choice: chatModelChoiceSchema,
  /** Skips the dealbreaker check. */
  anyway: z.boolean().default(false),
});
export const applierPrepareAllSchema = z.strictObject({
  choice: chatModelChoiceSchema,
  ids: z.array(applierIdSchema).min(1).max(200),
});
export const applierStopSchema = z.strictObject({ kind: z.enum(["prepare", "question"]) });
/** Without `text`, the last question is asked again. */
export const applierQuestionSchema = z.strictObject({
  choice: chatModelChoiceSchema,
  text: z.string().trim().min(1).max(APPLIER_QUESTION_CHARS).optional(),
});

/** Why a run did not complete. Never carries provider output or document text. */
export const applierRunReasonSchema = z.enum([
  "timeout",
  "cleanup_unconfirmed",
  "parse",
  "provider",
  "too_large",
  "interrupted",
  "stopped",
  "context",
]);
/**
 * `dealbreaker`: the posting rules the owner out, and `quote` is its own line. `unclear`:
 * the owner should look. `clear`: nothing in the posting stands in the way.
 */
export const applierVerdictSchema = z.object({
  verdict: z.enum(["dealbreaker", "unclear", "clear"]),
  quote: z.string(),
  reason: z.string(),
});
export const applierCheckSchema = z.object({
  work_authorization: applierVerdictSchema,
  degree: applierVerdictSchema,
});
export const applierRunSchema = z.object({
  id: applierIdSchema,
  state: z.enum(["queued", "running", "completed", "failed", "interrupted", "stopped"]),
  /** What it is doing; null before it starts. */
  step: z.enum(["check", "score", "draft"]).nullable(),
  provider: z.string(),
  /** null for runs from before Holt recorded it. */
  model: z.string().nullable(),
  effort: z.string().nullable(),
  reason: applierRunReasonSchema.nullable(),
  check: applierCheckSchema.nullable(),
});

export const applierMarkSchema = z.enum(["met", "partly", "missing"]);
export const applierRequirementSchema = z.object({
  text: z.string(),
  kind: z.enum(["must", "nice"]),
  /** The model's mark. */
  mark: applierMarkSchema,
  proof: z.string(),
  /** The mark that counts: `missing` when the proof is not in the profile. */
  counted: applierMarkSchema,
});
export const applierFitSchema = z.object({
  score: z.number().int().min(0).max(100).nullable(),
  requirements: z.array(applierRequirementSchema),
  created_at: z.iso.datetime(),
});

const MARK_CREDIT = { met: 1, partly: 0.5, missing: 0 };
const KIND_WEIGHT = { must: 3, nice: 1 };

/**
 * The fit score, 0 to 100: the share of the posting's requirements the profile covers.
 *
 *   score = round(100 * sum(weight * credit) / sum(weight))
 *
 * weight: must-have 3, nice-to-have 1. credit: met 1, partly met 0.5, missing 0.
 * The same marks always give the same score. null when there is nothing to score.
 */
export function applierFitScore(
  requirements: readonly Pick<ApplierRequirement, "kind" | "counted">[],
): number | null {
  let total = 0;
  let covered = 0;
  for (const { kind, counted } of requirements) {
    total += KIND_WEIGHT[kind];
    covered += KIND_WEIGHT[kind] * MARK_CREDIT[counted];
  }
  return total === 0 ? null : Math.round((100 * covered) / total);
}

/** Strong from 75, Possible from 50, Long shot below that. */
export function applierFitLabel(score: number): "Strong" | "Possible" | "Long shot" {
  return score >= 75 ? "Strong" : score >= 50 ? "Possible" : "Long shot";
}

export const applierApplicationSummarySchema = z.object({
  id: applierIdSchema,
  company: z.string(),
  role: z.string(),
  link: z.string().nullable(),
  /** The day it was added. */
  date,
  status: applierStatusSchema,
  source: z.string(),
  deadline: z.string().nullable(),
  location: z.string(),
  cells: z.record(z.string(), z.string()),
  /** Holt's own score of the last scored run. */
  score: z.number().int().nullable(),
  score_override: z.number().int().nullable(),
  sent: z
    .object({ version: z.number().int().nullable(), date, recorded_at: z.iso.datetime() })
    .nullable(),
  latest_version: z.number().int().nullable(),
  latest_run: applierRunSchema.nullable(),
});
export const applierIndexSchema = z.object({
  applications: z.array(applierApplicationSummarySchema),
  columns: z.array(applierColumnSchema),
  models: z.array(chatProviderModelsSchema),
  /** The model and effort at the top of the tracker; null when no provider can run. */
  choice: chatModelChoiceSchema.nullable(),
  /** What Prepare needs and does not have yet. */
  profile: z.object({ about: z.boolean(), work_authorization: z.boolean(), degree: z.boolean() }),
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
/** What the text of a version is written in. */
export const applierFormatSchema = z.enum(["markdown", "latex"]);
export const applierVersionCreateSchema = applierDraftSchema.extend({
  format: applierFormatSchema.default("markdown"),
});
/** Something a document names that "About me" does not. */
export const applierClaimFlagSchema = z.object({
  part: z.enum(["resume", "cover_letter"]),
  name: z.string(),
  /** The line that names it. */
  line: z.string(),
  /** The posting names it, so it may be a wish of the employer and not a fact. */
  in_posting: z.boolean(),
});
export const applierVersionSchema = applierDraftSchema.extend({
  version: z.number().int().positive(),
  format: applierFormatSchema,
  created_at: z.iso.datetime(),
  source: z.enum(["agent", "owner"]),
  model: z.string().nullable(),
  missing_documents: z.array(z.string()),
  flags: z.array(applierClaimFlagSchema),
});
export const applierMessageSchema = z.object({
  id: z.number().int(),
  author: z.enum(["owner", "holt"]),
  text: z.string(),
  created_at: z.iso.datetime(),
});
export const applierApplicationSchema = applierApplicationSummarySchema.extend({
  posting: draftText,
  versions: z.array(applierVersionSchema),
  fit: applierFitSchema.nullable(),
  messages: z.array(applierMessageSchema),
  question_run: applierRunSchema.nullable(),
});

export type ApplierApplication = z.infer<typeof applierApplicationSchema>;
export type ApplierApplicationSummary = z.infer<typeof applierApplicationSummarySchema>;
export type ApplierCheck = z.infer<typeof applierCheckSchema>;
export type ApplierClaimFlag = z.infer<typeof applierClaimFlagSchema>;
export type ApplierColumn = z.infer<typeof applierColumnSchema>;
export type ApplierContextDocument = z.infer<typeof applierContextDocumentSchema>;
export type ApplierContextEntry = z.infer<typeof applierContextEntrySchema>;
export type ApplierContextFlagged = z.infer<typeof applierContextFlaggedSchema>;
export type ApplierContextIssue = z.infer<typeof applierContextIssueSchema>;
export type ApplierContext = z.infer<typeof applierContextSchema>;
export type ApplierDocumentUse = z.infer<typeof applierDocumentUseSchema>;
export type ApplierDuplicate = z.infer<typeof applierDuplicateSchema>["duplicate"];
export type ApplierFacts = z.infer<typeof applierFactsSchema>;
export type ApplierFit = z.infer<typeof applierFitSchema>;
export type ApplierFormat = z.infer<typeof applierFormatSchema>;
export type ApplierRunReason = z.infer<typeof applierRunReasonSchema>;
export type ApplierCreate = z.infer<typeof applierCreateSchema>;
export type ApplierDraft = z.infer<typeof applierDraftSchema>;
export type ApplierIndex = z.infer<typeof applierIndexSchema>;
export type ApplierMessage = z.infer<typeof applierMessageSchema>;
export type ApplierRequirement = z.infer<typeof applierRequirementSchema>;
export type ApplierRun = z.infer<typeof applierRunSchema>;
export type ApplierStatus = z.infer<typeof applierStatusSchema>;
export type ApplierUpdate = z.infer<typeof applierUpdateSchema>;
export type ApplierVerdict = z.infer<typeof applierVerdictSchema>;
export type ApplierVersion = z.infer<typeof applierVersionSchema>;
export type ApplierVersionCreate = z.infer<typeof applierVersionCreateSchema>;
