import type { ApplierLinesRequest, LatexError } from "@holt/shared";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { LatexEditor, type LatexEditorHandle } from "./LatexEditor.js";
import { PdfView } from "./PdfView.js";
import "./latex.css";

export interface CompiledPdf {
  pdf: Uint8Array;
  pages: number;
  /** The name of the downloaded file, such as "resume.pdf". */
  fileName: string;
}

export type LatexOutcome = ({ ok: true } & CompiledPdf) | { ok: false; error: LatexError };

export interface LatexDocumentProps {
  /** What the document is, such as "Resume". */
  title: string;
  /** The source to start from. Give another `key` to start again from another version. */
  source: string;
  /** The PDF of the last compile that worked, if there is one. It may be of an older source. */
  compiled: CompiledPdf | null;
  /** Whether `compiled` was made from `source`. */
  isCurrent?: boolean;
  previousPdfHint?: string | null;
  /** Why `source` has no PDF, when somebody tried before. */
  firstError?: LatexError | null;
  /** What the main button says, when it does more than compile. */
  compileLabel?: string;
  /** What to do about changes that are in no PDF yet. */
  changedHint?: string;
  /** Compiles and answers with a PDF or an error. A rejection means Holt was not reached. */
  compile: (source: string, signal: AbortSignal) => Promise<LatexOutcome>;
  /** Warn when the PDF is longer than this. Null for no warning. */
  maxPages?: number | null;
  readOnly?: boolean;
  /** Every edit, so that the page can keep it or ask before it is lost. */
  onEdit?: (source: string) => void;
  /**
   * Keeps text that does not compile. Offered after a failed compile; answers whether it is
   * saved, and says itself what went wrong when it is not.
   */
  onSave?: (source: string) => Promise<boolean>;
  /** Takes a passage highlighted in the PDF. Offered while the PDF is of the saved source. */
  onDiscuss?: (passage: ApplierLinesRequest) => void;
}

const VIEWS = ["pdf", "latex"] as const;
type View = (typeof VIEWS)[number];
const VIEW_NAMES: Record<View, string> = { pdf: "PDF", latex: "LaTeX" };

/** One LaTeX document: its PDF or its source, Compile and Download. */
export function LatexDocument({
  title,
  source,
  compiled,
  isCurrent = true,
  previousPdfHint = null,
  firstError = null,
  compileLabel = "Compile",
  changedHint = "The PDF does not have your latest changes. Compile to update it.",
  compile,
  maxPages = 1,
  readOnly = false,
  onEdit,
  onSave,
  onDiscuss,
}: LatexDocumentProps) {
  const id = useId();
  const [view, setView] = useState<View>(compiled === null ? "latex" : "pdf");
  const [pdfWasShown, setPdfWasShown] = useState(compiled !== null);
  const [draft, setDraft] = useState(source);
  const [shown, setShown] = useState(compiled);
  /** The source `shown` was made from. Null when that is not known. */
  const [shownSource, setShownSource] = useState(isCurrent ? source : null);
  const [error, setError] = useState(firstError);
  const [savedSource, setSavedSource] = useState(source);
  const [isSaving, setIsSaving] = useState(false);
  const [isCompiling, setIsCompiling] = useState(false);
  const latestDraft = useRef(source);
  const running = useRef<AbortController>(null);
  const editor = useRef<LatexEditorHandle>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const wantedLine = useRef<number>(null);

  useEffect(() => () => running.current?.abort(), []);

  // The editor can only take the focus once its panel is there.
  useEffect(() => {
    if (view !== "latex" || wantedLine.current === null) return;
    editor.current?.goToLine(wantedLine.current);
    wantedLine.current = null;
  });

  const show = (next: View, focus = false): void => {
    setView(next);
    if (next === "pdf") setPdfWasShown(true);
    if (focus) tabs.current?.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus();
  };

  const run = async (): Promise<void> => {
    if (running.current !== null || isSaving) return;
    const controller = new AbortController();
    running.current = controller;
    setIsCompiling(true);
    let outcome: LatexOutcome;
    try {
      outcome = await compile(draft, controller.signal);
    } catch {
      const message = "Holt could not be reached, so nothing was compiled. Try again.";
      outcome = { ok: false, error: { code: "unavailable", message, line: null } };
    }
    if (controller.signal.aborted) return;
    running.current = null;
    setIsCompiling(false);
    if (!outcome.ok) {
      setError(outcome.error);
      return;
    }
    setError(null);
    setShown({ pdf: outcome.pdf, pages: outcome.pages, fileName: outcome.fileName });
    setShownSource(draft);
    setSavedSource(draft);
    // The editor is about to be hidden, and the focus with it.
    if (latestDraft.current === draft) {
      show("pdf", editor.current?.hasFocus());
    }
  };

  const save = async (): Promise<void> => {
    if (onSave === undefined || isSaving || isCompiling) return;
    setIsSaving(true);
    if (await onSave(draft)) setSavedSource(draft);
    setIsSaving(false);
  };

  const changeTab = (event: KeyboardEvent): void => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    show(view === "pdf" ? "latex" : "pdf", true);
  };

  const goToLine = (line: number): void => {
    if (view === "latex") {
      editor.current?.goToLine(line);
      return;
    }
    wantedLine.current = line;
    show("latex");
  };

  const isStale = shown !== null && draft !== shownSource;
  /** The one main action: to compile, or to take the PDF that is ready. */
  const needsCompile = !readOnly && (shown === null || isStale);
  const isTooLong = shown !== null && maxPages !== null && shown.pages > maxPages;
  const name = title.toLowerCase();
  return (
    <section className="latex-document" aria-label={title}>
      <div className="latex-bar">
        <div className="latex-tabs" role="tablist" aria-label={`View of the ${name}`} ref={tabs}>
          {VIEWS.map((entry) => (
            <button
              key={entry}
              type="button"
              role="tab"
              id={`${id}-${entry}-tab`}
              data-view={entry}
              aria-selected={view === entry}
              aria-controls={`${id}-${entry}`}
              tabIndex={view === entry ? 0 : -1}
              onClick={() => show(entry)}
              onKeyDown={changeTab}
            >
              {VIEW_NAMES[entry]}
            </button>
          ))}
        </div>
        <div className="latex-actions">
          {!readOnly && (
            <button
              type="button"
              className={needsCompile ? "btn-primary" : "btn-secondary"}
              aria-disabled={isCompiling}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onClick={() => void run()}
            >
              {isCompiling ? "Compiling…" : compileLabel}
            </button>
          )}
          <button
            type="button"
            className={needsCompile ? "btn-secondary" : "btn-primary"}
            disabled={shown === null}
            onClick={() => shown !== null && download(shown)}
          >
            Download PDF
          </button>
        </div>
      </div>

      {error !== null && (
        <div className="latex-note latex-note--error" role="alert">
          <p>
            <strong>
              {error.code === "tex" ? "This does not compile" : "Not compiled"}
              {error.line === null ? "." : ` (line ${String(error.line)}).`}
            </strong>{" "}
            <span className="latex-message">{error.message}</span>
          </p>
          {error.line !== null && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => goToLine(error.line ?? 1)}
            >
              Go to line {error.line}
            </button>
          )}
          {onSave !== undefined && draft !== savedSource && (
            <button
              type="button"
              className="btn-secondary"
              disabled={isSaving || isCompiling}
              onClick={() => void save()}
            >
              Save without a PDF
            </button>
          )}
        </div>
      )}
      <div role="status">
        {isTooLong && (
          <p className="latex-note latex-note--warn">
            This {name} is {shown.pages} pages long. Keep it to{" "}
            {maxPages === 1 ? "one page" : `${String(maxPages)} pages`}.
          </p>
        )}
        {isStale && (
          <p className="latex-note latex-note--info">
            {shownSource === null && previousPdfHint !== null
              ? previousPdfHint
              : error === null
                ? changedHint
                : "The PDF is from the last version that compiled."}
          </p>
        )}
      </div>

      <div
        role="tabpanel"
        id={`${id}-pdf`}
        aria-labelledby={`${id}-pdf-tab`}
        hidden={view !== "pdf"}
      >
        {shown === null ? (
          <p className="latex-empty">
            There is no PDF yet.{!readOnly && " Compile the document to see it."}
          </p>
        ) : (
          pdfWasShown && (
            <PdfView data={shown.pdf} label={title} onDiscuss={isStale ? undefined : onDiscuss} />
          )
        )}
      </div>
      <div
        role="tabpanel"
        id={`${id}-latex`}
        aria-labelledby={`${id}-latex-tab`}
        hidden={view !== "latex"}
      >
        <LatexEditor
          ref={editor}
          label={`LaTeX source of the ${name}`}
          value={draft}
          readOnly={readOnly}
          errorLine={error?.line ?? null}
          onChange={(next) => {
            latestDraft.current = next;
            setDraft(next);
            onEdit?.(next);
          }}
          onCompile={() => void run()}
        />
      </div>
    </section>
  );
}

function download({ pdf, fileName }: CompiledPdf): void {
  const address = URL.createObjectURL(new Blob([pdf.slice()], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = address;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Some browsers read the address only after the click has been handled.
  setTimeout(() => URL.revokeObjectURL(address), 60_000);
}
