import { isActiveSessionStatus, type SessionDto, type SessionsResponse } from "@holt/shared";
import { Link } from "react-router-dom";
import { sessionWorkPath } from "../pick-helpers.js";
import { formatSessionEndDetail, SESSION_STATUS_LABELS, SessionRuntime } from "./session-status.js";

const RECENT_ENDED_LIMIT = 5;

export interface WorkSessionsListProps {
  sessions: SessionsResponse | null;
  sessionsError: boolean;
}

function SessionCard({ session }: { session: SessionDto }) {
  const active = isActiveSessionStatus(session.status);
  const endDetail = active ? null : formatSessionEndDetail(session);
  const stateText =
    endDetail !== null
      ? `${SESSION_STATUS_LABELS[session.status]} · ${endDetail}`
      : SESSION_STATUS_LABELS[session.status];

  return (
    <article className="card feed-card work-session-card">
      <div className="feed-card-header">
        <div className="work-session-heading">
          <h3 className="feed-card-title">
            <Link to={sessionWorkPath(session)} className="work-session-title-link">
              {session.key}
            </Link>
          </h3>
          <span className="feed-meta work-session-id">{session.id}</span>
        </div>
        <div className="feed-badges">
          {session.kind === "chat" ? <span className="badge">chat</span> : null}
          <Link to={sessionWorkPath(session)} className="feed-link">
            Open
          </Link>
        </div>
      </div>
      <dl className="status-grid work-session-meta">
        <div className="status-item">
          <dt>State</dt>
          <dd data-status={session.status}>{stateText}</dd>
        </div>
        <div className="status-item">
          <dt>Mode</dt>
          <dd>{session.mode}</dd>
        </div>
        <div className="status-item">
          <dt>Provider</dt>
          <dd>{session.provider}</dd>
        </div>
        <div className="status-item">
          <dt>Runtime</dt>
          <dd>
            <SessionRuntime session={session} />
          </dd>
        </div>
      </dl>
    </article>
  );
}

export function WorkSessionsList({ sessions, sessionsError }: WorkSessionsListProps) {
  if (sessions === null) {
    if (sessionsError) {
      return (
        <div className="card">
          <p className="error-text">Unable to load sessions.</p>
        </div>
      );
    }
    return (
      <div className="card">
        <p className="page-lead">Loading sessions…</p>
      </div>
    );
  }

  const active = sessions.sessions.filter((session) => isActiveSessionStatus(session.status));
  const ended = sessions.sessions.filter((session) => !isActiveSessionStatus(session.status));
  const recentEnded = ended.slice(0, RECENT_ENDED_LIMIT);

  return (
    <div className="work-sessions">
      {sessionsError ? (
        <div className="feed-notice" role="status">
          <p>Couldn&apos;t refresh sessions.</p>
        </div>
      ) : null}

      {active.length === 0 && recentEnded.length === 0 ? (
        <div className="card">
          <h2>No sessions yet</h2>
          <p className="page-lead">
            Start a session from <Link to="/picks">Picks</Link> to inspect terminal output here.
          </p>
        </div>
      ) : (
        <>
          <section className="feed-section" aria-labelledby="work-active-heading">
            <h2 id="work-active-heading" className="feed-section-title">
              Active sessions
            </h2>
            {active.length === 0 ? (
              <div className="card">
                <p className="page-lead work-sessions-empty">
                  No active sessions right now. Start one from <Link to="/picks">Picks</Link>.
                </p>
              </div>
            ) : (
              <div className="feed-list">
                {active.map((session) => (
                  <SessionCard key={session.id} session={session} />
                ))}
              </div>
            )}
          </section>

          {recentEnded.length > 0 ? (
            <section className="feed-section" aria-labelledby="work-ended-heading">
              <h2 id="work-ended-heading" className="feed-section-title">
                Recent ended sessions
              </h2>
              <div className="feed-list">
                {recentEnded.map((session) => (
                  <SessionCard key={session.id} session={session} />
                ))}
              </div>
              <p className="work-sessions-history">
                <Link to="/history" className="feed-link">
                  View history and transcripts
                </Link>
              </p>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
