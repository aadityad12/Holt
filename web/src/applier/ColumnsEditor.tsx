import {
  APPLIER_COLUMN_LABEL_CHARS,
  applierIndexSchema,
  type ApplierColumn,
  type ApplierIndex,
} from "@holt/shared";
import { useState, type FormEvent } from "react";
import { apiRequest } from "../api.js";
import { API, columnLabel, errorText, type AuthProps } from "./data.js";

/** Which columns the tracker shows and in what order, and the owner's own ones. */
export function ColumnsEditor({
  columns,
  onIndex,
  onClose,
  onUnauthorized,
}: AuthProps & {
  columns: readonly ApplierColumn[];
  onIndex: (next: ApplierIndex) => void;
  onClose: () => void;
}) {
  const [label, setLabel] = useState("");
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const shown = columns.filter((column) => column.shown);
  const hidden = columns.filter((column) => !column.shown);
  const ids = shown.map(({ id }) => id);

  async function send(method: string, path: string, json: unknown): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      onIndex(
        await apiRequest(`${API}/columns${path}`, {
          method,
          json,
          schema: applierIndexSchema,
          onUnauthorized,
        }),
      );
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const show = (next: string[]) => void send("PUT", "", { shown: next });
  function move(at: number, by: number) {
    const next = [...ids];
    next.splice(at + by, 0, ...next.splice(at, 1));
    show(next);
  }
  async function add(event: FormEvent) {
    event.preventDefault();
    if (await send("POST", "", { label })) setLabel("");
  }
  const deleteButton = (column: ApplierColumn) =>
    column.label === null ? null : deleting === column.id ? (
      <span className="applier-confirm">
        Delete it with its text?
        <button
          type="button"
          className="btn-quiet applier-danger"
          disabled={busy}
          onClick={() => void send("DELETE", `/${encodeURIComponent(column.id)}`, {})}
        >
          Delete
        </button>
        <button type="button" className="btn-quiet" onClick={() => setDeleting(undefined)}>
          Keep
        </button>
      </span>
    ) : (
      <button
        type="button"
        className="btn-quiet"
        aria-label={`Delete the column ${column.label}`}
        onClick={() => setDeleting(column.id)}
      >
        Delete
      </button>
    );

  return (
    <section className="applier-panel applier-stack" aria-labelledby="columns-heading">
      <h2 id="columns-heading">Columns</h2>
      <ol className="applier-column-list">
        {shown.map((column, at) => {
          const name = columnLabel(column);
          return (
            <li key={column.id}>
              <span className="applier-column-name">{name}</span>
              <button
                type="button"
                className="applier-icon-btn"
                aria-label={`Move ${name} earlier`}
                disabled={busy || at === 0}
                onClick={() => move(at, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="applier-icon-btn"
                aria-label={`Move ${name} later`}
                disabled={busy || at === shown.length - 1}
                onClick={() => move(at, 1)}
              >
                ↓
              </button>
              {column.id !== "role" && (
                <button
                  type="button"
                  className="btn-quiet"
                  aria-label={`Hide the column ${name}`}
                  disabled={busy}
                  onClick={() => show(ids.filter((id) => id !== column.id))}
                >
                  Hide
                </button>
              )}
              {deleteButton(column)}
            </li>
          );
        })}
      </ol>
      {hidden.length > 0 && (
        <>
          <h3>Not shown</h3>
          <ul className="applier-column-list">
            {hidden.map((column) => (
              <li key={column.id}>
                <span className="applier-column-name">{columnLabel(column)}</span>
                <button
                  type="button"
                  className="btn-quiet"
                  aria-label={`Show the column ${columnLabel(column)}`}
                  disabled={busy}
                  onClick={() => show([...ids, column.id])}
                >
                  Show
                </button>
                {deleteButton(column)}
              </li>
            ))}
          </ul>
        </>
      )}
      <form className="applier-inline-form" onSubmit={(event) => void add(event)}>
        <label className="applier-field">
          New text column
          <input
            className="text-field"
            required
            maxLength={APPLIER_COLUMN_LABEL_CHARS}
            placeholder="For example: Contact"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <button className="btn-secondary" disabled={busy || label.trim() === ""}>
          Add column
        </button>
      </form>
      {error && (
        <p className="applier-error" role="alert">
          {error}
        </p>
      )}
      <div className="applier-actions">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Done
        </button>
      </div>
    </section>
  );
}
