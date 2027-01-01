/** The sessions that stand in the way of a chat, each with the way to it and a Stop. */
import { sessionErrorSchema, type SessionDto } from "@holt/shared";
import { useState } from "react";
import { Link } from "react-router-dom";
import { ApiResponseError, postStopSession, UnauthorizedError } from "../api.js";
import { sessionWorkPath } from "../pick-helpers.js";
import { byState, canRest, chatState } from "./session-status.js";

/** What a refused start or Continue says is in the way. */
export function blockersOf(failure: unknown): SessionDto[] {
  const body = failure instanceof ApiResponseError ? failure.body : undefined;
  return sessionErrorSchema.safeParse(body).data?.blockers ?? [];
}

export function Blockers({
  sessions,
  action,
  onStopped,
  onOpen,
  onUnauthorized,
}: {
  sessions: readonly SessionDto[];
  /** What the button does: it stops the session, and may go on by itself. */
  action: string;
  onStopped: (id: string) => void;
  /** Before a link to one of them leaves the page. */
  onOpen?: () => void;
  onUnauthorized: () => void;
}) {
  const [stopping, setStopping] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const stop = (id: string): void => {
    setStopping(id);
    setProblem("");
    postStopSession(id).then(
      () => {
        setStopping(null);
        onStopped(id);
      },
      (failure: unknown) => {
        setStopping(null);
        if (failure instanceof UnauthorizedError) onUnauthorized();
        else {
          setProblem(
            failure instanceof ApiResponseError && failure.detail
              ? failure.detail
              : "The chat could not be stopped.",
          );
        }
      },
    );
  };
  // Those that lose nothing by it first, and what waits for the owner last.
  const sorted = [...sessions].sort(
    (a, b) => Number(canRest(b)) - Number(canRest(a)) || byState(b, a),
  );
  return (
    <div className="blockers">
      <ul>
        {sorted.map((session) => {
          const { state, label, kind } = chatState(session);
          const runs = state === "ready" && Boolean(session.work?.length);
          const title = session.title ?? session.key ?? "Chat";
          return (
            <li key={session.id}>
              <Link to={sessionWorkPath(session)} onClick={() => onOpen?.()}>
                {title}
              </Link>
              <span className="session-state" data-kind={runs ? "busy" : kind}>
                {runs ? "Command running" : label}
              </span>
              <button
                type="button"
                className="btn-secondary"
                aria-label={`${action}: ${title}`}
                disabled={stopping !== null}
                onClick={() => stop(session.id)}
              >
                {stopping === session.id ? "Stopping…" : action}
              </button>
            </li>
          );
        })}
      </ul>
      {problem === "" ? null : (
        <p className="error-text" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}
