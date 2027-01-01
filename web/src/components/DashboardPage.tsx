import type {
  ActionDispatchResponse,
  ChatModelsResponse,
  RunsResponse,
  ScoutSummaryResponse,
  SessionsResponse,
  StatusResponse,
} from "@holt/shared";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ApiResponseError,
  fetchSessions,
  postAction,
  postSession,
  UnauthorizedError,
} from "../api.js";
import { activeSessionForKey, canonicalItemKey, sessionWorkPath } from "../pick-helpers.js";
import { refusedAvailability } from "../use-availability.js";
import { ActivityFeed, ActivityLog } from "./ActivityFeed.js";
import { DashboardHeader } from "./DashboardHeader.js";
import { LoadError } from "./LoadError.js";
import { ScoutNotConnected } from "./ScoutNotConnected.js";
import { activeSessionsFirstWaiting, SessionRow } from "./SessionRow.js";
import { needsOwner } from "./session-status.js";

function formatUptime(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function DashboardPage({
  status,
  syncState,
  scout,
  scoutError,
  runs,
  onRunAgain,
  hash,
  pendingKeys,
  sessions,
  sessionsError,
  retrySessions,
  chatModels,
  titles,
  onUnauthorized,
  onDispatched,
  onRetry,
}: {
  status: StatusResponse | null;
  syncState: "syncing" | "synced" | "error";
  scout: ScoutSummaryResponse | null;
  scoutError: boolean;
  runs: RunsResponse | null;
  onRunAgain: () => Promise<void>;
  hash: string;
  pendingKeys?: ReadonlySet<string> | undefined;
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  retrySessions: () => void;
  chatModels: ChatModelsResponse | null;
  titles: ReadonlyMap<string, string>;
  onUnauthorized: () => void;
  onDispatched: () => Promise<void>;
  onRetry: () => void;
}) {
  const navigate = useNavigate();
  const [workError, setWorkError] = useState<string | null>(null);
  const chatProviders = (sessions?.providers ?? []).filter(
    (provider) => provider.chat === true && provider.problems.length === 0,
  );
  const preferredChoice = chatModels?.last_choice ?? null;
  const chatProvider =
    (preferredChoice === null
      ? undefined
      : chatProviders.find((provider) => provider.name === preferredChoice.provider)) ??
    chatProviders[0];
  const workProvider =
    chatProvider ?? sessions?.providers.find((provider) => provider.problems.length === 0);
  const working = activeSessionsFirstWaiting(sessions?.sessions ?? []);
  const [workingOpen, setWorkingOpen] = useState(true);
  // A session waiting for the owner stays in sight when the list is collapsed.
  const waiting = working.filter(needsOwner);
  const shownWorking = workingOpen ? working : waiting;
  const startKind = chatProvider !== undefined ? "chat" : undefined;
  const notConnected = scout?.not_connected;
  // Without Scout there is no feed: a page about it would say nothing.
  const noFeed = notConnected !== undefined && scout?.generated_at === null;
  const newPicks = scout?.inbox.find((group) => group.id === "briefings")?.items.length ?? 0;
  const send = async (
    body: Parameters<typeof postAction>[0],
    signal: AbortSignal,
  ): Promise<ActionDispatchResponse> => {
    const outcome = await postAction(body, { signal, onUnauthorized });
    if (outcome.ok) {
      await onDispatched().catch(() => undefined);
    }
    return outcome;
  };
  return (
    <>
      {working.length > 0 ? (
        <section className="feed-section working-now" aria-labelledby="working-heading">
          <div className="feed-section-head working-now-head">
            <h2 id="working-heading" className="feed-section-title">
              {waiting.length === working.length ? (
                <>
                  Under way <span className="feed-section-count">{working.length}</span>
                </>
              ) : (
                <button
                  type="button"
                  className="working-now-toggle"
                  aria-expanded={workingOpen}
                  aria-controls="working-list"
                  onClick={() => setWorkingOpen((open) => !open)}
                >
                  <svg className="working-now-chevron" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M6 4l4 4-4 4" />
                  </svg>
                  Under way <span className="feed-section-count">{working.length}</span>
                </button>
              )}
            </h2>
            {waiting.length > 0 ? (
              <span className="feed-section-count">{waiting.length} waiting for you</span>
            ) : null}
            <Link to="/work" className="working-now-link">
              Open Work
            </Link>
          </div>
          <div id="working-list" className="row-list" hidden={shownWorking.length === 0}>
            {shownWorking.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                title={session.key === null ? undefined : titles.get(canonicalItemKey(session.key))}
              />
            ))}
          </div>
        </section>
      ) : null}

      {notConnected?.had_data === true ? <ScoutNotConnected {...notConnected} /> : null}

      {sessionsError && sessions === null ? (
        <LoadError message="Unable to load sessions." onRetry={retrySessions} />
      ) : null}
      {noFeed ? (
        working.length === 0 && !(sessionsError && sessions === null) ? (
          <div className="card">
            <p className="feed-empty-text">
              {sessions === null ? (
                "Checking what's running…"
              ) : (
                <>
                  Nothing is running. Start a <Link to="/new">new chat</Link>.
                </>
              )}
            </p>
          </div>
        ) : null
      ) : scout !== null ? (
        <>
          {scoutError ? (
            <div className="feed-notice" role="status">
              <p>Couldn&apos;t refresh activity feed.</p>
            </div>
          ) : null}
          <ActivityFeed
            scout={scout}
            hash={hash}
            onUnauthorized={onUnauthorized}
            onSend={send}
            {...(pendingKeys !== undefined ? { pendingKeys } : {})}
            {...(workProvider !== undefined
              ? {
                  onStartWork: (key: string) => {
                    setWorkError(null);
                    const existing =
                      sessions === null
                        ? undefined
                        : activeSessionForKey(key, "", sessions.sessions);
                    if (existing !== undefined) {
                      navigate(sessionWorkPath(existing));
                      return;
                    }
                    const chosenModel =
                      startKind === "chat" &&
                      preferredChoice !== null &&
                      preferredChoice.provider === workProvider.name
                        ? {
                            model: preferredChoice.model,
                            ...(preferredChoice.effort == null
                              ? {}
                              : { effort: preferredChoice.effort }),
                          }
                        : {};
                    void postSession(
                      startKind === "chat"
                        ? { key, provider: workProvider.name, kind: "chat", ...chosenModel }
                        : { key, provider: workProvider.name },
                      { onUnauthorized },
                    )
                      .then((outcome) => {
                        navigate(sessionWorkPath(outcome.session));
                      })
                      .catch(async (error: unknown) => {
                        if (error instanceof UnauthorizedError) {
                          onUnauthorized();
                          return;
                        }
                        const refused = refusedAvailability(error);
                        if (refused !== undefined) {
                          setWorkError(`${refused.reason} You can start it anyway from Picks.`);
                          return;
                        }
                        if (error instanceof ApiResponseError && error.status === 409) {
                          try {
                            const latest = await fetchSessions({ onUnauthorized });
                            const found = activeSessionForKey(key, "", latest.sessions);
                            if (found !== undefined) {
                              navigate(sessionWorkPath(found));
                              return;
                            }
                          } catch {
                            // Fall through to show the 409 error.
                          }
                        }
                        setWorkError(
                          error instanceof ApiResponseError
                            ? (error.detail ?? error.message)
                            : "Could not start session.",
                        );
                      });
                  },
                }
              : {})}
          />
          {workError !== null ? (
            <p className="error-text" role="alert">
              {workError}
            </p>
          ) : null}
          {newPicks > 0 ? (
            <Link to="/picks" className="card new-picks">
              <strong>
                {newPicks === 1 ? "1 new pick to look at" : `${newPicks} new picks to look at`}
              </strong>
              <span>Review picks</span>
            </Link>
          ) : null}
        </>
      ) : scoutError ? (
        <div className="card">
          <LoadError message="Unable to load activity feed." onRetry={onRetry} />
        </div>
      ) : (
        <div className="card">
          <p className="page-lead">Loading activity feed…</p>
        </div>
      )}

      {notConnected === undefined ? (
        <DashboardHeader scout={scout} runs={runs} onRunAgain={onRunAgain} />
      ) : null}

      {scout !== null ? (
        <ActivityLog
          scout={scout}
          onSend={send}
          onUnauthorized={onUnauthorized}
          {...(pendingKeys !== undefined ? { pendingKeys } : {})}
        />
      ) : null}

      <details className="card disclosure">
        <summary>
          <h2 className="feed-section-title">System</h2>
        </summary>
        {status !== null ? (
          <dl className="status-grid">
            <div className="status-item">
              <dt>Version</dt>
              <dd>{status.version}</dd>
            </div>
            <div className="status-item">
              <dt>Uptime</dt>
              <dd>{formatUptime(status.uptime_seconds)}</dd>
            </div>
            <div className="status-item">
              <dt>Database</dt>
              <dd>
                {status.database.state === "ok"
                  ? `ok (v${status.database.schema_version})`
                  : "error"}
              </dd>
            </div>
          </dl>
        ) : syncState === "error" ? (
          <p className="error-text">Unable to reach Holt API.</p>
        ) : (
          <p className="page-lead">Checking server status…</p>
        )}
      </details>
    </>
  );
}
