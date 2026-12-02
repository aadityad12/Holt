import type { StatusResponse } from "@holt/shared";
import { useEffect, useState } from "react";
import {
  BrowserRouter,
  Link,
  MemoryRouter,
  NavLink,
  Route,
  Routes,
  useParams,
} from "react-router-dom";
import { fetchStatus, UnauthorizedError } from "./api.js";
import { SafeMarkdown } from "./components/SafeMarkdown.js";
import { useTheme, type ThemePreference } from "./theme.js";

export type SyncState = "syncing" | "synced" | "error";

export interface AppProps {
  initialEntries?: string[];
  loadStatus?: (signal: AbortSignal) => Promise<StatusResponse>;
  updateAvailable?: boolean;
  onApplyUpdate?: () => void;
}

const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

const SHELL_MARKDOWN_NOTE = [
  "Holt keeps agent execution isolated on your home box.",
  "",
  "- Review nightly OSS Scout picks in **Picks**",
  "- Monitor active sessions in **Work**",
  "- Inspect the append-only log at [Audit](/audit)",
].join("\n");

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

function DashboardPage({
  status,
  syncState,
}: {
  status: StatusResponse | null;
  syncState: SyncState;
}) {
  return (
    <section aria-labelledby="dashboard-heading">
      <h1 id="dashboard-heading" className="page-title">
        Dashboard
      </h1>
      <p className="page-lead">Home base overview and daemon health.</p>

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

      <div className="card">
        <h2>Workspace</h2>
        <SafeMarkdown>{SHELL_MARKDOWN_NOTE}</SafeMarkdown>
      </div>
    </section>
  );
}

function PicksPage() {
  return (
    <section aria-labelledby="picks-heading">
      <h1 id="picks-heading" className="page-title">
        Picks
      </h1>
      <p className="page-lead">Nightly OSS Scout issues ready for triage will appear here.</p>
      <div className="card">
        <h2>No picks synced yet</h2>
        <p className="page-lead">
          Once scout sync is configured, ranked repositories and drafts appear on this tab.
        </p>
      </div>
    </section>
  );
}

function WorkPage() {
  const { id } = useParams<{ id?: string }>();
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
      <div className="card">
        <h2>{id !== undefined ? `Session ${id}` : "No active session selected"}</h2>
        <p className="page-lead">
          Start a session from a pick or open an existing session by ID to inspect terminal output.
        </p>
      </div>
    </section>
  );
}

function PairPage() {
  return (
    <section aria-labelledby="pair-heading">
      <h1 id="pair-heading" className="page-title">
        Pair this device
      </h1>
      <p className="page-lead">
        Device pairing uses the server-rendered pairing page with a one-time code from{" "}
        <code>holt-admin pair</code>.
      </p>
      <div className="card">
        <p>Open the pairing page to enter a new device code.</p>
        <a href="/pair" className="btn-link">
          Open pairing page
        </a>
      </div>
    </section>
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
  updateAvailable = false,
  onApplyUpdate,
}: Omit<AppProps, "initialEntries">) {
  const { preference, setPreference } = useTheme();
  const [syncState, setSyncState] = useState<SyncState>("syncing");
  const [status, setStatus] = useState<StatusResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const runner = loadStatus ?? ((signal: AbortSignal) => fetchStatus({ signal }));
    setSyncState("syncing");
    runner(controller.signal).then(
      (nextStatus) => {
        if (!controller.signal.aborted) {
          setStatus(nextStatus);
          setSyncState("synced");
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof UnauthorizedError) {
          // Clear any previously rendered status data immediately on 401.
          setStatus(null);
          setSyncState("error");
          return;
        }
        setSyncState("error");
      },
    );
    return () => {
      controller.abort();
    };
  }, [loadStatus]);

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
          <a href="/audit" className="nav-item">
            Audit
          </a>
        </nav>

        <main className="main-content">
          <Routes>
            <Route path="/" element={<DashboardPage status={status} syncState={syncState} />} />
            <Route path="/picks" element={<PicksPage />} />
            <Route path="/work" element={<WorkPage />} />
            <Route path="/work/:id" element={<WorkPage />} />
            <Route path="/pair" element={<PairPage />} />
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
