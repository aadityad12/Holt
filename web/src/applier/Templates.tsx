import {
  APPLIER_DOCUMENT_BYTES,
  applierTemplateNameSchema,
  type ApplierContext,
  type ApplierPart,
  type ApplierTemplate,
} from "@holt/shared";
import { useState, type FormEvent } from "react";
import { API, byteLength, errorText, formatKb, type AuthProps } from "./data.js";
import type { LatexOutcome } from "./latex/LatexDocument.js";
import { loadPdf, StoredLatex, type StoredPdf } from "./latex/StoredLatex.js";
import { mayDropChanges, useUnsavedGuard } from "./unsaved.js";

const PARTS: Record<ApplierPart, { title: string; file: string }> = {
  resume: { title: "Resume", file: "resume" },
  cover_letter: { title: "Cover letter", file: "cover-letter" },
};

/** Changes the profile and answers with what it is now. Rejects when nothing was changed. */
export type ChangeProfile = (
  method: string,
  path: string,
  json: unknown,
  signal?: AbortSignal,
) => Promise<ApplierContext>;

/** A name Holt takes, as close to the file's own as it can be. */
function safeName(name: string, part: ApplierPart): string {
  const stem = name
    .replace(/\.tex$/i, "")
    .replace(/[^A-Za-z0-9 ._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 80);
  const safe = `${stem}.tex`;
  return applierTemplateNameSchema.safeParse(safe).success ? safe : `${PARTS[part].file}.tex`;
}

function ChooseTemplate({
  part,
  change,
  onClose,
}: {
  part: ApplierPart;
  change: ChangeProfile;
  onClose: (isSaved: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  useUnsavedGuard(source !== "");
  async function read(file: File | undefined) {
    if (file === undefined) return;
    const text = file.size > APPLIER_DOCUMENT_BYTES * 4 ? undefined : await file.text();
    if (text === undefined) {
      setError(`This file is larger than ${formatKb(APPLIER_DOCUMENT_BYTES)}.`);
    } else if (/[\ufffd\0]/.test(text)) {
      setError("This is not a plain text file in UTF-8. Choose the .tex file, not the PDF.");
    } else {
      setError("");
      setName(file.name);
      setSource(text);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const bytes = byteLength(source);
    if (source.trim() === "") {
      setError("Choose a file or paste its text first.");
      return;
    }
    if (bytes > APPLIER_DOCUMENT_BYTES) {
      setError(
        `This template is ${formatKb(bytes)} and may be up to ${formatKb(APPLIER_DOCUMENT_BYTES)}, so it was not saved.`,
      );
      return;
    }
    setError("");
    setIsSaving(true);
    try {
      await change("PUT", `/templates/${part}`, { name: safeName(name, part), source });
      onClose(true);
    } catch (failure) {
      setError(errorText(failure));
      setIsSaving(false);
    }
  }
  return (
    <form
      className="applier-stack"
      aria-label={`Your own ${PARTS[part].title.toLowerCase()} template`}
      onSubmit={(event) => void submit(event)}
    >
      <label className="applier-field">
        Choose a .tex file
        <input
          className="applier-file"
          type="file"
          accept=".tex,text/x-tex,application/x-tex"
          onChange={(event) => void read(event.target.files?.[0])}
        />
      </label>
      <label className="applier-field">
        Or paste the LaTeX
        <textarea
          className="text-field applier-editor"
          rows={10}
          spellCheck={false}
          value={source}
          onChange={(event) => setSource(event.target.value)}
        />
      </label>
      <p className="field-hint">
        Use one whole document, with your name and contact details in it. Holt takes those from the
        template.
      </p>
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <div className="applier-actions">
        <button className="btn-primary" disabled={isSaving}>
          {isSaving ? "Saving and making the PDF…" : "Save template"}
        </button>
        <button
          type="button"
          className="btn-quiet"
          disabled={isSaving}
          onClick={() => {
            if (source === "" || mayDropChanges()) onClose(false);
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function ViewTemplate({
  part,
  template,
  change,
  onReplace,
  onClose,
  onUnauthorized,
}: AuthProps & {
  part: ApplierPart;
  template: ApplierTemplate;
  change: ChangeProfile;
  onReplace: () => void;
  onClose: () => void;
}) {
  const { title, file } = PARTS[part];
  const [draft, setDraft] = useState(template.source);
  const [isRemoving, setIsRemoving] = useState(false);
  const [error, setError] = useState("");
  const isOwn = template.name !== null;
  const isUnsaved = draft !== template.source;
  useUnsavedGuard(isUnsaved);
  const path = `${API}/templates/${part}`;
  const pdf = (pages: number): StoredPdf => ({
    path: `${path}/pdf`,
    pages,
    fileName: `${file}-template.pdf`,
  });
  /** Holt's own has one page, and its PDF is made when it is asked for. */
  const pages = isOwn ? template.pages : 1;

  async function compile(source: string, signal: AbortSignal): Promise<LatexOutcome> {
    let next: ApplierTemplate;
    try {
      const body = { name: template.name, source };
      next = (await change("PUT", `/templates/${part}`, body, signal)).templates[part];
    } catch (failure) {
      const message = errorText(failure);
      return { ok: false, error: { code: "unavailable", message, line: null } };
    }
    if (next.error !== null) return { ok: false, error: next.error };
    return { ok: true, ...(await loadPdf(pdf(next.pages ?? 1), onUnauthorized, signal)) };
  }
  async function remove() {
    try {
      await change("DELETE", `/templates/${part}`, {});
      onClose();
    } catch (failure) {
      setError(errorText(failure));
    }
  }
  const leave = (then: () => void) => () => {
    if (!isUnsaved || mayDropChanges()) then();
  };
  return (
    <div className="applier-stack">
      <StoredLatex
        title={`${title} template`}
        source={template.source}
        stored={pages === null ? null : pdf(pages)}
        isCurrent={template.error === null}
        previousPdfHint={
          template.error === null ? null : "The PDF is from the last version that compiled."
        }
        firstError={template.error}
        maxPages={part === "resume" ? 1 : null}
        compileLabel="Save and compile"
        changedHint="Your changes are not saved yet."
        readOnly={!isOwn}
        compile={compile}
        onEdit={setDraft}
        onUnauthorized={onUnauthorized}
      />
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      {isRemoving ? (
        <div className="applier-actions" role="alert">
          <p>Remove your template and use Holt&apos;s again?</p>
          <button type="button" className="btn-secondary" onClick={() => void remove()}>
            Remove
          </button>
          <button type="button" className="btn-quiet" onClick={() => setIsRemoving(false)}>
            Keep
          </button>
        </div>
      ) : (
        <div className="applier-actions">
          <button type="button" className="btn-secondary" onClick={leave(onClose)}>
            Close
          </button>
          {isOwn && (
            <button type="button" className="btn-quiet" onClick={leave(onReplace)}>
              Replace
            </button>
          )}
          <a className="btn-quiet" href={`${path}/tex`}>
            Download LaTeX
          </a>
          {isOwn && (
            <button
              type="button"
              className="btn-quiet applier-danger"
              onClick={() => setIsRemoving(true)}
            >
              Remove
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function describe({ name, pages, error }: ApplierTemplate): string {
  if (name === null) return "Using Holt’s template. Choose Use my own to add a .tex file.";
  if (error?.code === "tex") {
    return `${name} does not compile${error.line === null ? "" : ` (line ${error.line})`}. Edit, replace or remove it before preparing a role.`;
  }
  if (error !== null) return `${name}. Holt could not make its PDF when it was saved.`;
  return `${name}, ${pages === 1 ? "1 page" : `${pages} pages`}`;
}

function Template({
  part,
  template,
  change,
  onUnauthorized,
}: AuthProps & { part: ApplierPart; template: ApplierTemplate; change: ChangeProfile }) {
  const [open, setOpen] = useState<"view" | "choose">();
  const { title } = PARTS[part];
  const isBroken = template.error !== null;
  return (
    <li>
      <div>
        <strong>{title}</strong>
        <p className={isBroken ? "applier-error" : "applier-meta"}>{describe(template)}</p>
      </div>
      {open === undefined && (
        <span className="applier-confirm">
          <button
            type="button"
            className="btn-quiet"
            aria-label={`View the ${title.toLowerCase()} template`}
            onClick={() => setOpen("view")}
          >
            {template.name === null ? "View" : "View or edit"}
          </button>
          {template.name === null && (
            <button
              type="button"
              className="btn-secondary"
              aria-label={`Use my own ${title.toLowerCase()} template`}
              onClick={() => setOpen("choose")}
            >
              Use my own
            </button>
          )}
        </span>
      )}
      {open === "choose" && (
        <div className="applier-template">
          <ChooseTemplate
            part={part}
            change={change}
            onClose={(isSaved) => setOpen(isSaved || template.name !== null ? "view" : undefined)}
          />
        </div>
      )}
      {open === "view" && (
        <div className="applier-template">
          <ViewTemplate
            part={part}
            template={template}
            change={change}
            onReplace={() => setOpen("choose")}
            onClose={() => setOpen(undefined)}
            onUnauthorized={onUnauthorized}
          />
        </div>
      )}
    </li>
  );
}

/** The LaTeX layout of the two documents: Holt's own until the owner sets theirs. */
export function Templates({
  templates,
  change,
  onUnauthorized,
}: AuthProps & { templates: ApplierContext["templates"]; change: ChangeProfile }) {
  return (
    <section className="applier-panel applier-stack" aria-labelledby="templates-heading">
      <h2 id="templates-heading">Templates</h2>
      <p className="field-hint">
        The LaTeX layout of your documents. Prepare writes new text for each role and never changes
        the layout.
      </p>
      <ul className="applier-files">
        {(["resume", "cover_letter"] as const).map((part) => (
          <Template
            key={part}
            part={part}
            template={templates[part]}
            change={change}
            onUnauthorized={onUnauthorized}
          />
        ))}
      </ul>
    </section>
  );
}
