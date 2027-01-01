/** Keeps what the owner wrote in a chat for every later chat of its project. */
import type { ContextNote, ProjectRef } from "@holt/shared";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchNotes, putNote, UnauthorizedError } from "../api.js";
import { useFitInput } from "../chat/fit-input.js";
import { AddNoteIcon } from "../components/icons.js";
import { isTooLong, noteFailure, RoomLeft } from "./NoteEditor.js";
import { noteOf } from "./use-notes.js";
import "./context.css";

/** The project of the chat that is shown; null for one without. */
export const NotesProject = createContext<ProjectRef | null>(null);

/** How long the way back is offered. */
const UNDO_MS = 15_000;

/** Goes behind what is there. */
const added = (note: ContextNote, text: string): string =>
  [note.text, text.trim()].filter(Boolean).join("\n\n");

/** The actions under a message of the owner's: `children`, and the one that keeps it. */
export function OwnMessageActions({ text, children }: { text: string; children: ReactNode }) {
  const project = useContext(NotesProject);
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="own-message-actions">
        {children}
        {project === null || open ? null : (
          <button
            type="button"
            className="chat-copy-btn"
            aria-label="Save to project notes"
            title="Save to project notes"
            onClick={() => setOpen(true)}
          >
            <AddNoteIcon />
          </button>
        )}
      </div>
      {project === null || !open ? null : (
        <SaveToNotes project={project} text={text} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function SaveToNotes({
  project,
  text: written,
  onClose,
}: {
  project: ProjectRef;
  text: string;
  onClose: () => void;
}) {
  const scope = `project/${project.id}` as const;
  const input = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(written);
  const [note, setNote] = useState<ContextNote | null>(null);
  /** The note as it was before, and as it is saved. */
  const [saved, setSaved] = useState<{ before: string; now: ContextNote } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const box = useFitInput(input, text, 240);

  const failed = (failure: unknown) => {
    // The page asks for the sign-in itself (apiRequest).
    if (failure instanceof UnauthorizedError) return;
    const { message, note: there } = noteFailure(failure);
    if (there === undefined) return setError(message);
    // Undo would take what came since with it.
    setError(saved === null ? `${message} Try again.` : `${message} Edit it on Context.`);
    setNote(there);
  };
  useEffect(() => {
    const abort = new AbortController();
    void fetchNotes({ signal: abort.signal }).then(
      (notes) => setNote(noteOf(notes, scope)),
      () => {
        if (!abort.signal.aborted) setError("Unable to load the notes. Close this and try again.");
      },
    );
    return () => abort.abort();
  }, [scope]);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    if (saved === null) return undefined;
    const timer = setTimeout(onClose, UNDO_MS);
    return () => clearTimeout(timer);
    // `onClose` is another function each time.
  }, [saved]);

  const put = (next: ContextNote, then: (now: ContextNote) => void) => {
    setBusy(true);
    setError("");
    void putNote(next)
      .then(then, failed)
      .finally(() => setBusy(false));
  };
  const problem =
    error === "" ? null : (
      <p className="error-text" role="alert">
        {error}
      </p>
    );

  if (saved !== null)
    return (
      <div className="save-note-done" role="status">
        <span>Saved to the notes of {project.name}</span>
        <button
          type="button"
          className="btn-quiet"
          disabled={busy}
          onClick={() => put({ ...saved.now, text: saved.before }, onClose)}
        >
          Undo
        </button>
        {problem}
      </div>
    );
  const whole = note === null ? text : added(note, text);
  return (
    <form
      className="save-note"
      onSubmit={(event) => {
        event.preventDefault();
        if (note === null) return;
        put({ ...note, text: whole }, (now) => setSaved({ before: note.text, now }));
      }}
    >
      <label>
        Every chat in {project.name} gets this
        <textarea
          ref={box}
          rows={2}
          value={text}
          readOnly={busy}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {problem}
      <div className="note-actions">
        <button
          type="submit"
          className="btn-primary"
          disabled={busy || note === null || text.trim() === "" || isTooLong(scope, whole)}
        >
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <RoomLeft scope={scope} text={whole} />
      </div>
    </form>
  );
}
