import {
  isActiveSessionStatus,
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
  useParams,
} from "react-router-dom";
import {
  fetchChatModels,
  fetchPending,
  fetchProjects,
  fetchRuns,
  fetchScout,
  fetchSessions,
  fetchStatus,
  postAction,
  postRunAgain,
  putChatPreferences,
  UnauthorizedError,
} from "./api.js";
import type { UsageFilterParams } from "./api/usage.js";
import { LoadError } from "./components/LoadError.js";
import { HoltMark, SearchIcon } from "./components/icons.js";
import type { NavSession } from "./components/PrimaryNav.js";
import { activeSessionsFirstWaiting, inRail, isUnderWay } from "./components/SessionRow.js";
import { chatState, needsOwner } from "./components/session-status.js";
import { NewChatPage } from "./components/NewChatPage.js";
import { WorkSessionsList } from "./components/WorkSessionsList.js";
import type { ProjectPage } from "./components/ProjectPage.js";
import { canonicalItemKey, headlinesByKey, sessionWorkPath } from "./pick-helpers.js";
import { useAvailability } from "./use-availability.js";
import { subscribeProjectsChanged, type ProjectsState } from "./use-projects.js";
import { useBackCloses, usePhone } from "./phone.js";
import { pullOfChat, pullsForOwner, usePulls, type PullsState } from "./pulls/use-pulls.js";
import { parseFlag, useKept } from "./scout/layout.js";
import { isScoutChat, pullsOfSession } from "./scout/repos.js";
import { ScoutHome } from "./scout/ScoutHome.js";
import { Replies } from "./scout/Replies.js";
import { ScoutChats, ScoutRail } from "./scout/ScoutRail.js";
import { CHATS_PATH, REPLIES_PATH, ScoutSubtabs } from "./scout/ScoutSubtabs.js";
import { APP_LABELS, appOf, chatApp, hasCodeWorkspace, type HoltApp } from "./shell/app-model.js";
import { AppStrip } from "./shell/AppStrip.js";
import { ChatSidebar } from "./shell/ChatSidebar.js";
import { CommandPalette, type PaletteChat } from "./shell/CommandPalette.js";
import { MobileBar } from "./shell/MobileBar.js";
import { SystemSidebar } from "./shell/SystemSidebar.js";
import { useTheme, type ThemePreference } from "./theme.js";
import { useMediaQuery } from "./use-media-query.js";
import { startVisibilityInterval } from "./use-visibility-poll.js";

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

const ApplierPage = lazy(() =>
  import("./applier/ApplierPage.js").then((module) => ({ default: module.ApplierPage })),
);
const ArenaPage = lazy(() =>
  import("./arena/ArenaPage.js").then((module) => ({ default: module.ArenaPage })),
);
const ChatPage = lazy(() =>
  import("./components/ChatPage.js").then((module) => ({ default: module.ChatPage })),
);
const ContextPage = lazy(() =>
  import("./context/ContextPage.js").then((module) => ({ default: module.ContextPage })),
);
const DashboardPage = lazy(() =>
  import("./components/DashboardPage.js").then((module) => ({ default: module.DashboardPage })),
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
const PicksList = lazy(() =>
  import("./components/PicksList.js").then((module) => ({ default: module.PicksList })),
);
const ProjectPageLazy = lazy(() =>
  import("./components/ProjectPage.js").then((module) => ({ default: module.ProjectPage })),
);
const PullLists = lazy(() =>
  import("./pulls/PullLists.js").then((module) => ({ default: module.PullLists })),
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
const WorkBriefing = lazy(() =>
  import("./components/WorkBriefing.js").then((module) => ({ default: module.WorkBriefing })),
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

/** The chats of a list: the active ones, those waiting for the owner first, then the newest ended. */
function navSessionsOf(
  all: readonly SessionDto[],
  titles: ReadonlyMap<string, string>,
  endedShown = RAIL_ENDED_CHATS,
): NavSession[] {
  const sessions = all.filter(inRail);
  const hasWork = (session: SessionDto): boolean => (session.work?.length ?? 0) > 0;
  const endedWithWork = sessions.filter((session) => !isUnderWay(session) && hasWork(session));
  const ended = sessions
    .filter((session) => !isUnderWay(session) && !hasWork(session))
    .slice(0, endedShown);
  return [...activeSessionsFirstWaiting(sessions), ...endedWithWork, ...ended].map((session) => ({
    id: session.id,
    to: sessionWorkPath(session),
    title:
      session.title ??
      (session.key === null ? "Chat" : (titles.get(canonicalItemKey(session.key)) ?? session.key)),
    ...chatState(session),
    ...(hasWork(session) ? { runningWork: true } : {}),
  }));
}

const onMac = (): boolean => /Mac|iPhone|iPad/.test(window.navigator.platform);

/** Cmd+K or Ctrl+K opens and closes the search. On a Mac, Ctrl+K belongs to the text fields. */
function useSearchKey(toggle: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = event.metaKey || (event.ctrlKey && !onMac());
      if (!command || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k") return;
      // A terminal has its own use for the key.
      if ((event.target as Element | null)?.closest?.(".terminal")) return;
      event.preventDefault();
      toggle();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [toggle]);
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

const RouteFallback = (
  <div className="card">
    <p className="page-lead" role="status">
      Loading…
    </p>
  </div>
);

/** The pull requests Scout follows, open or done. */
function PullsPage({ pulls, children }: { pulls: PullsState; children: ReactNode }) {
  const mine = pullsForOwner(pulls);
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
      <Suspense fallback={RouteFallback}>{children}</Suspense>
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
      <Suspense fallback={RouteFallback}>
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
      </Suspense>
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

function ProjectRoute(props: Omit<Parameters<typeof ProjectPage>[0], "projectId">) {
  const { id = "" } = useParams<{ id: string }>();
  // A page of its own for each project: nothing carries over.
  return <ProjectPageLazy key={id} projectId={id} {...props} />;
}

function WorkPage({
  sessions,
  sessionsError,
  titles,
  handleUnauthorized,
  ownerShellEnabled,
  projectsState,
  onSessionsChanged,
  onPullsChanged,
  picks = true,
  chat = false,
  pulls = null,
  workspace = false,
  compact = false,
  chatModels = null,
  app = null,
}: {
  sessions: SessionsResponse | null;
  sessionsError: boolean;
  titles: ReadonlyMap<string, string>;
  handleUnauthorized: () => void;
  ownerShellEnabled?: boolean | undefined;
  projectsState?: ProjectsState;
  onSessionsChanged?: () => Promise<void>;
  onPullsChanged?: () => void;
  picks?: boolean;
  /** `/work/:id/chat`: renders the full-height chat page. */
  chat?: boolean;
  pulls?: PullsState["data"];
  /** The chat works in a repository: its code and its issue are beside it. */
  workspace?: boolean | "waiting";
  /** On a narrow screen, where one of them is shown at a time. */
  compact?: boolean;
  chatModels?: ChatModelsResponse | null;
  /** Whose chat it is, once that is known. */
  app?: HoltApp | null;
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
        initialCatalog={chatModels}
        onUnauthorized={handleUnauthorized}
        ownerShellEnabled={ownerShellEnabled}
        pull={pullOfChat(pulls, sessionId)}
        workspace={workspace}
        compact={compact}
        inScout={app === "scout"}
        relatedPull={related.find(({ state }) => state === "open") ?? related[0]}
        onDrop={(key) => postAction({ key, action: "unpair" })}
        listed={session}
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
        <Suspense fallback={RouteFallback}>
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
                <Suspense fallback={null}>
                  <WorkBriefing
                    slug={session.slug}
                    mode={session.mode}
                    onUnauthorized={handleUnauthorized}
                  />
                </Suspense>
              )
            }
          />
        </Suspense>
      ) : id !== undefined ? (
        <>
          <p className="page-lead">Holt has no session “{id}”. The link may be incomplete.</p>
          <Link to="/work" className="btn-link">
            See all sessions
          </Link>
        </>
      ) : (
        <WorkSessionsList
          sessions={sessions}
          sessionsError={sessionsError}
          titles={titles}
          projects={projectsState?.projects ?? null}
          onRetryProjects={projectsState?.failed ? projectsState.retry : undefined}
          picks={picks}
          onRetry={() => void onSessionsChanged?.()}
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
    const load =
      loadHistory ??
      ((signal: AbortSignal) =>
        import("./api/history.js").then(({ fetchHistory }) => fetchHistory({ signal })));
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
          ((entryId: number, signal: AbortSignal) =>
            import("./api/history.js").then(({ fetchTranscript }) =>
              fetchTranscript(entryId, { signal }),
            ));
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
  const { pathname, hash, search } = useLocation();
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
  const [projects, setProjects] = useState<readonly ProjectDto[] | null>(null);
  const [projectsError, setProjectsError] = useState(false);
  const [inboxCount, setInboxCount] = useState<number | null>(null);
  const [unauthorized, setUnauthorized] = useState(false);
  // Terminal for this shell: a sibling request that settles later must not bring it back.
  const unauthorizedRef = useRef(false);
  const wasActiveRef = useRef({ nightly: false, pending: false });
  // Aborted on unmount and on a 401; every request's signal follows it.
  const lifetimeRef = useRef(new AbortController());
  const scoutLoadedRef = useRef(false);
  const sessionsLoadedAtRef = useRef(0);
  const modelsLoadedAtRef = useRef(0);
  const projectsLoadedAtRef = useRef(0);
  const chatId = CHAT_PATH.exec(pathname)?.[1];
  const isChatRoute = chatId !== undefined;
  /** The two lists of picks, and all that is shown under Picks. */
  const onPicks = pathname === "/picks";
  const underPicks = pathname === "/picks" || pathname.startsWith("/picks/");
  // `appOf` alone decides which app is open. Until the chats are known, a chat is nobody's yet.
  const chatSession = sessions?.sessions.find(({ id }) => id === chatId);
  const chatUnknown = isChatRoute && sessions === null && !sessionsError;
  const currentApp = chatUnknown ? null : appOf(pathname, chatSession);
  const inScout = currentApp === "scout";
  /** Whether the code is beside the open chat, whichever app the chat is in. */
  const workspace = chatUnknown
    ? "waiting"
    : isChatRoute && chatSession !== undefined && hasCodeWorkspace(chatSession);
  // Picks an earlier setup synced are still worth a look.
  const picks = scout?.not_connected === undefined || scout.not_connected.had_data;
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
    sessionsLoadedAtRef.current = 0;
    modelsLoadedAtRef.current = 0;
    projectsLoadedAtRef.current = 0;
    unauthorizedRef.current = true;
    lifetimeRef.current.abort();
    setUnauthorized(true);
    setSyncState("error");
  }, []);

  const phone = usePhone();
  const wide = useMediaQuery(SCOUT_WIDE);
  const roomy = useMediaQuery(RAIL_BESIDE);
  const compact = !wide && (inScout || workspace !== false);
  /** Whether the owner closed the sidebar. */
  const [railChoice, setRailChoice] = useKept("holt:scout:rail", parseFlag);
  /** With the code beside a chat there is no room for the sidebar too: it is closed at first. */
  const crowded = workspace !== false && !roomy;
  const [railOver, setRailOver] = useState({ crowded, open: false });
  if (railOver.crowded !== crowded) {
    // Whoever types in it goes on there.
    const typing = document.activeElement?.closest(".app-sidebar .sidebar-search") != null;
    setRailOver({ crowded, open: crowded && typing });
  }
  const railClosed = crowded ? !railOver.open : railChoice;
  const setRailClosed = (closed: boolean) =>
    crowded ? setRailOver({ crowded, open: !closed }) : setRailChoice(closed);
  const hasSidebar =
    !phone &&
    (currentApp === "chat" || currentApp === "system" || ((inScout || chatUnknown) && wide));
  /** Scout's opens over the page, which keeps its place under it. */
  const railFloats = inScout && crowded;

  const pulls = usePulls(!unauthorized && picks, handleUnauthorized);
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
            sessionsLoadedAtRef.current = Date.now();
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

  const updateChatModels = useCallback((catalog: ChatModelsResponse) => {
    modelsLoadedAtRef.current = Date.now();
    setChatModels(catalog);
  }, []);

  const refreshModels = useCallback(
    (signal: AbortSignal) =>
      fetchChatModels({ signal }).then(
        (catalog) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            updateChatModels(catalog);
          }
        },
        (error: unknown) => {
          if (!signal.aborted && !unauthorizedRef.current && error instanceof UnauthorizedError) {
            handleUnauthorized();
          }
        },
      ),
    [handleUnauthorized, updateChatModels],
  );

  const refreshProjects = useCallback(
    (signal: AbortSignal) =>
      fetchProjects({ signal }).then(
        (found) => {
          if (!signal.aborted && !unauthorizedRef.current) {
            projectsLoadedAtRef.current = Date.now();
            setProjects(found);
            setProjectsError(false);
          }
        },
        (error: unknown) => {
          if (signal.aborted || unauthorizedRef.current) return;
          if (error instanceof UnauthorizedError) {
            handleUnauthorized();
            return;
          }
          setProjectsError(true);
        },
      ),
    [handleUnauthorized],
  );

  const putProject = useCallback((project: ProjectDto) => {
    projectsLoadedAtRef.current = Date.now();
    setProjects((current) =>
      [...(current ?? []).filter(({ id }) => id !== project.id), project].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    );
  }, []);

  const retryProjects = useCallback(() => {
    setProjectsError(false);
    const controller = requestController();
    void refreshProjects(controller.signal).finally(() => controller.abort());
  }, [refreshProjects, requestController]);

  const projectsState = useMemo<ProjectsState>(
    () => ({ projects, failed: projectsError, put: putProject, retry: retryProjects }),
    [projects, projectsError, putProject, retryProjects],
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

  // Sessions are loaded once here, then kept fresh by the visibility poll and after actions.
  useEffect(() => {
    if (unauthorizedRef.current) return undefined;
    const controller = requestController();
    void refreshSessions(controller.signal);
    return () => controller.abort();
  }, [refreshSessions, requestController]);

  // Any page that adds, renames or removes a project notifies the shell's shared list.
  useEffect(() => {
    if (unauthorized) return undefined;
    return subscribeProjectsChanged(() => {
      if (unauthorizedRef.current) return;
      const controller = requestController();
      void refreshProjects(controller.signal).finally(() => controller.abort());
    });
  }, [refreshProjects, requestController, unauthorized]);

  // Returning to the tab re-reads models (e.g. after signing in to a provider) and projects.
  useEffect(() => {
    if (unauthorized || typeof document === "undefined") return undefined;
    const onVisibility = () => {
      if (document.hidden || unauthorizedRef.current) return;
      const controller = requestController();
      const tasks: Promise<void>[] = [];
      if (modelsLoadedAtRef.current > 0) tasks.push(refreshModels(controller.signal));
      if (projectsLoadedAtRef.current > 0) tasks.push(refreshProjects(controller.signal));
      if (tasks.length === 0) controller.abort();
      else void Promise.all(tasks).finally(() => controller.abort());
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [refreshModels, refreshProjects, requestController, unauthorized]);

  const onNewChat = pathname === "/" || pathname === "/new" || pathname === SCOUT_NEW_CHAT;
  const needsProjects = (wide && inScout) || pathname === "/work" || onNewChat;
  const chatMissing =
    isChatRoute && sessions !== null && !sessions.sessions.some(({ id }) => id === chatId);

  useEffect(() => {
    if (unauthorizedRef.current) {
      return undefined;
    }
    const controller = requestController();
    const now = Date.now();
    const showsScout = pathname === DASHBOARD_PATH || onPicks;
    // Once on the other pages too: sessions are named after the scout's headlines.
    if (showsScout || !scoutLoadedRef.current) void refreshScout(controller.signal);
    if (showsScout) void refreshPending(controller.signal);
    if (pathname === DASHBOARD_PATH) {
      void refreshRuns(controller.signal);
    }
    // Re-read sessions on navigation only when missing or stale (mount + poll + actions cover the rest).
    if (
      chatMissing ||
      (sessionsLoadedAtRef.current > 0 &&
        now - sessionsLoadedAtRef.current >= IDLE_POLL_INTERVAL_MS)
    ) {
      void refreshSessions(controller.signal);
    }
    if (
      (onPicks && modelsLoadedAtRef.current === 0) ||
      ((onPicks || onNewChat) &&
        modelsLoadedAtRef.current > 0 &&
        now - modelsLoadedAtRef.current >= IDLE_POLL_INTERVAL_MS)
    ) {
      void refreshModels(controller.signal);
    }
    if (
      needsProjects &&
      (projectsLoadedAtRef.current === 0 ||
        now - projectsLoadedAtRef.current >= IDLE_POLL_INTERVAL_MS)
    ) {
      void refreshProjects(controller.signal);
    }
    return () => {
      controller.abort();
    };
  }, [
    chatMissing,
    needsProjects,
    onNewChat,
    onPicks,
    pathname,
    refreshModels,
    refreshPending,
    refreshProjects,
    refreshRuns,
    refreshScout,
    refreshSessions,
    requestController,
  ]);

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
  /** Every chat is in one app only. */
  const { chatSessions, scoutSessions } = useMemo(() => {
    const all = sessions?.sessions ?? [];
    return {
      chatSessions: all.filter((session) => !isScoutChat(session)),
      scoutSessions: all.filter(isScoutChat),
    };
  }, [sessions]);
  const chatNavSessions = useMemo(
    () => navSessionsOf(chatSessions, titles),
    [chatSessions, titles],
  );
  const paletteChats = useMemo((): PaletteChat[] => {
    const all = sessions?.sessions ?? [];
    const apps = new Map(all.map((session) => [session.id, chatApp(session)]));
    return navSessionsOf(all, titles, all.length).map((chat) => ({
      ...chat,
      app: apps.get(chat.id) ?? "chat",
    }));
  }, [sessions, titles]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Where the focus was, and is again once the search closes. */
  const paletteOpener = useRef<Element | null>(null);
  const togglePalette = useCallback(() => {
    if (!paletteOpen) paletteOpener.current = document.activeElement;
    setPaletteOpen(!paletteOpen);
  }, [paletteOpen]);
  const closePalette = useCallback(() => {
    setPaletteOpen(false);
    if (paletteOpener.current instanceof HTMLElement) paletteOpener.current.focus();
  }, []);
  useBackCloses(paletteOpen, closePalette);
  useSearchKey(paletteOpen ? closePalette : togglePalette);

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
              updateChatModels(updated);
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
                if (!controller.signal.aborted) updateChatModels(catalog);
              },
              () => undefined,
            );
          },
        )
        .finally(() => controller.abort());
    },
    [handleUnauthorized, requestController, updateChatModels],
  );

  if (unauthorized) {
    return null;
  }

  const enabledApps = status?.apps ?? [];
  const showScout = picks || inScout;
  const chatWaiting = chatSessions.filter(
    (session) => inRail(session) && needsOwner(session),
  ).length;
  const scoutChatsWaiting = scoutSessions.filter(
    (session) => inRail(session) && needsOwner(session),
  ).length;
  const pullsWaiting = pullsForOwner(pulls);
  const scoutWaiting = pullsWaiting + scoutChatsWaiting;
  const unhandled = inboxCount ?? status?.inbox_unhandled ?? 0;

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
      // A link to another project opens it afresh.
      key={`${scoutOnly ? "scout" : "holt"} ${new URLSearchParams(search).get("project") ?? ""}`}
      repoOnly={scoutOnly}
      catalog={chatModels}
      onCatalogRefresh={updateChatModels}
      projectsState={projectsState}
      sessions={sessions?.sessions ?? []}
      maxSessions={sessions?.max_sessions}
      onPreference={handleChangeChatPreference}
      onStarted={() => {
        refreshPulls();
        return refreshSessionsForPicks();
      }}
      onUnauthorized={handleUnauthorized}
    />
  );
  const picksPage = (
    <ScoutHome
      scout={scout}
      sessions={sessions}
      projects={projects ?? []}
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

  return (
    <div
      className={[
        "app-shell app-shell--unified",
        isChatRoute ? "app-shell--chat" : "",
        inScout ? "app-shell--scout" : "",
        workspace === false ? "" : "app-shell--bench",
        compact ? "app-shell--compact" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-sidebar={
        !hasSidebar
          ? "none"
          : railFloats || (railClosed && currentApp !== "system")
            ? "collapsed"
            : "open"
      }
    >
      {banner}
      {/* A chat has a header of its own, with the way back, and says itself what is wrong. */}
      {phone && !isChatRoute && currentApp !== null ? (
        <header className="mobile-topbar">
          <Link to="/new" className="mobile-topbar-left">
            <HoltMark />
            <span className="visually-hidden">Holt</span>
            <span>{APP_LABELS[currentApp]}</span>
          </Link>
          <div className="mobile-topbar-right">
            {syncState === "synced" ? null : <SyncBadge syncState={syncState} />}
            <button
              type="button"
              className="sidebar-icon-btn"
              aria-label="Search and commands"
              onClick={togglePalette}
            >
              <SearchIcon />
            </button>
          </div>
        </header>
      ) : null}

      {updateAvailable ? (
        <div className="update-banner" role="status">
          <span>Update available</span>
          <button type="button" className="update-btn" onClick={onApplyUpdate}>
            Reload Holt
          </button>
        </div>
      ) : null}

      {phone ? null : (
        <AppStrip
          current={currentApp}
          enabledApps={enabledApps}
          showScout={showScout}
          chatWaiting={chatWaiting}
          scoutWaiting={scoutWaiting}
          inboxCount={unhandled}
          syncState={syncState}
          onOpenPalette={togglePalette}
        />
      )}

      {!hasSidebar ? null : currentApp === "chat" ? (
        <ChatSidebar sessions={chatNavSessions} closed={railClosed} onClosed={setRailClosed} />
      ) : currentApp === "system" ? (
        <SystemSidebar themeSwitch={themeSwitch} />
      ) : inScout ? (
        <ScoutRail
          sessions={sessions === null ? null : scoutSessions}
          projects={projects ?? []}
          pulls={pulls.data}
          titles={titles}
          waiting={pullsWaiting}
          closed={railClosed}
          floats={railFloats}
          onClosed={setRailClosed}
        />
      ) : (
        // Its place, until it is known whose chat this is.
        <div className="app-sidebar" aria-hidden="true" />
      )}

      <main
        className={
          isChatRoute
            ? "main-content main-content--chat"
            : underPicks
              ? "main-content main-content--wide"
              : currentApp === "applier"
                ? "main-content main-content--applier"
                : currentApp === "arena"
                  ? "main-content main-content--arena"
                  : "main-content"
        }
      >
        {compact && !isChatRoute ? (
          <ScoutSubtabs pullsWaiting={pullsWaiting} chatsWaiting={scoutChatsWaiting} />
        ) : null}
        <Suspense fallback={RouteFallback}>
          <Routes>
            <Route path="/" element={<HomeRoute hash={hash}>{newChat(false)}</HomeRoute>} />
            <Route path="/new" element={newChat(false)} />
            <Route path={SCOUT_NEW_CHAT} element={newChat(true)} />
            <Route
              path={DASHBOARD_PATH}
              element={
                <section aria-labelledby="dashboard-heading">
                  <h1 id="dashboard-heading" className="page-title">
                    Dashboard
                  </h1>
                  <Suspense fallback={RouteFallback}>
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
                  </Suspense>
                </section>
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
                      sessions={sessions === null ? null : scoutSessions}
                      projects={projects ?? []}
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
                  pulls={pulls}
                  sessions={sessions?.sessions ?? []}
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
                  projectsState={projectsState}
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
                  chatModels={chatModels}
                  chat
                  workspace={workspace}
                  compact={compact}
                  app={currentApp}
                />
              }
            />
            <Route
              path="/context"
              element={
                <ContextPage
                  applier={enabledApps.includes("applier")}
                  onUnauthorized={handleUnauthorized}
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

      {phone && !isChatRoute && currentApp !== null ? (
        <MobileBar
          current={currentApp}
          enabledApps={enabledApps}
          showScout={showScout}
          chatSessions={chatNavSessions}
          chatWaiting={chatWaiting}
          scoutWaiting={scoutWaiting}
          inboxCount={unhandled}
          themeSwitch={themeSwitch}
        />
      ) : null}

      <CommandPalette
        open={paletteOpen}
        onClose={closePalette}
        enabledApps={enabledApps}
        showScout={showScout}
        chats={paletteChats}
        themeSwitch={themeSwitch}
      />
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
