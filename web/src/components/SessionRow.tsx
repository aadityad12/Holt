import { isActiveSessionStatus, type SessionDto } from "@holt/shared";
import { Link } from "react-router-dom";
import { sessionWorkPath } from "../pick-helpers.js";
import { WorkSpinner } from "./RunningWork.js";
import {
  byState,
  chatState,
  formatSessionEndDetail,
  isPaused,
  needsOwner,
  providerLabel,
  SessionRuntime,
} from "./session-status.js";

/** A helper is shown in the chat that started it, and beside the other chats only when it asks. */
export const inRail = (session: SessionDto): boolean =>
  session.parent_id == null || needsOwner(session);

/** Whether it is under way: active, or paused, when its process may have ended meanwhile. */
export function isUnderWay(session: Pick<SessionDto, "status" | "paused">): boolean {
  return session.paused != null || isActiveSessionStatus(session.status);
}

/** Sessions under way: those waiting for the owner, then those at work, then the idle ones. */
export function activeSessionsFirstWaiting(sessions: readonly SessionDto[]): SessionDto[] {
  return sessions.filter(isUnderWay).sort(byState);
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
  const endDetail =
    isActiveSessionStatus(session.status) && !isPaused(session)
      ? null
      : formatSessionEndDetail(session);
  const { state, label, kind } = chatState(session);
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
      <div className="session-row-states">
        {/* What an idle or ended chat left running says more than its state. */}
        {hasWork && (state === "ready" || state === "ended") ? null : (
          <span className="session-state" data-kind={kind}>
            {endDetail === null ? label : isPaused(session) ? `${label} · ${endDetail}` : endDetail}
          </span>
        )}
        {hasWork ? (
          <span className="session-state session-state--work" data-kind="busy" title={workText}>
            <WorkSpinner />
            <span className="session-state--work-text">{workText}</span>
          </span>
        ) : null}
      </div>
    </article>
  );
}
