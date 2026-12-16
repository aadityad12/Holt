import {
  isSessionId,
  type HistoryEntryDto,
  type PendingResponse,
  type RunAgainResponse,
  type RunsResponse,
  type ScoutSummaryResponse,
  type SessionDto,
  type SessionsResponse,
  type StatusResponse,
} from "@holt/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BrowserRouter,
  Link,
  MemoryRouter,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  ApiResponseError,
  fetchHistory,
  fetchPending,
  fetchRuns,
  fetchScout,
  fetchSession,
  fetchSessions,
  fetchStatus,
  fetchTranscript,
  postCleanup,
  postRunAgain,
  UnauthorizedError,
} from "./api.js";
import { ActivityFeed } from "./components/ActivityFeed.js";
import { CleanupConfirm } from "./components/CleanupConfirm.js";
import { HistoryPage } from "./components/HistoryPage.js";
import { ACTIVE_RUN_STATUSES, DashboardHeader } from "./components/DashboardHeader.js";
import { PicksList } from "./components/PicksList.js";
import { TerminalView } from "./terminal/TerminalView.js";
import { useTheme, type ThemePreference } from "./theme.js";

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
  pendingKeys?: ReadonlySet<string>;
  updateAvailable?: boolean;
  onApplyUpdate?: () => void;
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

const ACTIVE_POLL_INTERVAL_MS = 15_000;
const IDLE_POLL_INTERVAL_MS = 60_000;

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
}: {
  status: StatusResponse | null;
  syncState: SyncState;
  scout: ScoutSummaryResponse | null;
  scoutError: boolean;
  runs: RunsResponse | null;
  onRunAgain: () => Promise<void>;
  hash: string;
  pendingKeys?: ReadonlySet<string> | undefined;
}) {
  return (
    <section aria-labelledby="dashboard-heading">
      <h1 id="dashboard-heading" className="page-title">
        Dashboard
      </h1>
      <p className="page-lead">Activity feed and daemon health.</p>

      <DashboardHeader scout={scout} runs={runs} onRunAgain={onRunAgain} />

      {scout !== null ? (
        <>
          {scoutError ? (
            <div className="feed-notice" role="status">
              <p>Couldn&apos;t refresh activity feed.</p>
            </div>
          ) : null}
          <ActivityFeed
            scout={scout}
            hash={hash}
            {...(pendingKeys !== undefined ? { pendingKeys } : {})}
          />
        </>
      ) : scoutError ? (
        <div className="card">
          <p className="error-text">Unable to load activity feed.</p>
        </div>
      ) : (
        <div className="card">
          <p className="page-lead">Loading activity feed…</p>
        </div>
      )}

      <div className="card">
        <h2>Server status</h2>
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
      </div>
    </section>
  );
}

function PicksPage({
  scout,
  scoutError,
  pending,
  sessions,
  sessionsError,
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
  onRefreshScout: () => Promise<void>;
  onRefreshPending: () => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onUnauthorized: () => void;
}) {
  return (
    <section aria-labelledby="picks-heading">
      <h1 id="picks-heading" className="page-title">
        Picks
      </h1>
      <p className="page-lead">Scout suggestions you can snooze, skip, or start working on.</p>
      {scout !== null ? (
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
            onUnauthorized={onUnauthorized}
            onRefreshScout={() => onRefreshScout()}
            onRefreshPending={() => onRefreshPending()}
            onRefreshSessions={() => onRefreshSessions()}
          />
        </>
      ) : scoutError ? (
        <div className="card">
          <p className="error-text">Unable to load picks.</p>
        </div>
      ) : (
        <div className="card">
          <p className="page-lead">Loading picks…</p>
        </div>
      )}
    </section>
  );
}

function WorkPage({ handleUnauthorized }: { handleUnauthorized: () => void }) {
  const { id } = useParams<{ id?: string }>();
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionDto | null>(null);
  const [cleanupError, setCleanupError] = useState("");
  const [busy, setBusy] = useState(false);
  const sessionId = id !== undefined && isSessionId(id) ? id : undefined;
  /** Aborted once this view of a session is left: a late answer changes nothing. */
  const view = useRef(new AbortController());

  useEffect(() => {
    const controller = new AbortController();
    view.current = controller;
    setSession(null);
    setCleanupError("");
    setBusy(false);
    if (sessionId === undefined) {
      return () => controller.abort();
    }
    void fetchSession(sessionId, { signal: controller.signal }).then(
      (body) => {
        if (!controller.signal.aborted) {
          setSession(body.session);
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          if (error instanceof UnauthorizedError) handleUnauthorized();
          setSession(null);
        }
      },
    );
    return () => controller.abort();
  }, [sessionId, handleUnauthorized]);
  return (
    <section aria-labelledby="work-heading">
      <h1 id="work-heading" className="page-title">
        {id !== undefined ? `Work · ${id}` : "Work"}
      </h1>
      <p className="page-lead">
        {id !== undefined
          ? `Session view for work item ${id}.`
          : "Active and recent agent sessions will appear here."}
      </p>
      {sessionId !== undefined ? (
        <div className="card">
          <h2>Session {sessionId}</h2>
          <TerminalView sessionId={sessionId} />
        </div>
      ) : (
        <div className="card">
          <h2>{id !== undefined ? `Session ${id}` : "No active session selected"}</h2>
          <p className="page-lead">
            Start a session from a pick or open an existing session by ID to inspect terminal
            output.
          </p>
        </div>
      )}
      {session !== null ? (
        <CleanupConfirm
          key={session.id}
          itemKey={session.key}
          busy={busy}
          error={cleanupError}
          onCleanup={(body) => {
            const { signal } = view.current;
            setBusy(true);
            setCleanupError("");
            // Not aborted with the view: a clean up that was sent runs to its end.
            void postCleanup(session.id, body).then(
              () => {
                if (signal.aborted) return;
                setBusy(false);
                navigate("/history");
              },
              (error: unknown) => {
                if (error instanceof UnauthorizedError) {
                  handleUnauthorized();
                  return;
                }
                if (signal.aborted) return;
                setBusy(false);
                setCleanupError(
                  error instanceof ApiResponseError && error.detail
                    ? error.detail
                    : error instanceof Error
                      ? error.message
                      : "clean up failed",
                );
              },
            );
          }}
        />
      ) : null}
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
  const [entries, setEntries] = useState<HistoryEntryDto[]>([]);
  const [transcript, setTranscript] = useState<string | null>(null);
  const [error, setError] = useState("");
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
  }, [loadHistory, handleUnauthorized]);

  return (
    <HistoryPage
      entries={entries}
      transcript={transcript}
      error={error}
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
        Back to Dashboard
      </Link>
    </section>
  );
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
  pendingKeys,
  updateAvailable = false,
  onApplyUpdate,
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
  const [unauthorized, setUnauthorized] = useState(false);
  // Terminal for this shell: a sibling request that settles later must not bring it back.
  const unauthorizedRef = useRef(false);
  const wasActiveRef = useRef({ nightly: false, pending: false });
  // Aborted on unmount and on a 401; every request's signal follows it.
  const lifetimeRef = useRef(new AbortController());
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

  const refreshScout = useCallback(
    (signal: AbortSignal) => {
      const runner = loadScout ?? ((s: AbortSignal) => fetchScout({ signal: s }));
      setScoutError(false);
      return runner(signal).then(
        (nextScout) => {
          if (!signal.aborted && !unauthorizedRef.current) {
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
  }, [handleUnauthorized, loadStatus, pathname, requestController]);

  useEffect(() => {
    if ((pathname !== "/" && pathname !== "/picks") || unauthorizedRef.current) {
      return undefined;
    }
    const controller = requestController();
    void refreshScout(controller.signal);
    void refreshPending(controller.signal);
    if (pathname === "/") {
      void refreshRuns(controller.signal);
    }
    if (pathname === "/picks") {
      void refreshSessions(controller.signal);
    }
    return () => {
      controller.abort();
    };
  }, [pathname, refreshPending, refreshRuns, refreshScout, refreshSessions, requestController]);

  const nightlyActive = hasActiveNightlyRun(runs);
  const pendingActive = hasActivePendingActions(pending);

  // A run or an action that just ended changed the scout data.
  useEffect(() => {
    const was = wasActiveRef.current;
    wasActiveRef.current = { nightly: nightlyActive, pending: pendingActive };
    const ended = (was.nightly && !nightlyActive) || (was.pending && !pendingActive);
    if (ended && (pathname === "/" || pathname === "/picks") && !unauthorizedRef.current) {
      // Not aborted by the next change: only unmounting or a 401 discards it.
      const controller = requestController();
      void refreshScout(controller.signal).finally(() => controller.abort());
    }
  }, [nightlyActive, pathname, pendingActive, refreshScout, requestController]);

  // Faster while something runs, but runs started elsewhere must show too.
  useEffect(() => {
    if ((pathname !== "/" && pathname !== "/picks") || unauthorized) {
      return undefined;
    }
    const controller = requestController();
    const timer = window.setInterval(
      () => {
        if (pathname === "/") {
          void refreshRuns(controller.signal);
        }
        void refreshPending(controller.signal);
        if (pathname === "/picks") {
          void refreshSessions(controller.signal);
        }
      },
      pathname === "/picks" || nightlyActive || pendingActive
        ? ACTIVE_POLL_INTERVAL_MS
        : IDLE_POLL_INTERVAL_MS,
    );
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [
    nightlyActive,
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

  if (unauthorized) {
    return null;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <Link to="/" className="topbar-brand">
          <span className="brand-mark" aria-hidden="true" />
          <span>Holt</span>
        </Link>
        <div className="topbar-controls">
          <SyncBadge syncState={syncState} />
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
        </div>
      </header>

      {updateAvailable ? (
        <div className="update-banner" role="status">
          <span>A new version of Holt is ready.</span>
          <button type="button" className="update-btn" onClick={onApplyUpdate}>
            Update available — reload
          </button>
        </div>
      ) : null}

      <div className="shell-body">
        <nav className="nav-rail" aria-label="Primary">
          <NavLink to="/" end className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
            Dashboard
          </NavLink>
          <NavLink to="/picks" className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
            Picks
          </NavLink>
          <NavLink to="/work" className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}>
            Work
          </NavLink>
          <NavLink
            to="/history"
            className={({ isActive }) => `nav-item${isActive ? " active" : ""}`}
          >
            History
          </NavLink>
          <a href="/audit" className="nav-item">
            Audit
          </a>
        </nav>

        <main className="main-content">
          <Routes>
            <Route
              path="/"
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
                />
              }
            />
            <Route
              path="/picks"
              element={
                <PicksPage
                  scout={scout}
                  scoutError={scoutError}
                  pending={pending}
                  sessions={sessions}
                  sessionsError={sessionsError}
                  onRefreshScout={refreshScoutForPicks}
                  onRefreshPending={refreshPendingForPicks}
                  onRefreshSessions={refreshSessionsForPicks}
                  onUnauthorized={handleUnauthorized}
                />
              }
            />
            <Route path="/work" element={<WorkPage handleUnauthorized={handleUnauthorized} />} />
            <Route
              path="/work/:id"
              element={<WorkPage handleUnauthorized={handleUnauthorized} />}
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
            <Route path="*" element={<NotFoundPage />} />
          </Routes>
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
