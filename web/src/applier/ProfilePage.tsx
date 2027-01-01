import {
  APPLIER_FACT_CHARS,
  APPLIER_PROFILE_FILE_BYTES,
  applierContextSchema,
  applierDocumentNameSchema,
  type ApplierContext,
  type ApplierContextDocument,
  type ApplierDocumentUse,
} from "@holt/shared";
import { useId, useState, type FormEvent } from "react";
import { apiRequest } from "../api.js";
import {
  API,
  byteLength,
  errorText,
  formatKb,
  ISSUES,
  useApplierData,
  type AuthProps,
} from "./data.js";
import { Loading } from "./parts.js";
import { Templates, type ChangeProfile } from "./Templates.js";
import { useUnsavedGuard } from "./unsaved.js";

const USES: Record<ApplierDocumentUse, { title: string; hint: string; file: string }> = {
  about: {
    title: "Experience",
    hint: "Your facts: work, projects, skills, studies. Prepare may only claim what is written here.",
    file: "about-me",
  },
  instructions: {
    title: "Instructions",
    hint: "How to write: tone, length, what to stress or leave out. Never used as a fact about you.",
    file: "instructions",
  },
};
/** Say so once the profile takes this share of what one request can carry. */
const SIZE_WARNING = 0.8;

type Save = (method: string, path: string, json: unknown) => Promise<string | undefined>;

const SECTIONS = [
  ["facts-heading", "Key facts"],
  ["about-heading", USES.about.title],
  ["instructions-heading", USES.instructions.title],
  ["templates-heading", "Templates"],
] as const;

/**
 * Buttons, not `#` links: a link would add to the history and set off the unsaved-changes
 * question, though nothing is left.
 */
function SectionJumps() {
  function jump(id: string) {
    const heading = document.getElementById(id);
    if (heading === null) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView?.({ block: "start" });
  }
  return (
    <nav className="applier-jumps" aria-label="Profile sections">
      {SECTIONS.map(([id, title]) => (
        <button key={id} type="button" className="btn-secondary" onClick={() => jump(id)}>
          {title}
        </button>
      ))}
    </nav>
  );
}

/** One line of text that wraps where an input would cut it off. It never holds a line break. */
function WrappingField({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="applier-field">
      <label htmlFor={id}>{label}</label>
      {/* The copy in `data-value` gives the box its height. */}
      <div className="applier-grow" data-value={value || placeholder}>
        <textarea
          id={id}
          className="text-field"
          rows={1}
          maxLength={APPLIER_FACT_CHARS}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/g, " "))}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
      </div>
    </div>
  );
}

function Facts({ facts, save }: { facts: ApplierContext["facts"]; save: Save }) {
  const [draft, setDraft] = useState(facts);
  const [state, setState] = useState<{ error?: string; saved?: boolean; saving?: boolean }>({});
  const isDirty =
    draft.work_authorization !== facts.work_authorization ||
    draft.degree !== facts.degree ||
    draft.graduation !== facts.graduation;
  useUnsavedGuard(isDirty);
  const set = (change: Partial<typeof facts>) => {
    setDraft({ ...draft, ...change });
    setState({});
  };
  async function submit(event: FormEvent) {
    event.preventDefault();
    setState({ saving: true });
    const error = await save("PUT", "/profile", draft);
    setState(error === undefined ? { saved: true } : { error });
  }
  return (
    <form
      className="applier-panel applier-stack"
      aria-labelledby="facts-heading"
      onSubmit={(event) => void submit(event)}
    >
      <h2 id="facts-heading">Your key facts</h2>
      <p className="field-hint">
        Holt checks these against each job posting to find dealbreakers. That first check sees only
        these facts and the posting.
      </p>
      <WrappingField
        label="Work authorization"
        placeholder="For example: citizen, or needs a visa from 2028"
        value={draft.work_authorization}
        onChange={(work_authorization) => set({ work_authorization })}
      />
      <div className="applier-field-row">
        <WrappingField
          label="Degree"
          placeholder="For example: BSc in Physics"
          value={draft.degree}
          onChange={(degree) => set({ degree })}
        />
        <label className="applier-field">
          Graduation month
          <input
            className="text-field"
            type="month"
            placeholder="YYYY-MM"
            pattern="\d{4}-(0[1-9]|1[0-2])"
            value={draft.graduation}
            onChange={(event) => set({ graduation: event.target.value })}
          />
        </label>
      </div>
      {state.error && (
        <p className="applier-error" role="alert">
          {state.error}
        </p>
      )}
      <div className="applier-actions">
        <button className="btn-primary" disabled={state.saving}>
          Save facts
        </button>
        <span role="status">{state.saved ? "Saved." : ""}</span>
      </div>
    </form>
  );
}

type Draft = ApplierContextDocument & { isNew: boolean };

function Editor({
  initial,
  names,
  save,
  onClose,
}: {
  initial: Draft;
  names: readonly string[];
  save: Save;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState<"remove" | "discard">();
  const bytes = byteLength(draft.text);
  const isTooLarge = bytes > APPLIER_PROFILE_FILE_BYTES;
  const isChanged = draft.text !== initial.text || draft.use !== initial.use;
  useUnsavedGuard(isChanged);

  async function send(method: "PUT" | "DELETE", json: unknown) {
    setSaving(true);
    const failure = await save(method, "/context", json);
    setSaving(false);
    if (failure === undefined) onClose();
    else setError(failure);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const typed = draft.name.trim();
    const name = /\.md$/.test(typed) ? typed : `${typed}.md`;
    if (!applierDocumentNameSchema.safeParse(name).success) {
      setError("Use letters, numbers, spaces, dots or dashes in the name, up to 80 characters.");
    } else if (draft.isNew && names.includes(name)) {
      setError(`There is already a file called ${name}. Choose another name.`);
    } else if (isTooLarge) {
      setError(
        `This text is ${formatKb(bytes)} and one file holds up to ${formatKb(APPLIER_PROFILE_FILE_BYTES)}, so it was not saved. Split it into two files or shorten it.`,
      );
    } else {
      setError("");
      void send("PUT", { name, text: draft.text, use: draft.use });
    }
  }

  return (
    <form className="applier-stack" onSubmit={submit}>
      {draft.isNew && (
        <label className="applier-field">
          Name
          <input
            className="text-field"
            required
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
        </label>
      )}
      <label className="applier-field">
        {draft.isNew ? "Text" : draft.name}
        <textarea
          className="text-field applier-editor"
          rows={18}
          autoFocus
          aria-describedby="profile-size"
          value={draft.text}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
        />
      </label>
      <p className={isTooLarge ? "applier-error" : "field-hint"} id="profile-size">
        {formatKb(bytes)} of {formatKb(APPLIER_PROFILE_FILE_BYTES)}. Plain text or Markdown.
      </p>
      {!draft.isNew && (
        <label className="applier-field applier-use">
          Use it as
          <select
            className="text-field"
            value={draft.use}
            onChange={(event) =>
              setDraft({ ...draft, use: event.target.value as ApplierDocumentUse })
            }
          >
            <option value="about">{USES.about.title}</option>
            <option value="instructions">{USES.instructions.title}</option>
          </select>
        </label>
      )}
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      {asking === undefined ? (
        <div className="applier-actions">
          <button className="btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            className="btn-quiet"
            onClick={() => (isChanged ? setAsking("discard") : onClose())}
          >
            Close
          </button>
          {!draft.isNew && (
            <button
              type="button"
              className="btn-quiet applier-danger"
              onClick={() => setAsking("remove")}
            >
              Remove file
            </button>
          )}
        </div>
      ) : (
        <div className="applier-actions" role="alert">
          <p>{asking === "remove" ? "Remove this file for good?" : "Close without saving?"}</p>
          <button
            type="button"
            className="btn-secondary"
            disabled={saving}
            onClick={() =>
              asking === "discard" ? onClose() : void send("DELETE", { name: initial.name })
            }
          >
            {asking === "remove" ? "Remove" : "Close without saving"}
          </button>
          <button type="button" className="btn-quiet" onClick={() => setAsking(undefined)}>
            Go back
          </button>
        </div>
      )}
    </form>
  );
}

function Documents({
  use,
  documents,
  save,
}: {
  use: ApplierDocumentUse;
  documents: ApplierContext["documents"];
  save: Save;
}) {
  const [open, setOpen] = useState<Draft>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState("");
  const { title, hint, file } = USES[use];
  const names = documents.map(({ name }) => name);
  const own = documents.filter((entry) => entry.use === use);
  async function remove(name: string) {
    setError((await save("DELETE", "/context", { name })) ?? "");
    setRemoving(undefined);
  }
  return (
    <section className="applier-panel applier-stack" aria-labelledby={`${use}-heading`}>
      <h2 id={`${use}-heading`}>{title}</h2>
      <p className="field-hint">{hint}</p>
      {open ? (
        <Editor
          key={open.name}
          initial={open}
          names={names}
          save={save}
          onClose={() => setOpen(undefined)}
        />
      ) : (
        <>
          {own.length === 0 ? (
            <p>Nothing here yet.</p>
          ) : (
            <ul className="applier-files">
              {own.map((entry) =>
                "error" in entry ? (
                  <li key={entry.name}>
                    <div>
                      <strong>{entry.name}</strong>
                      <p className="applier-error">Cannot be used: {ISSUES[entry.error]}.</p>
                    </div>
                    {removing === entry.name ? (
                      <span className="applier-confirm">
                        Remove it for good?
                        <button
                          type="button"
                          className="btn-quiet applier-danger"
                          onClick={() => void remove(entry.name)}
                        >
                          Remove
                        </button>
                        <button
                          type="button"
                          className="btn-quiet"
                          onClick={() => setRemoving(undefined)}
                        >
                          Keep
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn-quiet"
                        aria-label={`Remove ${entry.name}`}
                        onClick={() => setRemoving(entry.name)}
                      >
                        Remove
                      </button>
                    )}
                  </li>
                ) : (
                  <li key={entry.name}>
                    <div>
                      <strong>{entry.name}</strong>
                      <p className="applier-meta">{formatKb(byteLength(entry.text))}</p>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      aria-label={`Edit ${entry.name}`}
                      onClick={() => setOpen({ ...entry, isNew: false })}
                    >
                      Edit
                    </button>
                  </li>
                ),
              )}
            </ul>
          )}
          {error && (
            <p className="applier-error" role="alert">
              {error}
            </p>
          )}
          <div className="applier-actions">
            <button
              type="button"
              className={own.length === 0 ? "btn-primary" : "btn-secondary"}
              onClick={() =>
                setOpen({
                  name: names.includes(`${file}.md`) ? "" : file,
                  text: "",
                  use,
                  isNew: true,
                })
              }
            >
              {own.length === 0 ? `Write ${title}` : "Add a file"}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function ProfilePage({ onUnauthorized }: AuthProps) {
  const page = useApplierData(`${API}/context`, applierContextSchema, onUnauthorized);
  if (page.data === undefined) return <Loading error={page.error} retry={page.reload} />;
  const { facts, documents, templates, size } = page.data;
  const change: ChangeProfile = async (method, path, json, signal) => {
    const next = await apiRequest(`${API}${path}`, {
      method,
      json,
      schema: applierContextSchema,
      onUnauthorized,
      ...(signal === undefined ? {} : { signal }),
    });
    page.setData(next);
    return next;
  };
  const save: Save = async (method, path, json) => {
    try {
      await change(method, path, json);
      return undefined;
    } catch (failure) {
      return errorText(failure);
    }
  };
  const share = Math.round((size.bytes / size.limit) * 100);
  return (
    <div className="applier-stack applier-profile">
      {size.bytes >= size.limit ? (
        <p className="applier-verdict" data-verdict="dealbreaker" role="alert">
          My profile is too large to send to a model, so Prepare is refused. Shorten it or remove a
          file. Nothing was cut.
        </p>
      ) : (
        size.bytes >= size.limit * SIZE_WARNING && (
          <p className="applier-verdict" data-verdict="unclear" role="status">
            My profile uses {share}% of what one request can carry. A long posting may not fit
            beside it.
          </p>
        )
      )}
      <p>
        Fill in your key facts first, then Experience. Instructions and your own templates are
        optional.
      </p>
      <SectionJumps />
      <Facts facts={facts} save={save} />
      <Documents use="about" documents={documents} save={save} />
      <Documents use="instructions" documents={documents} save={save} />
      <Templates templates={templates} change={change} onUnauthorized={onUnauthorized} />
    </div>
  );
}
