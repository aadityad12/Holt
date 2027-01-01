import {
  applierFitLabel,
  type ApplierApplicationSummary,
  type ApplierContextIssue,
  type ApplierLinkProblem,
  type ApplierPart,
  type ApplierRun,
  type ApplierRunReason,
  type ApplierStatus,
  type ChatModelChoice,
  type ChatProviderModelsDto,
} from "@holt/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { ApiResponseError, apiRequest, UnauthorizedError } from "../api.js";
import { formatEffortLabel, formatModelLabel } from "../components/ModelPicker.js";

export type AuthProps = { onUnauthorized: () => void };

export const API = "/api/applier";
export const roleApi = (id: string) => `${API}/applications/${encodeURIComponent(id)}`;

export const STAGE_LABELS: Record<ApplierStatus, string> = {
  queued: "Queued",
  preparing: "Preparing",
  ready: "Ready to review",
  applied: "Applied",
  assessment: "Assessment",
  interview: "Interview",
  offer: "Offer",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  dealbreaker: "Dealbreaker",
};

export const PARTS: Record<ApplierPart, string> = {
  resume: "Resume",
  cover_letter: "Cover letter",
};

/** The order of the tracker: first what waits for the owner, last what is over. */
export const STAGE_GROUPS: readonly { title: string; stages: readonly ApplierStatus[] }[] = [
  { title: "Needs you", stages: ["ready", "queued", "dealbreaker"] },
  { title: "Holt is preparing", stages: ["preparing"] },
  { title: "Sent", stages: ["offer", "interview", "assessment", "applied"] },
  { title: "Closed", stages: ["rejected", "withdrawn"] },
];

const COLUMN_LABELS: Record<string, string> = {
  company: "Company",
  role: "Role",
  status: "Status",
  score: "Fit",
  sent: "Resume sent",
  source: "Source",
  deadline: "Deadline",
  location: "Location",
  model: "Model used",
};
export const columnLabel = ({ id, label }: { id: string; label: string | null }): string =>
  label ?? COLUMN_LABELS[id] ?? id;

const ERRORS: Record<string, string> = {
  invalid_document: "Use letters, numbers, spaces, dots or dashes in the file name.",
  document_too_large:
    "This file is larger than 256 KB, so it was not saved. Split it into two files or shorten it.",
  draft_too_large: "This document is larger than 128 KB, so it was not saved.",
  template_too_large: "This template is larger than 64 KB, so it was not saved.",
  invalid_template: "Choose a LaTeX file with some text, whose name ends in .tex.",
  body_too_large: "This text is too large to save. Nothing was changed.",
  posting_too_large: "This posting is longer than 64 KB. Paste only the job description.",
  invalid_application: "Something here could not be saved. Check that the link is a web address.",
  invalid_profile: "Keep each field under 300 characters.",
  invalid_draft: "The document is empty, so it was not saved.",
  invalid_question: "Ask a question of up to 4,000 characters.",
  invalid_column: "Give the column a name of up to 40 characters.",
  invalid_date: "The day it was sent cannot be in the future.",
  column_limit: "You already have 20 columns of your own. Delete one first.",
  unknown_column: "The columns changed in the meantime. Reload the page.",
  library_limit: "My profile holds up to 32 files. Remove one first.",
  empty_context: "Add something to Experience in My profile first.",
  context_invalid: "A file in My profile cannot be used. Open My profile to replace or remove it.",
  context_too_large:
    "My profile and this posting are too large to send together. Shorten one of them. Nothing was cut.",
  template_broken: "Open My profile to fix, replace or remove the template that did not compile.",
  busy: "Holt is already working on this role.",
  needs_posting: "This role needs its posting first. Paste the text under Posting.",
  invalid_selection: "Holt could not use what you highlighted. Highlight it again.",
  no_lines:
    "Holt could not tell which lines of the LaTeX this is. Highlight a few more words around it.",
  suggestion_answered: "You already answered this suggestion.",
  lines_changed:
    "These lines have changed since, so the edit was not saved. Highlight them again and ask for it.",
  edit_refused: "This edit would change more than its lines, so Holt did not save it.",
  links_busy: "Holt is still reading other links. Try again in a moment.",
  no_documents: "This role has no prepared documents yet.",
  sent_required: "Say which version you sent first.",
  sent_recorded: "What you sent is already recorded and does not change.",
  provider_unavailable: "That model is not available right now. Choose another one.",
  not_found: "This could not be found. It may have been removed.",
};

export const ISSUES: Record<ApplierContextIssue, string> = {
  too_large: "larger than 256 KB",
  not_utf8: "not plain text",
  unsafe: "not a private file Holt can read safely",
  too_many: "over the 32-file limit",
};

/** Why a link gave no posting. The role is added all the same. */
export const LINK_PROBLEMS: Record<ApplierLinkProblem, string> = {
  sign_in: "This site shows postings only to people who are signed in.",
  refused: "Holt opens only public https pages.",
  unreachable: "The page did not answer.",
  no_text: "Holt found no posting on the page.",
  too_large: "The page or its posting is too long.",
};

export const RUN_FAILURES: Record<ApplierRunReason, string> = {
  timeout: "The model did not finish within 5 minutes.",
  cleanup_unconfirmed: "Holt could not confirm that the run was cleaned up, so it threw it away.",
  parse: "The model's reply was not in a form Holt can use.",
  provider: "The model could not be reached or stopped early. Its login may have run out.",
  too_large: "My profile and the posting are too large to send together. Nothing was cut.",
  interrupted: "Holt restarted while it was working.",
  stopped: "You stopped it.",
  context: "My profile is empty or has a file that cannot be used.",
  layout: "The model changed the layout or kept sample text. Check the template in My profile.",
  template_broken: ERRORS["template_broken"]!,
};

export const STEPS = {
  check: "Step 1 of 4: looking for dealbreakers",
  score: "Step 2 of 4: comparing the posting with your profile",
  draft: "Step 3 of 4: writing the resume and cover letter",
  pdf: "Step 4 of 4: making the PDF",
  repair: "Step 4 of 4: correcting the documents",
};

export function errorText(error: unknown): string {
  return (
    // A template that lacks something: the server says what.
    (error instanceof ApiResponseError &&
      ((error.detail === "invalid_template" && error.problems[0]) ||
        (error.detail && ERRORS[error.detail]))) ||
    "Holt could not do that. Check your connection and try again."
  );
}

/** A file of Applier's: a PDF, or the words of a document. */
export async function fetchFile(
  path: string,
  onUnauthorized: () => void,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...(signal === undefined ? {} : { signal }),
  });
  if (response.status === 401) {
    onUnauthorized();
    throw new UnauthorizedError();
  }
  if (!response.ok) throw new ApiResponseError(response.status);
  return response;
}

const POLL_MS = 2000;

/**
 * Loads one Applier address, and loads it again every two seconds while `isLive` says that
 * something is still running.
 */
export function useApplierData<T>(
  path: string,
  schema: z.ZodType<T>,
  onUnauthorized: () => void,
  isLive: (data: T) => boolean = () => false,
) {
  const [data, setState] = useState<T>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // An answer that was asked for before the last change is older than what the page shows.
  const revision = useRef(0);
  const setData = useCallback((next: T | ((prior: T | undefined) => T | undefined)) => {
    revision.current += 1;
    setState(next as T | ((prior: T | undefined) => T | undefined));
  }, []);
  const live = data !== undefined && isLive(data);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const asked = revision.current;
      try {
        const next = await apiRequest(path, { schema, signal: controller.signal, onUnauthorized });
        if (controller.signal.aborted) return;
        setError("");
        if (asked === revision.current) setState(next);
      } catch (failure) {
        if (!controller.signal.aborted) setError(errorText(failure));
      }
    };
    if (!live) {
      void load();
      return () => controller.abort();
    }
    let timer = setTimeout(function poll() {
      void load().then(() => {
        if (!controller.signal.aborted) timer = setTimeout(poll, POLL_MS);
      });
    }, POLL_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, schema, onUnauthorized, attempt, live]);

  return { data, setData, error, reload: () => setAttempt((count) => count + 1) };
}

/** Whether the page is too narrow for a table or for two columns. */
export function useNarrow(): boolean {
  const query = "(max-width: 899px)";
  const [narrow, setNarrow] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return narrow;
}

export const isActive = (run: ApplierRun | null): boolean =>
  run?.state === "queued" || run?.state === "running";

export const today = (): string => new Date().toLocaleDateString("en-CA");

/** Whole days from a calendar day to today, both on the owner's calendar. */
export function daysSince(date: string, now = today()): number {
  return Math.max(0, Math.round((Date.parse(now) - Date.parse(date)) / 86_400_000));
}

export function formatDay(date: string): string {
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function modelText(
  {
    provider,
    model,
    effort,
  }: { provider: string; model: string | null; effort?: string | null | undefined },
  models: readonly ChatProviderModelsDto[],
): string {
  if (model === null) return provider;
  const name = formatModelLabel(model, models, provider) ?? model;
  return effort ? `${name} · ${formatEffortLabel(effort as ChatModelChoice["effort"])}` : name;
}

export const roleTitle = ({ role }: { role: string }): string => role || "Role not named yet";

export const scoreText = (score: number): string => `${score} · ${applierFitLabel(score)}`;

/** A stage that says the application went out, seen from one that says it has not. */
export function asksWhatWasSent(role: ApplierApplicationSummary, next: ApplierStatus): boolean {
  const before = ["queued", "preparing", "ready", "dealbreaker", "withdrawn"];
  const after = ["applied", "assessment", "interview", "offer", "rejected"];
  return (
    role.sent === null &&
    after.includes(next) &&
    (before.includes(role.status) || (next === "applied" && role.status !== "applied"))
  );
}

export const formatKb = (bytes: number): string => `${Math.ceil(bytes / 1024)} KB`;
export const byteLength = (text: string): number => new TextEncoder().encode(text).length;
