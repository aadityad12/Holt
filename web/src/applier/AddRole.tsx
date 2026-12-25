import {
  APPLIER_DOCUMENT_BYTES,
  applierApplicationSchema,
  applierDuplicateSchema,
  type ApplierApplication,
  type ApplierDuplicate,
} from "@holt/shared";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, apiRequest } from "../api.js";
import { AddLinks } from "./AddLinks.js";
import { API, errorText, roleTitle, STAGE_LABELS, today, type AuthProps } from "./data.js";

const TOO_LONG = "This posting is longer than 64 KB. Paste only the job description.";

const WAYS = { links: "From links", text: "Paste the text" } as const;
type Way = keyof typeof WAYS;

export interface NewRole {
  link: string;
  posting: string;
}

/** New roles: from links that Holt reads, or from one posting the owner copied. */
export function AddRole({
  initial,
  onAdded,
  onLinkAdded,
  onCancel,
  onUnauthorized,
}: AuthProps & {
  initial: NewRole;
  onAdded: (role: ApplierApplication) => void;
  /** One of several links became a role. The form stays, to show how the others go. */
  onLinkAdded: (role: ApplierApplication) => void;
  onCancel: () => void;
}) {
  const [way, setWay] = useState<Way>(initial.posting === "" ? "links" : "text");
  return (
    <section className="applier-panel applier-stack" aria-labelledby="add-role">
      <div className="applier-panel-head">
        <h2 id="add-role">Add roles</h2>
        <div className="applier-switch" role="group" aria-label="How to add">
          {(["links", "text"] as const).map((key) => (
            <button key={key} type="button" aria-pressed={way === key} onClick={() => setWay(key)}>
              {WAYS[key]}
            </button>
          ))}
        </div>
      </div>
      {/* Both stay, so that looking at the other one loses nothing. */}
      <div hidden={way !== "links"}>
        <AddLinks
          initial={initial.link}
          onAdded={onLinkAdded}
          onClose={onCancel}
          onUnauthorized={onUnauthorized}
        />
      </div>
      <div hidden={way !== "text"}>
        <AddText
          initial={initial.posting === "" ? { link: "", posting: "" } : initial}
          onAdded={onAdded}
          onCancel={onCancel}
          onUnauthorized={onUnauthorized}
        />
      </div>
    </section>
  );
}

function AddText({
  initial,
  onAdded,
  onCancel,
  onUnauthorized,
}: AuthProps & {
  initial: NewRole;
  onAdded: (role: ApplierApplication) => void;
  onCancel: () => void;
}) {
  const [fields, setFields] = useState({ ...initial, company: "", role: "" });
  const [duplicate, setDuplicate] = useState<ApplierDuplicate>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const set = (change: Partial<typeof fields>) => {
    setFields({ ...fields, ...change });
    setDuplicate(undefined);
  };

  async function save(allowDuplicate: boolean) {
    if (fields.posting.length > APPLIER_DOCUMENT_BYTES) {
      setError(TOO_LONG);
      return;
    }
    setSaving(true);
    setError("");
    try {
      onAdded(
        await apiRequest(`${API}/applications`, {
          method: "POST",
          json: { ...fields, date: today(), allow_duplicate: allowDuplicate },
          schema: applierApplicationSchema,
          onUnauthorized,
        }),
      );
    } catch (failure) {
      const known =
        failure instanceof ApiResponseError
          ? applierDuplicateSchema.safeParse(failure.body).data
          : undefined;
      if (known === undefined) setError(errorText(failure));
      else setDuplicate(known.duplicate);
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void save(false);
  }

  return (
    <form className="applier-stack" onSubmit={submit} aria-label="Add a role">
      <label className="applier-field">
        Link to the posting
        <input
          className="text-field"
          type="url"
          inputMode="url"
          placeholder="https://"
          value={fields.link}
          onChange={(event) => set({ link: event.target.value })}
        />
      </label>
      <label className="applier-field">
        Text of the posting
        <textarea
          className="text-field"
          required
          rows={8}
          aria-describedby="add-role-hint"
          value={fields.posting}
          onChange={(event) => set({ posting: event.target.value })}
        />
      </label>
      <p className="field-hint" id="add-role-hint">
        Copy the whole posting from its page and paste it here. Holt keeps the link for you and does
        not open it.
      </p>
      <div className="applier-field-row">
        <label className="applier-field">
          Company (optional)
          <input
            className="text-field"
            maxLength={160}
            value={fields.company}
            onChange={(event) => set({ company: event.target.value })}
          />
        </label>
        <label className="applier-field">
          Role (optional)
          <input
            className="text-field"
            maxLength={160}
            value={fields.role}
            onChange={(event) => set({ role: event.target.value })}
          />
        </label>
      </div>
      <p className="field-hint">Leave these empty and Prepare fills them in from the posting.</p>
      {duplicate && (
        <div className="applier-verdict" data-verdict="unclear" role="alert">
          <p>
            <strong>You may already have this role:</strong>{" "}
            <Link to={`/applier/roles/${duplicate.id}`}>
              {roleTitle(duplicate)}
              {duplicate.company && ` at ${duplicate.company}`}
            </Link>{" "}
            ({STAGE_LABELS[duplicate.status]}).
          </p>
        </div>
      )}
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <div className="applier-actions">
        {duplicate ? (
          <button
            type="button"
            className="btn-primary"
            disabled={saving}
            onClick={() => void save(true)}
          >
            Add it anyway
          </button>
        ) : (
          <button className="btn-primary" disabled={saving}>
            {saving ? "Adding…" : "Add role"}
          </button>
        )}
        <button type="button" className="btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
