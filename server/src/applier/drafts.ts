/**
 * The last part of Prepare: the model writes the content of the resume and the cover letter,
 * Holt puts it on the templates, checks it and makes the PDFs, and the model gets a document
 * back that has to be written again. Everything stored went through the layout check.
 */
import type { ApplierDraft, ApplierFit, ApplierPart } from "@holt/shared";
import {
  DOCUMENT_REQUEST_LIMIT,
  DocumentRunError,
  documentRequestBytes,
  type DocumentInput,
} from "../sessions/private-documents.js";
import type { LatexResult } from "./latex/compiler.js";
import { applyModelOutput } from "./latex/template.js";
import {
  draftInput,
  parseDraft,
  PARTS,
  ReplyError,
  type Correction,
  type Corrections,
  type Posting,
  type ProfileTexts,
} from "./prompts.js";
import { sampleText } from "./sample-text.js";

/** How often a model may correct its own documents in one Prepare. */
const REPAIRS = 2;

/** A document that kept to its template, and the PDF or the reason there is none. */
export interface FinishedDocument {
  source: string;
  result: LatexResult;
}
export interface FinishedDraft extends Pick<ApplierDraft, "choices"> {
  documents: Record<ApplierPart, FinishedDocument>;
}

/** The model did not keep to a template, and no earlier reply did. */
export class LayoutError extends Error {}

interface Attempt extends Correction {
  /** Undefined for one that was refused. A lower `rank` is better. */
  finished?: FinishedDocument & { rank: number };
}

async function tryContent(
  part: ApplierPart,
  content: string,
  posting: Posting,
  profile: ProfileTexts,
  compile: (source: string) => Promise<LatexResult>,
): Promise<Attempt> {
  const built = applyModelOutput(profile.templates[part].source, content);
  if (!built.ok) return { source: built.refused, problems: built.problems };
  const { source } = built;
  const real = [
    ...Object.values(profile.facts),
    ...profile.about.map(({ text }) => text),
    posting.company,
    posting.role,
    posting.posting,
  ];
  const samples = sampleText(source, real);
  if (samples.length > 0) {
    const problems = samples.slice(0, 10).map((text) => ({
      line: null,
      message: `"${text}" is sample text of a template and not true of the applicant. Replace it or leave it out.`,
    }));
    return { source, problems };
  }
  const result = await compile(source);
  if (!result.ok) {
    const { code, line, message } = result.error;
    // Not about the document, so writing it again would not help.
    const isHolt = code === "busy" || code === "unavailable";
    return {
      source,
      problems: isHolt ? [] : [{ line, message }],
      finished: { source, result, rank: 2 },
    };
  }
  const isTooLong = part === "resume" && result.pages > 1;
  const message = `The PDF has ${String(result.pages)} pages and must have one. Leave out or shorten what matters least for this posting.`;
  return {
    source,
    problems: isTooLong ? [{ line: null, message }] : [],
    finished: { source, result, rank: isTooLong ? 1 : 0 },
  };
}

/** The model or its reply failed, and not because the owner or a shutdown ended the run. */
const isModelFailure = (error: unknown): boolean =>
  error instanceof ReplyError ||
  (error instanceof DocumentRunError && error.reason !== "interrupted");

export async function writeDocuments(
  posting: Posting,
  profile: ProfileTexts,
  fit: Pick<ApplierFit, "requirements">,
  ask: (input: DocumentInput, isCorrection: boolean) => Promise<string>,
  compile: (source: string) => Promise<LatexResult>,
): Promise<FinishedDraft> {
  const best: Partial<Record<ApplierPart, NonNullable<Attempt["finished"]>>> = {};
  let choices: ApplierDraft["choices"] = [];
  let corrections: Corrections | undefined;
  for (let repairs = 0; ; repairs += 1) {
    const wanted = PARTS.filter((part) => corrections === undefined || part in corrections);
    let input = draftInput(posting, profile, fit, corrections);
    if (documentRequestBytes(input) >= DOCUMENT_REQUEST_LIMIT) {
      input = draftInput(posting, profile, undefined, corrections);
    }
    let draft: ReturnType<typeof parseDraft>;
    try {
      draft = parseDraft(await ask(input, corrections !== undefined), wanted);
    } catch (error) {
      // A correction that failed does not cost the owner the documents that are there.
      const { resume, cover_letter } = best;
      if (!isModelFailure(error) || resume === undefined || cover_letter === undefined) throw error;
      return { documents: { resume, cover_letter }, choices };
    }
    let acceptedAny = false;
    corrections = {};
    for (const part of wanted) {
      const attempt = await tryContent(part, draft[part] ?? "", posting, profile, compile);
      const { finished, problems, source } = attempt;
      if (finished !== undefined && finished.rank <= (best[part]?.rank ?? finished.rank)) {
        best[part] = finished;
        acceptedAny = true;
      }
      if (problems.length > 0) corrections[part] = { source, problems };
    }
    if (acceptedAny && (wanted.length === PARTS.length || draft.choices.length > 0)) {
      choices = draft.choices;
    }
    if (Object.keys(corrections).length > 0 && repairs < REPAIRS) continue;
    const { resume, cover_letter } = best;
    if (resume === undefined || cover_letter === undefined) throw new LayoutError();
    return { documents: { resume, cover_letter }, choices };
  }
}
