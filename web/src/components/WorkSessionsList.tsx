import { isActiveSessionStatus, type SessionsResponse } from "@holt/shared";
import { Link } from "react-router-dom";
import { canonicalItemKey } from "../pick-helpers.js";
import { activeSessionsFirstWaiting, SessionRow } from "./SessionRow.js";

const RECENT_ENDED_LIMIT = 5;

export interface WorkSessionsListProps {
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  /** Headlines by canonical item key. */
  titles: ReadonlyMap<string, string>;
}

export function WorkSessionsList({ sessions, sessionsError, titles }: WorkSessionsListProps) {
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

  const active = activeSessionsFirstWaiting(sessions.sessions);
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
            Start a <Link to="/new">new chat</Link> or pick an issue from{" "}
            <Link to="/picks">Picks</Link>.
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
                  No active sessions right now. Start a <Link to="/new">new chat</Link>.
                </p>
              </div>
            ) : (
              <div className="feed-list">
                {active.map((session) => (
                  <SessionRow
                    key={session.id}
                    session={session}
                    title={
                      session.key === null ? undefined : titles.get(canonicalItemKey(session.key))
                    }
                  />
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
                  <SessionRow
                    key={session.id}
                    session={session}
                    title={
                      session.key === null ? undefined : titles.get(canonicalItemKey(session.key))
                    }
                  />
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
