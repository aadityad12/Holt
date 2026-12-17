import { isProviderName, SESSION_MODES, type SessionMode } from "@holt/shared";
import { AUDIT_RESULTS, hasAuditTable, type AuditResult } from "./audit.js";
import type { Db } from "./db.js";
import { ACT_CONTRACT } from "./dispatch/contract.js";
import { MetricsRegistry } from "./metrics/registry.js";

const VALID_ACTIONS: ReadonlySet<string> = new Set(ACT_CONTRACT.actions);
const VALID_RESULTS: ReadonlySet<string> = new Set(AUDIT_RESULTS);
const VALID_MODES: ReadonlySet<string> = new Set(SESSION_MODES);

export interface HoltMetricsSources {
  db: Db;
  wsViewers?: () => number;
  sessionsRunning?: () => number;
  lastSyncTimestampSeconds?: () => number;
}

export interface StartToFirstOutputObservation {
  provider: string;
  mode: SessionMode;
  durationSeconds: number;
}

export interface HoltMetrics {
  readonly registry: MetricsRegistry;
  recordStartToFirstOutput(observation: StartToFirstOutputObservation): void;
  recordReconnectReplay(durationSeconds: number): void;
  recordInputToEcho(durationSeconds: number): void;
  recordDispatch(action: string, result: AuditResult): void;
}

/** Counts rows in the `audit` SQLite table, returning 0 if unavailable. */
export function countAuditRows(db: Db): number {
  try {
    if (!hasAuditTable(db)) {
      return 0;
    }
    const row = db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Counts active sessions directly from SQLite as a fallback when no manager callback is wired. */
export function countActiveSessionRows(db: Db): number {
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM agent_sessions WHERE status IN ('pending_attach', 'starting', 'running', 'waiting')",
      )
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Converts an ISO timestamp (or null) to Unix seconds, returning 0 when absent or invalid. */
export function isoTimestampToUnixSeconds(iso: string | null | undefined): number {
  if (iso === null || iso === undefined || iso === "") {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
}

/**
 * Instantiates the 8 Holt metrics and binds their pull-based gauges to generic callbacks.
 * Enforces bounded enum labels on all labeled metrics.
 */
export function createHoltMetrics(sources: HoltMetricsSources): HoltMetrics {
  const registry = new MetricsRegistry();

  const startToFirstOutput = registry.histogram({
    name: "holt_session_start_to_first_output_seconds",
    help: "Time from POST /api/sessions accepted to the first PTY output byte / terminal draw upon tmux attach (workspace + tmux launch + attach, not waiting for a model response token).",
    labelNames: ["provider", "mode"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  });

  const reconnectReplay = registry.histogram({
    name: "holt_terminal_reconnect_replay_seconds",
    help: "Time from WebSocket upgrade accepted to the last replay byte flushed to the viewer.",
    buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  });

  const inputToEcho = registry.histogram({
    name: "holt_terminal_input_to_echo_seconds",
    help: "Server-side time from writing an input chunk to the PTY to the next output chunk received from it.",
    buckets: [
      0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5,
    ],
  });

  registry.gauge({
    name: "holt_ws_viewers",
    help: "Current number of open terminal WebSocket viewers across all sessions.",
    collect: () => sources.wsViewers?.() ?? 0,
  });

  registry.gauge({
    name: "holt_sessions_running",
    help: "Current number of active sessions (pending_attach, starting, running, waiting).",
    collect: () => sources.sessionsRunning?.() ?? countActiveSessionRows(sources.db),
  });

  const dispatchTotal = registry.counter({
    name: "holt_dispatch_total",
    help: "Total number of action dispatches by contract action and result.",
    labelNames: ["action", "result"],
  });

  registry.gauge({
    name: "holt_sync_last_ok_timestamp_seconds",
    help: "Unix timestamp in seconds of the last successful data sync (0 if never synced).",
    collect: () => sources.lastSyncTimestampSeconds?.() ?? 0,
  });

  registry.gauge({
    name: "holt_audit_rows",
    help: "Current row count in the audit SQLite table.",
    collect: () => countAuditRows(sources.db),
  });

  return {
    registry,
    recordStartToFirstOutput({ provider, mode, durationSeconds }) {
      const safeProvider = isProviderName(provider) ? provider : "unknown";
      const safeMode = VALID_MODES.has(mode) ? mode : "unknown";
      startToFirstOutput.observe(durationSeconds, { provider: safeProvider, mode: safeMode });
    },
    recordReconnectReplay(durationSeconds) {
      reconnectReplay.observe(durationSeconds);
    },
    recordInputToEcho(durationSeconds) {
      inputToEcho.observe(durationSeconds);
    },
    recordDispatch(action, result) {
      const safeAction = VALID_ACTIONS.has(action) ? action : "unknown";
      const safeResult = VALID_RESULTS.has(result) ? result : "error";
      dispatchTotal.inc({ action: safeAction, result: safeResult });
    },
  };
}
