import { Readable } from "node:stream";
import {
  USAGE_ESTIMATE_NOTICE,
  type UsageByKeyResponse,
  type UsageKeyRowDto,
  type UsageModelRowDto,
  type UsagePeriodRowDto,
  type UsageProjectRowDto,
  type UsageProviderRowDto,
  type UsageResponse,
  type UsageSessionResponse,
  type UsageSessionRowDto,
  type UsageSkippedDto,
  type UsageTotalsDto,
} from "@holt/shared";
import type { Db } from "../db.js";
import type { ExtractedUsageRecord, UsageIngestEventDelta } from "./ingest.js";
import { priceForRecord, priceMetadata, type PriceCatalog } from "./prices.js";

interface ExistingEventRow {
  ts: number;
  model: string;
  service_tier: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
}

/** Both broker results and log ingestion use the same provider/dedupe upsert. */
export function prepareUsageUpsert(db: Db, catalog: PriceCatalog) {
  const selectExisting = db.prepare(
    "SELECT ts, model, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, " +
      "cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests " +
      "FROM usage_events WHERE provider = ? AND dedupe_id = ?",
  );
  const statement = db.prepare(
    "INSERT INTO usage_events (" +
      "ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier, " +
      "input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, " +
      "output_tokens, reasoning_tokens, web_search_requests, cache_split_assumed, parser_version, app" +
      ") VALUES (@ts, @provider, @model, @sessionId, @source, @native_session_id, @dedupe_id, " +
      "@service_tier, @input_tokens, @cache_read_tokens, @cache_write_5m_tokens, @cache_write_1h_tokens, " +
      "@output_tokens, @reasoning_tokens, @web_search_requests, @cache_split_assumed, @parser_version, @app) " +
      "ON CONFLICT (provider, dedupe_id) DO UPDATE SET " +
      "ts = excluded.ts, " +
      "model = excluded.model, " +
      "session_id = COALESCE(usage_events.session_id, excluded.session_id), " +
      "native_session_id = excluded.native_session_id, " +
      "service_tier = excluded.service_tier, " +
      "input_tokens = excluded.input_tokens, " +
      "cache_read_tokens = excluded.cache_read_tokens, " +
      "cache_write_5m_tokens = excluded.cache_write_5m_tokens, " +
      "cache_write_1h_tokens = excluded.cache_write_1h_tokens, " +
      "output_tokens = excluded.output_tokens, " +
      "reasoning_tokens = excluded.reasoning_tokens, " +
      "web_search_requests = excluded.web_search_requests, " +
      "cache_split_assumed = excluded.cache_split_assumed, " +
      "parser_version = excluded.parser_version " +
      "WHERE usage_events.provider = 'claude' " +
      "  AND ((excluded.output_tokens + excluded.reasoning_tokens) > (usage_events.output_tokens + usage_events.reasoning_tokens) " +
      "    OR ((excluded.output_tokens + excluded.reasoning_tokens) = (usage_events.output_tokens + usage_events.reasoning_tokens) " +
      "      AND excluded.output_tokens > usage_events.output_tokens))",
  );
  return (
    rec: ExtractedUsageRecord,
    sessionId: string | null,
    app: string | null = null,
    /** Who logged the usage: `box`, or a paired device's label. Kept from the first insert. */
    source = "box",
  ): UsageIngestEventDelta | undefined => {
    const existing = selectExisting.get(rec.provider, rec.dedupe_id) as
      ExistingEventRow | undefined;
    const result = statement.run({
      ...rec,
      sessionId,
      app,
      source,
      cache_split_assumed: Number(rec.cache_split_assumed),
    });
    if (result.changes === 0) {
      return undefined;
    }
    if (existing === undefined) {
      const priced = priceForRecord(catalog, rec);
      return {
        provider: rec.provider,
        model: rec.model,
        input_tokens: rec.input_tokens,
        cache_read_tokens: rec.cache_read_tokens,
        cache_write_5m_tokens: rec.cache_write_5m_tokens,
        cache_write_1h_tokens: rec.cache_write_1h_tokens,
        output_tokens: rec.output_tokens,
        reasoning_tokens: rec.reasoning_tokens,
        cost_usd: priced.costUsd,
        unpriced_delta: priced.priceStatus === "unknown" ? 1 : 0,
      };
    }
    const oldPriced = priceForRecord(catalog, {
      ...existing,
      provider: rec.provider,
    });
    const newPriced = priceForRecord(catalog, rec);
    const costDelta =
      newPriced.costUsd !== null && oldPriced.costUsd !== null
        ? Math.max(0, newPriced.costUsd - oldPriced.costUsd)
        : newPriced.costUsd;
    return {
      provider: rec.provider,
      model: rec.model,
      input_tokens: Math.max(0, rec.input_tokens - existing.input_tokens),
      cache_read_tokens: Math.max(0, rec.cache_read_tokens - existing.cache_read_tokens),
      cache_write_5m_tokens: Math.max(
        0,
        rec.cache_write_5m_tokens - existing.cache_write_5m_tokens,
      ),
      cache_write_1h_tokens: Math.max(
        0,
        rec.cache_write_1h_tokens - existing.cache_write_1h_tokens,
      ),
      output_tokens: Math.max(0, rec.output_tokens - existing.output_tokens),
      reasoning_tokens: Math.max(0, rec.reasoning_tokens - existing.reasoning_tokens),
      cost_usd: costDelta,
      unpriced_delta:
        oldPriced.priceStatus === "known" && newPriced.priceStatus === "unknown" ? 1 : 0,
    };
  };
}

export const OTHER_DEVICES_LABEL = "other devices";

export interface StoredUsageEventRow {
  id: number;
  ts: number;
  provider: "claude" | "codex" | "gemini";
  model: string;
  session_id: string | null;
  source: string;
  app: string | null;
  native_session_id: string;
  dedupe_id: string;
  service_tier: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
  cache_split_assumed: number;
  parser_version: number;
  session_key: string | null;
  session_repo: string | null;
  session_title: string | null;
  session_status: string | null;
  session_started_at: string | null;
  session_ended_at: string | null;
}

interface MutableAccumulator {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
  known_cost: number;
  known_count: number;
  unknown_count: number;
}

function emptyAcc(): MutableAccumulator {
  return {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    web_search_requests: 0,
    known_cost: 0,
    known_count: 0,
    unknown_count: 0,
  };
}

interface AggregatedUsageRow {
  ts: number;
  day_utc: string;
  provider: "claude" | "codex" | "gemini";
  model: string;
  session_id: string | null;
  source: string;
  app: string | null;
  service_tier: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
  event_count: number;
  session_key: string | null;
  session_repo: string | null;
  session_title: string | null;
  session_status: string | null;
  session_started_at: string | null;
  session_ended_at: string | null;
}

interface TokenBucketRow {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
}

function addEvent(
  acc: MutableAccumulator,
  row: TokenBucketRow,
  costUsd: number | null,
  priceStatus: "known" | "unknown",
  count = 1,
): void {
  acc.input_tokens += row.input_tokens;
  acc.cache_read_tokens += row.cache_read_tokens;
  acc.cache_write_5m_tokens += row.cache_write_5m_tokens;
  acc.cache_write_1h_tokens += row.cache_write_1h_tokens;
  acc.output_tokens += row.output_tokens;
  acc.reasoning_tokens += row.reasoning_tokens;
  acc.web_search_requests += row.web_search_requests;
  if (priceStatus === "known" && costUsd !== null) {
    acc.known_cost += costUsd;
    acc.known_count += count;
  } else {
    acc.unknown_count += count;
  }
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function finalizeTotals(acc: MutableAccumulator): UsageTotalsDto {
  const total_tokens =
    acc.input_tokens +
    acc.cache_read_tokens +
    acc.cache_write_5m_tokens +
    acc.cache_write_1h_tokens +
    acc.output_tokens +
    acc.reasoning_tokens;
  const cost_usd = acc.known_count === 0 && acc.unknown_count > 0 ? null : roundUsd(acc.known_cost);
  return {
    input_tokens: acc.input_tokens,
    cache_read_tokens: acc.cache_read_tokens,
    cache_write_5m_tokens: acc.cache_write_5m_tokens,
    cache_write_1h_tokens: acc.cache_write_1h_tokens,
    output_tokens: acc.output_tokens,
    reasoning_tokens: acc.reasoning_tokens,
    web_search_requests: acc.web_search_requests,
    total_tokens,
    cost_usd,
    known_count: acc.known_count,
    unknown_count: acc.unknown_count,
  };
}

export function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function utcMonthKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}

export function utcIsoWeekKey(ts: number): string {
  const d = new Date(ts);
  const copy = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((copy.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${copy.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export interface UsageQueryFilter {
  fromMs?: number;
  toMs?: number;
  sessionId?: string;
}

function buildEventFilter(filter: UsageQueryFilter = {}): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.fromMs !== undefined) {
    clauses.push("e.ts >= ?");
    params.push(filter.fromMs);
  }
  if (filter.toMs !== undefined) {
    clauses.push("e.ts <= ?");
    params.push(filter.toMs);
  }
  if (filter.sessionId !== undefined) {
    clauses.push("e.session_id = ?");
    params.push(filter.sessionId);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

function iterateEventRows(
  db: Db,
  filter: UsageQueryFilter = {},
): IterableIterator<StoredUsageEventRow> {
  const { where, params } = buildEventFilter(filter);
  return db
    .prepare(
      "SELECT e.*, s.key AS session_key, s.repo AS session_repo, s.title AS session_title, s.status AS session_status, " +
        "s.started_at AS session_started_at, s.ended_at AS session_ended_at " +
        "FROM usage_events e " +
        "LEFT JOIN agent_sessions s ON s.id = e.session_id " +
        `${where} ` +
        "ORDER BY e.ts ASC, e.id ASC",
    )
    .iterate(...params) as IterableIterator<StoredUsageEventRow>;
}

/**
 * Pre-aggregates usage_events in SQL by all pricing and reporting dimensions so
 * JS pricing runs once per bucket instead of once per raw event row. Grouping by
 * nonzero-bucket flags preserves exact per-row unknown-rate detection.
 */
function queryAggregatedBuckets(db: Db, filter: UsageQueryFilter = {}): AggregatedUsageRow[] {
  const { where, params } = buildEventFilter(filter);
  return db
    .prepare(
      "SELECT MAX(e.ts) AS ts, " +
        "strftime('%Y-%m-%d', e.ts / 1000, 'unixepoch') AS day_utc, " +
        "e.provider, e.model, e.session_id, e.source, e.app, e.service_tier, " +
        "SUM(e.input_tokens) AS input_tokens, " +
        "SUM(e.cache_read_tokens) AS cache_read_tokens, " +
        "SUM(e.cache_write_5m_tokens) AS cache_write_5m_tokens, " +
        "SUM(e.cache_write_1h_tokens) AS cache_write_1h_tokens, " +
        "SUM(e.output_tokens) AS output_tokens, " +
        "SUM(e.reasoning_tokens) AS reasoning_tokens, " +
        "SUM(e.web_search_requests) AS web_search_requests, " +
        "COUNT(*) AS event_count, " +
        "s.key AS session_key, s.repo AS session_repo, s.title AS session_title, s.status AS session_status, " +
        "s.started_at AS session_started_at, s.ended_at AS session_ended_at " +
        "FROM usage_events e " +
        "LEFT JOIN agent_sessions s ON s.id = e.session_id " +
        `${where} ` +
        "GROUP BY e.session_id, e.source, e.app, e.provider, e.model, e.service_tier, day_utc, " +
        "(e.cache_read_tokens > 0), (e.cache_write_5m_tokens > 0), (e.cache_write_1h_tokens > 0), (e.web_search_requests > 0)",
    )
    .all(...params) as AggregatedUsageRow[];
}

const SUMMARY_CACHE_MAX_ENTRIES = 32;
const summaryCache = new WeakMap<
  Db,
  Map<string, { revisionKey: string; result: Omit<UsageResponse, "prices"> }>
>();

function usageSummaryRevisionKey(db: Db): { revisionKey: string; hasActiveSessions: boolean } {
  const row = db
    .prepare(
      "SELECT " +
        "COALESCE((SELECT SUM(revision) FROM usage_revisions), 0) AS rev, " +
        "COALESCE((SELECT SUM(skipped_unparsed) FROM usage_cursors), 0) AS sk_u, " +
        "COALESCE((SELECT SUM(skipped_unknown_shape) FROM usage_cursors), 0) AS sk_s, " +
        "(SELECT COUNT(*) FROM agent_sessions) AS s_cnt, " +
        "(SELECT COUNT(*) FROM agent_sessions WHERE status IN ('pending_attach', 'starting', 'running', 'waiting')) AS s_act, " +
        "COALESCE((SELECT MAX(ended_at) FROM agent_sessions), '') AS s_end, " +
        "COALESCE((SELECT SUM(length(COALESCE(title, '')) + length(COALESCE(repo, '')) + length(COALESCE(key, ''))) FROM agent_sessions), 0) AS s_meta",
    )
    .get() as {
    rev: number;
    sk_u: number;
    sk_s: number;
    s_cnt: number;
    s_act: number;
    s_end: string;
    s_meta: number;
  };
  return {
    revisionKey: `${row.rev}|${row.sk_u}|${row.sk_s}|${row.s_cnt}|${row.s_act}|${row.s_end}|${row.s_meta}`,
    hasActiveSessions: row.s_act > 0,
  };
}

function querySkippedCounts(db: Db, sessionId?: string): UsageSkippedDto {
  const row = (
    sessionId === undefined
      ? db
          .prepare(
            "SELECT COALESCE(SUM(skipped_unparsed), 0) AS unparsed, " +
              "COALESCE(SUM(skipped_unknown_shape), 0) AS unknown_shape FROM usage_cursors",
          )
          .get()
      : db
          .prepare(
            "SELECT COALESCE(SUM(skipped_unparsed), 0) AS unparsed, " +
              "COALESCE(SUM(skipped_unknown_shape), 0) AS unknown_shape " +
              "FROM usage_cursors WHERE session_id = ?",
          )
          .get(sessionId)
  ) as { unparsed: number; unknown_shape: number } | undefined;
  return {
    unparsed: row?.unparsed ?? 0,
    unknown_shape: row?.unknown_shape ?? 0,
  };
}

export function queryUsageSummary(
  db: Db,
  catalog: PriceCatalog,
  filter: UsageQueryFilter = {},
  nowMs: number = Date.now(),
): UsageResponse {
  const cacheKey = `${catalog.hash}|${filter.fromMs ?? ""}|${filter.toMs ?? ""}|${filter.sessionId ?? ""}`;
  const { revisionKey, hasActiveSessions } = usageSummaryRevisionKey(db);
  let dbCache = summaryCache.get(db);
  const cached = dbCache?.get(cacheKey);
  if (cached !== undefined && cached.revisionKey === revisionKey) {
    return {
      ...cached.result,
      prices: priceMetadata(catalog, nowMs),
    };
  }

  const rows = queryAggregatedBuckets(db, filter);
  const summary = emptyAcc();
  const bySession = new Map<
    string,
    {
      session_id: string | null;
      app: string | null;
      key: string | null;
      repo: string | null;
      source: string;
      provider: string;
      title: string | null;
      status: string | null;
      started_at: string | null;
      ended_at: string | null;
      latestTs: number;
      acc: MutableAccumulator;
    }
  >();
  const byModel = new Map<string, { provider: string; model: string; acc: MutableAccumulator }>();
  const byProvider = new Map<string, MutableAccumulator>();
  const byApp = new Map<string | null, MutableAccumulator>();
  const byDay = new Map<string, MutableAccumulator>();
  const byWeek = new Map<string, MutableAccumulator>();
  const byMonth = new Map<string, MutableAccumulator>();
  const byProject = new Map<string, MutableAccumulator>();
  const byKey = new Map<string, { key: string | null; label: string; acc: MutableAccumulator }>();

  for (const row of rows) {
    const priced = priceForRecord(catalog, row);
    const count = row.event_count;
    addEvent(summary, row, priced.costUsd, priced.priceStatus, count);

    const sessionMapKey =
      row.session_id !== null
        ? `session:${row.session_id}`
        : `ext:${row.source}:${row.provider}:${row.app ?? ""}`;
    let sessionEntry = bySession.get(sessionMapKey);
    if (sessionEntry === undefined) {
      sessionEntry = {
        session_id: row.session_id,
        app: row.app,
        key: row.session_key,
        repo: row.session_repo,
        source: row.source,
        provider: row.provider,
        title: row.session_title,
        status: row.session_status,
        started_at: row.session_started_at,
        ended_at: row.session_ended_at,
        latestTs: row.ts,
        acc: emptyAcc(),
      };
      bySession.set(sessionMapKey, sessionEntry);
    } else if (row.ts > sessionEntry.latestTs) {
      sessionEntry.latestTs = row.ts;
    }
    addEvent(sessionEntry.acc, row, priced.costUsd, priced.priceStatus, count);

    const modelKey = `${row.provider}\0${row.model}`;
    let modelEntry = byModel.get(modelKey);
    if (modelEntry === undefined) {
      modelEntry = { provider: row.provider, model: row.model, acc: emptyAcc() };
      byModel.set(modelKey, modelEntry);
    }
    addEvent(modelEntry.acc, row, priced.costUsd, priced.priceStatus, count);

    let providerAcc = byProvider.get(row.provider);
    if (providerAcc === undefined) {
      providerAcc = emptyAcc();
      byProvider.set(row.provider, providerAcc);
    }
    addEvent(providerAcc, row, priced.costUsd, priced.priceStatus, count);

    let appAcc = byApp.get(row.app);
    if (appAcc === undefined) {
      appAcc = emptyAcc();
      byApp.set(row.app, appAcc);
    }
    addEvent(appAcc, row, priced.costUsd, priced.priceStatus, count);

    const day = row.day_utc || utcDayKey(row.ts);
    let dayAcc = byDay.get(day);
    if (dayAcc === undefined) {
      dayAcc = emptyAcc();
      byDay.set(day, dayAcc);
    }
    addEvent(dayAcc, row, priced.costUsd, priced.priceStatus, count);

    const week = utcIsoWeekKey(row.ts);
    let weekAcc = byWeek.get(week);
    if (weekAcc === undefined) {
      weekAcc = emptyAcc();
      byWeek.set(week, weekAcc);
    }
    addEvent(weekAcc, row, priced.costUsd, priced.priceStatus, count);

    const month = day.slice(0, 7);
    let monthAcc = byMonth.get(month);
    if (monthAcc === undefined) {
      monthAcc = emptyAcc();
      byMonth.set(month, monthAcc);
    }
    addEvent(monthAcc, row, priced.costUsd, priced.priceStatus, count);

    // An app's own usage (no session) is filed under the app, as the CSV export does.
    const general = row.session_title === null ? null : "General chats";
    const project = row.session_repo ?? general ?? row.app ?? OTHER_DEVICES_LABEL;
    let projectAcc = byProject.get(project);
    if (projectAcc === undefined) {
      projectAcc = emptyAcc();
      byProject.set(project, projectAcc);
    }
    addEvent(projectAcc, row, priced.costUsd, priced.priceStatus, count);

    const keyLabel = row.session_key ?? general ?? row.app ?? OTHER_DEVICES_LABEL;
    const keyMapId =
      row.session_key !== null
        ? `k:${row.session_key}`
        : general !== null
          ? "general"
          : row.app !== null
            ? `app:${row.app}`
            : "__other_devices__";
    let keyEntry = byKey.get(keyMapId);
    if (keyEntry === undefined) {
      keyEntry = { key: row.session_key, label: keyLabel, acc: emptyAcc() };
      byKey.set(keyMapId, keyEntry);
    }
    addEvent(keyEntry.acc, row, priced.costUsd, priced.priceStatus, count);
  }

  const sessionRows: UsageSessionRowDto[] = [...bySession.values()]
    .sort((a, b) => b.latestTs - a.latestTs)
    .map((entry) => ({
      session_id: entry.session_id,
      app: entry.app,
      key: entry.key,
      repo: entry.repo,
      source: entry.source,
      provider: entry.provider,
      ...(entry.title === null ? {} : { title: entry.title }),
      status: entry.status,
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      ...finalizeTotals(entry.acc),
    }));

  const modelRows: UsageModelRowDto[] = [...byModel.values()]
    .map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      ...finalizeTotals(entry.acc),
    }))
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.total_tokens - a.total_tokens);

  const providerRows: UsageProviderRowDto[] = [...byProvider.entries()]
    .map(([provider, acc]) => ({ provider, ...finalizeTotals(acc) }))
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.total_tokens - a.total_tokens);

  const toPeriodRows = (map: Map<string, MutableAccumulator>): UsagePeriodRowDto[] =>
    [...map.entries()]
      .sort(([a], [b]) => (a > b ? -1 : a < b ? 1 : 0))
      .map(([period, acc]) => ({ period, ...finalizeTotals(acc) }));

  const projectRows: UsageProjectRowDto[] = [...byProject.entries()]
    .map(([project, acc]) => ({ project, ...finalizeTotals(acc) }))
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.total_tokens - a.total_tokens);

  const keyRows: UsageKeyRowDto[] = [...byKey.values()]
    .map((entry) => ({ key: entry.key, label: entry.label, ...finalizeTotals(entry.acc) }))
    .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.total_tokens - a.total_tokens);

  const body: Omit<UsageResponse, "prices"> = {
    disclaimer: USAGE_ESTIMATE_NOTICE,
    has_active_sessions: hasActiveSessions,
    summary: finalizeTotals(summary),
    skipped: querySkippedCounts(db),
    by_session: sessionRows,
    by_model: modelRows,
    by_provider: providerRows,
    by_app: [...byApp.entries()]
      .map(([app, acc]) => ({ app, ...finalizeTotals(acc) }))
      .sort((a, b) => (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || b.total_tokens - a.total_tokens),
    by_day: toPeriodRows(byDay),
    by_week: toPeriodRows(byWeek),
    by_month: toPeriodRows(byMonth),
    by_project: projectRows,
    by_key: keyRows,
  };

  if (dbCache === undefined) {
    dbCache = new Map();
    summaryCache.set(db, dbCache);
  }
  if (dbCache.size >= SUMMARY_CACHE_MAX_ENTRIES && !dbCache.has(cacheKey)) {
    const oldest = dbCache.keys().next();
    if (!oldest.done) dbCache.delete(oldest.value);
  }
  dbCache.set(cacheKey, { revisionKey, result: body });

  return {
    ...body,
    prices: priceMetadata(catalog, nowMs),
  };
}

export function querySessionUsage(
  db: Db,
  catalog: PriceCatalog,
  sessionId: string,
  nowMs: number = Date.now(),
): UsageSessionResponse | undefined {
  // The usage of an Arena run outlives its match.
  const exists = db
    .prepare(
      "SELECT 1 FROM agent_sessions WHERE id = @id UNION ALL " +
        "SELECT 1 FROM arena_runs WHERE session_id = @id UNION ALL " +
        "SELECT 1 FROM usage_events WHERE session_id = @id AND app = 'arena' LIMIT 1",
    )
    .get({ id: sessionId });
  if (exists === undefined) {
    return undefined;
  }
  const rows = queryAggregatedBuckets(db, { sessionId });
  const summary = emptyAcc();
  const byModel = new Map<string, { provider: string; model: string; acc: MutableAccumulator }>();

  for (const row of rows) {
    const priced = priceForRecord(catalog, row);
    const count = row.event_count;
    addEvent(summary, row, priced.costUsd, priced.priceStatus, count);
    const modelKey = `${row.provider}\0${row.model}`;
    let entry = byModel.get(modelKey);
    if (entry === undefined) {
      entry = { provider: row.provider, model: row.model, acc: emptyAcc() };
      byModel.set(modelKey, entry);
    }
    addEvent(entry.acc, row, priced.costUsd, priced.priceStatus, count);
  }

  return {
    disclaimer: USAGE_ESTIMATE_NOTICE,
    prices: priceMetadata(catalog, nowMs),
    session_id: sessionId,
    summary: finalizeTotals(summary),
    skipped: querySkippedCounts(db, sessionId),
    by_model: [...byModel.values()].map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      ...finalizeTotals(entry.acc),
    })),
  };
}

export function queryUsageByKey(
  db: Db,
  catalog: PriceCatalog,
  nowMs: number = Date.now(),
): UsageByKeyResponse {
  const usage = queryUsageSummary(db, catalog, {}, nowMs);
  return {
    disclaimer: usage.disclaimer,
    prices: usage.prices,
    keys: usage.by_key,
  };
}

const CSV_FORMULA_PREFIX = /^(?:[\t\r\n]|[\s]*[=+\-@])/;

/**
 * Neutralizes spreadsheet formula injection by prefixing cells beginning with
 * `=`, `+`, `-`, `@`, tab, or CR with an apostrophe, then applies RFC-4180 CSV quoting.
 */
export function formatCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const safe = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export type CsvGroup = "events" | "session" | "model" | "key" | "day" | "week" | "month" | "app";

export interface UsageCsvResult {
  csv: string;
  rowCount: number;
}

const CSV_HEADER =
  "ts,session_id,key,provider,model,source,tier,input,cache_read,cache_write_5m,cache_write_1h,output,reasoning,web_searches,cost_usd,price_status,app";

function csvKeyLabel(row: {
  session_key: string | null;
  session_title: string | null;
  app: string | null;
}): string {
  return (
    row.session_key ??
    (row.session_title !== null ? "General chats" : (row.app ?? OTHER_DEVICES_LABEL))
  );
}

function formatEventCsvLine(catalog: PriceCatalog, row: StoredUsageEventRow): string {
  const priced = priceForRecord(catalog, row);
  return [
    new Date(row.ts).toISOString(),
    row.session_id ?? "",
    csvKeyLabel(row),
    row.provider,
    row.model,
    row.source,
    row.service_tier,
    row.input_tokens,
    row.cache_read_tokens,
    row.cache_write_5m_tokens,
    row.cache_write_1h_tokens,
    row.output_tokens,
    row.reasoning_tokens,
    row.web_search_requests,
    priced.costUsd === null ? "" : roundUsd(priced.costUsd),
    priced.priceStatus,
    row.app,
  ]
    .map(formatCsvCell)
    .join(",");
}

/**
 * Streams raw event CSV rows lazily via SQLite `stmt.iterate()` in batched line
 * chunks so large exports never buffer the entire table in memory.
 */
export function streamUsageEventsCsv(
  db: Db,
  catalog: PriceCatalog,
  options: { fromMs?: number; toMs?: number; onComplete?: (rowCount: number) => void } = {},
  nowMs: number = Date.now(),
): Readable {
  const meta = priceMetadata(catalog, nowMs);
  const rows = iterateEventRows(db, {
    ...(options.fromMs === undefined ? {} : { fromMs: options.fromMs }),
    ...(options.toMs === undefined ? {} : { toMs: options.toMs }),
  });
  function* generate(): Generator<string, void, undefined> {
    let chunk: string[] = [`# prices_version=${meta.version} prices_hash=${meta.hash}`, CSV_HEADER];
    let rowCount = 0;
    for (const row of rows) {
      chunk.push(formatEventCsvLine(catalog, row));
      rowCount += 1;
      if (chunk.length >= 64) {
        yield `${chunk.join("\n")}\n`;
        chunk = [];
      }
    }
    if (chunk.length > 0) {
      yield `${chunk.join("\n")}\n`;
    }
    options.onComplete?.(rowCount);
  }
  return Readable.from(generate());
}

export function buildUsageCsv(
  db: Db,
  catalog: PriceCatalog,
  options: { fromMs?: number; toMs?: number; group?: CsvGroup } = {},
  nowMs: number = Date.now(),
): UsageCsvResult {
  const meta = priceMetadata(catalog, nowMs);
  const group: CsvGroup = options.group ?? "events";
  const rows = iterateEventRows(db, {
    ...(options.fromMs === undefined ? {} : { fromMs: options.fromMs }),
    ...(options.toMs === undefined ? {} : { toMs: options.toMs }),
  });

  const lines = [`# prices_version=${meta.version} prices_hash=${meta.hash}`, CSV_HEADER];

  if (group === "events") {
    let rowCount = 0;
    for (const row of rows) {
      lines.push(formatEventCsvLine(catalog, row));
      rowCount += 1;
    }
    return { csv: `${lines.join("\n")}\n`, rowCount };
  }

  interface GroupedBucket {
    tsLabel: string;
    sessionId: string;
    key: string;
    provider: string;
    model: string;
    source: string;
    tier: string;
    app: string | null;
    acc: MutableAccumulator;
  }

  const buckets = new Map<string, GroupedBucket>();
  for (const row of rows) {
    const priced = priceForRecord(catalog, row);
    let bucketId: string;
    let template: Omit<GroupedBucket, "acc" | "app">;
    if (group === "session") {
      bucketId = row.session_id ?? `${row.source}:${row.provider}`;
      template = {
        tsLabel: row.session_started_at ?? new Date(row.ts).toISOString(),
        sessionId: row.session_id ?? "",
        key: csvKeyLabel(row),
        provider: row.provider,
        model: "all",
        source: row.source,
        tier: "all",
      };
    } else if (group === "model") {
      bucketId = `${row.provider}\0${row.model}`;
      template = {
        tsLabel: "",
        sessionId: "",
        key: "",
        provider: row.provider,
        model: row.model,
        source: "",
        tier: "",
      };
    } else if (group === "key") {
      bucketId =
        row.session_key ?? (row.session_title !== null ? "__general_chats__" : "__other_devices__");
      template = {
        tsLabel: "",
        sessionId: "",
        key: csvKeyLabel(row),
        provider: "",
        model: "",
        source: "",
        tier: "",
      };
    } else if (group === "app") {
      bucketId = "";
      template = {
        tsLabel: "",
        sessionId: "",
        key: "",
        provider: "",
        model: "",
        source: "",
        tier: "",
      };
    } else {
      const period =
        group === "day"
          ? utcDayKey(row.ts)
          : group === "week"
            ? utcIsoWeekKey(row.ts)
            : utcMonthKey(row.ts);
      bucketId = period;
      template = {
        tsLabel: period,
        sessionId: "",
        key: "",
        provider: "",
        model: "",
        source: "",
        tier: "",
      };
    }
    const bucketKey = JSON.stringify([bucketId, row.app]);
    let bucket = buckets.get(bucketKey);
    if (bucket === undefined) {
      bucket = { ...template, app: row.app, acc: emptyAcc() };
      buckets.set(bucketKey, bucket);
    }
    addEvent(bucket.acc, row, priced.costUsd, priced.priceStatus);
  }

  for (const bucket of buckets.values()) {
    const totals = finalizeTotals(bucket.acc);
    const priceStatus =
      totals.unknown_count > 0 && totals.known_count === 0
        ? "unknown"
        : totals.unknown_count > 0
          ? "partial"
          : "known";
    const cells = [
      bucket.tsLabel,
      bucket.sessionId,
      bucket.key,
      bucket.provider,
      bucket.model,
      bucket.source,
      bucket.tier,
      totals.input_tokens,
      totals.cache_read_tokens,
      totals.cache_write_5m_tokens,
      totals.cache_write_1h_tokens,
      totals.output_tokens,
      totals.reasoning_tokens,
      totals.web_search_requests,
      totals.cost_usd === null ? "" : totals.cost_usd,
      priceStatus,
      bucket.app,
    ].map(formatCsvCell);
    lines.push(cells.join(","));
  }

  return { csv: `${lines.join("\n")}\n`, rowCount: buckets.size };
}
