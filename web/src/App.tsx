import {
  currentLogo,
  isActiveSessionStatus,
  type ActionDispatchResponse,
  isSessionId,
  type ChatModelChoice,
  type ChatModelsResponse,
  type HistoryEntryDto,
  type ProjectDto,
  type PendingResponse,
  type RunAgainResponse,
  type RunsResponse,
  type ScoutSummaryResponse,
  type SessionDto,
  type SessionsResponse,
  type StatusResponse,
  type UsageResponse,
} from "@holt/shared";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BrowserRouter,
  Link,
  MemoryRouter,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  fetchChatModels,
  fetchHistory,
  fetchPending,
  fetchProjects,
  fetchRuns,
  fetchScout,
  fetchSessions,
  fetchStatus,
  fetchTranscript,
  postAction,
  postRunAgain,
  postSession,
  putChatPreferences,
  ApiResponseError,
  UnauthorizedError,
  type UsageFilterParams,
} from "./api.js";
import { ActivityFeed, ActivityLog } from "./components/ActivityFeed.js";
import { ChatPage } from "./components/ChatPage.js";
import { LoadError } from "./components/LoadError.js";
import { ACTIVE_RUN_STATUSES, DashboardHeader } from "./components/DashboardHeader.js";
import { PrimaryNav, type NavSession } from "./components/PrimaryNav.js";
import {
  activeSessionsFirstWaiting,
  isUnderWay,
  needsOwner,
  SessionRow,
} from "./components/SessionRow.js";
import { PicksList } from "./components/PicksList.js";
import { NewChatPage } from "./components/NewChatPage.js";
import { ScoutNotConnected } from "./components/ScoutNotConnected.js";
import { WorkBriefing } from "./components/WorkBriefing.js";
import { WorkSessionsList, type WorkSessionsListProps } from "./components/WorkSessionsList.js";
import { ProjectPage } from "./components/ProjectPage.js";
import {
  activeSessionForKey,
  canonicalItemKey,
  headlinesByKey,
  sessionWorkPath,
} from "./pick-helpers.js";
import { refusedAvailability, useAvailability } from "./use-availability.js";
import { useProjects } from "./use-projects.js";
import { NeedsYou, PullLists } from "./pulls/PullLists.js";
import { pullOfChat, usePulls, type PullsState } from "./pulls/use-pulls.js";
import { parseFlag, useKept } from "./scout/layout.js";
import { isScoutChat, pullsOfSession } from "./scout/repos.js";
import { ScoutHome } from "./scout/ScoutHome.js";
import { Replies } from "./scout/Replies.js";
import { CHATS_PATH, REPLIES_PATH, ScoutBar } from "./scout/ScoutBar.js";
import { ScoutChats, ScoutRail, ScoutTop } from "./scout/ScoutRail.js";
import { useTheme, type ThemePreference } from "./theme.js";
import { useMediaQuery } from "./use-media-query.js";
import { startVisibilityInterval } from "./use-visibility-poll.js";

const ApplierPage = lazy(() =>
  import("./applier/ApplierPage.js").then((module) => ({ default: module.ApplierPage })),
);
const ArenaPage = lazy(() =>
  import("./arena/ArenaPage.js").then((module) => ({ default: module.ArenaPage })),
);
const EvaluationsPage = lazy(() =>
  import("./components/EvaluationsPage.js").then((module) => ({ default: module.EvaluationsPage })),
);
const HistoryPage = lazy(() =>
  import("./components/HistoryPage.js").then((module) => ({ default: module.HistoryPage })),
);
const InboxPage = lazy(() =>
  import("./components/InboxPage.js").then((module) => ({ default: module.InboxPage })),
);
const LimitsPage = lazy(() =>
  import("./components/LimitsPage.js").then((module) => ({ default: module.LimitsPage })),
);
const PullPage = lazy(() =>
  import("./pulls/PullPage.js").then((module) => ({ default: module.PullPage })),
);
const UsageDevicesPage = lazy(() =>
  import("./components/UsageDevicesPage.js").then((module) => ({
    default: module.UsageDevicesPage,
  })),
);
const UsagePage = lazy(() =>
  import("./components/UsagePage.js").then((module) => ({ default: module.UsagePage })),
);
const WorkView = lazy(() =>
  import("./components/WorkView.js").then((module) => ({ default: module.WorkView })),
);

export type SyncState = "syncing" | "synced" | "error";

export interface AppProps {
  initialEntries?: string[];
  loadStatus?: (signal: AbortSignal) => Promise<StatusResponse>;
  loadScout?: (signal: AbortSignal) => Promise<ScoutSummaryResponse>;
  loadRuns?: (signal: AbortSignal) => Promise<RunsResponse>;
  loadPending?: (signal: AbortSignal) => Promise<PendingResponse>;
  loadSessions?: (signal: AbortSignal) => Promise<SessionsResponse>;
  onRunAgain?: (signal: AbortSignal) => Promise<RunAgainResponse>;
  loadHistory?: (signal: AbortSignal) => Promise<{ entries: HistoryEntryDto[] }>;
  loadTranscript?: (id: number, signal: AbortSignal) => Promise<{ transcript: string }>;
  loadUsage?: (params: UsageFilterParams, signal: AbortSignal) => Promise<UsageResponse>;
  pendingKeys?: ReadonlySet<string>;
  updateAvailable?: boolean;
  onApplyUpdate?: () => void;
  banner?: ReactNode;
}

const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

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

const DASHBOARD_PATH = "/dashboard";
const CHAT_PATH = /^\/work\/(holt-[0-9a-f]{8})\/chat\/?$/;
const SCOUT_NEW_CHAT = "/picks/new";
/** From this width Scout has a sidebar and shows a chat, its code and its issue side by side. */
const SCOUT_WIDE = "(min-width: 900px)";
/** From this width there is room for the chats beside a conversation and the code. */
const RAIL_BESIDE = "(min-width: 1200px)";
const ACTIVE_POLL_INTERVAL_MS = 15_000;
const IDLE_POLL_INTERVAL_MS = 60_000;
const RAIL_ENDED_CHATS = 12;

function hasActiveNightlyRun(runs: RunsResponse | null): boolean {
  if (runs === null) {
    return false;
  }
  if (
    runs.nightly_dispatch?.status === "dispatched" ||
    runs.nightly_dispatch?.status === "running"
  ) {
    return true;
  }
  return runs.workflows.nightly.some((run) => ACTIVE_RUN_STATUSES.has(run.status ?? ""));
}

function hasActivePendingActions(pending: PendingResponse | null): boolean {
  if (pending === null) {
    return false;
  }
  return pending.pending.some(
    (entry) => entry.status === "dispatched" || entry.status === "running",
  );
}

/** The chats of the rail: the active ones, those waiting for the owner first, then the newest ended. */
function navSessionsOf(
  sessions: readonly SessionDto[],
  titles: ReadonlyMap<string, string>,
): NavSession[] {
  const hasWork = (session: SessionDto): boolean => (session.work?.length ?? 0) > 0;
  const endedWithWork = sessions.filter((session) => !isUnderWay(session) && hasWork(session));
  const ended = sessions
    .filter((session) => !isUnderWay(session) && !hasWork(session))
    .slice(0, RAIL_ENDED_CHATS);
  return [...activeSessionsFirstWaiting(sessions), ...endedWithWork, ...ended].map((session) => ({
    id: session.id,
    to: sessionWorkPath(session),
    title:
      session.title ??
      (session.key === null ? "Chat" : (titles.get(canonicalItemKey(session.key)) ?? session.key)),
    state: !isUnderWay(session) ? "ended" : needsOwner(session) ? "waiting" : "active",
    ...(session.paused == null ? {} : { paused: true }),
    ...(hasWork(session) ? { runningWork: true } : {}),
  }));
}

/** A controller of its own that also aborts when `parent` does. */
function linkedController(parent: AbortSignal): AbortController {
  const child = new AbortController();
  if (parent.aborted) {
    child.abort();
  } else {
    // Removed again once the child aborts.
    parent.addEventListener("abort", () => child.abort(), { signal: child.signal });
  }
  return child;
}

function DashboardPage({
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
  syncState: SyncState;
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
    <section aria-labelledby="dashboard-heading">
      <h1 id="dashboard-heading" className="page-title">
        Dashboard
      </h1>
      {working.length > 0 ? (
        <section className="feed-section working-now" aria-labelledby="working-heading">
          <div className="feed-section-head working-now-head">
            <h2 id="working-heading" className="feed-section-title">
              {waiting.length === working.length ? (
                <>
                  Working now <span className="feed-section-count">{working.length}</span>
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
                  Working now <span className="feed-section-count">{working.length}</span>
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
    </section>
  );
}

/** The pull requests Scout follows, open or done. */
function PullsPage({ pulls, children }: { pulls: PullsState; children: ReactNode }) {
  const mine = pulls.failed
    ? 0
    : (pulls.data?.pulls.filter(({ turn }) => turn === "you").length ?? 0);
  return (
    <section className="picks-page" aria-labelledby="picks-heading">
      <h1 id="picks-heading" className="page-title">
        Pull requests
      </h1>
      <nav className="page-tabs" aria-label="Pull requests">
        <NavLink to="/picks/sent" className="page-tab">
          Open {mine === 0 ? null : <span className="tab-count">{mine} for you</span>}
        </NavLink>
        <NavLink to="/picks/merged" className="page-tab">
          Merged
        </NavLink>
      </nav>
      {children}
    </section>
  );
}

function PicksRoute({
  scout,
  scoutError,
  pending,
  sessions,
  sessionsError,
  chatModels,
  onRefreshScout,
  onRefreshPending,
  onRefreshSessions,
  onUnauthorized,
}: {
  scout: ScoutSummaryResponse | null;
  scoutError: boolean;
  pending: PendingResponse | null;
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  chatModels: ChatModelsResponse | null;
  onRefreshScout: () => Promise<void>;
  onRefreshPending: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  const availability = useAvailability(
    scout !== null && scout.not_connected === undefined && scout.inbox.length > 0,
  );
  return scout !== null ? (
    <>
      {scoutError ? (
        <div className="feed-notice" role="status">
          <p>Couldn&apos;t refresh picks.</p>
        </div>
      ) : null}
      <PicksList
        scout={scout}
        pending={pending?.pending ?? []}
        sessions={sessions}
        sessionsError={sessionsError}
        chatModels={chatModels}
        availability={availability}
        onUnauthorized={onUnauthorized}
        onRefreshScout={() => onRefreshScout()}
        onRefreshPending={() => onRefreshPending()}
        onRefreshSessions={() => onRefreshSessions()}
      />
    </>
  ) : scoutError ? (
    <div className="card">
      <LoadError message="Unable to load picks." onRetry={() => void onRefreshScout()} />
    </div>
  ) : (
    <div className="card">
      <p className="page-lead">Loading picks…</p>
    </div>
  );
}

function WorkSessionsRoute({
  onUnauthorized,
  ...list
}: Omit<WorkSessionsListProps, "projects"> & { onUnauthorized: () => void }) {
  const { projects, failed, retry } = useProjects(onUnauthorized);
  return (
    <WorkSessionsList {...list} projects={projects} onRetryProjects={failed ? retry : undefined} />
  );
}

function ProjectRoute(props: Omit<Parameters<typeof ProjectPage>[0], "projectId">) {
  const { id = "" } = useParams<{ id: string }>();
  // A page of its own for each project: nothing carries over.
  return <ProjectPage key={id} projectId={id} {...props} />;
}

function WorkPage({
  sessions,
  sessionsError,
  titles,
  handleUnauthorized,
  ownerShellEnabled,
  onSessionsChanged,
  onPullsChanged,
  picks = true,
  chat = false,
  pulls = null,
  workspace = false,
  compact = false,
}: {
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  titles: ReadonlyMap<string, string>;
  handleUnauthorized: () => void;
  ownerShellEnabled?: boolean | undefined;
  onSessionsChanged?: () => Promise<void>;
  onPullsChanged?: () => void;
  picks?: boolean;
  /** `/work/:id/chat`: renders the full-height chat page. */
  chat?: boolean;
  pulls?: PullsState["data"];
  /** In Scout: the code and the issue belong to the chat. */
  workspace?: boolean | "waiting";
  /** On a narrow screen, where one of them is shown at a time. */
  compact?: boolean;
}) {
  const { id } = useParams<{ id?: string }>();
  const sessionId = id !== undefined && isSessionId(id) ? id : undefined;
  if (chat && sessionId !== undefined) {
    const session = sessions?.sessions.find((known) => known.id === sessionId);
    const related =
      workspace && session !== undefined ? pullsOfSession(session, pulls?.pulls ?? []) : [];
    return (
      <ChatPage
        key={sessionId}
        sessionId={sessionId}
        onUnauthorized={handleUnauthorized}
        ownerShellEnabled={ownerShellEnabled}
        pull={pullOfChat(pulls, sessionId)}
        workspace={workspace}
        compact={compact}
        relatedPull={related.find(({ state }) => state === "open") ?? related[0]}
        onDrop={(key) => postAction({ key, action: "unpair" })}
        {...(onSessionsChanged === undefined ? {} : { onSessionsChanged })}
        {...(onPullsChanged === undefined ? {} : { onPullsChanged })}
      />
    );
  }
  return (
    <section aria-labelledby="work-heading">
      <h1 id="work-heading" className="page-title">
        {id === undefined ? "Work" : sessionId === undefined ? "Session not found" : `Work · ${id}`}
      </h1>
      {sessionId !== undefined ? (
        <WorkView
          // A view of its own for each session: nothing carries over.
          key={sessionId}
          sessionId={sessionId}
          onUnauthorized={handleUnauthorized}
          ownerShellEnabled={ownerShellEnabled}
          onDrop={(key) => postAction({ key, action: "unpair" })}
          {...(onSessionsChanged === undefined
            ? {}
            : { onSessionsChanged: () => void onSessionsChanged() })}
          renderPanel={(session) =>
            session.slug === null ? null : (
              <WorkBriefing
                slug={session.slug}
                mode={session.mode}
                onUnauthorized={handleUnauthorized}
              />
            )
          }
        />
      ) : id !== undefined ? (
        <>
          <p className="page-lead">Holt has no session “{id}”. The link may be incomplete.</p>
          <Link to="/work" className="btn-link">
            See all sessions
          </Link>
        </>
      ) : (
        <WorkSessionsRoute
          sessions={sessions}
          sessionsError={sessionsError}
          titles={titles}
          picks={picks}
          onRetry={() => void onSessionsChanged?.()}
          onUnauthorized={handleUnauthorized}
        />
      )}
    </section>
  );
}

function HistoryRoute({
  loadHistory,
  loadTranscript,
  handleUnauthorized,
}: {
  loadHistory?: (signal: AbortSignal) => Promise<{ entries: HistoryEntryDto[] }>;
  loadTranscript?: (id: number, signal: AbortSignal) => Promise<{ transcript: string }>;
  handleUnauthorized: () => void;
}) {
  const [entries, setEntries] = useState<HistoryEntryDto[] | null>(null);
  const [transcript, setTranscript] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const transcriptController = useRef<AbortController | null>(null);
  useEffect(() => () => transcriptController.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    const load = loadHistory ?? ((signal: AbortSignal) => fetchHistory({ signal }));
    void load(controller.signal).then(
      (body) => {
        if (!controller.signal.aborted) {
          setEntries(body.entries);
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          if (error instanceof UnauthorizedError) handleUnauthorized();
          else setError("Unable to load history.");
        }
      },
    );
    return () => controller.abort();
  }, [loadHistory, handleUnauthorized, attempt]);

  return (
    <HistoryPage
      entries={entries}
      transcript={transcript}
      error={error}
      onHide={() => {
        transcriptController.current?.abort();
        transcriptController.current = null;
        setTranscript(null);
        setError("");
      }}
      onRetry={() => {
        setError("");
        setAttempt((value) => value + 1);
      }}
      onView={(id) => {
        transcriptController.current?.abort();
        const controller = new AbortController();
        transcriptController.current = controller;
        setTranscript(null);
        setError("");
        const load =
          loadTranscript ??
          ((entryId: number, signal: AbortSignal) => fetchTranscript(entryId, { signal }));
        void load(id, controller.signal).then(
          (body) => {
            if (!controller.signal.aborted) {
              setTranscript(body.transcript);
              setError("");
            }
          },
          (error: unknown) => {
            if (!controller.signal.aborted) {
              if (error instanceof UnauthorizedError) handleUnauthorized();
              else setError("Unable to load the transcript.");
            }
          },
        );
      }}
    />
  );
}

function NotFoundPage() {
  return (
    <section aria-labelledby="not-found-heading">
      <h1 id="not-found-heading" className="page-title">
        Page not found
      </h1>
      <p className="page-lead">That view does not exist in Holt.</p>
      <Link to="/" className="btn-link">
        Back to Holt
      </Link>
    </section>
  );
}

/** Holt opens into a new chat. A link to an item of the feed (`/#slug`) still finds it. */
function HomeRoute({ hash, children }: { hash: string; children: ReactNode }) {
  return hash === "" ? children : <Navigate replace to={`${DASHBOARD_PATH}${hash}`} />;
}

function SyncBadge({ syncState }: { syncState: SyncState }) {
  const label = syncState === "synced" ? "Synced" : syncState === "syncing" ? "Syncing" : "Offline";
  return (
    <span className="sync-indicator" data-state={syncState} role="status" aria-live="polite">
      <span className="sync-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function AppShell({
  loadStatus,
  loadScout,
  loadRuns,
  loadPending,
  loadSessions,
  onRunAgain,
  loadHistory,
  loadTranscript,
  loadUsage,
  pendingKeys,
  updateAvailable = false,
  onApplyUpdate,
  banner,
}: Omit<AppProps, "initialEntries">) {
  const { pathname, hash } = useLocation();
  const { preference, setPreference } = useTheme();
  const [syncState, setSyncState] = useState<SyncState>("syncing");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [scout, setScout] = useState<ScoutSummaryResponse | null>(null);
  const [scoutError, setScoutError] = useState(false);
  const [runs, setRuns] = useState<RunsResponse | null>(null);
  const [pending, setPending] = useState<PendingResponse | null>(null);
  const [sessions, setSessions] = useState<SessionsResponse | null>(null);
  const [sessionsError, setSessionsError] = useState(false);
  const [chatModels, setChatModels] = useState<ChatModelsResponse | null>(null);
  const [projects, setProjects] = useState<readonly ProjectDto[]>([]);
  const [inboxCount, setInboxCount] = useState<number | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  // Terminal for this shell: a sibling request that settles later must not bring it back.
  const unauthorizedRef = useRef(false);
  const wasActiveRef = useRef({ nightly: false, pending: false });
  // Aborted on unmount and on a 401; every request's signal follows it.
  const lifetimeRef = useRef(new AbortController());
  const scoutLoadedRef = useRef(false);
  const chatId = CHAT_PATH.exec(pathname)?.[1];
  const isChatRoute = chatId !== undefined;
  /** The two lists of picks, and all that is shown under Picks. */
  const onPicks = pathname === "/picks";
  const underPicks = pathname === "/picks" || pathname.startsWith("/picks/");
  const requestController = useCallback(() => linkedController(lifetimeRef.current.signal), []);

  // Declared first, so the effects below find a live signal.
  useEffect(() => {
    // StrictMode mounts, cleans up and mounts again.
    if (lifetimeRef.current.signal.aborted && !unauthorizedRef.current) {
      lifetimeRef.current = new AbortController();
    }
    return () => {
      lifetimeRef.current.abort();
    };
  }, []);

  const handleUnauthorized = useCallback(() => {
    setStatus(null);
    setScout(null);
    setRuns(null);
    setPending(null);
    setSessions(null);
    setSessionsError(false);
    unauthorizedRef.current = true;
    lifetimeRef.current.abort();
    setUnauthorized(true);
    setSyncState("error");
  }, []);

  const wide = useMediaQuery(SCOUT_WIDE);
  const roomy = useMediaQuery(RAIL_BESIDE);
  /** Whether the owner closed it. */
  const [railChoice, setRailChoice] = useKept("holt:scout:rail", parseFlag);
  /** On a chat without room for them, the chats come over the page and are closed at first. */
  const railFloats = wide && isChatRoute && !roomy;
  const [railOver, setRailOver] = useState({ floats: railFloats, open: false });
  if (railOver.floats !== railFloats) {
    // Whoever types in it goes on there.
    const typing = document.activeElement?.closest(".scout-filter") != null;
    setRailOver({ floats: railFloats, open: railFloats && typing });
  }
  const pulls = usePulls(
    !unauthorized && (pathname === "/" || pathname === "/new" || underPicks || isChatRoute),
    handleUnauthorized,
  );
  const { refresh: refreshPulls } = pulls;

  const refreshScout = useCallback(
    (signal: AbortSignal) => {
      const runner = loadScout ?? ((s: AbortSignal) => fetchScout({ signal: s }));
      setScoutError(false);
      return runner(signal).then(
        (nextScout) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            scoutLoadedRef.current = true;
            setScout(nextScout);
            setScoutError(false);
          }
        },
        (error: unknown) => {
          if (signal.aborted || unauthorizedRef.current) {
            return;
          }
          if (error instanceof UnauthorizedError) {
            handleUnauthorized();
            return;
          }
          setScoutError(true);
        },
      );
    },
    [handleUnauthorized, loadScout],
  );

  const refreshRuns = useCallback(
    (signal: AbortSignal) => {
      const runner = loadRuns ?? ((s: AbortSignal) => fetchRuns({ signal: s }));
      return runner(signal).then(
        (nextRuns) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            setRuns(nextRuns);
          }
        },
        (error: unknown) => {
          if (signal.aborted || unauthorizedRef.current) {
            return;
          }
          if (error instanceof UnauthorizedError) {
            handleUnauthorized();
          }
        },
      );
    },
    [handleUnauthorized, loadRuns],
  );

  const refreshPending = useCallback(
    (signal: AbortSignal) => {
      const runner = loadPending ?? ((s: AbortSignal) => fetchPending({ signal: s }));
      return runner(signal).then(
        (nextPending) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            setPending(nextPending);
          }
        },
        (error: unknown) => {
          if (signal.aborted || unauthorizedRef.current) {
            return;
          }
          if (error instanceof UnauthorizedError) {
            handleUnauthorized();
          }
        },
      );
    },
    [handleUnauthorized, loadPending],
  );

  const refreshSessions = useCallback(
    (signal: AbortSignal) => {
      const runner = loadSessions ?? ((s: AbortSignal) => fetchSessions({ signal: s }));
      return runner(signal).then(
        (nextSessions) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            setSessions(nextSessions);
            setSessionsError(false);
          }
        },
        (error: unknown) => {
          if (signal.aborted || unauthorizedRef.current) {
            return;
          }
          if (error instanceof UnauthorizedError) {
            handleUnauthorized();
            return;
          }
          setSessionsError(true);
        },
      );
    },
    [handleUnauthorized, loadSessions],
  );

  const refreshScoutForPicks = useCallback(async () => {
    const controller = requestController();
    await refreshScout(controller.signal);
    controller.abort();
  }, [refreshScout, requestController]);

  const refreshPendingForPicks = useCallback(async () => {
    const controller = requestController();
    await refreshPending(controller.signal);
    controller.abort();
  }, [refreshPending, requestController]);

  const refreshSessionsForPicks = useCallback(async () => {
    const controller = requestController();
    await refreshSessions(controller.signal);
    controller.abort();
  }, [refreshSessions, requestController]);

  const refreshAfterDispatch = useCallback(async () => {
    const controller = requestController();
    try {
      await Promise.all([refreshPending(controller.signal), refreshScout(controller.signal)]);
    } finally {
      controller.abort();
    }
  }, [refreshPending, refreshScout, requestController]);

  useEffect(() => {
    if (unauthorizedRef.current) {
      return undefined;
    }
    const controller = requestController();
    const runner = loadStatus ?? ((signal: AbortSignal) => fetchStatus({ signal }));
    setSyncState("syncing");
    runner(controller.signal).then(
      (nextStatus) => {
        if (!controller.signal.aborted && !unauthorizedRef.current) {
          setStatus(nextStatus);
          if (nextStatus.inbox_unhandled !== undefined) {
            setInboxCount(nextStatus.inbox_unhandled);
          }
          setSyncState("synced");
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted || unauthorizedRef.current) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          handleUnauthorized();
          return;
        }
        setSyncState("error");
      },
    );
    return () => {
      controller.abort();
    };
  }, [handleUnauthorized, loadStatus, requestController]);

  useEffect(() => {
    if (unauthorizedRef.current) {
      return undefined;
    }
    const controller = requestController();
    const showsScout = pathname === DASHBOARD_PATH || onPicks;
    // Once on the other pages too: sessions are named after the scout's headlines.
    if (showsScout || !scoutLoadedRef.current) void refreshScout(controller.signal);
    if (showsScout) void refreshPending(controller.signal);
    if (onPicks) {
      void fetchChatModels({ signal: controller.signal }).then(
        (catalog) => {
          if (!controller.signal.aborted && !unauthorizedRef.current) {
            setChatModels(catalog);
          }
        },
        () => undefined,
      );
    }
    if (pathname === DASHBOARD_PATH) {
      void refreshRuns(controller.signal);
    }
    void refreshSessions(controller.signal);
    return () => {
      controller.abort();
    };
  }, [
    onPicks,
    pathname,
    refreshPending,
    refreshRuns,
    refreshScout,
    refreshSessions,
    requestController,
  ]);

  // Scout's repositories, read again with each page: one may have been added on it.
  useEffect(() => {
    if (!wide || (!underPicks && !isChatRoute) || unauthorizedRef.current) return undefined;
    const controller = requestController();
    void fetchProjects({ signal: controller.signal }).then(
      (found) => {
        if (!controller.signal.aborted) setProjects(found);
      },
      // Without them the sidebar still has every chat.
      (error: unknown) => {
        if (!controller.signal.aborted && error instanceof UnauthorizedError) handleUnauthorized();
      },
    );
    return () => controller.abort();
  }, [handleUnauthorized, isChatRoute, pathname, requestController, underPicks, wide]);

  const nightlyActive = hasActiveNightlyRun(runs);
  const pendingActive = hasActivePendingActions(pending);
  const activeSessionCount = useMemo(
    () =>
      sessions === null
        ? 0
        : sessions.sessions.filter(
            (session) => isActiveSessionStatus(session.status) || (session.work?.length ?? 0) > 0,
          ).length,
    [sessions],
  );

  const titles = useMemo(() => headlinesByKey(scout?.inbox ?? []), [scout]);
  const navSessions = useMemo(
    () => navSessionsOf(sessions?.sessions ?? [], titles),
    [sessions, titles],
  );

  // A run or an action that just ended changed the scout data.
  useEffect(() => {
    const was = wasActiveRef.current;
    wasActiveRef.current = { nightly: nightlyActive, pending: pendingActive };
    const ended = (was.nightly && !nightlyActive) || (was.pending && !pendingActive);
    if (ended && (pathname === DASHBOARD_PATH || onPicks) && !unauthorizedRef.current) {
      // Not aborted by the next change: only unmounting or a 401 discards it.
      const controller = requestController();
      void refreshScout(controller.signal).finally(() => controller.abort());
    }
  }, [nightlyActive, onPicks, pathname, pendingActive, refreshScout, requestController]);

  // Faster while something runs, but runs started elsewhere must show too.
  useEffect(() => {
    if (unauthorized) {
      return undefined;
    }
    const controller = requestController();
    const stopPoll = startVisibilityInterval(
      () => {
        if (pathname === DASHBOARD_PATH) {
          void refreshRuns(controller.signal);
        }
        if (pathname === DASHBOARD_PATH || onPicks) {
          void refreshPending(controller.signal);
        }
        void refreshSessions(controller.signal);
      },
      onPicks || activeSessionCount > 0 || nightlyActive || pendingActive
        ? ACTIVE_POLL_INTERVAL_MS
        : IDLE_POLL_INTERVAL_MS,
    );
    return () => {
      stopPoll();
      controller.abort();
    };
  }, [
    activeSessionCount,
    nightlyActive,
    onPicks,
    pathname,
    pendingActive,
    refreshPending,
    refreshRuns,
    refreshSessions,
    requestController,
    unauthorized,
  ]);

  const handleRunAgain = useCallback(async () => {
    const controller = requestController();
    const { signal } = controller;
    try {
      await (onRunAgain !== undefined ? onRunAgain(signal) : postRunAgain({ signal }));
    } catch (error: unknown) {
      if (error instanceof UnauthorizedError) {
        handleUnauthorized();
      }
      throw error;
    } finally {
      // After a failure too: GitHub may have started the run all the same.
      if (!signal.aborted) {
        await refreshRuns(signal);
      }
      controller.abort();
    }
  }, [handleUnauthorized, onRunAgain, refreshRuns, requestController]);

  const effectivePendingKeys = useMemo(() => {
    const keys = new Set<string>(pendingKeys);
    if (pending !== null) {
      for (const entry of pending.pending) {
        if (entry.status === "dispatched" || entry.status === "running") {
          keys.add(entry.key);
        }
      }
    }
    return keys.size > 0 ? keys : pendingKeys;
  }, [pending, pendingKeys]);

  const handleChangeChatPreference = useCallback(
    (choice: ChatModelChoice) => {
      setChatModels((current) =>
        current === null ? current : { ...current, last_choice: choice },
      );
      const controller = requestController();
      void putChatPreferences(choice, { signal: controller.signal })
        .then(
          (updated) => {
            if (!controller.signal.aborted && !unauthorizedRef.current) {
              setChatModels(updated);
            }
          },
          (error: unknown) => {
            if (error instanceof UnauthorizedError) {
              handleUnauthorized();
              return;
            }
            // Not saved: show what the server still has.
            return fetchChatModels({ signal: controller.signal }).then(
              (catalog) => {
                if (!controller.signal.aborted) setChatModels(catalog);
              },
              () => undefined,
            );
          },
        )
        .finally(() => controller.abort());
    },
    [handleUnauthorized, requestController],
  );

  if (unauthorized) {
    return null;
  }

  const chatSession = sessions?.sessions.find(({ id }) => id === chatId);
  // Until the chats are known, one is taken for Scout's, whose sidebar is empty until then.
  const inScout =
    underPicks ||
    (isChatRoute &&
      (sessions === null ? !sessionsError : chatSession !== undefined && isScoutChat(chatSession)));
  const compact = inScout && !wide;
  const railClosed = railFloats ? !railOver.open : railChoice;

  const themeSwitch = (
    <div className="theme-switch" role="group" aria-label="Theme">
      {THEME_OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          className="theme-btn"
          aria-pressed={preference === option.value}
          onClick={() => setPreference(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
  const newChat = (scoutOnly: boolean) => (
    <NewChatPage
      key={scoutOnly ? "scout" : "holt"}
      repoOnly={scoutOnly}
      catalog={chatModels}
      onCatalogRefresh={setChatModels}
      sessions={sessions?.sessions ?? []}
      onPreference={handleChangeChatPreference}
      onStarted={() => {
        refreshPulls();
        return refreshSessionsForPicks();
      }}
      onUnauthorized={handleUnauthorized}
    >
      {scoutOnly ? null : <NeedsYou pulls={pulls} />}
    </NewChatPage>
  );
  const picksPage = (
    <ScoutHome
      scout={scout}
      sessions={sessions}
      projects={projects}
      models={chatModels}
      pulls={pulls}
      compact={compact}
      onModel={handleChangeChatPreference}
      onStarted={refreshSessionsForPicks}
      onUnauthorized={handleUnauthorized}
    >
      <PicksRoute
        scout={scout}
        scoutError={scoutError}
        pending={pending}
        sessions={sessions}
        sessionsError={sessionsError}
        chatModels={chatModels}
        onRefreshScout={refreshScoutForPicks}
        onRefreshPending={refreshPendingForPicks}
        onRefreshSessions={refreshSessionsForPicks}
        onUnauthorized={handleUnauthorized}
      />
    </ScoutHome>
  );
  const pullLists = (view: "sent" | "merged") => (
    <PullsPage pulls={pulls}>
      <PullLists view={view} pulls={pulls} scout={scout} onUnauthorized={handleUnauthorized} />
    </PullsPage>
  );
  // Picks an earlier setup synced are still worth a look.
  const picks = scout?.not_connected === undefined || scout.not_connected.had_data;

  return (
    <div
      className={`app-shell${isChatRoute ? " app-shell--chat" : ""}${inScout ? " app-shell--scout" : ""}${compact ? " app-shell--compact" : ""}`}
      data-rail={inScout && wide ? (railClosed || railFloats ? "closed" : "open") : undefined}
    >
      {banner}
      <header className="topbar">
        {inScout ? (
          <ScoutTop closed={wide && (railClosed || railFloats)} />
        ) : (
          <Link to="/" className="topbar-brand" aria-label="Holt">
            <svg aria-hidden="true" width="95" height="33" viewBox="0 0 304 104" fillRule="evenodd">
              <path fill="var(--accent)" transform="translate(0 1)" d={currentLogo.symbol} />
              <path
                fill="currentColor"
                transform="translate(136 0) skewX(-8)"
                d={currentLogo.lettering}
              />
            </svg>
          </Link>
        )}
        {compact && syncState !== "error" ? (
          <span className="scout-name">OSS Scout</span>
        ) : inScout && (syncState === "synced" || (wide && (railClosed || railFloats))) ? null : (
          <div className="topbar-controls">
            <SyncBadge syncState={syncState} />
          </div>
        )}
      </header>

      {updateAvailable ? (
        <div className="update-banner" role="status">
          <span>Update available</span>
          <button type="button" className="update-btn" onClick={onApplyUpdate}>
            Reload Holt
          </button>
        </div>
      ) : null}

      <div className="shell-body">
        {compact ? (
          // In a chat its own views are there.
          isChatRoute ? null : (
            <ScoutBar sessions={sessions?.sessions ?? []} pulls={pulls.data} />
          )
        ) : inScout ? (
          <ScoutRail
            sessions={sessions?.sessions ?? null}
            projects={projects}
            pulls={pulls.data}
            titles={titles}
            closed={railClosed}
            floats={railFloats}
            onClosed={(closed) =>
              railFloats ? setRailOver({ floats: true, open: !closed }) : setRailChoice(closed)
            }
          />
        ) : (
          <PrimaryNav
            apps={status?.apps ?? []}
            sessions={navSessions}
            inboxCount={inboxCount ?? status?.inbox_unhandled ?? 0}
            picks={picks}
            themeSwitch={themeSwitch}
          />
        )}

        <main
          className={
            isChatRoute
              ? "main-content main-content--chat"
              : underPicks
                ? "main-content main-content--wide"
                : "main-content"
          }
        >
          <Suspense
            fallback={
              <div className="card">
                <p className="page-lead" role="status">
                  Loading…
                </p>
              </div>
            }
          >
            <Routes>
              <Route path="/" element={<HomeRoute hash={hash}>{newChat(false)}</HomeRoute>} />
              <Route path="/new" element={newChat(false)} />
              <Route path={SCOUT_NEW_CHAT} element={newChat(true)} />
              <Route
                path={DASHBOARD_PATH}
                element={
                  <DashboardPage
                    status={status}
                    syncState={syncState}
                    scout={scout}
                    scoutError={scoutError}
                    runs={runs}
                    onRunAgain={handleRunAgain}
                    hash={hash}
                    pendingKeys={effectivePendingKeys}
                    sessions={sessions}
                    sessionsError={sessionsError}
                    retrySessions={() => void refreshSessionsForPicks()}
                    chatModels={chatModels}
                    titles={titles}
                    onUnauthorized={handleUnauthorized}
                    onDispatched={refreshAfterDispatch}
                    onRetry={() => void refreshScoutForPicks()}
                  />
                }
              />
              <Route path="/picks" element={picksPage} />
              {/* Its address before the picks were one list. */}
              <Route path="/picks/work" element={<Navigate replace to={`/picks${hash}`} />} />
              {/* Pages of a phone. A wide screen has both beside the picks. */}
              <Route
                path={REPLIES_PATH}
                element={
                  compact ? (
                    <Replies pulls={pulls} sessions={sessions?.sessions ?? []} heading="h1" />
                  ) : (
                    <Navigate replace to="/picks" />
                  )
                }
              />
              <Route
                path={CHATS_PATH}
                element={
                  compact ? (
                    <section className="scout-chats" aria-labelledby="scout-chats-heading">
                      <h1 id="scout-chats-heading" className="page-title">
                        Chats
                      </h1>
                      <ScoutChats
                        sessions={sessions?.sessions ?? null}
                        projects={projects}
                        pulls={pulls.data}
                        titles={titles}
                      />
                    </section>
                  ) : (
                    <Navigate replace to="/picks" />
                  )
                }
              />
              <Route path="/picks/sent" element={pullLists("sent")} />
              <Route path="/picks/merged" element={pullLists("merged")} />
              <Route
                path="/picks/pull/:owner/:repo/:number"
                element={
                  <PullPage
                    sessions={sessions?.sessions ?? []}
                    onChanged={refreshPulls}
                    onUnauthorized={handleUnauthorized}
                  />
                }
              />
              <Route
                path="/inbox"
                element={
                  <InboxPage
                    applierEnabled={status?.apps?.includes("applier") ?? true}
                    onUnauthorized={handleUnauthorized}
                    onCountChange={setInboxCount}
                  />
                }
              />
              <Route
                path="/work"
                element={
                  <WorkPage
                    sessions={sessions}
                    sessionsError={sessionsError}
                    titles={titles}
                    handleUnauthorized={handleUnauthorized}
                    picks={picks}
                    ownerShellEnabled={status?.owner_shell_enabled}
                    onSessionsChanged={refreshSessionsForPicks}
                  />
                }
              />
              <Route
                path="/work/:id"
                element={
                  <WorkPage
                    sessions={sessions}
                    sessionsError={sessionsError}
                    titles={titles}
                    handleUnauthorized={handleUnauthorized}
                    ownerShellEnabled={status?.owner_shell_enabled}
                    onSessionsChanged={refreshSessionsForPicks}
                  />
                }
              />
              <Route
                path="/work/:id/chat"
                element={
                  <WorkPage
                    sessions={sessions}
                    sessionsError={sessionsError}
                    titles={titles}
                    handleUnauthorized={handleUnauthorized}
                    ownerShellEnabled={status?.owner_shell_enabled}
                    onSessionsChanged={refreshSessionsForPicks}
                    onPullsChanged={pulls.refresh}
                    pulls={pulls.data}
                    chat
                    workspace={inScout && sessions === null ? "waiting" : inScout}
                    compact={compact}
                  />
                }
              />
              <Route
                path="/projects/:id"
                element={
                  <ProjectRoute
                    sessions={sessions}
                    titles={titles}
                    onUnauthorized={handleUnauthorized}
                  />
                }
              />
              <Route
                path="/history"
                element={
                  <HistoryRoute
                    handleUnauthorized={handleUnauthorized}
                    {...(loadHistory === undefined ? {} : { loadHistory })}
                    {...(loadTranscript === undefined ? {} : { loadTranscript })}
                  />
                }
              />
              <Route
                path="/applier/*"
                element={<ApplierPage onUnauthorized={handleUnauthorized} />}
              />
              <Route path="/arena/*" element={<ArenaPage onUnauthorized={handleUnauthorized} />} />
              <Route
                path="/usage"
                element={
                  <UsagePage
                    onUnauthorized={handleUnauthorized}
                    {...(loadUsage === undefined ? {} : { loadUsage })}
                  />
                }
              />
              <Route
                path="/usage/limits"
                element={<LimitsPage onUnauthorized={handleUnauthorized} />}
              />
              <Route
                path="/usage/devices"
                element={<UsageDevicesPage onUnauthorized={handleUnauthorized} />}
              />
              <Route
                path="/evaluations"
                element={<EvaluationsPage onUnauthorized={handleUnauthorized} />}
              />
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        </main>
      </div>
    </div>
  );
}

export function App({ initialEntries, ...shellProps }: AppProps = {}) {
  if (initialEntries !== undefined || typeof window === "undefined") {
    return (
      <MemoryRouter initialEntries={initialEntries ?? ["/"]}>
        <AppShell {...shellProps} />
      </MemoryRouter>
    );
  }

  return (
    <BrowserRouter>
      <AppShell {...shellProps} />
    </BrowserRouter>
  );
}
