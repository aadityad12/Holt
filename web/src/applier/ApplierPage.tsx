import {
  applierApplicationSchema,
  applierContextSchema,
  applierIndexSchema,
  applierRunSchema,
  applierStatusSchema,
  type ApplierApplication,
  type ApplierContextDocument,
  type ApplierContextIssue,
  type ApplierDraft,
  type ApplierRunReason,
  type ApplierStatus,
} from "@holt/shared";
import { createTwoFilesPatch } from "diff";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  Link,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import type { z } from "zod";
import { ApiResponseError, apiRequest } from "../api.js";
import { DiffView } from "../components/DiffView.js";
import { SafeMarkdown } from "../components/SafeMarkdown.js";

type AuthProps = { onUnauthorized: () => void };
type Editor = ApplierContextDocument & { isNew: boolean };
const API = "/api/applier";
const STATUSES = { drafting: "Drafting", sent: "Sent", closed: "Closed" };

const ERRORS: Record<string, string> = {
  invalid_document: "Use a name ending in .md and a document up to 64 KiB.",
  invalid_application: "Enter a company, role, date and posting up to 64 KiB.",
  invalid_draft: "Enter a resume, cover letter, and all three fields for each choice.",
  library_limit: "Keep up to 32 Markdown files in the library, each up to 64 KiB.",
  empty_context: "Add a context document before drafting.",
  context_invalid: "Some library files cannot be used. Remove or replace the flagged files first.",
  context_too_large:
    "The context library and posting are too large for one draft. Shorten or remove documents.",
  busy: "A drafting run is already active or Holt has reached its session limit.",
  provider_unavailable: "This provider is unavailable for private drafting.",
  not_found: "This item could not be found.",
};

const ISSUES: Record<ApplierContextIssue, string> = {
  too_large: "larger than 64 KiB",
  not_utf8: "not UTF-8 text",
  unsafe: "not a private file Holt can read safely",
  too_many: "over the 32-file limit",
};

const RUN_FAILURES: Record<ApplierRunReason, string> = {
  timeout: "The provider did not finish within 5 minutes.",
  cleanup_unconfirmed:
    "The draft session's cleanup could not be confirmed, so the result was discarded.",
  parse: "The provider's reply was not a usable draft.",
  provider: "The provider run failed. Check the provider's login and try again.",
  too_large: "The context library and posting are too large for one draft.",
  interrupted: "Holt stopped during the draft. Generate a new draft to try again.",
};

/** Warn once the library alone takes this share of what a draft request can carry. */
const SIZE_WARNING = 0.8;

function message(error: unknown): string {
  return (
    (error instanceof ApiResponseError && error.detail && ERRORS[error.detail]) ||
    "Applier could not complete that request."
  );
}

function useApplierData<T>(path: string, schema: z.ZodType<T>, onUnauthorized: () => void) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest(path, { schema, signal: controller.signal, onUnauthorized }).then(
      (next) => {
        if (!controller.signal.aborted) {
          setError("");
          setData(next);
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(message(failure));
      },
    );
    return () => controller.abort();
  }, [path, schema, onUnauthorized, attempt]);
  return { data, setData, error, reload: () => setAttempt((count) => count + 1) };
}

function Loading({ error, retry }: { error: string; retry: () => void }) {
  return error ? (
    <div>
      <p role="alert">{error}</p>
      <button className="btn-secondary" onClick={retry}>
        Retry
      </button>
    </div>
  ) : (
    <p role="status">Loading…</p>
  );
}

function Applications({ onUnauthorized }: AuthProps) {
  const index = useApplierData(API, applierIndexSchema, onUnauthorized);
  const location = useLocation();
  const prefillPosting =
    typeof (location.state as { prefillPosting?: unknown } | null)?.prefillPosting === "string"
      ? (location.state as { prefillPosting: string }).prefillPosting
      : "";
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    try {
      const application = await apiRequest(`${API}/applications`, {
        method: "POST",
        json: Object.fromEntries(fields),
        schema: applierApplicationSchema,
        onUnauthorized,
      });
      void navigate(`/applier/applications/${application.id}`);
    } catch (failure) {
      setError(message(failure));
    } finally {
      setSaving(false);
    }
  }

  if (index.data === undefined) return <Loading error={index.error} retry={index.reload} />;
  return (
    <div className="applier-columns">
      <section className="applier-card">
        <h2>Applications</h2>
        {index.data.applications.length === 0 ? (
          <p>No applications yet.</p>
        ) : (
          <ul className="applier-list">
            {index.data.applications.map((item) => (
              <li key={item.id}>
                <Link to={`applications/${item.id}`}>
                  <strong>{item.role}</strong>
                  <span>{item.company}</span>
                </Link>
                <span className="applier-meta">
                  {STATUSES[item.status]} · <time dateTime={item.date}>{item.date}</time>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="applier-card">
        <h2>New application</h2>
        <form className="applier-form" onSubmit={(event) => void create(event)}>
          <label>
            Company
            <input name="company" required maxLength={160} />
          </label>
          <label>
            Role
            <input name="role" required maxLength={160} />
          </label>
          <label>
            Date
            <input
              name="date"
              required
              type="date"
              defaultValue={new Date().toLocaleDateString("en-CA")}
            />
          </label>
          <label>
            Job posting
            <textarea
              name="posting"
              required
              rows={7}
              maxLength={65536}
              defaultValue={prefillPosting}
              placeholder="Paste the posting text"
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="btn-primary" disabled={saving}>
            Create application
          </button>
        </form>
      </section>
    </div>
  );
}

function Context({ onUnauthorized }: AuthProps) {
  const library = useApplierData(`${API}/context`, applierContextSchema, onUnauthorized);
  const [editor, setEditor] = useState<Editor>();
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [removing, setRemoving] = useState<string>();
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();

  function select(next: Editor) {
    setEditor(next);
    setConfirmDelete(false);
    setFeedback(undefined);
  }

  async function change(method: "PUT" | "DELETE") {
    if (editor === undefined) return;
    if (
      method === "PUT" &&
      editor.isNew &&
      library.data?.documents.some(({ name }) => name === editor.name)
    ) {
      setFeedback({
        error: true,
        text: "A document with that name already exists. Open it to edit.",
      });
      return;
    }
    setSaving(true);
    setFeedback(undefined);
    try {
      const updated = await apiRequest(`${API}/context`, {
        method,
        json: method === "PUT" ? { name: editor.name, text: editor.text } : { name: editor.name },
        schema: applierContextSchema,
        onUnauthorized,
      });
      library.setData(updated);
      setEditor(method === "PUT" ? { ...editor, isNew: false } : undefined);
      setConfirmDelete(false);
      setFeedback({
        error: false,
        text: method === "PUT" ? "Document saved." : "Document removed.",
      });
    } catch (failure) {
      setFeedback({ error: true, text: message(failure) });
    } finally {
      setSaving(false);
    }
  }

  async function removeFlagged(name: string) {
    setSaving(true);
    setFeedback(undefined);
    try {
      library.setData(
        await apiRequest(`${API}/context`, {
          method: "DELETE",
          json: { name },
          schema: applierContextSchema,
          onUnauthorized,
        }),
      );
      setRemoving(undefined);
      setFeedback({ error: false, text: "Document removed." });
    } catch (failure) {
      setFeedback({ error: true, text: message(failure) });
    } finally {
      setSaving(false);
    }
  }

  if (library.data === undefined) return <Loading error={library.error} retry={library.reload} />;
  const { bytes, limit } = library.data.size;
  return (
    <div className="applier-columns">
      <section className="applier-card">
        <h2>Context library</h2>
        <p className="applier-meta">
          Keep your history, projects, skills, and writing instructions in Markdown.
        </p>
        {bytes >= limit ? (
          <p role="alert">
            The library is larger than one draft can carry. Shorten or remove documents before
            drafting.
          </p>
        ) : (
          bytes >= limit * SIZE_WARNING && (
            <p role="status">
              The library uses {Math.round((bytes / limit) * 100)}% of what one draft can carry. A
              long posting may not fit.
            </p>
          )
        )}
        <ul className="applier-list">
          {library.data.documents.map((doc) =>
            "error" in doc ? (
              <li key={doc.name} className="applier-flagged">
                <span>
                  <strong>{doc.name}</strong>{" "}
                  <span role="alert">cannot be used: {ISSUES[doc.error]}.</span>
                </span>
                {removing === doc.name ? (
                  <span className="applier-actions">
                    <button
                      className="btn-secondary"
                      disabled={saving}
                      onClick={() => void removeFlagged(doc.name)}
                    >
                      Remove file
                    </button>
                    <button
                      className="btn-secondary"
                      disabled={saving}
                      onClick={() => setRemoving(undefined)}
                    >
                      Keep file
                    </button>
                  </span>
                ) : (
                  <button
                    className="btn-secondary"
                    disabled={saving}
                    aria-label={`Remove ${doc.name}`}
                    onClick={() => setRemoving(doc.name)}
                  >
                    Remove
                  </button>
                )}
              </li>
            ) : (
              <li key={doc.name}>
                <button
                  className="btn-secondary"
                  disabled={saving}
                  aria-pressed={editor?.name === doc.name && !editor.isNew}
                  onClick={() => select({ ...doc, isNew: false })}
                >
                  {doc.name}
                </button>
              </li>
            ),
          )}
        </ul>
        <button
          className="btn-secondary"
          disabled={saving}
          onClick={() => select({ name: "", text: "", isNew: true })}
        >
          Add document
        </button>
      </section>
      <section className="applier-card">
        <h2>
          {editor === undefined ? "Document editor" : editor.isNew ? "New document" : editor.name}
        </h2>
        {editor === undefined ? (
          <p>Select a document or add one to the library.</p>
        ) : (
          <form
            className="applier-form"
            onSubmit={(event) => {
              event.preventDefault();
              void change("PUT");
            }}
          >
            {editor.isNew && (
              <label>
                Filename
                <input
                  value={editor.name}
                  required
                  maxLength={83}
                  placeholder="projects.md"
                  onChange={(event) => setEditor({ ...editor, name: event.target.value })}
                />
              </label>
            )}
            <label>
              Markdown
              <textarea
                rows={14}
                maxLength={65536}
                value={editor.text}
                onChange={(event) => setEditor({ ...editor, text: event.target.value })}
              />
            </label>
            <div className="applier-actions">
              <button className="btn-primary" disabled={saving}>
                Save document
              </button>
              {!editor.isNew && (
                <button
                  className="btn-secondary"
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDelete(true)}
                >
                  Remove document
                </button>
              )}
            </div>
            {confirmDelete && (
              <div className="applier-actions">
                <span>Remove this file from the library?</span>
                <button
                  className="btn-secondary"
                  type="button"
                  disabled={saving}
                  onClick={() => void change("DELETE")}
                >
                  Remove file
                </button>
                <button
                  className="btn-secondary"
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep file
                </button>
              </div>
            )}
          </form>
        )}
        {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      </section>
    </div>
  );
}

function DraftEditor({
  initial,
  disabled,
  close,
  save,
}: {
  initial: ApplierDraft;
  disabled: boolean;
  close: () => void;
  save: (draft: ApplierDraft) => Promise<void>;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <form
      className="applier-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save(draft);
      }}
    >
      <label>
        Resume Markdown
        <textarea
          required
          rows={12}
          maxLength={65536}
          value={draft.resume}
          onChange={(event) => setDraft({ ...draft, resume: event.target.value })}
        />
      </label>
      <label>
        Cover letter Markdown
        <textarea
          required
          rows={10}
          maxLength={65536}
          value={draft.cover_letter}
          onChange={(event) => setDraft({ ...draft, cover_letter: event.target.value })}
        />
      </label>
      {draft.choices.map((choice, index) => (
        <fieldset className="applier-form" key={index}>
          <legend>Choice {index + 1}</legend>
          {(["document", "item", "reason"] as const).map((field) => (
            <label key={field}>
              {{ document: "Document filename", item: "Item", reason: "Reason" }[field]}
              <input
                required
                maxLength={field === "reason" ? 1200 : field === "item" ? 300 : 160}
                value={choice[field]}
                onChange={(event) => {
                  const choices = draft.choices.map((entry, position) =>
                    position === index ? { ...entry, [field]: event.target.value } : entry,
                  );
                  setDraft({ ...draft, choices });
                }}
              />
            </label>
          ))}
          <button
            className="btn-secondary"
            type="button"
            onClick={() =>
              setDraft({
                ...draft,
                choices: draft.choices.filter((_choice, position) => position !== index),
              })
            }
          >
            Remove choice
          </button>
        </fieldset>
      ))}
      <div className="applier-actions">
        <button
          className="btn-secondary"
          type="button"
          disabled={draft.choices.length >= 20}
          onClick={() =>
            setDraft({
              ...draft,
              choices: [...draft.choices, { document: "", item: "", reason: "" }],
            })
          }
        >
          Add choice
        </button>
        <button className="btn-secondary" disabled={disabled}>
          Save new version
        </button>
        <button className="btn-secondary" type="button" disabled={disabled} onClick={close}>
          Cancel edit
        </button>
      </div>
    </form>
  );
}

function Document({ title, children, path }: { title: string; children: string; path: string }) {
  return (
    <section className="applier-document">
      <div className="applier-actions">
        <h3>{title}</h3>
        <a
          className="page-tab"
          href={`${path}/pdf`}
          aria-label={`Export ${title.toLowerCase()} as PDF`}
        >
          PDF
        </a>
        <a
          className="page-tab"
          href={`${path}/md`}
          aria-label={`Export ${title.toLowerCase()} as Markdown`}
        >
          Markdown
        </a>
      </div>
      <SafeMarkdown>{children}</SafeMarkdown>
    </section>
  );
}

function Compare({ versions }: { versions: ApplierApplication["versions"] }) {
  const [from, setFrom] = useState(versions[1]?.version ?? 1);
  const [to, setTo] = useState(versions[0]?.version ?? 1);
  const before = versions.find(({ version }) => version === from);
  const after = versions.find(({ version }) => version === to);
  const fields = [
    ["Resume", before?.resume, after?.resume],
    ["Cover letter", before?.cover_letter, after?.cover_letter],
    ["Why these choices", choicesText(before?.choices), choicesText(after?.choices)],
  ] as const;
  const options = [...versions].reverse().map(({ version }) => (
    <option key={version} value={version}>
      Version {version}
    </option>
  ));
  return (
    <section className="applier-card">
      <h2>Compare versions</h2>
      <div className="applier-form applier-actions">
        <label>
          From
          <select value={from} onChange={(event) => setFrom(Number(event.target.value))}>
            {options}
          </select>
        </label>
        <label>
          To
          <select value={to} onChange={(event) => setTo(Number(event.target.value))}>
            {options}
          </select>
        </label>
      </div>
      {fields.map(([title, oldText, newText]) => {
        const patch =
          oldText !== newText
            ? createTwoFilesPatch(
                `Version ${from}`,
                `Version ${to}`,
                oldText ?? "",
                newText ?? "",
                "",
                "",
                { timeout: 150 },
              )
            : undefined;
        return (
          <section key={title}>
            <h3>{title}</h3>
            {oldText === newText ? (
              <p>No changes.</p>
            ) : patch === undefined ? (
              <p>This diff is too large to display.</p>
            ) : (
              <DiffView diff={patch} />
            )}
          </section>
        );
      })}
    </section>
  );
}

function choicesText(choices: ApplierDraft["choices"] | undefined): string {
  return (choices ?? [])
    .map(({ document, item, reason }) => `${document}: ${item}\n${reason}`)
    .join("\n\n");
}

function Application({ id, onUnauthorized }: AuthProps & { id: string }) {
  const path = `${API}/applications/${encodeURIComponent(id)}`;
  const application = useApplierData(path, applierApplicationSchema, onUnauthorized);
  const index = useApplierData(API, applierIndexSchema, onUnauthorized);
  const [selected, setSelected] = useState<number>();
  const [provider, setProvider] = useState<string>();
  const [isEditing, setIsEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const latestRun = application.data?.latest_run;

  useEffect(() => {
    if (latestRun?.state !== "running") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await apiRequest(path, {
          schema: applierApplicationSchema,
          onUnauthorized,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        application.setData(next);
        if (next.latest_run?.state !== "running") return;
      } catch (failure) {
        if (controller.signal.aborted) return;
        setError(message(failure));
      }
      timer = setTimeout(() => void poll(), 1800);
    };
    timer = setTimeout(() => void poll(), 1800);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [latestRun?.state, path, onUnauthorized, application.setData]);

  async function mutate(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  const data = application.data;
  if (data === undefined) return <Loading error={application.error} retry={application.reload} />;
  const providers = index.data?.providers ?? [];
  const current = provider ?? providers[0] ?? "";
  const shown = data.versions.find(({ version }) => version === selected) ?? data.versions[0];

  function updateStatus(status: ApplierStatus) {
    void mutate(async () => {
      application.setData(
        await apiRequest(path, {
          method: "PATCH",
          json: { status },
          schema: applierApplicationSchema,
          onUnauthorized,
        }),
      );
    });
  }

  function start() {
    void mutate(async () => {
      const latest = await apiRequest(`${path}/runs`, {
        method: "POST",
        json: { provider: current },
        schema: applierRunSchema,
        onUnauthorized,
      });
      setSelected(undefined);
      application.setData((prior) => prior && { ...prior, latest_run: latest });
    });
  }

  async function save(draft: ApplierDraft) {
    await mutate(async () => {
      const next = await apiRequest(`${path}/versions`, {
        method: "POST",
        json: draft,
        schema: applierApplicationSchema,
        onUnauthorized,
      });
      application.setData(next);
      setSelected(undefined);
      setIsEditing(false);
    });
  }

  return (
    <>
      <section className="applier-card">
        <h2>{data.role}</h2>
        <p className="applier-meta">
          {data.company} · <time dateTime={data.date}>{data.date}</time>
        </p>
        <div className="applier-form applier-actions">
          <label>
            Application status
            <select
              value={data.status}
              disabled={busy}
              onChange={(event) => updateStatus(applierStatusSchema.parse(event.target.value))}
            >
              {Object.entries(STATUSES).map(([value, label]) => (
                <option value={value} key={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {providers.length > 0 && (
            <label>
              Draft provider
              <select
                value={current}
                disabled={busy || latestRun?.state === "running"}
                onChange={(event) => setProvider(event.target.value)}
              >
                {providers.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          )}
          <button
            className="btn-secondary"
            disabled={busy || isEditing || current === "" || latestRun?.state === "running"}
            onClick={start}
          >
            {shown ? "Draft again" : "Generate draft"}
          </button>
        </div>
        {index.error && <p role="alert">{index.error}</p>}
        {index.data && providers.length === 0 && (
          <p>No provider is configured for private drafting.</p>
        )}
        {latestRun?.state === "running" && <p role="status">Drafting with {latestRun.provider}…</p>}
        {latestRun?.state === "failed" && (
          <p role="alert">
            The draft could not be saved.{" "}
            {latestRun.reason === null
              ? "Check the provider and context library, then try again."
              : RUN_FAILURES[latestRun.reason]}
          </p>
        )}
        {latestRun?.state === "interrupted" && (
          <p role="alert">
            Holt stopped or restarted during the draft. Generate a new draft to try again.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
      <div className="applier-columns applier-draft">
        <section className="applier-card">
          <h2>Draft</h2>
          {shown === undefined ? (
            <p>Generate a draft to see the resume and cover letter here.</p>
          ) : (
            <>
              <div className="applier-form applier-actions">
                <label>
                  Version
                  <select
                    value={shown.version}
                    disabled={isEditing}
                    onChange={(event) => setSelected(Number(event.target.value))}
                  >
                    {data.versions.map(({ version, source }) => (
                      <option key={version} value={version}>
                        Version {version} · {source === "agent" ? "Provider draft" : "Owner edit"}
                      </option>
                    ))}
                  </select>
                </label>
                {!isEditing && (
                  <button className="btn-secondary" onClick={() => setIsEditing(true)}>
                    Edit version
                  </button>
                )}
              </div>
              {isEditing ? (
                <DraftEditor
                  key={shown.version}
                  initial={{
                    resume: shown.resume,
                    cover_letter: shown.cover_letter,
                    choices: shown.choices,
                  }}
                  disabled={busy}
                  close={() => setIsEditing(false)}
                  save={save}
                />
              ) : (
                <>
                  <Document title="Resume" path={`${path}/versions/${shown.version}/resume`}>
                    {shown.resume}
                  </Document>
                  <Document
                    title="Cover letter"
                    path={`${path}/versions/${shown.version}/cover_letter`}
                  >
                    {shown.cover_letter}
                  </Document>
                  <section className="applier-document">
                    <h3>Why these choices</h3>
                    {shown.choices.length === 0 && <p>No choices recorded.</p>}
                    <ul className="applier-choices">
                      {shown.choices.map(({ document, item, reason }, position) => (
                        <li key={position}>
                          <strong>{item}</strong> <span className="applier-meta">· {document}</span>
                          {shown.missing_documents.includes(document) && (
                            <p role="alert">Missing context document {document}</p>
                          )}
                          <p>{reason}</p>
                        </li>
                      ))}
                    </ul>
                  </section>
                </>
              )}
            </>
          )}
        </section>
        <section className="applier-card">
          <h2>Posting</h2>
          <div className="applier-posting">{data.posting}</div>
        </section>
      </div>
      {data.versions.length > 1 && (
        // A new version resets the compared pair to the two latest.
        <Compare key={data.versions[0]?.version} versions={data.versions} />
      )}
    </>
  );
}

function ApplicationRoute(props: AuthProps) {
  const { id } = useParams();
  return id === undefined ? null : <Application key={id} id={id} {...props} />;
}

export function ApplierPage(props: AuthProps): ReactNode {
  return (
    <div className="applier-page">
      <h1 className="page-title">Applier</h1>
      <nav className="page-tabs" aria-label="Applier">
        <NavLink to="/applier" end className="page-tab">
          Applications
        </NavLink>
        <NavLink to="/applier/context" className="page-tab">
          Context library
        </NavLink>
      </nav>
      <Routes>
        <Route index element={<Applications {...props} />} />
        <Route path="context" element={<Context {...props} />} />
        <Route path="applications/:id" element={<ApplicationRoute {...props} />} />
        <Route path="*" element={<p>Page not found.</p>} />
      </Routes>
    </div>
  );
}
