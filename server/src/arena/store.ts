/**
 * SQLite persistence, usage aggregation, and subscription limit attribution for Arena matches.
 */
import {
  arenaRunVerdict,
  LIMIT_RULES,
  LIMIT_WINDOWS,
  type ArenaLimitBlankReason,
  type ArenaLimitDeltaDto,
  type ArenaMatchContenderSummaryDto,
  type ArenaMatchStatus,
  type ArenaMatchSummaryDto,
  type ArenaRunDto,
  type ArenaRunPhase,
  type ArenaRunStatus,
  type ArenaRunUsageDto,
  type ArenaRunVerdict,
  type ArenaSetupRef,
  type ArenaVote,
  type ArenaVoteResponse,
  type LimitProvider,
  type LimitWindow,
} from "@holt/shared";
import type { Db } from "../db.js";
import { mean } from "../eval/stats.js";
import type { LimitSnapshot } from "../limits/store.js";
import { priceForRecord, type PriceCatalog, type UsageCostInput } from "../usage/prices.js";
import type { StoredRecipe } from "./recipes.js";

/** How far from a run a limit reading may be and still say what the run used. */
const MAX_LIMIT_READING_AGE_MS = LIMIT_RULES.maxUsageGapMs;
/** How long after a run a reading that was taken in time may still be handed in. */
const LATE_READING_MS = 24 * 3_600_000;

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
  cases_passed: number | null;
  cases_total: number | null;
  files_changed: number | null;
  lines_added: number | null;
  lines_removed: number | null;
  has_evidence: number;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  questions: number;
  refusals: number;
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
  /** The estimate the owner confirmed; null where it was unknown. */
  total_tokens: number | null;
  total_cost_usd: number | null;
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

export type EndedRun = Pick<
  ArenaRunRow,
  | "failure"
  | "check_exit_code"
  | "cases_passed"
  | "cases_total"
  | "files_changed"
  | "lines_added"
  | "lines_removed"
  | "started_at"
  | "duration_ms"
  | "questions"
  | "refusals"
  | "stops"
> & {
  status: "finished" | "timed_out" | "failed" | "cancelled" | "interrupted";
  check_passed: boolean | null;
  has_evidence: boolean;
  ended_at: string;
};

export interface BallotRow {
  id: string;
  match_id: string;
  left_run_id: string;
  right_run_id: string;
  vote: ArenaVote | null;
}

/** The subscription a provider account spends from, if Holt reads its limits. */
export type LimitKindOf = (account: string) => LimitProvider | undefined;

interface UsageEventRow extends UsageCostInput {
  session_id: string;
}

export function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}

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

/** The subscription by the name of a tool or account, for one that is no longer configured. */
export function limitProviderOf(name: string): LimitProvider | undefined {
  const tool = /^(claude|codex|gemini|antigravity|agy)(?:[-_]|$)/.exec(name.toLowerCase())?.[1];
  return tool === "antigravity" || tool === "agy" ? "gemini" : (tool as LimitProvider | undefined);
}

/** What a stored run counts as, by the rule the pages use too. */
export function verdictOf(run: Pick<ArenaRunRow, "status" | "check_passed">): ArenaRunVerdict {
  return arenaRunVerdict({
    status: run.status,
    check_passed: run.check_passed === null ? null : run.check_passed === 1,
  });
}

/** Whether the setup did its work to an end, so that what it used and left says something. */
export function isMeasured(run: Pick<ArenaRunRow, "status" | "check_passed">): boolean {
  return ["passed", "failed", "ungraded"].includes(verdictOf(run));
}

/** The share of test cases a run passed; null when its check does not say. */
export function caseShare({
  cases_passed,
  cases_total,
}: Pick<ArenaRunRow, "cases_passed" | "cases_total">): number | null {
  if (cases_passed === null || cases_total === null) return null;
  return Math.min(cases_passed, cases_total) / cases_total;
}

const TOKEN_KEYS = [
  "input_tokens",
  "cache_read_tokens",
  "cache_write_5m_tokens",
  "cache_write_1h_tokens",
  "output_tokens",
  "reasoning_tokens",
] as const;

/** The usage_events of each of these Arena sessions, added up and priced by the catalog. */
export function queryRunsUsage(
  db: Db,
  catalog: PriceCatalog,
  sessionIds: readonly string[],
): Map<string, ArenaRunUsageDto> {
  const result = new Map(sessionIds.map((id) => [id, emptyRunUsage()]));
  const rows = db
    .prepare(
      `SELECT session_id, ts, provider, model, service_tier, web_search_requests, ` +
        `${TOKEN_KEYS.join(", ")} FROM usage_events ` +
        "WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY ts, id",
    )
    .all(JSON.stringify([...result.keys()])) as UsageEventRow[];
  for (const row of rows) {
    const usage = result.get(row.session_id)!;
    usage.usage_events += 1;
    usage.web_search_requests += row.web_search_requests;
    for (const key of TOKEN_KEYS) {
      usage[key] += row[key];
      usage.total_tokens = (usage.total_tokens ?? 0) + row[key];
    }
    const { costUsd } = priceForRecord(catalog, row);
    if (costUsd === null) usage.unpriced_events += 1;
    else usage.cost_usd = (usage.cost_usd ?? 0) + costUsd;
  }
  for (const usage of result.values()) {
    // An unknown price stays unknown, never 0.
    if (usage.unpriced_events > 0) usage.cost_usd = null;
    if (usage.cost_usd !== null) usage.cost_usd = roundUsd(usage.cost_usd);
  }
  return result;
}

type Reading = Pick<LimitSnapshot, "used_percent" | "resets_at" | "observed_at">;

/** Whether anything but this run used the subscription from the reading before it to `untilMs`. */
function hasOtherUse(
  db: Db,
  kind: LimitProvider,
  run: ArenaRunRow,
  window: LimitWindow,
  before: Reading,
  untilMs: number,
  kindOf: LimitKindOf,
): boolean {
  const span = {
    kind,
    beforeMs: before.observed_at,
    before: new Date(before.observed_at).toISOString(),
    percent: before.used_percent,
    start: run.started_at,
    untilMs,
    until: new Date(untilMs).toISOString(),
    run: run.id,
    session: run.session_id,
  };
  // The reading before counts all of an earlier Arena run that had ended by then, whose last
  // events may be stamped a moment later, or whose own reading afterwards says the same.
  const isCounted =
    "r.ended_at <= @before OR " + `(r.ended_at <= @start AND r.limit_${window}_after IS @percent)`;
  const events = db
    .prepare(
      "SELECT 1 FROM usage_events u WHERE provider = @kind AND ts > @beforeMs AND ts <= @untilMs " +
        "AND session_id IS NOT @session AND NOT EXISTS (SELECT 1 FROM arena_runs r " +
        `WHERE r.session_id = u.session_id AND (${isCounted})) LIMIT 1`,
    )
    .get(span);
  if (events !== undefined) return true;

  // What ran meanwhile may have used it without a record yet.
  const accounts = db
    .prepare(
      "SELECT provider FROM agent_sessions WHERE started_at < @until " +
        "AND (ended_at IS NULL OR ended_at > @before) " +
        "UNION SELECT provider FROM applier_runs WHERE started_at <= @until " +
        "AND (state = 'running' OR COALESCE(ended_at, started_at) > @before) " +
        "UNION SELECT account.value FROM arena_runs r, json_each(r.provider_accounts) account " +
        `WHERE r.id <> @run AND r.started_at < @until AND (r.ended_at IS NULL OR NOT (${isCounted}))`,
    )
    .pluck()
    .all(span) as string[];
  return accounts.some((account) => kindOf(account) === kind);
}

/** How much of one window a finished run used, or why that cannot be said. */
function limitDelta(
  db: Db,
  run: ArenaRunRow,
  window: LimitWindow,
  kindOf: LimitKindOf,
): ArenaLimitDeltaDto {
  const blank = (
    blank_reason: ArenaLimitBlankReason,
    before?: Reading,
    after?: Reading,
  ): ArenaLimitDeltaDto => ({
    before_percent: before?.used_percent ?? null,
    after_percent: after?.used_percent ?? null,
    delta_percent: null,
    blank_reason,
  });
  const accounts = JSON.parse(run.provider_accounts) as string[];
  if (accounts.length > 1) return blank("multiple_accounts");
  const kind = kindOf(accounts[0]!);
  if (kind === undefined) return blank("unsupported_provider");

  const startMs = Date.parse(run.started_at!);
  const endMs = Date.parse(run.ended_at!);
  const before = db
    .prepare(
      "SELECT used_percent, resets_at, observed_at FROM limit_snapshots " +
        "WHERE provider = ? AND window = ? AND observed_at <= ? " +
        "ORDER BY observed_at DESC, id DESC LIMIT 1",
    )
    .get(kind, window, startMs) as Reading | undefined;
  if (before === undefined) return blank("missing_before_reading");

  // A reading taken while the run still worked does not know what the rest of it used.
  const lastUse = db
    .prepare("SELECT MAX(ts) FROM usage_events WHERE session_id = ?")
    .pluck()
    .get(run.session_id) as number | null;
  const after = db
    .prepare(
      "SELECT used_percent, resets_at, observed_at FROM limit_snapshots " +
        "WHERE provider = @kind AND window = @window AND observed_at >= @lastUse " +
        "AND observed_at > @before " +
        "UNION ALL SELECT s.used_percent, s.resets_at, r.observed_at FROM limit_repeats r " +
        "JOIN limit_snapshots s ON s.id = r.snapshot_id " +
        "WHERE r.provider = @kind AND r.window = @window AND r.observed_at >= @lastUse " +
        "AND r.observed_at > @before ORDER BY observed_at LIMIT 1",
    )
    .get({ kind, window, lastUse: lastUse ?? endMs, before: before.observed_at }) as
    Reading | undefined;
  if (startMs - before.observed_at > MAX_LIMIT_READING_AGE_MS) {
    // The reading after it still tells the next run what this one had used.
    return blank("stale_before_reading", before, after);
  }
  if (after === undefined) return blank("missing_after_reading", before);
  if (after.observed_at - endMs > MAX_LIMIT_READING_AGE_MS) {
    return blank("stale_after_reading", before, after);
  }
  if (
    Math.abs(after.resets_at - before.resets_at) > LIMIT_RULES.resetToleranceSeconds ||
    before.resets_at * 1_000 < after.observed_at ||
    after.used_percent < before.used_percent
  ) {
    return blank("window_reset", before, after);
  }
  const untilMs = Math.max(after.observed_at, endMs);
  if (hasOtherUse(db, kind, run, window, before, untilMs, kindOf)) {
    return blank("other_account_usage", before, after);
  }
  return {
    before_percent: before.used_percent,
    after_percent: after.used_percent,
    delta_percent: roundPercent(after.used_percent - before.used_percent),
    blank_reason: null,
  };
}

export function runRowToDto(
  row: ArenaRunRow,
  usage: ArenaRunUsageDto,
  phase: ArenaRunPhase | null = null,
): ArenaRunDto {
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
    phase,
    session_id: row.session_id,
    check_passed: row.check_passed === null ? null : row.check_passed === 1,
    check_exit_code: row.check_exit_code,
    cases_passed: row.cases_passed,
    cases_total: row.cases_total,
    files_changed: row.files_changed,
    lines_added: row.lines_added,
    lines_removed: row.lines_removed,
    has_evidence: row.has_evidence === 1,
    started_at: row.started_at,
    ended_at: row.ended_at,
    duration_ms: row.duration_ms,
    questions: row.questions,
    refusals: row.refusals,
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

/**
 * The pairs of a match that still need the owner's vote: runs of two setups with the same repeat
 * number, both ended with something to look at.
 */
export function openPairs(
  runs: readonly ArenaRunRow[],
  ballots: readonly BallotRow[],
): [ArenaRunRow, ArenaRunRow][] {
  const key = (left: string, right: string) => [left, right].sort().join(" ");
  const voted = new Set(
    ballots
      .filter((ballot) => ballot.vote !== null)
      .map((ballot) => key(ballot.left_run_id, ballot.right_run_id)),
  );
  const shown = runs.filter((run) => run.has_evidence === 1 && isMeasured(run));
  return shown.flatMap((run, index) =>
    shown
      .slice(index + 1)
      .filter(
        (other) =>
          other.repeat_number === run.repeat_number &&
          (other.recipe_id !== run.recipe_id || other.recipe_version !== run.recipe_version) &&
          !voted.has(key(run.id, other.id)),
      )
      .map((other): [ArenaRunRow, ArenaRunRow] => [run, other]),
  );
}

export function summarizeMatch(
  match: ArenaMatchRow,
  runs: readonly ArenaRunRow[],
  ballots: readonly BallotRow[],
  nameOf: (recipeId: string, version: number) => string,
): ArenaMatchSummaryDto {
  const bySetup = groupBy(runs, (run) => `${run.recipe_id}\0${run.recipe_version}`);
  const contenders = [...bySetup.values()].map((own): ArenaMatchContenderSummaryDto => {
    const [{ recipe_id, recipe_version }] = own as [ArenaRunRow];
    const count = (...wanted: ArenaRunVerdict[]) =>
      own.filter((run) => wanted.includes(verdictOf(run)));
    const shares = count("passed", "failed").flatMap((run) => caseShare(run) ?? []);
    return {
      recipe_id,
      recipe_version,
      recipe_name: nameOf(recipe_id, recipe_version),
      passed_runs: count("passed").length,
      counted_runs: count("passed", "failed").length,
      ungraded_runs: count("ungraded").length,
      broken_runs: count("broken").length,
      score: shares.length === 0 ? null : mean(shares),
    };
  });
  const having = (status: ArenaRunStatus) => runs.filter((run) => run.status === status).length;
  return {
    ...match,
    total_runs: runs.length,
    completed_runs: having("finished") + having("timed_out") + having("failed"),
    running_runs: having("running"),
    queued_runs: having("queued"),
    cancelled_runs: having("cancelled"),
    interrupted_runs: having("interrupted"),
    contenders,
    votes_open: openPairs(runs, ballots).length,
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
        "INSERT INTO arena_waiting (id, task_id, task_version, setups, repeats, created_at, " +
          "total_tokens, total_cost_usd) VALUES (@id, @task_id, @task_version, @setups, " +
          "@repeats, @created_at, @total_tokens, @total_cost_usd)",
      )
      .run({ ...match, setups: JSON.stringify(match.setups) });
  }

  /** When the last run that spent from a subscription started, in ms; 0 for none. */
  lastRunStart(kind: LimitProvider, kindOf: LimitKindOf): number {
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
            (account) => kindOf(account) === kind,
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

  listMatches(): ArenaMatchRow[] {
    return this.db
      .prepare("SELECT * FROM arena_matches ORDER BY created_at DESC, id DESC")
      .all() as ArenaMatchRow[];
  }

  listRuns(
    filter: Partial<
      Pick<ArenaRunRow, "match_id" | "task_id" | "task_version" | "recipe_id" | "recipe_version">
    > = {},
  ): ArenaRunRow[] {
    const columns = Object.keys(filter);
    const where = columns.map((column) => `${column} = @${column}`).join(" AND ") || "1";
    return this.db
      .prepare(`SELECT * FROM arena_runs WHERE ${where} ORDER BY match_id, schedule_order`)
      .all(filter) as ArenaRunRow[];
  }

  markRunRunning(runId: string, startedAt: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE arena_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'",
      )
      .run(startedAt, runId);
    return result.changes > 0;
  }

  completeRun(runId: string, ended: EndedRun): void {
    this.db
      .prepare(
        "UPDATE arena_runs SET status = @status, failure = @failure, check_passed = @check_passed, " +
          "check_exit_code = @check_exit_code, cases_passed = @cases_passed, " +
          "cases_total = @cases_total, files_changed = @files_changed, " +
          "lines_added = @lines_added, lines_removed = @lines_removed, " +
          "has_evidence = @has_evidence, started_at = @started_at, ended_at = @ended_at, " +
          "duration_ms = @duration_ms, questions = @questions, refusals = @refusals, " +
          "stops = @stops, limit_5h_blank_reason = @blank, limit_7d_blank_reason = @blank " +
          "WHERE id = @id",
      )
      .run({
        ...ended,
        id: runId,
        check_passed: ended.check_passed === null ? null : Number(ended.check_passed),
        has_evidence: Number(ended.has_evidence),
        // `measureLimits` fills in the others.
        blank:
          ended.status === "finished" || ended.status === "timed_out" ? null : "run_not_finished",
      });
  }

  /**
   * Works out what part of the plan each ended run used, where that is still open. The reading
   * after a run can arrive later than its end, so for a day this is asked whenever runs are read.
   */
  measureLimits(kindOf: LimitKindOf, nowMs: number): void {
    const open = (window: LimitWindow) =>
      `(limit_${window}_delta IS NULL AND ` +
      `COALESCE(limit_${window}_blank_reason, 'missing_after_reading') = 'missing_after_reading')`;
    const rows = this.db
      .prepare(
        "SELECT * FROM arena_runs WHERE status IN ('finished', 'timed_out') " +
          "AND started_at IS NOT NULL AND ended_at IS NOT NULL " +
          "AND (ended_at > ? OR limit_5h_blank_reason IS NULL AND limit_5h_delta IS NULL) " +
          `AND (${open("5h")} OR ${open("7d")}) ORDER BY ended_at`,
      )
      .all(new Date(nowMs - LATE_READING_MS).toISOString()) as ArenaRunRow[];
    for (const row of rows) {
      for (const window of LIMIT_WINDOWS) {
        const measured = limitDelta(this.db, row, window, kindOf);
        const known = row[`limit_${window}_blank_reason`];
        if (known !== null && known === measured.blank_reason) continue;
        this.db
          .prepare(
            `UPDATE arena_runs SET limit_${window}_before = @before_percent, ` +
              `limit_${window}_after = @after_percent, limit_${window}_delta = @delta_percent, ` +
              `limit_${window}_blank_reason = @blank_reason WHERE id = @id AND ${open(window)}`,
          )
          .run({ ...measured, id: row.id });
      }
    }
  }

  /** The evidence of a run turned out to be gone. */
  forgetEvidence(runId: string): void {
    this.db.prepare("UPDATE arena_runs SET has_evidence = 0 WHERE id = ?").run(runId);
  }

  ballots(matchId?: string): BallotRow[] {
    return this.db
      .prepare(
        "SELECT id, match_id, left_run_id, right_run_id, vote FROM arena_ballots " +
          "WHERE @matchId IS NULL OR match_id = @matchId",
      )
      .all({ matchId: matchId ?? null }) as BallotRow[];
  }

  getBallot(id: string): BallotRow | undefined {
    return this.db
      .prepare(
        "SELECT id, match_id, left_run_id, right_run_id, vote FROM arena_ballots WHERE id = ?",
      )
      .get(id) as BallotRow | undefined;
  }

  addBallot(ballot: Omit<BallotRow, "vote">, createdAt: string): void {
    this.db
      .prepare(
        "INSERT INTO arena_ballots (id, match_id, left_run_id, right_run_id, created_at) " +
          "VALUES (@id, @match_id, @left_run_id, @right_run_id, @createdAt)",
      )
      .run({ ...ballot, createdAt });
  }

  /**
   * Saves a vote and answers it. Whose results they were stays unsaid while either is in a pair
   * still to be voted on, or a run is at work that could make one with it.
   */
  castVote(id: string, vote: ArenaVote, votedAt: string): ArenaVoteResponse {
    this.db
      .prepare("UPDATE arena_ballots SET vote = ?, voted_at = ? WHERE id = ? AND vote IS NULL")
      .run(vote, votedAt, id);
    const { match_id, left_run_id, right_run_id } = this.getBallot(id)!;
    const runs = this.listRuns({ match_id });
    const open = openPairs(runs, this.ballots(match_id));
    const isOneOfTheTwo = (run: ArenaRunRow) => run.id === left_run_id || run.id === right_run_id;
    const repeat = runs.find(isOneOfTheTwo)?.repeat_number;
    const isNamed =
      !open.some((pair) => pair.some(isOneOfTheTwo)) &&
      !runs.some((run) => run.repeat_number === repeat && verdictOf(run) === "active");
    return {
      vote,
      left_run_id: isNamed ? left_run_id : null,
      right_run_id: isNamed ? right_run_id : null,
      remaining: open.length,
    };
  }

  /** Removes a match with its runs and votes. The usage records of its runs stay. */
  deleteMatch(id: string): void {
    this.db
      .transaction(() => {
        this.db.prepare("DELETE FROM arena_ballots WHERE match_id = ?").run(id);
        this.db.prepare("DELETE FROM arena_runs WHERE match_id = ?").run(id);
        this.db.prepare("DELETE FROM arena_matches WHERE id = ?").run(id);
      })
      .immediate();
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
}
