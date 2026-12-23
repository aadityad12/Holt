import { isActiveSessionStatus, type SessionDto } from "@holt/shared";
import { Link } from "react-router-dom";
import { sessionWorkPath } from "../pick-helpers.js";
import { formatSessionEndDetail, SESSION_STATUS_LABELS, SessionRuntime } from "./session-status.js";

/** Active sessions, those waiting for the owner first. */
export function activeSessionsFirstWaiting(sessions: readonly SessionDto[]): SessionDto[] {
  const needsOwner = (session: SessionDto): number =>
    session.status === "waiting" || session.status === "pending_attach" ? 0 : 1;
  return sessions
    .filter((session) => isActiveSessionStatus(session.status))
    .sort((a, b) => needsOwner(a) - needsOwner(b));
}

/** One session on one line; the whole row opens it. */
export function SessionRow({ session }: { session: SessionDto }) {
  const endDetail = isActiveSessionStatus(session.status) ? null : formatSessionEndDetail(session);
  const label = SESSION_STATUS_LABELS[session.status];
  return (
    <article className="card session-row">
      <div className="session-row-main">
        <h3 className="feed-card-title">
          <Link to={sessionWorkPath(session)} className="session-row-link">
            {session.key}
          </Link>
        </h3>
        <p className="feed-meta">
          {session.provider} · {session.mode} · {session.kind === "chat" ? "chat" : "terminal"} ·{" "}
          <SessionRuntime session={session} />
        </p>
      </div>
      <span className="session-state" data-status={session.status}>
        {endDetail !== null ? `${label} · ${endDetail}` : label}
      </span>
    </article>
  );
}
