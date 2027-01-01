/**
 * One note of the owner's, edited where it stands. Save and Cancel are there only while it is
 * changed, and leaving the page then asks first.
 */
import {
  contextLimit,
  contextNoteResponseSchema,
  type ContextNote,
  type ContextScope,
} from "@holt/shared";
import { useId, useRef, useState, type ReactNode } from "react";
import { ApiResponseError, putNote, UnauthorizedError } from "../api.js";
import { useUnsavedGuard } from "../applier/unsaved.js";
import { useFitInput } from "../chat/fit-input.js";
import "./context.css";

const EXAMPLES = {
  about: "For example: I teach beginners and work in Pacific time.",
  work: "For example: Lead with the answer. Say which tests ran.",
  project: "For example: Dates are stored in UTC. An end date is not included.",
};

/** What is left of a note's room, said only when it runs short. */
export function RoomLeft({ scope, text }: { scope: ContextScope; text: string }) {
  const limit = contextLimit(scope);
  const left = limit - new TextEncoder().encode(text.trim()).length;
  if (left > limit / 5) return null;
  return (
    <span className={left < 0 ? "note-room error-text" : "note-room"} role="status">
      {left < 0 ? `Too long: take out about ${-left} characters` : `About ${left} characters left`}
    </span>
  );
}

export const isTooLong = (scope: ContextScope, text: string): boolean =>
  new TextEncoder().encode(text.trim()).length > contextLimit(scope);

/** What the server said, and the note that is there now when somebody changed it meanwhile. */
export function noteFailure(error: unknown): { message: string; note?: ContextNote } {
  if (!(error instanceof ApiResponseError)) return { message: "Not saved. Try again." };
  const there = contextNoteResponseSchema.safeParse(error.body);
  return {
    message: error.detail ?? "Not saved. Try again.",
    ...(error.status === 409 && there.success ? { note: there.data.note } : {}),
  };
}

export function NoteEditor({
  note,
  title,
  audience,
  autoFocus = false,
  onSaved,
  onUnauthorized,
}: {
  note: ContextNote;
  title: ReactNode;
  /** Which chats get it. */
  audience: string;
  autoFocus?: boolean;
  onSaved: (note: ContextNote) => void;
  onUnauthorized: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [there, setThere] = useState<ContextNote | null>(null);
  const text = typed ?? note.text;
  const changed = typed !== null && typed !== note.text;
  useUnsavedGuard(changed);
  const box = useFitInput(input, text, 600);
  const done = () => {
    setTyped(null);
    setThere(null);
    setError("");
  };
  const save = () => {
    setBusy(true);
    setError("");
    void putNote({ ...note, text, rev: (there ?? note).rev })
      .then(
        (saved) => {
          onSaved(saved);
          done();
        },
        (failure: unknown) => {
          if (failure instanceof UnauthorizedError) return onUnauthorized();
          const { message, note: current } = noteFailure(failure);
          setError(message);
          if (current !== undefined) setThere(current);
        },
      )
      .finally(() => setBusy(false));
  };
  const scope = note.scope;
  return (
    <section className="note">
      <h2 id={`${id}-title`}>{title}</h2>
      <p id={`${id}-who`} className="field-hint">
        {audience}
      </p>
      <textarea
        ref={box}
        rows={2}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-who`}
        placeholder={EXAMPLES[scope === "about" || scope === "work" ? scope : "project"]}
        value={text}
        autoFocus={autoFocus}
        readOnly={busy}
        onChange={(event) => setTyped(event.target.value)}
      />
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {there === null ? null : (
        <div className="note-there">
          <p>{there.text === "" ? "It is empty now." : "It says now:"}</p>
          {there.text === "" ? null : <pre className="chat-pre">{there.text}</pre>}
          <p>Save puts yours in its place. Cancel keeps what is there.</p>
        </div>
      )}
      {changed ? (
        <div className="note-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={busy || isTooLong(scope, text)}
            onClick={save}
          >
            {busy ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            className="btn-quiet"
            disabled={busy}
            onClick={() => {
              if (there !== null) onSaved(there);
              done();
            }}
          >
            Cancel
          </button>
          <RoomLeft scope={scope} text={text} />
        </div>
      ) : null}
    </section>
  );
}
