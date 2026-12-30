/**
 * Arena match engine: task listing, recipe versioning, cost/time estimation with
 * confirmation hash, single-active-match fair account-aware scheduler, capacity
 * coordination, cancellation, and restart recovery.
 *
 * Only one match may run at a time.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  ARENA_ID_RE,
  ARENA_MAX_WAITING,
  LIMIT_WINDOWS,
  type ArenaCreateMatchRequest,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
  type ArenaMatchDetailDto,
  type ArenaMatchSummaryDto,
  type ArenaMatchesResponse,
  type ArenaResultsResponse,
  type ArenaSetupEstimateDto,
  type ArenaTaskSummaryDto,
  type ArenaWaitingMatchDto,
  type LimitProvider,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { MatchNeed, QuotaSaver } from "../limits/quota.js";
import type { PriceCatalog } from "../usage/prices.js";
import { ArenaRecipeError, RecipeStore, type StoredRecipe } from "./recipes.js";
import { queryArenaResults } from "./results.js";
import type { ArenaRunner } from "./runner.js";
import {
  ArenaStore,
  captureBeforeLimits,
  emptyRunUsage,
  limitProviderOf,
  queryRunsUsage,
  recipeAccounts,
  resolveRunLimits,
  runRowToDto,
  summarizeMatch,
  type NewArenaRun,
} from "./store.js";
import { ArenaTaskError, loadArenaTask, loadArenaTasks, type LoadedArenaTask } from "./tasks.js";

const REPO_ARENA_TASKS_DIR = fileURLToPath(new URL("../../../arena/tasks", import.meta.url));
const LOCAL_ARENA_TASKS_DIR = fileURLToPath(new URL("../../arena/tasks", import.meta.url));
export const DEFAULT_ARENA_TASKS_DIR = existsSync(REPO_ARENA_TASKS_DIR)
  ? REPO_ARENA_TASKS_DIR
  : LOCAL_ARENA_TASKS_DIR;

const DEFAULT_CAPACITY_POLL_MS = 250;
const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const MAX_FAILURE_CODE_CHARS = 64;
/** Readings are whole percents, so a run that moved none may still have used most of one. */
const LEAST_RUN_PERCENT = 1;
const SAFE_FAILURE_CODE_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export interface ArenaActorContext {
  actor: string;
  peer: string;
}

export interface ArenaServiceOptions {
  db: Db;
  dataDir: string;
  catalog: PriceCatalog;
  audit: AuditFn;
  /** Optional runner. When omitted, reads work and match creation is refused cleanly. */
  runner?: ArenaRunner;
  /** Directory containing task folders. Defaults to the repository's `arena/tasks`. */
  tasksDir?: string;
  /** Shared session capacity check (Work sessions + Applier drafts + Arena runs). */
  hasCapacity?: () => boolean;
  /** Optional hook to ingest usage and limit logs for a session right after a run finishes. */
  collectUsage?: (sessionId: string, provider: string) => Promise<void>;
  /** Interval in ms between capacity re-checks while waiting for a free slot. */
  capacityPollMs?: number;
  /** Says when quota is left over. Without it no match waits for that. */
  quota?: QuotaSaver | undefined;
  now?: () => number;
  logger?: { warn: (fields: object, message: string) => void };
}

export type ArenaErrorResult = {
  ok: false;
  status: 400 | 404 | 409 | 503;
  error: string;
  message: string;
  estimate?: ArenaEstimateResponse;
};

export type ArenaOutcome<T> = ({ ok: true } & T) | ArenaErrorResult;

const MATCH_IN_PROGRESS: ArenaErrorResult = {
  ok: false,
  status: 409,
  error: "match_in_progress",
  message: "Another Arena match is already running.",
};

const AUDIT_UNAVAILABLE: ArenaErrorResult = {
  ok: false,
  status: 503,
  error: "audit_unavailable",
  message: "Unable to record audit entry.",
};

const newMatchId = (): string => `match-${randomBytes(8).toString("hex")}`;

interface PlannedRun extends NewArenaRun {
  recipe: StoredRecipe;
}

interface ActiveMatchState {
  matchId: string;
  task: LoadedArenaTask;
  pending: PlannedRun[];
  busyAccounts: Set<string>;
  inFlight: Map<string, Promise<void>>;
  controller: AbortController;
  stopReason: "cancelled" | "interrupted" | null;
  retryTimer: NodeJS.Timeout | undefined;
  settled: Promise<void>;
  resolveSettled: () => void;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sanitizeFailureCode(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim().toLowerCase().slice(0, MAX_FAILURE_CODE_CHARS);
  return SAFE_FAILURE_CODE_RE.test(trimmed) ? trimmed : "runner_error";
}

function taskSummaryOf(task: LoadedArenaTask): ArenaTaskSummaryDto {
  return {
    id: task.id,
    title: task.manifest.title,
    tier: task.manifest.tier,
    kind: task.manifest.kind,
    time_limit_seconds: task.manifest.time_limit_seconds,
    version: task.version,
  };
}

function computeEstimateHash(estimate: Omit<ArenaEstimateResponse, "estimate_hash">): string {
  const canonical = {
    task_id: estimate.task_id,
    task_version: estimate.task_version,
    repeats: estimate.repeats,
    total_runs: estimate.total_runs,
    status: estimate.status,
    total_tokens: estimate.total_tokens,
    total_cost_usd: estimate.total_cost_usd,
    setups: estimate.setups.map((setup) => ({
      recipe_id: setup.recipe_id,
      recipe_version: setup.recipe_version,
      provider_account: setup.provider_account,
      provider_accounts: setup.provider_accounts,
      sample_count: setup.sample_count,
      status: setup.status,
      tokens_per_run: setup.tokens_per_run,
      cost_usd_per_run: setup.cost_usd_per_run,
      duration_ms_per_run: setup.duration_ms_per_run,
      estimated_tokens: setup.estimated_tokens,
      estimated_cost_usd: setup.estimated_cost_usd,
      estimated_duration_ms: setup.estimated_duration_ms,
      unavailable_reason: setup.unavailable_reason,
    })),
  };
  return createHash("sha256")
    .update("holt-arena-estimate-v1\0")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

function parseTimestampMs(value: string, fallback: number): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export class ArenaService {
  readonly recipes: RecipeStore;
  readonly store: ArenaStore;
  private readonly db: Db;
  private readonly catalog: PriceCatalog;
  private readonly audit: AuditFn;
  private readonly runner: ArenaRunner | undefined;
  private readonly tasksDir: string;
  private readonly hasCapacity: () => boolean;
  private readonly collectUsage:
    ((sessionId: string, provider: string) => Promise<void>) | undefined;
  private readonly capacityPollMs: number;
  private readonly now: () => number;
  private readonly logger: { warn: (fields: object, message: string) => void } | undefined;
  private activeMatch: ActiveMatchState | undefined;
  private readonly quota: QuotaSaver | undefined;
  /** Why each waiting match did not start when Holt last looked. */
  private readonly refusals = new Map<string, ArenaWaitingMatchDto["reason"]>();
  private isLooking = false;
  private closed = false;

  static open(options: ArenaServiceOptions): ArenaService | undefined {
    const migrated = options.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'arena_matches'")
      .get();
    return migrated === undefined ? undefined : new ArenaService(options);
  }

  constructor(options: ArenaServiceOptions) {
    this.db = options.db;
    this.catalog = options.catalog;
    this.audit = options.audit;
    this.runner = options.runner;
    this.tasksDir = options.tasksDir ?? DEFAULT_ARENA_TASKS_DIR;
    this.hasCapacity = options.hasCapacity ?? (() => true);
    this.collectUsage = options.collectUsage;
    this.capacityPollMs = options.capacityPollMs ?? DEFAULT_CAPACITY_POLL_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    this.quota = options.quota;
    if (this.quota !== undefined) {
      this.quota.matches = {
        count: () => this.store.waiting().length,
        wake: () => void this.startLeftover(),
      };
    }
    this.recipes = new RecipeStore(options.dataDir, { now: this.now });
    this.store = new ArenaStore(options.db);
    // Any match or run left in progress before this server started cannot resume.
    this.store.interruptInProgress(new Date(this.now()).toISOString());
  }

  /** Number of Arena runs currently executing (counted against the shared session limit). */
  activeRunCount(): number {
    return this.activeMatch?.inFlight.size ?? 0;
  }

  /** Waits for any active match to finish or unwind (used in tests and shutdown). */
  async waitForIdle(): Promise<void> {
    if (this.activeMatch !== undefined) {
      await this.activeMatch.settled;
    }
  }

  /** Stops any running match on server shutdown, marking remaining work interrupted. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const state = this.activeMatch;
    if (state === undefined) return;
    state.stopReason = "interrupted";
    state.pending.length = 0;
    if (state.retryTimer !== undefined) {
      clearTimeout(state.retryTimer);
      state.retryTimer = undefined;
    }
    state.controller.abort();
    if (this.db.open) {
      this.store.interruptInProgress(new Date(this.now()).toISOString());
    }
    await Promise.race([state.settled, sleep(CANCEL_SETTLE_TIMEOUT_MS)]);
  }

  // --- tasks ---------------------------------------------------------------

  async listTasks(): Promise<ArenaTaskSummaryDto[]> {
    if (!existsSync(this.tasksDir)) return [];
    const tasks = await loadArenaTasks(this.tasksDir);
    return tasks.map(taskSummaryOf);
  }

  private async loadTaskById(taskId: string): Promise<LoadedArenaTask | undefined> {
    if (!ARENA_ID_RE.test(taskId)) return undefined;
    const dir = join(this.tasksDir, taskId);
    if (!existsSync(dir)) return undefined;
    try {
      const task = await loadArenaTask(dir);
      return task.id === taskId ? task : undefined;
    } catch (error) {
      if (error instanceof ArenaTaskError) return undefined;
      throw error;
    }
  }

  // --- recipes -------------------------------------------------------------

  listRecipes(): StoredRecipe[] {
    return this.recipes.list();
  }

  getRecipe(id: string): { recipe: StoredRecipe; versions: StoredRecipe[] } | undefined {
    if (!ARENA_ID_RE.test(id)) return undefined;
    const versions = this.recipes.listAllVersions(id);
    if (versions.length === 0) return undefined;
    return { recipe: versions[versions.length - 1]!, versions };
  }

  createRecipe(
    id: string,
    input: unknown,
    context: ArenaActorContext,
  ): ArenaOutcome<{ recipe: StoredRecipe }> {
    try {
      const recipe = this.recipes.create(id, input);
      this.audit({
        actor: context.actor,
        peer: context.peer,
        action: "arena.recipe_create",
        target: recipe.id,
        result: "ok",
        detail: {
          recipe_id: recipe.id,
          version: recipe.version,
          skill_file_count: recipe.skill_files.length,
          helper_agent_count: recipe.helper_agents.length,
        },
      });
      return { ok: true, recipe };
    } catch (error) {
      if (error instanceof ArenaRecipeError) {
        const exists = error.problems.some((problem) => problem.includes("already exists"));
        return {
          ok: false,
          status: exists ? 409 : 400,
          error: exists ? "recipe_exists" : "invalid_recipe",
          message: error.message,
        };
      }
      throw error;
    }
  }

  updateRecipe(
    id: string,
    input: unknown,
    context: ArenaActorContext,
  ): ArenaOutcome<{ recipe: StoredRecipe }> {
    try {
      const recipe = this.recipes.update(id, input);
      this.audit({
        actor: context.actor,
        peer: context.peer,
        action: "arena.recipe_update",
        target: recipe.id,
        result: "ok",
        detail: {
          recipe_id: recipe.id,
          version: recipe.version,
          skill_file_count: recipe.skill_files.length,
          helper_agent_count: recipe.helper_agents.length,
        },
      });
      return { ok: true, recipe };
    } catch (error) {
      if (error instanceof ArenaRecipeError) {
        const missing = error.problems.some((problem) => problem.includes("does not exist"));
        return {
          ok: false,
          status: missing ? 404 : 400,
          error: missing ? "recipe_not_found" : "invalid_recipe",
          message: error.message,
        };
      }
      throw error;
    }
  }

  // --- estimate ------------------------------------------------------------

  private async resolveMatchInputs(
    request: ArenaEstimateRequest,
  ): Promise<ArenaOutcome<{ task: LoadedArenaTask; recipes: StoredRecipe[] }>> {
    const task = await this.loadTaskById(request.task_id);
    if (task === undefined) {
      return {
        ok: false,
        status: 404,
        error: "task_not_found",
        message: `Task "${request.task_id}" was not found.`,
      };
    }

    const recipes: StoredRecipe[] = [];
    const seen = new Set<string>();
    for (const ref of request.setups) {
      let stored: StoredRecipe | undefined;
      try {
        stored = this.recipes.get(ref.recipe_id, ref.recipe_version);
      } catch (error) {
        if (error instanceof ArenaRecipeError) {
          return {
            ok: false,
            status: 400,
            error: "invalid_recipe",
            message: error.message,
          };
        }
        throw error;
      }
      if (stored === undefined) {
        return {
          ok: false,
          status: 404,
          error: "recipe_not_found",
          message: `Recipe "${ref.recipe_id}"${ref.recipe_version === undefined ? "" : ` v${ref.recipe_version}`} was not found.`,
        };
      }
      const key = `${stored.id}\0${stored.version}`;
      if (seen.has(key)) {
        return {
          ok: false,
          status: 400,
          error: "duplicate_setup",
          message: `Recipe "${stored.id}" v${stored.version} is listed more than once.`,
        };
      }
      seen.add(key);
      recipes.push(stored);
    }

    return { ok: true, task, recipes };
  }

  private buildEstimate(
    task: LoadedArenaTask,
    recipes: readonly StoredRecipe[],
    repeats: number,
  ): ArenaEstimateResponse {
    const setupEstimates: ArenaSetupEstimateDto[] = recipes.map((recipe) => {
      const accounts = recipeAccounts(recipe);
      const finishedRuns = this.store.listFinishedRunsForEstimate(
        task.id,
        task.version,
        recipe.id,
        recipe.version,
      );
      const unavailableReason =
        this.runner === undefined
          ? "No Arena runner is configured."
          : this.runner.unavailable(recipe);

      if (finishedRuns.length === 0) {
        return {
          recipe_id: recipe.id,
          recipe_version: recipe.version,
          recipe_name: recipe.name,
          provider_account: recipe.provider_account,
          provider_accounts: accounts,
          sample_count: 0,
          status: "unknown",
          tokens_per_run: null,
          cost_usd_per_run: null,
          duration_ms_per_run: null,
          estimated_tokens: null,
          estimated_cost_usd: null,
          estimated_duration_ms: null,
          unavailable_reason: unavailableReason,
        };
      }

      const usageMap = queryRunsUsage(
        this.db,
        this.catalog,
        finishedRuns.map((run) => run.session_id),
      );
      const tokenSamples: number[] = [];
      const costSamples: number[] = [];
      const durationSamples: number[] = [];
      let anyUnpriced = false;

      for (const run of finishedRuns) {
        const usage = usageMap.get(run.session_id) ?? emptyRunUsage();
        if (usage.total_tokens !== null) {
          tokenSamples.push(usage.total_tokens);
        }
        if (usage.unpriced_events > 0) {
          anyUnpriced = true;
        } else if (usage.cost_usd !== null) {
          costSamples.push(usage.cost_usd);
        }
        if (run.duration_ms !== null) {
          durationSamples.push(run.duration_ms);
        }
      }

      const tokensPerRun =
        tokenSamples.length > 0
          ? Math.round(tokenSamples.reduce((sum, v) => sum + v, 0) / tokenSamples.length)
          : null;
      const costPerRun =
        !anyUnpriced && costSamples.length > 0 && costSamples.length === tokenSamples.length
          ? roundUsd(costSamples.reduce((sum, v) => sum + v, 0) / costSamples.length)
          : null;
      const durationPerRun =
        durationSamples.length > 0
          ? Math.round(durationSamples.reduce((sum, v) => sum + v, 0) / durationSamples.length)
          : null;

      return {
        recipe_id: recipe.id,
        recipe_version: recipe.version,
        recipe_name: recipe.name,
        provider_account: recipe.provider_account,
        provider_accounts: accounts,
        sample_count: finishedRuns.length,
        status: tokensPerRun !== null ? "known" : "unknown",
        tokens_per_run: tokensPerRun,
        cost_usd_per_run: costPerRun,
        duration_ms_per_run: durationPerRun,
        estimated_tokens: tokensPerRun === null ? null : tokensPerRun * repeats,
        estimated_cost_usd: costPerRun === null ? null : roundUsd(costPerRun * repeats),
        estimated_duration_ms: durationPerRun === null ? null : durationPerRun * repeats,
        unavailable_reason: unavailableReason,
      };
    });

    const allKnown = setupEstimates.every((setup) => setup.status === "known");
    const allTokensKnown = setupEstimates.every((setup) => setup.estimated_tokens !== null);
    const allCostsKnown = setupEstimates.every((setup) => setup.estimated_cost_usd !== null);
    const totalTokens = allTokensKnown
      ? setupEstimates.reduce((sum, setup) => sum + (setup.estimated_tokens ?? 0), 0)
      : null;
    const totalCostUsd = allCostsKnown
      ? roundUsd(setupEstimates.reduce((sum, setup) => sum + (setup.estimated_cost_usd ?? 0), 0))
      : null;

    const base: Omit<ArenaEstimateResponse, "estimate_hash"> = {
      task_id: task.id,
      task_version: task.version,
      repeats,
      total_runs: recipes.length * repeats,
      status: allKnown ? "known" : "unknown",
      setups: setupEstimates,
      total_tokens: totalTokens,
      total_cost_usd: totalCostUsd,
    };

    return {
      ...base,
      estimate_hash: computeEstimateHash(base),
    };
  }

  async estimateMatch(
    request: ArenaEstimateRequest,
  ): Promise<ArenaOutcome<{ estimate: ArenaEstimateResponse }>> {
    const resolved = await this.resolveMatchInputs(request);
    if (!resolved.ok) return resolved;
    const estimate = this.buildEstimate(resolved.task, resolved.recipes, request.repeats);
    return { ok: true, estimate };
  }

  // --- matches -------------------------------------------------------------

  listMatches(): ArenaMatchSummaryDto[] {
    return this.store.listMatches();
  }

  overview(): ArenaMatchesResponse {
    if (this.quota === undefined) return { matches: this.listMatches() };
    return {
      matches: this.listMatches(),
      waiting: this.store.waiting().map(({ id, task_id, setups, repeats, created_at }) => ({
        id,
        task_id,
        setup_count: setups.length,
        repeats,
        created_at,
        reason: this.refusals.get(id) ?? null,
      })),
      leftover: this.quota.settings().leftover,
    };
  }

  getMatch(id: string): ArenaMatchDetailDto | undefined {
    const match = this.store.getMatch(id);
    if (match === undefined) return undefined;
    const runRows = this.store.listRunsForMatch(id);
    const usageBySession = queryRunsUsage(
      this.db,
      this.catalog,
      runRows.map((row) => row.session_id),
    );
    const runs = runRows.map((row) =>
      runRowToDto(row, usageBySession.get(row.session_id) ?? emptyRunUsage()),
    );
    return {
      ...summarizeMatch(match, runRows),
      runs,
    };
  }

  private matchInProgress(): boolean {
    return this.activeMatch !== undefined || this.store.getActiveMatch() !== undefined;
  }

  /** The match the owner confirmed, if it can still run as they saw it. */
  private async confirmed(
    request: ArenaCreateMatchRequest,
  ): Promise<ArenaOutcome<{ task: LoadedArenaTask; recipes: StoredRecipe[] }>> {
    if (this.runner === undefined) {
      return {
        ok: false,
        status: 503,
        error: "runner_unavailable",
        message: "No Arena runner is configured.",
      };
    }
    const resolved = await this.resolveMatchInputs(request);
    if (!resolved.ok) return resolved;
    const estimate = this.buildEstimate(resolved.task, resolved.recipes, request.repeats);
    if (estimate.estimate_hash !== request.estimate_hash) {
      return {
        ok: false,
        status: 409,
        error: "estimate_changed",
        message: "The estimate changed before the match started. Review and confirm again.",
        estimate,
      };
    }

    const unavailable = estimate.setups.find((setup) => setup.unavailable_reason !== null);
    if (unavailable !== undefined) {
      return {
        ok: false,
        status: 400,
        error: "recipe_unavailable",
        message: `Recipe "${unavailable.recipe_id}" cannot run here: ${unavailable.unavailable_reason}`,
      };
    }

    return resolved;
  }

  async createMatch(
    request: ArenaCreateMatchRequest,
    context: ArenaActorContext,
  ): Promise<ArenaOutcome<{ match: ArenaMatchDetailDto }>> {
    if (this.matchInProgress()) return MATCH_IN_PROGRESS;
    const resolved = await this.confirmed(request);
    if (!resolved.ok) return resolved;
    // Another request may have started a match while the task was read. Nothing below awaits.
    if (this.matchInProgress()) return MATCH_IN_PROGRESS;
    return this.startMatch(newMatchId(), resolved, request, context);
  }

  private startMatch(
    matchId: string,
    resolved: { task: LoadedArenaTask; recipes: StoredRecipe[] },
    request: Pick<ArenaCreateMatchRequest, "repeats" | "estimate_hash">,
    context: ArenaActorContext,
  ): ArenaOutcome<{ match: ArenaMatchDetailDto }> {
    const nowIso = new Date(this.now()).toISOString();
    const plannedRuns: PlannedRun[] = [];
    const usedSessionIds = new Set<string>();
    const nextSessionId = (): string => {
      for (;;) {
        const candidate = `holt-${randomBytes(4).toString("hex")}`;
        if (!usedSessionIds.has(candidate)) {
          usedSessionIds.add(candidate);
          return candidate;
        }
      }
    };

    // Interleave setups fairly across repeats rather than running all of A then all of B.
    let scheduleOrder = 0;
    for (let repeat = 1; repeat <= request.repeats; repeat += 1) {
      for (const recipe of resolved.recipes) {
        plannedRuns.push({
          id: `run-${randomBytes(8).toString("hex")}`,
          match_id: matchId,
          task_id: resolved.task.id,
          task_version: resolved.task.version,
          recipe_id: recipe.id,
          recipe_version: recipe.version,
          provider_account: recipe.provider_account,
          provider_accounts: recipeAccounts(recipe),
          repeat_number: repeat,
          schedule_order: scheduleOrder,
          session_id: nextSessionId(),
          recipe,
        });
        scheduleOrder += 1;
      }
    }

    const audited = this.audit({
      actor: context.actor,
      peer: context.peer,
      action: "arena.match_create",
      target: matchId,
      result: "ok",
      detail: {
        match_id: matchId,
        task_id: resolved.task.id,
        task_version: resolved.task.version,
        setup_count: resolved.recipes.length,
        repeats: request.repeats,
        run_count: plannedRuns.length,
      },
    });
    if (!audited.ok) return AUDIT_UNAVAILABLE;

    this.store.createMatch(
      {
        id: matchId,
        task_id: resolved.task.id,
        task_version: resolved.task.version,
        repeats: request.repeats,
        status: "running",
        estimate_hash: request.estimate_hash,
        created_at: nowIso,
        started_at: nowIso,
        ended_at: null,
      },
      plannedRuns,
    );

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const state: ActiveMatchState = {
      matchId,
      task: resolved.task,
      pending: [...plannedRuns],
      busyAccounts: new Set(),
      inFlight: new Map(),
      controller: new AbortController(),
      stopReason: null,
      retryTimer: undefined,
      settled,
      resolveSettled,
    };
    this.activeMatch = state;
    this.pump(state);

    const match = this.getMatch(matchId);
    if (match === undefined) {
      throw new Error(`Arena match ${matchId} disappeared after creation`);
    }
    return { ok: true, match };
  }

  // --- matches that wait for quota that is left over -------------------------

  /** Keeps a confirmed match, with the versions the owner saw, until quota is left over. */
  async waitForLeftover(
    request: ArenaCreateMatchRequest,
    context: ArenaActorContext,
  ): Promise<ArenaOutcome<object>> {
    const isOff = () => this.quota?.settings().leftover !== true;
    const off: ArenaErrorResult = {
      ok: false,
      status: 409,
      error: "leftover_off",
      message: "Using quota before it resets is off. Turn it on in Usage, under Limits.",
    };
    if (isOff()) return off;
    const resolved = await this.confirmed(request);
    if (!resolved.ok) return resolved;
    if (isOff()) return off;
    if (this.store.waiting().length >= ARENA_MAX_WAITING) {
      return {
        ok: false,
        status: 409,
        error: "waiting_full",
        message: `${ARENA_MAX_WAITING} matches are waiting already. Remove one first.`,
      };
    }
    const { task, recipes } = resolved;
    const id = newMatchId();
    const audited = this.audit({
      ...context,
      action: "arena.match_wait",
      target: id,
      result: "ok",
      detail: {
        task_id: task.id,
        task_version: task.version,
        setup_count: recipes.length,
        repeats: request.repeats,
      },
    });
    if (!audited.ok) return AUDIT_UNAVAILABLE;
    this.store.addWaiting({
      id,
      task_id: task.id,
      task_version: task.version,
      setups: recipes.map((recipe) => ({ recipe_id: recipe.id, recipe_version: recipe.version })),
      repeats: request.repeats,
      created_at: new Date(this.now()).toISOString(),
    });
    return { ok: true };
  }

  removeWaiting(id: string, context: ArenaActorContext): boolean {
    if (!this.store.removeWaiting(id)) return false;
    this.refusals.delete(id);
    this.audit({ ...context, action: "arena.match_unwait", target: id, result: "ok" });
    return true;
  }

  /** Starts the first waiting match that quota is left over for. */
  async startLeftover(): Promise<void> {
    const { quota } = this;
    if (quota?.settings().leftover !== true || this.runner === undefined || this.isLooking) return;
    this.isLooking = true;
    try {
      for (const { id, task_version, ...request } of this.store.waiting()) {
        const resolved = await this.resolveMatchInputs(request);
        // The owner may have started or removed one while the task was read. Nothing below awaits.
        if (this.closed || !this.db.open || this.matchInProgress()) return;
        if (!this.store.waiting().some((one) => one.id === id)) continue;
        const estimate = resolved.ok
          ? this.buildEstimate(resolved.task, resolved.recipes, request.repeats)
          : undefined;
        if (
          !resolved.ok ||
          estimate === undefined ||
          resolved.task.version !== task_version ||
          estimate.setups.some((setup) => setup.unavailable_reason !== null)
        ) {
          this.refusals.set(id, "changed");
          continue;
        }
        const refusal = quota.refuseMatch(id, this.needsOf(resolved, estimate));
        if (refusal === undefined) {
          this.refusals.delete(id);
          const { estimate_hash } = estimate;
          const context = { actor: "system", peer: "" };
          this.startMatch(id, resolved, { repeats: request.repeats, estimate_hash }, context);
          return;
        }
        this.refusals.set(id, refusal === "not_now" ? null : refusal);
      }
    } catch (error) {
      this.logger?.warn({ err: error }, "a waiting Arena match could not be looked at");
    } finally {
      this.isLooking = false;
    }
  }

  /**
   * What a match needs of each subscription, by the most that one earlier run of each setup was
   * measured to use. Undefined when an account is on none that Holt can read.
   */
  private needsOf(
    { task, recipes }: { task: LoadedArenaTask; recipes: StoredRecipe[] },
    { repeats, setups }: ArenaEstimateResponse,
  ): Map<LimitProvider, MatchNeed> | undefined {
    const needs = new Map<LimitProvider, MatchNeed>();
    const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
    for (const [index, recipe] of recipes.entries()) {
      const runs = this.store.listFinishedRunsForEstimate(
        task.id,
        task.version,
        recipe.id,
        recipe.version,
      );
      const durationMs = setups[index]?.estimated_duration_ms ?? null;
      for (const kind of new Set(recipeAccounts(recipe).map(limitProviderOf))) {
        if (kind === null) return undefined;
        const before = needs.get(kind) ?? {
          percent: { "5h": 0, "7d": 0 },
          durationMs: 0,
          since: this.store.lastRunStart(kind),
        };
        const percent = { ...before.percent };
        for (const window of LIMIT_WINDOWS) {
          const used = runs.flatMap((run) => run[`limit_${window}_delta`] ?? []);
          const most = used.length === 0 ? null : Math.max(LEAST_RUN_PERCENT, ...used) * repeats;
          percent[window] = sum(percent[window], most);
        }
        needs.set(kind, { ...before, percent, durationMs: sum(before.durationMs, durationMs) });
      }
    }
    return needs;
  }

  async cancelMatch(
    id: string,
    context: ArenaActorContext,
  ): Promise<ArenaOutcome<{ match: ArenaMatchDetailDto }>> {
    const existing = this.store.getMatch(id);
    if (existing === undefined) {
      return {
        ok: false,
        status: 404,
        error: "match_not_found",
        message: `Match "${id}" was not found.`,
      };
    }
    if (existing.status !== "running") {
      return {
        ok: false,
        status: 409,
        error: "match_not_running",
        message: `Match "${id}" is already ${existing.status}.`,
      };
    }

    const nowIso = new Date(this.now()).toISOString();
    const state = this.activeMatch?.matchId === id ? this.activeMatch : undefined;
    if (state !== undefined) {
      state.stopReason = "cancelled";
      state.pending.length = 0;
      if (state.retryTimer !== undefined) {
        clearTimeout(state.retryTimer);
        state.retryTimer = undefined;
      }
    }

    const counts = this.store.cancelMatch(id, nowIso);
    this.audit({
      actor: context.actor,
      peer: context.peer,
      action: "arena.match_cancel",
      target: id,
      result: "ok",
      detail: {
        match_id: id,
        cancelled_runs: counts.cancelledRuns,
        completed_runs: counts.completedRuns,
      },
    });

    if (state !== undefined) {
      state.controller.abort();
      await Promise.race([state.settled, sleep(CANCEL_SETTLE_TIMEOUT_MS)]);
    }

    const match = this.getMatch(id);
    if (match === undefined) {
      return {
        ok: false,
        status: 404,
        error: "match_not_found",
        message: `Match "${id}" was not found.`,
      };
    }
    return { ok: true, match };
  }

  // --- results -------------------------------------------------------------

  async results(
    filter: { taskId?: string; taskVersion?: string } = {},
  ): Promise<ArenaResultsResponse> {
    const taskTitles = new Map<string, string>();
    try {
      const tasks = await this.listTasks();
      for (const task of tasks) {
        taskTitles.set(task.id, task.title);
      }
    } catch {
      // Historical results stay readable even if a task folder has been edited or removed.
    }
    return queryArenaResults({
      db: this.db,
      catalog: this.catalog,
      recipes: this.recipes,
      taskTitles,
      ...(filter.taskId === undefined ? {} : { taskId: filter.taskId }),
      ...(filter.taskVersion === undefined ? {} : { taskVersion: filter.taskVersion }),
    });
  }

  // --- scheduler -----------------------------------------------------------

  private finishActiveMatch(state: ActiveMatchState): void {
    if (state.retryTimer !== undefined) {
      clearTimeout(state.retryTimer);
      state.retryTimer = undefined;
    }
    if (this.activeMatch === state) {
      this.activeMatch = undefined;
    }
    state.resolveSettled();
  }

  private pump(state: ActiveMatchState): void {
    if (state.retryTimer !== undefined) {
      clearTimeout(state.retryTimer);
      state.retryTimer = undefined;
    }

    if (state.stopReason !== null) {
      if (state.inFlight.size === 0) {
        this.finishActiveMatch(state);
      }
      return;
    }

    let waitingForCapacity = false;
    let index = 0;
    while (index < state.pending.length) {
      const candidate = state.pending[index]!;
      const accountBusy = candidate.provider_accounts.some((account) =>
        state.busyAccounts.has(account),
      );
      if (accountBusy) {
        index += 1;
        continue;
      }
      if (!this.hasCapacity()) {
        waitingForCapacity = true;
        break;
      }
      state.pending.splice(index, 1);
      for (const account of candidate.provider_accounts) {
        state.busyAccounts.add(account);
      }
      this.launchRun(state, candidate);
    }

    if (state.pending.length === 0 && state.inFlight.size === 0) {
      if (this.db.open) {
        this.store.completeMatch(state.matchId, new Date(this.now()).toISOString());
      }
      this.finishActiveMatch(state);
      return;
    }

    if (waitingForCapacity && state.pending.length > 0 && state.stopReason === null) {
      state.retryTimer = setTimeout(() => {
        state.retryTimer = undefined;
        this.pump(state);
      }, this.capacityPollMs);
      state.retryTimer.unref();
    }
  }

  private launchRun(state: ActiveMatchState, run: PlannedRun): void {
    const runner = this.runner!;
    const runStartMs = this.now();
    const runStartIso = new Date(runStartMs).toISOString();
    const beforeCapture = captureBeforeLimits(this.db, run.recipe, runStartMs);
    this.store.markRunRunning(run.id, runStartIso);

    const taskPromise = (async () => {
      try {
        // Lets the caller register this run first, so a runner that throws at once still ends it.
        await Promise.resolve();
        const result = await runner.run(
          {
            sessionId: run.session_id,
            task: state.task,
            recipe: run.recipe,
          },
          state.controller.signal,
        );
        if (this.collectUsage !== undefined) {
          await this.collectUsage(run.session_id, run.provider_account).catch(() => undefined);
        }
        const nowEndMs = Math.max(runStartMs, this.now());
        if (!this.db.open) return;

        if (state.stopReason !== null) {
          const stoppedAtIso = new Date(nowEndMs).toISOString();
          const limits = resolveRunLimits(
            this.db,
            beforeCapture,
            run.id,
            run.session_id,
            runStartMs,
            nowEndMs,
            false,
          );
          this.store.completeRun(run.id, {
            status: state.stopReason,
            failure: null,
            check_passed: null,
            check_exit_code: null,
            started_at: runStartIso,
            ended_at: stoppedAtIso,
            duration_ms: Math.max(0, nowEndMs - runStartMs),
            questions: 0,
            stops: 0,
            ...limits,
          });
          return;
        }

        const effectiveStartMs = parseTimestampMs(result.startedAt, runStartMs);
        const effectiveEndMs = Math.max(
          effectiveStartMs,
          parseTimestampMs(result.endedAt, nowEndMs),
        );
        const limitEndMs = Math.max(nowEndMs, effectiveEndMs);
        const finished = result.outcome === "finished" || result.outcome === "timed_out";
        const limits = resolveRunLimits(
          this.db,
          beforeCapture,
          run.id,
          run.session_id,
          Math.min(runStartMs, effectiveStartMs),
          limitEndMs,
          finished,
        );

        this.store.completeRun(run.id, {
          status: result.outcome,
          failure: result.outcome === "failed" ? sanitizeFailureCode(result.failure) : null,
          check_passed: result.check === null ? null : result.check.passed,
          check_exit_code: result.check === null ? null : result.check.exitCode,
          started_at: Number.isFinite(Date.parse(result.startedAt))
            ? result.startedAt
            : runStartIso,
          ended_at: Number.isFinite(Date.parse(result.endedAt))
            ? result.endedAt
            : new Date(nowEndMs).toISOString(),
          duration_ms: Math.max(0, Math.round(effectiveEndMs - effectiveStartMs)),
          questions: Math.max(0, Math.trunc(result.questions)),
          stops: Math.max(0, Math.trunc(result.stops)),
          ...limits,
        });
      } catch {
        const nowEndMs = Math.max(runStartMs, this.now());
        if (!this.db.open) return;
        const endedAtIso = new Date(nowEndMs).toISOString();
        const limits = resolveRunLimits(
          this.db,
          beforeCapture,
          run.id,
          run.session_id,
          runStartMs,
          nowEndMs,
          false,
        );
        const status = state.stopReason ?? "failed";
        this.store.completeRun(run.id, {
          status,
          failure: status === "failed" ? "runner_error" : null,
          check_passed: null,
          check_exit_code: null,
          started_at: runStartIso,
          ended_at: endedAtIso,
          duration_ms: Math.max(0, nowEndMs - runStartMs),
          questions: 0,
          stops: 0,
          ...limits,
        });
        if (status === "failed") {
          this.logger?.warn({ match_id: state.matchId, run_id: run.id }, "arena run failed");
        }
      } finally {
        state.inFlight.delete(run.id);
        for (const account of run.provider_accounts) {
          state.busyAccounts.delete(account);
        }
        this.pump(state);
      }
    })();

    state.inFlight.set(run.id, taskPromise);
  }
}
