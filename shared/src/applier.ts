import { z } from "zod";
import { chatModelChoiceSchema, chatProviderModelsSchema } from "./events.js";
import { safeHttpUrl } from "./inbox.js";
import { latexErrorSchema } from "./latex.js";

export const APPLIER_CONTEXT_LIMIT = 32;
/** One file of My profile. All of them together must fit one model request (`size.limit`). */
export const APPLIER_PROFILE_FILE_BYTES = 256 * 1024;
/** A posting, a LaTeX template, or the content a model writes for one document. */
export const APPLIER_DOCUMENT_BYTES = 64 * 1024;
/** One whole LaTeX document of a role: a template's layout and its content. */
export const APPLIER_LATEX_BYTES = 2 * APPLIER_DOCUMENT_BYTES;
export const APPLIER_BODY_LIMIT = 768 * 1024;
export const APPLIER_COLUMN_LIMIT = 20;
export const APPLIER_COLUMN_LABEL_CHARS = 40;
export const APPLIER_CELL_CHARS = 500;
export const APPLIER_FACT_CHARS = 300;
export const APPLIER_QUESTION_CHARS = 4000;
/** How many roles are prepared at the same time. */
export const APPLIER_PARALLEL = 2;
/** How many links the page takes at once, and how many Holt reads at the same time. */
export const APPLIER_LINKS = 20;
export const APPLIER_LINKS_PARALLEL = 3;
export const APPLIER_SELECTION_CHARS = 4000;
export const applierDocumentNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}\.md$/);
export const applierIdSchema = z.string().uuid();
const isNotBlank = (text: string) => text.trim() !== "";
const postingText = z.string().max(APPLIER_DOCUMENT_BYTES).refine(isNotBlank);
const documentText = z.string().max(APPLIER_LATEX_BYTES).refine(isNotBlank);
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
/** The two documents of a version. */
export const applierPartSchema = z.enum(["resume", "cover_letter"]);
export const applierTemplateNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}\.tex$/);
export const applierTemplateSaveSchema = z.strictObject({
  name: applierTemplateNameSchema,
  source: z.string().max(APPLIER_DOCUMENT_BYTES).refine(isNotBlank),
});
/** The PDF of one document. `pages` is null when there is none, and `error` then says why. */
export const applierPdfSchema = z.object({
  pages: z.number().int().positive().nullable(),
  /** The last try, when it failed. null when nobody has tried. */
  error: latexErrorSchema.nullable(),
});
export const applierTemplateSchema = applierPdfSchema.extend({
  /** The owner's own file; null while Holt's built-in template is in use. */
  name: z.string().nullable(),
  source: z.string(),
});
export const applierContextSchema = z.object({
  facts: applierFactsSchema,
  documents: z.array(applierContextEntrySchema),
  templates: z.object({ resume: applierTemplateSchema, cover_letter: applierTemplateSchema }),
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
  posting: postingText,
  /** The owner saw the role this looks like and adds it all the same. */
  allow_duplicate: z.boolean().default(false),
});
/** One link to read. A link that cannot be read is added too, without the posting's text. */
export const applierLinkSchema = z.strictObject({
  link: link.refine((value) => value !== null),
  date,
  allow_duplicate: z.boolean().default(false),
});
/**
 * Why a link gave no text. `sign_in`: the site shows postings to its members only. `refused`:
 * not a public https address. `no_text`: the page came, without a posting Holt could find.
 */
export const applierLinkProblemSchema = z.enum([
  "sign_in",
  "refused",
  "unreachable",
  "no_text",
  "too_large",
]);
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
    posting: postingText,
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
const lineNumber = z.number().int().positive();
/** What the owner highlighted: whole lines of one saved document, or words of the posting. */
export const applierSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("document"),
    version: z.number().int().positive(),
    part: applierPartSchema,
    start: lineNumber,
    end: lineNumber,
    /** The words that were highlighted, as the PDF has them. */
    text: z.string().trim().min(1).max(APPLIER_SELECTION_CHARS),
  }),
  z.strictObject({
    kind: z.literal("posting"),
    text: z.string().trim().min(1).max(APPLIER_SELECTION_CHARS),
  }),
]);
/** Without `text`, the last question is asked again, about what it was about. */
export const applierQuestionSchema = z.strictObject({
  choice: chatModelChoiceSchema,
  text: z.string().trim().min(1).max(APPLIER_QUESTION_CHARS).optional(),
  selection: applierSelectionSchema.optional(),
});
/** A place in a PDF: the page from 1, and points from its top left to a line of text. */
const pdfPlaceSchema = z.strictObject({
  page: z.number().int().min(1).max(100),
  x: z.number().min(-10_000).max(10_000),
  y: z.number().min(-10_000).max(10_000),
});
/** Which lines of the LaTeX a highlighted passage of the PDF comes from. */
export const applierLinesRequestSchema = z.strictObject({
  from: pdfPlaceSchema,
  to: pdfPlaceSchema,
  text: z.string().trim().min(1).max(APPLIER_SELECTION_CHARS),
});
export const applierLinesSchema = z.object({ start: lineNumber, end: lineNumber });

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
  /** The model did not keep to the template, or left its sample text in. */
  "layout",
  "template_broken",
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
  step: z.enum(["check", "score", "draft", "pdf", "repair"]).nullable(),
  provider: z.string(),
  /** null for runs from before Holt recorded it. */
  model: z.string().nullable(),
  effort: z.string().nullable(),
  reason: applierRunReasonSchema.nullable(),
  check: applierCheckSchema.nullable(),
  /** Whether it waits for room in a subscription, and not only for its turn. */
  held: z.boolean().optional(),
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
  /** Holt could not read its link, so it waits for the owner to paste the posting. */
  needs_posting: z.boolean(),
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
  resume: documentText,
  cover_letter: documentText,
  choices: z.array(applierChoiceSchema).max(20),
});
/** What the text of a version is written in. Markdown versions are from before the templates. */
export const applierFormatSchema = z.enum(["markdown", "latex"]);
/**
 * An edit of one document, to save or to compile: the whole LaTeX source, and the version it
 * started from, whose other document stays as it is.
 */
export const applierEditSchema = z.strictObject({
  version: z.number().int().positive(),
  part: applierPartSchema,
  source: documentText,
});
/** Something a document names that "Experience" does not. */
export const applierClaimFlagSchema = z.object({
  part: applierPartSchema,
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
  pdfs: z.object({ resume: applierPdfSchema, cover_letter: applierPdfSchema }),
  missing_documents: z.array(z.string()),
  flags: z.array(applierClaimFlagSchema),
});
/** An edit of the highlighted lines, and of no others. It becomes a version when accepted. */
export const applierSuggestionSchema = z.object({
  /** `refused`: Holt left it out, because it would have reached beyond its lines. */
  state: z.enum(["open", "accepted", "rejected", "refused"]),
  part: applierPartSchema,
  /** The version the lines were highlighted in. */
  version: z.number().int().positive(),
  start: lineNumber,
  end: lineNumber,
  before: z.string(),
  after: z.string(),
  /** The version it became. */
  saved_version: z.number().int().nullable(),
});
export const applierMessageSchema = z.object({
  id: z.number().int(),
  author: z.enum(["owner", "holt"]),
  text: z.string(),
  created_at: z.iso.datetime(),
  /** What the owner's question is about. */
  selection: applierSelectionSchema.nullable(),
  /** With an answer of Holt's. */
  suggestion: applierSuggestionSchema.nullable(),
});
export const applierApplicationSchema = applierApplicationSummarySchema.extend({
  /** Empty while `needs_posting`. */
  posting: z.string().max(APPLIER_DOCUMENT_BYTES),
  versions: z.array(applierVersionSchema),
  fit: applierFitSchema.nullable(),
  messages: z.array(applierMessageSchema),
  question_run: applierRunSchema.nullable(),
});
export const applierLinkResponseSchema = z.object({
  application: applierApplicationSchema,
  /** null when the posting was read. */
  problem: applierLinkProblemSchema.nullable(),
});
/** `version` holds the PDF: a new one, or the one the owner started from. */
export const applierCompileResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    version: z.number().int().positive(),
    application: applierApplicationSchema,
  }),
  z.object({ ok: z.literal(false), error: latexErrorSchema }),
]);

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
export type ApplierCompileResponse = z.infer<typeof applierCompileResponseSchema>;
export type ApplierDocumentUse = z.infer<typeof applierDocumentUseSchema>;
export type ApplierDuplicate = z.infer<typeof applierDuplicateSchema>["duplicate"];
export type ApplierEdit = z.infer<typeof applierEditSchema>;
export type ApplierFacts = z.infer<typeof applierFactsSchema>;
export type ApplierFit = z.infer<typeof applierFitSchema>;
export type ApplierFormat = z.infer<typeof applierFormatSchema>;
export type ApplierRunReason = z.infer<typeof applierRunReasonSchema>;
export type ApplierCreate = z.infer<typeof applierCreateSchema>;
export type ApplierDraft = z.infer<typeof applierDraftSchema>;
export type ApplierIndex = z.infer<typeof applierIndexSchema>;
export type ApplierMessage = z.infer<typeof applierMessageSchema>;
export type ApplierPart = z.infer<typeof applierPartSchema>;
export type ApplierPdf = z.infer<typeof applierPdfSchema>;
export type ApplierRequirement = z.infer<typeof applierRequirementSchema>;
export type ApplierRun = z.infer<typeof applierRunSchema>;
export type ApplierStatus = z.infer<typeof applierStatusSchema>;
export type ApplierTemplate = z.infer<typeof applierTemplateSchema>;
export type ApplierTemplateSave = z.infer<typeof applierTemplateSaveSchema>;
export type ApplierUpdate = z.infer<typeof applierUpdateSchema>;
export type ApplierVerdict = z.infer<typeof applierVerdictSchema>;
export type ApplierVersion = z.infer<typeof applierVersionSchema>;
export type ApplierLines = z.infer<typeof applierLinesSchema>;
export type ApplierLinesRequest = z.infer<typeof applierLinesRequestSchema>;
export type ApplierLinkProblem = z.infer<typeof applierLinkProblemSchema>;
export type ApplierLinkResponse = z.infer<typeof applierLinkResponseSchema>;
export type ApplierSelection = z.infer<typeof applierSelectionSchema>;
export type ApplierSuggestion = z.infer<typeof applierSuggestionSchema>;
