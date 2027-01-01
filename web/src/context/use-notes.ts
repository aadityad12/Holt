import type { ContextNote, ContextScope } from "@holt/shared";
import { useCallback, useEffect, useState } from "react";
import { fetchNotes, UnauthorizedError } from "../api.js";

export interface NotesState {
  /** null until they are loaded. */
  notes: readonly ContextNote[] | null;
  failed: boolean;
  /** Shows a note just saved. */
  put: (note: ContextNote) => void;
  retry: () => void;
}

export const noteOf = (notes: readonly ContextNote[], scope: ContextScope): ContextNote =>
  notes.find((note) => note.scope === scope) ?? { scope, text: "", rev: 0 };

/** The owner's notes for the models they chat with. */
export function useNotes(onUnauthorized: () => void): NotesState {
  const [notes, setNotes] = useState<readonly ContextNote[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void fetchNotes({ signal: abort.signal }).then(
      (loaded) => {
        if (!abort.signal.aborted) setNotes(loaded);
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        if (error instanceof UnauthorizedError) onUnauthorized();
        else setFailed(true);
      },
    );
    return () => abort.abort();
  }, [onUnauthorized, attempt]);
  const put = useCallback((note: ContextNote) => {
    setNotes((all) => [...(all ?? []).filter(({ scope }) => scope !== note.scope), note]);
  }, []);
  const retry = useCallback(() => {
    setFailed(false);
    setAttempt((value) => value + 1);
  }, []);
  return { notes, failed, put, retry };
}
