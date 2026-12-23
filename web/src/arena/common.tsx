import type { ArenaMatchDetailDto } from "@holt/shared";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { arenaRefusal, cancelArenaMatch, UnauthorizedError } from "../api.js";

export interface AuthProps {
  onUnauthorized: () => void;
}

/** How often a page asks again while a match runs. */
export const ARENA_POLL_MS = 4000;

/** What went wrong, for the owner: the known refusals in plain words, else the server's message. */
export function refusalText(failure: unknown, fallback: string): string {
  const refusal = arenaRefusal(failure);
  switch (refusal?.error) {
    case "match_in_progress":
      return "Another match is running. Start this one when it has ended.";
    case "runner_unavailable":
      return "Matches are not turned on in this Holt’s server yet.";
    case "match_not_running":
      return "This match has already ended.";
    default:
      return refusal?.message ?? fallback;
  }
}

export interface Loaded<T> {
  data: T | undefined;
  /** The last failure. `data` may still hold an earlier answer. */
  failure: unknown;
  reload: () => void;
  setData: (data: T) => void;
}

/**
 * Loads when `load` changes and on `reload`, and keeps asking while `active` says the answer
 * is still changing. A failed poll keeps the last answer and is tried again.
 */
export function useLoad<T>(
  load: (signal: AbortSignal) => Promise<T>,
  active: (data: T) => boolean = never,
): Loaded<T> {
  const [state, setState] = useState<{ source: unknown; data?: T; failure?: unknown }>({
    source: load,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: T | undefined;
    const ask = () => {
      void load(signal).then(
        (data) => {
          if (signal.aborted) return;
          last = data;
          setState({ source: load, data });
          if (active(data)) timer = setTimeout(ask, ARENA_POLL_MS);
        },
        (failure: unknown) => {
          if (signal.aborted || failure instanceof UnauthorizedError) return;
          setState((now) =>
            now.source === load ? { ...now, failure } : { source: load, failure },
          );
          if (last !== undefined) timer = setTimeout(ask, ARENA_POLL_MS);
        },
      );
    };
    ask();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load, active, attempt]);
  const reload = useCallback(() => setAttempt((count) => count + 1), []);
  const setData = useCallback((data: T) => setState({ source: load, data }), [load]);
  // An answer to an earlier question, such as another match, is not shown.
  const current = state.source === load ? state : undefined;
  return { data: current?.data, failure: current?.failure, reload, setData };
}

const never = () => false;

export function Loading({ children }: { children: ReactNode }) {
  return (
    <p className="arena-note" role="status">
      {children}
    </p>
  );
}

export function LoadFailure({
  failure,
  fallback,
  onRetry,
}: {
  failure: unknown;
  fallback: string;
  onRetry: () => void;
}) {
  return (
    <div className="card arena-failure" role="alert">
      <p>{refusalText(failure, fallback)}</p>
      <button type="button" className="btn-secondary" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** Shown over an answer that could not be refreshed. */
export function StaleNotice({ failure }: { failure: unknown }) {
  return failure === undefined ? null : (
    <div className="feed-notice" role="status">
      <p>Couldn’t refresh. Trying again.</p>
    </div>
  );
}

/** Cancel, then a second step that says what cancelling does. */
export function CancelMatch({
  matchId,
  onUnauthorized,
  onCancelled,
  onEnded,
}: AuthProps & {
  matchId: string;
  onCancelled: (match: ArenaMatchDetailDto) => void;
  /** The match had already ended. */
  onEnded: () => void;
}) {
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const keep = useRef<HTMLButtonElement | null>(null);
  const ask = useRef<HTMLButtonElement | null>(null);
  const wasAsked = useRef(false);
  useEffect(() => {
    if (asked) keep.current?.focus();
    else if (wasAsked.current) ask.current?.focus();
    wasAsked.current = asked;
  }, [asked]);

  const confirm = () => {
    setBusy(true);
    setError("");
    void cancelArenaMatch(matchId, { onUnauthorized }).then(
      ({ match }) => onCancelled(match),
      (failure: unknown) => {
        if (failure instanceof UnauthorizedError) return;
        setBusy(false);
        setError(refusalText(failure, "Unable to cancel the match."));
        if (arenaRefusal(failure)?.error === "match_not_running") onEnded();
      },
    );
  };

  return (
    <div className="arena-cancel">
      {asked ? (
        <div role="group" aria-label="Cancel this match?">
          <p>
            <strong>Cancel this match?</strong> Runs still going are stopped and do not count. Runs
            that have finished still do.
          </p>
          <div className="arena-actions">
            <button type="button" className="btn-primary" disabled={busy} onClick={confirm}>
              {busy ? "Cancelling…" : "Yes, cancel it"}
            </button>
            <button
              ref={keep}
              type="button"
              className="btn-secondary"
              disabled={busy}
              onClick={() => setAsked(false)}
            >
              Keep it running
            </button>
          </div>
        </div>
      ) : (
        <button ref={ask} type="button" className="btn-secondary" onClick={() => setAsked(true)}>
          Cancel match
        </button>
      )}
      {error === "" ? null : (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
