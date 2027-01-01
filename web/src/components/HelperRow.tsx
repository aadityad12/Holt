/**
 * A helper in the chat that started it: what it does, on which model, where it stands, and Stop
 * while it works. Its title leads to its own chat. The words come from an agent and are shown as text.
 */
import type { ChatEvent, SessionDto, StoredChatEvent } from "@holt/shared";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, fetchSession, postStopSession, UnauthorizedError } from "../api.js";
import { CheckIcon, CrossIcon } from "./icons.js";
import { formatWorkElapsed, useWorkClock, WorkSpinner } from "./RunningWork.js";
import { chatState } from "./session-status.js";
import "./helper-row.css";

const POLL_MS = 4000;

type Note = Extract<ChatEvent, { type: "note" }>;
type HelperNote = StoredChatEvent & { event: Note & { session_id: string } };
type State = NonNullable<Note["outcome"]> | "working" | "waiting";

const LABELS: Readonly<Record<State, string>> = {
  working: "Working",
  waiting: "Needs your approval",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

/** A note about a helper. One that only says how it ended stands alone when its start was cut off. */
export const isHelperNote = (stored: StoredChatEvent): stored is HelperNote =>
  stored.event.type === "note" &&
  stored.event.session_id !== undefined &&
  stored.event.message === undefined;

const isOver = (session: SessionDto | undefined): boolean =>
  session?.status === "ended" || session?.status === "exited";

/** `end` is Holt's note that it ended; without one it works, or Holt restarted under it. */
export function HelperRow({
  start,
  end,
  onUnauthorized,
}: {
  start: HelperNote;
  end: HelperNote | undefined;
  onUnauthorized: (() => void) | undefined;
}) {
  const id = start.event.session_id;
  const [session, setSession] = useState<SessionDto>();
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState("");
  // The start of an old one may be cut off: then its end is all there is.
  const last = end ?? (start.event.outcome === undefined ? undefined : start);
  const over = last !== undefined || isOver(session);

  useEffect(() => {
    if (over) return undefined;
    const look = new AbortController();
    const read = (): void => {
      if (document.visibilityState === "hidden") return;
      fetchSession(id, { signal: look.signal }).then(
        (body) => setSession(body.session),
        // The next look, or the end of the helper, says more.
        (failure: unknown) => {
          if (failure instanceof UnauthorizedError) onUnauthorized?.();
        },
      );
    };
    read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      look.abort();
      window.clearInterval(timer);
    };
  }, [id, over, onUnauthorized]);

  const state: State =
    last?.event.outcome ??
    (isOver(session)
      ? "stopped"
      : session !== undefined && chatState(session).state === "waiting"
        ? "waiting"
        : "working");
  const now = useWorkClock(!over);
  const until = end?.ts ?? (over ? session?.ended_at : undefined);
  const [, model, title] = /^Helper (?:on (.+?)|\w+): (.+)$/s.exec(start.event.text) ?? [];
  const path = `/work/${id}/chat`;

  const stop = (): void => {
    setAsking(false);
    setStopping(true);
    setProblem("");
    postStopSession(id).then(
      (body) => setSession(body.session),
      (failure: unknown) => {
        setStopping(false);
        if (failure instanceof UnauthorizedError) return onUnauthorized?.();
        setProblem(
          failure instanceof ApiResponseError && failure.detail
            ? failure.detail
            : "The helper could not be stopped.",
        );
      },
    );
  };

  return (
    <div className="helper-row" data-state={state} role="group" aria-label="Helper">
      <span className="helper-state">
        {state === "done" ? (
          <CheckIcon />
        ) : state === "working" ? (
          <WorkSpinner />
        ) : state === "waiting" ? (
          <span className="helper-dot" />
        ) : (
          <CrossIcon />
        )}
      </span>
      <span className="helper-words">
        <Link className="helper-title" to={path}>
          {title ?? start.event.text}
        </Link>
        <span className="helper-about">
          {model === undefined ? null : <span>{model}</span>}
          <span className="helper-status">{LABELS[state]}</span>
          {over && until == null ? null : (
            <span>{formatWorkElapsed(start.ts, until == null ? now : Date.parse(until))}</span>
          )}
        </span>
        {problem === "" ? null : (
          <span className="helper-problem" role="alert">
            {problem}
          </span>
        )}
      </span>
      {over ? null : state === "waiting" && !asking ? (
        <Link className="btn-quiet helper-act" to={path}>
          Review
        </Link>
      ) : (
        <button
          type="button"
          className="btn-quiet helper-act"
          disabled={stopping}
          onBlur={() => setAsking(false)}
          onClick={() => (asking ? stop() : setAsking(true))}
        >
          {stopping ? "Stopping…" : asking ? "Stop it?" : "Stop"}
        </button>
      )}
    </div>
  );
}
