import {
  isProviderName,
  LIMIT_PROVIDERS,
  LIMIT_WINDOWS,
  SESSION_MODES,
  type LimitProvider,
  type LimitWindow,
  type SessionMode,
} from "@holt/shared";
import { AUDIT_RESULTS, hasAuditTable, type AuditResult } from "./audit.js";
import type { Db } from "./db.js";
import { ACT_CONTRACT } from "./dispatch/contract.js";
import { latestLimits } from "./limits/store.js";
import { MetricsRegistry } from "./metrics/registry.js";
import type { UsageIngestSummary } from "./usage/ingest.js";
import { loadPriceCatalog, priceForRecord, type PriceCatalog } from "./usage/prices.js";
import type { StoredUsageEventRow } from "./usage/store.js";

const VALID_ACTIONS: ReadonlySet<string> = new Set(ACT_CONTRACT.actions);
const VALID_RESULTS: ReadonlySet<string> = new Set(AUDIT_RESULTS);
const VALID_MODES: ReadonlySet<string> = new Set(SESSION_MODES);

function safeUsageProvider(value: string): "claude" | "codex" | "gemini" | "unknown" {
  return value === "claude" || value === "codex" || value === "gemini" ? value : "unknown";
}

export interface HoltMetricsSources {
  db: Db;
  wsViewers?: () => number;
  sessionsRunning?: () => number;
  /** Private document runs (Applier drafts), which share the session limit. */
  documentRunsRunning?: () => number;
  lastSyncTimestampSeconds?: () => number;
  priceCatalog?: PriceCatalog;
  now?: () => number;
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
  recordDictation(durationSeconds: number): void;
  recordDispatch(action: string, result: AuditResult): void;
  recordUsageIngest(summary: UsageIngestSummary): void;
  recordLimitAlert(provider: LimitProvider, window: LimitWindow): void;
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

function hasTable(db: Db, name: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return row !== undefined;
}

/**
 * Instantiates the Holt metrics and binds their pull-based gauges to generic callbacks.
 * Seeds usage counters from SQLite at startup and enforces bounded/safe labels.
 */
export function createHoltMetrics(sources: HoltMetricsSources): HoltMetrics {
  const registry = new MetricsRegistry();
  const catalog = sources.priceCatalog ?? loadPriceCatalog();
  const canonicalModels = new Map<string, string>();
  for (const entry of catalog.models) {
    canonicalModels.set(`${entry.provider}\0${entry.id}`, entry.id);
    for (const alias of entry.aliases) {
      canonicalModels.set(`${entry.provider}\0${alias}`, entry.id);
    }
  }
  const safeModelLabel = (provider: string, model: string): string =>
    canonicalModels.get(`${provider}\0${model}`) ?? "other";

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

  const dictationStopToText = registry.histogram({
    name: "holt_dictation_stop_to_text_seconds",
    help: "Server-side time from the end of a recording to its text.",
    buckets: [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 30, 60],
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

  registry.gauge({
    name: "holt_document_runs_running",
    help: "Current number of private document runs (Applier drafts); they count toward max_sessions.",
    collect: () => sources.documentRunsRunning?.() ?? 0,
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

  const usageTokensTotal = registry.counter({
    name: "holt_usage_tokens_total",
    help: "Total normalized tokens ingested by provider, model, and token type.",
    labelNames: ["provider", "model", "type"],
  });

  const usageCostUsdTotal = registry.counter({
    name: "holt_usage_cost_usd_total",
    help: "Total API-equivalent estimated cost in USD across records with known prices.",
    labelNames: ["provider", "model"],
  });

  const usageUnpricedMessagesTotal = registry.counter({
    name: "holt_usage_unpriced_messages_total",
    help: "Total ingested usage messages with unknown model or tier price.",
    labelNames: ["provider", "model"],
  });

  const usageSkippedLinesTotal = registry.counter({
    name: "holt_usage_skipped_lines_total",
    help: "Total malformed or unrecognized usage log lines skipped during extraction.",
    labelNames: ["provider", "reason"],
  });

  let lastUsageIngestSeconds = 0;

  registry.gauge({
    name: "holt_usage_last_ingest_timestamp_seconds",
    help: "Unix timestamp in seconds of the last usage ingestion update (0 if never ingested).",
    collect: () => lastUsageIngestSeconds,
  });

  const limitLabels = ["provider", "window"];
  const snapshots = () => (hasTable(sources.db, "limit_snapshots") ? latestLimits(sources.db) : []);
  registry.gauge({
    name: "holt_limit_used_percent",
    help: "Used percentage in the latest observed subscription snapshot.",
    labelNames: limitLabels,
    collectSeries: () =>
      snapshots().map(({ provider, window, used_percent }) => ({
        labels: { provider, window },
        value: used_percent,
      })),
  });
  registry.gauge({
    name: "holt_limit_snapshot_age_seconds",
    help: "Age in seconds of the latest observed subscription snapshot.",
    labelNames: limitLabels,
    collectSeries: () => {
      const now = (sources.now ?? Date.now)();
      return snapshots().map(({ provider, window, observed_at }) => ({
        labels: { provider, window },
        value: Math.max(0, (now - observed_at) / 1_000),
      }));
    },
  });
  const limitAlerts = registry.counter({
    name: "holt_limit_alerts_total",
    help: "Subscription limit notifications accepted by ntfy.",
    labelNames: limitLabels,
  });
  for (const provider of LIMIT_PROVIDERS) {
    for (const window of LIMIT_WINDOWS) limitAlerts.inc({ provider, window }, 0);
  }
  if (hasTable(sources.db, "limit_alerts")) {
    const rows = sources.db
      .prepare(
        "SELECT provider, window, COUNT(*) AS count FROM limit_alerts WHERE delivered = 1 GROUP BY provider, window",
      )
      .all() as { provider: LimitProvider; window: LimitWindow; count: number }[];
    for (const { provider, window, count } of rows) limitAlerts.inc({ provider, window }, count);
  }

  const recordTokenBuckets = (
    provider: string,
    model: string,
    counts: {
      input_tokens: number;
      cache_read_tokens: number;
      cache_write_5m_tokens: number;
      cache_write_1h_tokens: number;
      output_tokens: number;
      reasoning_tokens: number;
    },
  ): void => {
    const safeProvider = safeUsageProvider(provider);
    const safeModel = safeModelLabel(safeProvider, model);
    const pairs: readonly [string, number][] = [
      ["input", counts.input_tokens],
      ["cache_read", counts.cache_read_tokens],
      ["cache_write_5m", counts.cache_write_5m_tokens],
      ["cache_write_1h", counts.cache_write_1h_tokens],
      ["output", counts.output_tokens],
      ["reasoning", counts.reasoning_tokens],
    ];
    for (const [type, amount] of pairs) {
      if (amount > 0) {
        usageTokensTotal.inc({ provider: safeProvider, model: safeModel, type }, amount);
      }
    }
  };

  // Seed usage counters from SQLite so server restarts preserve totals.
  try {
    if (hasTable(sources.db, "usage_events")) {
      const rows = sources.db.prepare("SELECT * FROM usage_events").all() as StoredUsageEventRow[];
      for (const row of rows) {
        const safeProvider = safeUsageProvider(row.provider);
        const safeModel = safeModelLabel(safeProvider, row.model);
        recordTokenBuckets(safeProvider, safeModel, row);
        const priced = priceForRecord(catalog, row);
        if (priced.priceStatus === "known" && priced.costUsd !== null && priced.costUsd > 0) {
          usageCostUsdTotal.inc({ provider: safeProvider, model: safeModel }, priced.costUsd);
        } else if (priced.priceStatus === "unknown") {
          usageUnpricedMessagesTotal.inc({ provider: safeProvider, model: safeModel }, 1);
        }
      }
    }
    if (hasTable(sources.db, "usage_cursors")) {
      const cursorRows = sources.db
        .prepare(
          "SELECT provider, skipped_unparsed, skipped_unknown_shape, updated_at FROM usage_cursors",
        )
        .all() as {
        provider: string;
        skipped_unparsed: number;
        skipped_unknown_shape: number;
        updated_at: string;
      }[];
      for (const row of cursorRows) {
        const safeProvider = safeUsageProvider(row.provider);
        if (row.skipped_unparsed > 0) {
          usageSkippedLinesTotal.inc(
            { provider: safeProvider, reason: "unparsed" },
            row.skipped_unparsed,
          );
        }
        if (row.skipped_unknown_shape > 0) {
          usageSkippedLinesTotal.inc(
            { provider: safeProvider, reason: "unknown_shape" },
            row.skipped_unknown_shape,
          );
        }
        const tsSec = isoTimestampToUnixSeconds(row.updated_at);
        if (tsSec > lastUsageIngestSeconds) {
          lastUsageIngestSeconds = tsSec;
        }
      }
    }
  } catch {
    // Minimal test databases without usage tables remain valid.
  }

  return {
    registry,
    recordLimitAlert(provider, window) {
      limitAlerts.inc({ provider, window });
    },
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
    recordDictation(durationSeconds) {
      dictationStopToText.observe(durationSeconds);
    },
    recordDispatch(action, result) {
      const safeAction = VALID_ACTIONS.has(action) ? action : "unknown";
      const safeResult = VALID_RESULTS.has(result) ? result : "error";
      dispatchTotal.inc({ action: safeAction, result: safeResult });
    },
    recordUsageIngest(summary) {
      const safeGroup = safeUsageProvider(summary.providerGroup);
      if (summary.skippedUnparsed > 0) {
        usageSkippedLinesTotal.inc(
          { provider: safeGroup, reason: "unparsed" },
          summary.skippedUnparsed,
        );
      }
      if (summary.skippedUnknownShape > 0) {
        usageSkippedLinesTotal.inc(
          { provider: safeGroup, reason: "unknown_shape" },
          summary.skippedUnknownShape,
        );
      }
      for (const delta of summary.deltas) {
        const safeProvider = safeUsageProvider(delta.provider);
        const safeModel = safeModelLabel(safeProvider, delta.model);
        recordTokenBuckets(safeProvider, safeModel, delta);
        if (delta.cost_usd !== null && delta.cost_usd > 0) {
          usageCostUsdTotal.inc({ provider: safeProvider, model: safeModel }, delta.cost_usd);
        }
        if (delta.unpriced_delta > 0) {
          usageUnpricedMessagesTotal.inc(
            { provider: safeProvider, model: safeModel },
            delta.unpriced_delta,
          );
        }
      }
      if (summary.ingestedAtSeconds > lastUsageIngestSeconds) {
        lastUsageIngestSeconds = summary.ingestedAtSeconds;
      }
    },
  };
}
