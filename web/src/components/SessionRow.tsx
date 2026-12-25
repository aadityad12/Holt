import { isActiveSessionStatus, type SessionDto, type SessionStatus } from "@holt/shared";
import { Link } from "react-router-dom";
import { sessionWorkPath } from "../pick-helpers.js";
import { WorkSpinner } from "./RunningWork.js";
import {
  formatSessionEndDetail,
  isPaused,
  providerLabel,
  SessionRuntime,
  sessionStatusLabel,
} from "./session-status.js";

/** The agent does nothing more until the owner opens or answers it. */
export function needsOwner(status: SessionStatus): boolean {
  return status === "waiting" || status === "pending_attach";
}

/** Active sessions, those waiting for the owner first. */
export function activeSessionsFirstWaiting(sessions: readonly SessionDto[]): SessionDto[] {
  return sessions
    .filter((session) => isActiveSessionStatus(session.status))
    .sort((a, b) => Number(needsOwner(b.status)) - Number(needsOwner(a.status)));
}

/** One session on one line; the whole row opens it. `title` is what it is about, when known. */
export function SessionRow({
  session,
  title,
  showProject = true,
}: {
  session: SessionDto;
  title?: string | undefined;
  /** Not where the rows stand under their project's name already. */
  showProject?: boolean;
}) {
  const endDetail = isActiveSessionStatus(session.status) ? null : formatSessionEndDetail(session);
  const label = sessionStatusLabel(session);
  const work = session.work ?? [];
  const hasWork = work.length > 0;
  const workText =
    work.length === 1 ? `Running: ${work[0]!.command}` : `${work.length} commands running`;
  return (
    <article className="card session-row">
      <div className="session-row-main">
        <h3 className="feed-card-title">
          <Link to={sessionWorkPath(session)} className="session-row-link">
            {session.title ?? title ?? session.key ?? "Chat"}
          </Link>
        </h3>
        <p className="feed-meta">
          {title === undefined || session.key === null ? null : `${session.key} · `}
          {!showProject || session.key !== null || session.project == null
            ? null
            : `${session.project.name} · `}
          {session.separate_copy === true ? "separate copy · " : null}
          {providerLabel(session.provider)} ·{" "}
          {session.mode === "draft" ? null : `${session.mode} · `}
          {session.kind === "chat" ? null : "terminal · "}
          <SessionRuntime session={session} />
        </p>
      </div>
      {hasWork && needsOwner(session.status) ? (
        <div className="session-row-states">
          <span className="session-state" data-status={session.status}>
            {label}
          </span>
          <span
            className="session-state session-state--work"
            data-status="running"
            title={workText}
          >
            <WorkSpinner />
            <span className="session-state--work-text">{workText}</span>
          </span>
        </div>
      ) : hasWork ? (
        <span className="session-state session-state--work" data-status="running" title={workText}>
          <WorkSpinner />
          <span className="session-state--work-text">{workText}</span>
        </span>
      ) : (
        <span className="session-state" data-status={session.status}>
          {endDetail === null ? label : isPaused(session) ? `${label} · ${endDetail}` : endDetail}
        </span>
      )}
    </article>
  );
}
