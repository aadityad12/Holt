/**
 * SQLite persistence, usage aggregation, and subscription limit attribution for Arena matches.
 */
import {
  LIMIT_RULES,
  type ArenaLimitBlankReason,
  type ArenaLimitDeltaDto,
  type ArenaMatchContenderSummaryDto,
  type ArenaMatchStatus,
  type ArenaMatchSummaryDto,
  type ArenaRunDto,
  type ArenaRunStatus,
  type ArenaRunUsageDto,
  type ArenaSetupRef,
  type LimitProvider,
  type LimitWindow,
} from "@holt/shared";
import type { Db } from "../db.js";
import type { LimitSnapshot } from "../limits/store.js";
import { priceForRecord, type PriceCatalog, type UsageCostInput } from "../usage/prices.js";
import type { StoredRecipe } from "./recipes.js";

/** Freshness bound for before/after limit snapshots around an Arena run. */
export const MAX_LIMIT_READING_AGE_MS = LIMIT_RULES.maxUsageGapMs;

export interface ArenaMatchRow {
  id: string;
  task_id: string;
  task_version: string;
  repeats: number;
  status: ArenaMatchStatus;
  estimate_hash: string;
  created_at: string;
  started_at: string;
  ended_at: string | null;
}

export interface ArenaRunRow {
  id: string;
  match_id: string;
  task_id: string;
  task_version: string;
  recipe_id: string;
  recipe_version: number;
  provider_account: string;
  provider_accounts: string;
  repeat_number: number;
  schedule_order: number;
  status: ArenaRunStatus;
  failure: string | null;
  session_id: string;
  check_passed: number | null;
  check_exit_code: number | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  questions: number;
  stops: number;
  limit_5h_before: number | null;
  limit_5h_after: number | null;
  limit_5h_delta: number | null;
  limit_5h_blank_reason: ArenaLimitBlankReason | null;
  limit_7d_before: number | null;
  limit_7d_after: number | null;
  limit_7d_delta: number | null;
  limit_7d_blank_reason: ArenaLimitBlankReason | null;
}

/** A match the owner confirmed, to be started when quota is left over. */
export interface WaitingMatch {
  id: string;
  task_id: string;
  task_version: string;
  setups: ArenaSetupRef[];
  repeats: number;
  created_at: string;
}

export interface NewArenaRun {
  id: string;
  match_id: string;
  task_id: string;
  task_version: string;
  recipe_id: string;
  recipe_version: number;
  provider_account: string;
  provider_accounts: readonly string[];
  repeat_number: number;
  schedule_order: number;
  session_id: string;
}

export interface CompletedRunUpdate {
  status: "finished" | "timed_out" | "failed" | "cancelled" | "interrupted";
  failure: string | null;
  check_passed: boolean | null;
  check_exit_code: number | null;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  questions: number;
  stops: number;
  limit_5h: ArenaLimitDeltaDto;
  limit_7d: ArenaLimitDeltaDto;
}

export interface RunLimitCapture {
  provider: LimitProvider | null;
  multipleAccounts: boolean;
  before5h: LimitSnapshot | undefined;
  before7d: LimitSnapshot | undefined;
}

interface UsageEventRow extends UsageCostInput {
  session_id: string;
}

const SNAPSHOT_COLUMNS =
  "id, observed_at, provider, source, window, used_percent, resets_at, window_minutes, reset_inferred";

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

export function emptyRunUsage(): ArenaRunUsageDto {
  return {
    usage_events: 0,
    total_tokens: null,
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    web_search_requests: 0,
    cost_usd: null,
    unpriced_events: 0,
  };
}

/** Every provider account occupied by a recipe (primary plus any helper agent accounts). */
export function recipeAccounts(recipe: StoredRecipe): string[] {
  const accounts = new Set<string>([recipe.provider_account]);
  for (const helper of recipe.helper_agents) {
    if (helper.provider_account !== undefined) {
      accounts.add(helper.provider_account);
    }
  }
  return [...accounts].sort();
}

/** Maps a tool or account name to a tracked subscription limit provider, if any. */
export function limitProviderOf(name: string): LimitProvider | null {
  const lower = name.toLowerCase();
  if (lower === "claude" || lower.startsWith("claude-") || lower.startsWith("claude_")) {
    return "claude";
  }
  if (lower === "codex" || lower.startsWith("codex-") || lower.startsWith("codex_")) {
    return "codex";
  }
  if (
    lower === "gemini" ||
    lower.startsWith("gemini-") ||
    lower.startsWith("gemini_") ||
    lower === "antigravity" ||
    lower.startsWith("antigravity-") ||
    lower === "agy"
  ) {
    return "gemini";
  }
  return null;
}

/** Aggregates usage_events for one or more Arena session ids using the price catalog. */
export function queryRunsUsage(
  db: Db,
  catalog: PriceCatalog,
  sessionIds: readonly string[],
): Map<string, ArenaRunUsageDto> {
  const result = new Map<string, ArenaRunUsageDto>();
  if (sessionIds.length === 0) return result;

  const unique = [...new Set(sessionIds)];
  const placeholders = unique.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT session_id, ts, provider, model, service_tier, input_tokens, cache_read_tokens, ` +
        `cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, ` +
        `web_search_requests FROM usage_events WHERE session_id IN (${placeholders}) ORDER BY ts, id`,
    )
    .all(...unique) as UsageEventRow[];

  const accumulators = new Map<
    string,
    {
      events: number;
      input: number;
      cacheRead: number;
      cacheWrite5m: number;
      cacheWrite1h: number;
      output: number;
      reasoning: number;
      webSearch: number;
      knownCost: number;
      unpriced: number;
    }
  >();

  for (const row of rows) {
    let acc = accumulators.get(row.session_id);
    if (acc === undefined) {
      acc = {
        events: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        output: 0,
        reasoning: 0,
        webSearch: 0,
        knownCost: 0,
        unpriced: 0,
      };
      accumulators.set(row.session_id, acc);
    }
    acc.events += 1;
    acc.input += row.input_tokens;
    acc.cacheRead += row.cache_read_tokens;
    acc.cacheWrite5m += row.cache_write_5m_tokens;
    acc.cacheWrite1h += row.cache_write_1h_tokens;
    acc.output += row.output_tokens;
    acc.reasoning += row.reasoning_tokens;
    acc.webSearch += row.web_search_requests;

    const priced = priceForRecord(catalog, row);
    if (priced.priceStatus === "known" && priced.costUsd !== null) {
      acc.knownCost += priced.costUsd;
    } else {
      acc.unpriced += 1;
    }
  }

  for (const sessionId of unique) {
    const acc = accumulators.get(sessionId);
    if (acc === undefined) {
      result.set(sessionId, emptyRunUsage());
      continue;
    }
    const totalTokens =
      acc.input + acc.cacheRead + acc.cacheWrite5m + acc.cacheWrite1h + acc.output + acc.reasoning;
    // Unknown price stays null (unknown), never 0.
    const costUsd = acc.unpriced > 0 ? null : roundUsd(acc.knownCost);
    result.set(sessionId, {
      usage_events: acc.events,
      total_tokens: totalTokens,
      input_tokens: acc.input,
      cache_read_tokens: acc.cacheRead,
      cache_write_5m_tokens: acc.cacheWrite5m,
      cache_write_1h_tokens: acc.cacheWrite1h,
      output_tokens: acc.output,
      reasoning_tokens: acc.reasoning,
      web_search_requests: acc.webSearch,
      cost_usd: costUsd,
      unpriced_events: acc.unpriced,
    });
  }

  return result;
}

function latestSnapshotAtOrBefore(
  db: Db,
  provider: LimitProvider,
  window: LimitWindow,
  atMs: number,
): LimitSnapshot | undefined {
  return db
    .prepare(
      `SELECT ${SNAPSHOT_COLUMNS} FROM limit_snapshots ` +
        "WHERE provider = ? AND window = ? AND observed_at <= ? " +
        "ORDER BY observed_at DESC, id DESC LIMIT 1",
    )
    .get(provider, window, atMs) as LimitSnapshot | undefined;
}

function latestSnapshotAfterBefore(
  db: Db,
  provider: LimitProvider,
  window: LimitWindow,
  before: LimitSnapshot,
  runStartMs: number,
): LimitSnapshot | undefined {
  return db
    .prepare(
      `SELECT ${SNAPSHOT_COLUMNS} FROM limit_snapshots ` +
        "WHERE provider = ? AND window = ? AND observed_at >= ? " +
        "AND (observed_at > ? OR id > ?) " +
        "ORDER BY observed_at DESC, id DESC LIMIT 1",
    )
    .get(provider, window, runStartMs, before.observed_at, before.id) as LimitSnapshot | undefined;
}

function hasOtherActivityOnProvider(
  db: Db,
  provider: LimitProvider,
  runId: string,
  sessionId: string,
  beforeObservedAtMs: number,
  runStartMs: number,
  windowStartMs: number,
  windowEndMs: number,
): boolean {
  // 1. Any usage_events for this provider after the before snapshot from another session or source.
  const otherUsage = db
    .prepare(
      "SELECT 1 FROM usage_events WHERE provider = ? AND ts > ? AND ts <= ? " +
        "AND (session_id IS NULL OR session_id != ?) LIMIT 1",
    )
    .get(provider, beforeObservedAtMs, windowEndMs, sessionId);
  if (otherUsage !== undefined) return true;

  const startIso = new Date(windowStartMs).toISOString();
  const runStartIso = new Date(runStartMs).toISOString();
  const endIso = new Date(windowEndMs).toISOString();

  // 2. Any Work agent session on the same provider overlapping the reading span (half-open).
  const sessions = db
    .prepare(
      "SELECT provider FROM agent_sessions WHERE started_at < ? " +
        "AND (ended_at IS NULL OR ended_at > ?)",
    )
    .all(endIso, startIso) as { provider: string }[];
  if (sessions.some((row) => limitProviderOf(row.provider) === provider)) return true;

  // 3. Any other Arena run using the same tracked limit provider active during this run's
  // execution or after-reading window. Prior serial runs that ended before `runStartMs` only
  // taint this run if they emitted usage_events after `beforeObservedAtMs` (checked in step 1).
  const otherRuns = db
    .prepare(
      "SELECT provider_accounts FROM arena_runs WHERE id != ? AND started_at IS NOT NULL " +
        "AND started_at < ? AND (ended_at IS NULL OR ended_at > ?)",
    )
    .all(runId, endIso, runStartIso) as { provider_accounts: string }[];
  for (const row of otherRuns) {
    const accounts = JSON.parse(row.provider_accounts) as string[];
    if (accounts.some((account) => limitProviderOf(account) === provider)) return true;
  }

  // 4. Any Applier run on the same provider that was active during the span.
  const applierRuns = db
    .prepare(
      "SELECT provider FROM applier_runs WHERE state = 'running' " +
        "OR (COALESCE(ended_at, started_at) > ? AND started_at <= ?)",
    )
    .all(new Date(beforeObservedAtMs).toISOString(), endIso) as { provider: string }[];
  if (applierRuns.some((row) => limitProviderOf(row.provider) === provider)) return true;

  return false;
}

/** Captures the latest before-run limit readings for a recipe right before execution starts. */
export function captureBeforeLimits(
  db: Db,
  recipe: StoredRecipe,
  runStartMs: number,
): RunLimitCapture {
  const accounts = recipeAccounts(recipe);
  const provider = limitProviderOf(recipe.tool) ?? limitProviderOf(recipe.provider_account);
  if (accounts.length > 1) {
    return { provider, multipleAccounts: true, before5h: undefined, before7d: undefined };
  }
  if (provider === null) {
    return { provider: null, multipleAccounts: false, before5h: undefined, before7d: undefined };
  }
  return {
    provider,
    multipleAccounts: false,
    before5h: latestSnapshotAtOrBefore(db, provider, "5h", runStartMs),
    before7d: latestSnapshotAtOrBefore(db, provider, "7d", runStartMs),
  };
}

function resolveWindowDelta(
  db: Db,
  capture: RunLimitCapture,
  window: LimitWindow,
  before: LimitSnapshot | undefined,
  runId: string,
  sessionId: string,
  runStartMs: number,
  runEndMs: number,
): ArenaLimitDeltaDto {
  if (capture.multipleAccounts) {
    return {
      before_percent: null,
      after_percent: null,
      delta_percent: null,
      blank_reason: "multiple_accounts",
    };
  }
  if (capture.provider === null) {
    return {
      before_percent: null,
      after_percent: null,
      delta_percent: null,
      blank_reason: "unsupported_provider",
    };
  }
  if (before === undefined) {
    return {
      before_percent: null,
      after_percent: null,
      delta_percent: null,
      blank_reason: "missing_before_reading",
    };
  }
  if (runStartMs - before.observed_at > MAX_LIMIT_READING_AGE_MS) {
    return {
      before_percent: before.used_percent,
      after_percent: null,
      delta_percent: null,
      blank_reason: "stale_before_reading",
    };
  }
  const after = latestSnapshotAfterBefore(db, capture.provider, window, before, runStartMs);
  if (after === undefined) {
    return {
      before_percent: before.used_percent,
      after_percent: null,
      delta_percent: null,
      blank_reason: "missing_after_reading",
    };
  }
  if (runEndMs - after.observed_at > MAX_LIMIT_READING_AGE_MS) {
    return {
      before_percent: before.used_percent,
      after_percent: after.used_percent,
      delta_percent: null,
      blank_reason: "stale_after_reading",
    };
  }
  const resetChanged =
    Math.abs(after.resets_at - before.resets_at) > LIMIT_RULES.resetToleranceSeconds ||
    before.resets_at * 1_000 < after.observed_at ||
    after.used_percent < before.used_percent;
  if (resetChanged) {
    return {
      before_percent: before.used_percent,
      after_percent: after.used_percent,
      delta_percent: null,
      blank_reason: "window_reset",
    };
  }

  const spanStart = Math.min(before.observed_at, runStartMs);
  const spanEnd = Math.max(after.observed_at, runEndMs);
  if (
    hasOtherActivityOnProvider(
      db,
      capture.provider,
      runId,
      sessionId,
      before.observed_at,
      runStartMs,
      spanStart,
      spanEnd,
    )
  ) {
    return {
      before_percent: before.used_percent,
      after_percent: after.used_percent,
      delta_percent: null,
      blank_reason: "other_account_usage",
    };
  }

  return {
    before_percent: before.used_percent,
    after_percent: after.used_percent,
    delta_percent: roundPercent(after.used_percent - before.used_percent),
    blank_reason: null,
  };
}

/** Evaluates before/after percent-of-plan deltas for both 5h and 7d windows after a run ends. */
export function resolveRunLimits(
  db: Db,
  capture: RunLimitCapture,
  runId: string,
  sessionId: string,
  runStartMs: number,
  runEndMs: number,
  finished: boolean,
): { limit_5h: ArenaLimitDeltaDto; limit_7d: ArenaLimitDeltaDto } {
  if (!finished) {
    const blank: ArenaLimitDeltaDto = {
      before_percent: capture.before5h?.used_percent ?? null,
      after_percent: null,
      delta_percent: null,
      blank_reason: "run_not_finished",
    };
    const blank7d: ArenaLimitDeltaDto = {
      before_percent: capture.before7d?.used_percent ?? null,
      after_percent: null,
      delta_percent: null,
      blank_reason: "run_not_finished",
    };
    return { limit_5h: blank, limit_7d: blank7d };
  }
  return {
    limit_5h: resolveWindowDelta(
      db,
      capture,
      "5h",
      capture.before5h,
      runId,
      sessionId,
      runStartMs,
      runEndMs,
    ),
    limit_7d: resolveWindowDelta(
      db,
      capture,
      "7d",
      capture.before7d,
      runId,
      sessionId,
      runStartMs,
      runEndMs,
    ),
  };
}

export function runRowToDto(row: ArenaRunRow, usage: ArenaRunUsageDto): ArenaRunDto {
  return {
    id: row.id,
    match_id: row.match_id,
    task_id: row.task_id,
    task_version: row.task_version,
    recipe_id: row.recipe_id,
    recipe_version: row.recipe_version,
    provider_account: row.provider_account,
    provider_accounts: JSON.parse(row.provider_accounts) as string[],
    repeat_number: row.repeat_number,
    schedule_order: row.schedule_order,
    status: row.status,
    failure: row.failure,
    session_id: row.session_id,
    check_passed: row.check_passed === null ? null : row.check_passed === 1,
    check_exit_code: row.check_exit_code,
    started_at: row.started_at,
    ended_at: row.ended_at,
    duration_ms: row.duration_ms,
    questions: row.questions,
    stops: row.stops,
    usage,
    limit_5h: {
      before_percent: row.limit_5h_before,
      after_percent: row.limit_5h_after,
      delta_percent: row.limit_5h_delta,
      blank_reason: row.limit_5h_blank_reason,
    },
    limit_7d: {
      before_percent: row.limit_7d_before,
      after_percent: row.limit_7d_after,
      delta_percent: row.limit_7d_delta,
      blank_reason: row.limit_7d_blank_reason,
    },
  };
}

type MatchRunSummaryInput = Pick<
  ArenaRunRow,
  "status" | "recipe_id" | "recipe_version" | "check_passed"
>;

export function summarizeMatch(
  match: ArenaMatchRow,
  runs: readonly MatchRunSummaryInput[],
): ArenaMatchSummaryDto {
  let completed = 0;
  let running = 0;
  let queued = 0;
  let cancelled = 0;
  let interrupted = 0;
  const contenderMap = new Map<string, ArenaMatchContenderSummaryDto>();
  for (const run of runs) {
    if (run.status === "finished" || run.status === "timed_out" || run.status === "failed") {
      completed += 1;
    } else if (run.status === "running") {
      running += 1;
    } else if (run.status === "queued") {
      queued += 1;
    } else if (run.status === "cancelled") {
      cancelled += 1;
    } else if (run.status === "interrupted") {
      interrupted += 1;
    }
    const key = `${run.recipe_id}\0${run.recipe_version}`;
    let contender = contenderMap.get(key);
    if (contender === undefined) {
      contender = {
        recipe_id: run.recipe_id,
        recipe_version: run.recipe_version,
        passed_runs: 0,
        counted_runs: 0,
        failed_runs: 0,
      };
      contenderMap.set(key, contender);
    }
    if (run.status === "finished" || run.status === "timed_out" || run.status === "failed") {
      contender.counted_runs += 1;
      if (run.status === "finished" && run.check_passed === 1) {
        contender.passed_runs += 1;
      } else if (run.status === "failed") {
        contender.failed_runs += 1;
      }
    }
  }
  return {
    ...match,
    total_runs: runs.length,
    completed_runs: completed,
    running_runs: running,
    queued_runs: queued,
    cancelled_runs: cancelled,
    interrupted_runs: interrupted,
    contenders: [...contenderMap.values()],
  };
}

export class ArenaStore {
  constructor(private readonly db: Db) {}

  getActiveMatch(): ArenaMatchRow | undefined {
    return this.db.prepare("SELECT * FROM arena_matches WHERE status = 'running' LIMIT 1").get() as
      ArenaMatchRow | undefined;
  }

  waiting(): WaitingMatch[] {
    const rows = this.db
      .prepare("SELECT * FROM arena_waiting ORDER BY created_at, rowid")
      .all() as (Omit<WaitingMatch, "setups"> & { setups: string })[];
    return rows.map((row) => ({ ...row, setups: JSON.parse(row.setups) as ArenaSetupRef[] }));
  }

  addWaiting(match: WaitingMatch): void {
    this.db
      .prepare(
        "INSERT INTO arena_waiting (id, task_id, task_version, setups, repeats, created_at) " +
          "VALUES (@id, @task_id, @task_version, @setups, @repeats, @created_at)",
      )
      .run({ ...match, setups: JSON.stringify(match.setups) });
  }

  /** When the last run that spent from a subscription started, in ms; 0 for none. */
  lastRunStart(kind: LimitProvider): number {
    const rows = this.db
      .prepare(
        "SELECT provider_accounts, MAX(started_at) AS started_at FROM arena_runs " +
          "WHERE started_at IS NOT NULL GROUP BY provider_accounts",
      )
      .all() as { provider_accounts: string; started_at: string }[];
    return Math.max(
      0,
      ...rows
        .filter((row) =>
          (JSON.parse(row.provider_accounts) as string[]).some(
            (account) => limitProviderOf(account) === kind,
          ),
        )
        .map((row) => Date.parse(row.started_at)),
    );
  }

  removeWaiting(id: string): boolean {
    return this.db.prepare("DELETE FROM arena_waiting WHERE id = ?").run(id).changes === 1;
  }

  /** A match that waited under the same id does so no longer. */
  createMatch(match: ArenaMatchRow, runs: readonly NewArenaRun[]): void {
    const insertMatch = this.db.prepare(
      "INSERT INTO arena_matches (id, task_id, task_version, repeats, status, estimate_hash, " +
        "created_at, started_at, ended_at) VALUES (@id, @task_id, @task_version, @repeats, " +
        "@status, @estimate_hash, @created_at, @started_at, @ended_at)",
    );
    const insertRun = this.db.prepare(
      "INSERT INTO arena_runs (id, match_id, task_id, task_version, recipe_id, recipe_version, " +
        "provider_account, provider_accounts, repeat_number, schedule_order, status, session_id) " +
        "VALUES (@id, @match_id, @task_id, @task_version, @recipe_id, @recipe_version, " +
        "@provider_account, @provider_accounts, @repeat_number, @schedule_order, 'queued', @session_id)",
    );
    this.db
      .transaction(() => {
        this.removeWaiting(match.id);
        insertMatch.run(match);
        for (const run of runs) {
          insertRun.run({
            ...run,
            provider_accounts: JSON.stringify(run.provider_accounts),
          });
        }
      })
      .immediate();
  }

  getMatch(id: string): ArenaMatchRow | undefined {
    return this.db.prepare("SELECT * FROM arena_matches WHERE id = ?").get(id) as
      ArenaMatchRow | undefined;
  }

  listMatches(): ArenaMatchSummaryDto[] {
    const matches = this.db
      .prepare("SELECT * FROM arena_matches ORDER BY created_at DESC, id DESC")
      .all() as ArenaMatchRow[];
    if (matches.length === 0) return [];
    const runRows = this.db
      .prepare(
        "SELECT match_id, recipe_id, recipe_version, status, check_passed " +
          "FROM arena_runs ORDER BY schedule_order ASC",
      )
      .all() as (MatchRunSummaryInput & { match_id: string })[];
    const byMatch = new Map<string, MatchRunSummaryInput[]>();
    for (const row of runRows) {
      let list = byMatch.get(row.match_id);
      if (list === undefined) {
        list = [];
        byMatch.set(row.match_id, list);
      }
      list.push(row);
    }
    return matches.map((match) => summarizeMatch(match, byMatch.get(match.id) ?? []));
  }

  listRunsForMatch(matchId: string): ArenaRunRow[] {
    return this.db
      .prepare("SELECT * FROM arena_runs WHERE match_id = ? ORDER BY schedule_order ASC")
      .all(matchId) as ArenaRunRow[];
  }

  markRunRunning(runId: string, startedAt: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE arena_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'",
      )
      .run(startedAt, runId);
    return result.changes > 0;
  }

  completeRun(runId: string, update: CompletedRunUpdate): void {
    this.db
      .prepare(
        "UPDATE arena_runs SET status = @status, failure = @failure, check_passed = @check_passed, " +
          "check_exit_code = @check_exit_code, started_at = @started_at, ended_at = @ended_at, " +
          "duration_ms = @duration_ms, questions = @questions, stops = @stops, " +
          "limit_5h_before = @limit_5h_before, limit_5h_after = @limit_5h_after, " +
          "limit_5h_delta = @limit_5h_delta, limit_5h_blank_reason = @limit_5h_blank_reason, " +
          "limit_7d_before = @limit_7d_before, limit_7d_after = @limit_7d_after, " +
          "limit_7d_delta = @limit_7d_delta, limit_7d_blank_reason = @limit_7d_blank_reason " +
          "WHERE id = @id",
      )
      .run({
        id: runId,
        status: update.status,
        failure: update.failure,
        check_passed: update.check_passed === null ? null : update.check_passed ? 1 : 0,
        check_exit_code: update.check_exit_code,
        started_at: update.started_at,
        ended_at: update.ended_at,
        duration_ms: update.duration_ms,
        questions: update.questions,
        stops: update.stops,
        limit_5h_before: update.limit_5h.before_percent,
        limit_5h_after: update.limit_5h.after_percent,
        limit_5h_delta: update.limit_5h.delta_percent,
        limit_5h_blank_reason: update.limit_5h.blank_reason,
        limit_7d_before: update.limit_7d.before_percent,
        limit_7d_after: update.limit_7d.after_percent,
        limit_7d_delta: update.limit_7d.delta_percent,
        limit_7d_blank_reason: update.limit_7d.blank_reason,
      });
  }

  cancelMatch(matchId: string, endedAt: string): { cancelledRuns: number; completedRuns: number } {
    return this.db
      .transaction(() => {
        this.db
          .prepare(
            "UPDATE arena_matches SET status = 'cancelled', ended_at = ? WHERE id = ? AND status = 'running'",
          )
          .run(endedAt, matchId);
        const queued = this.db
          .prepare(
            "UPDATE arena_runs SET status = 'cancelled', ended_at = COALESCE(ended_at, ?) " +
              "WHERE match_id = ? AND status = 'queued'",
          )
          .run(endedAt, matchId).changes;
        const active = (
          this.db
            .prepare(
              "SELECT COUNT(*) AS n FROM arena_runs WHERE match_id = ? AND status = 'running'",
            )
            .get(matchId) as { n: number }
        ).n;
        const completed = (
          this.db
            .prepare(
              "SELECT COUNT(*) AS n FROM arena_runs WHERE match_id = ? " +
                "AND status IN ('finished', 'timed_out', 'failed')",
            )
            .get(matchId) as { n: number }
        ).n;
        return { cancelledRuns: queued + active, completedRuns: completed };
      })
      .immediate();
  }

  completeMatch(matchId: string, endedAt: string): void {
    this.db
      .prepare(
        "UPDATE arena_matches SET status = 'completed', ended_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(endedAt, matchId);
  }

  /** Marks any in-progress matches and queued/running runs as interrupted after a restart. */
  interruptInProgress(endedAt: string): { matches: number; runs: number } {
    return this.db
      .transaction(() => {
        const runs = this.db
          .prepare(
            "UPDATE arena_runs SET status = 'interrupted', ended_at = COALESCE(ended_at, ?) " +
              "WHERE status IN ('queued', 'running')",
          )
          .run(endedAt).changes;
        const matches = this.db
          .prepare(
            "UPDATE arena_matches SET status = 'interrupted', ended_at = COALESCE(ended_at, ?) " +
              "WHERE status = 'running'",
          )
          .run(endedAt).changes;
        return { matches, runs };
      })
      .immediate();
  }

  /** Earlier finished runs of one exact (task_id, task_version, recipe_id, recipe_version) for estimates. */
  listFinishedRunsForEstimate(
    taskId: string,
    taskVersion: string,
    recipeId: string,
    recipeVersion: number,
  ): ArenaRunRow[] {
    return this.db
      .prepare(
        "SELECT * FROM arena_runs WHERE task_id = ? AND task_version = ? " +
          "AND recipe_id = ? AND recipe_version = ? AND status = 'finished' " +
          "ORDER BY started_at ASC, id ASC",
      )
      .all(taskId, taskVersion, recipeId, recipeVersion) as ArenaRunRow[];
  }

  listAllRuns(filter: { taskId?: string; taskVersion?: string } = {}): ArenaRunRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId !== undefined) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.taskVersion !== undefined) {
      clauses.push("task_version = ?");
      params.push(filter.taskVersion);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM arena_runs ${where} ORDER BY task_id ASC, task_version ASC, id ASC`)
      .all(...params) as ArenaRunRow[];
  }
}
