/**
 * Arena match engine: task listing, recipe versioning, cost/time estimation with
 * confirmation hash, single-active-match fair account-aware scheduler, capacity
 * coordination, cancellation, and restart recovery.
 *
 * Only one match may run at a time.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  ARENA_ID_RE,
  ARENA_MAX_WAITING,
  ARENA_TASK_TIERS,
  LIMIT_WINDOWS,
  type ArenaBallotResponse,
  type ArenaCreateMatchRequest,
  type ArenaCreateTaskRequest,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
  type ArenaMatchDetailDto,
  type ArenaMatchSummaryDto,
  type ArenaMatchesResponse,
  type ArenaResultsResponse,
  type ArenaRunEvidenceDto,
  type ArenaRunPhase,
  type ArenaSetupEstimateDto,
  type ArenaTaskDetailResponse,
  type ArenaTaskSummaryDto,
  type ArenaVote,
  type ArenaVoteResponse,
  type ArenaWaitingMatchDto,
  type LimitProvider,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { MatchNeed, QuotaSaver } from "../limits/quota.js";
import type { PriceCatalog } from "../usage/prices.js";
import { errorEvidence, EvidenceStore, type NewEvidence } from "./evidence.js";
import { createCommitReader, OwnTasks, type ReadCommit } from "./own-tasks.js";
import { ArenaRecipeError, RecipeStore, type StoredRecipe } from "./recipes.js";
import { medianOf, queryArenaResults } from "./results.js";
import type { ArenaRunner, ArenaRunResult } from "./runner.js";
import {
  ArenaStore,
  groupBy,
  isMeasured,
  limitProviderOf,
  openPairs,
  queryRunsUsage,
  recipeAccounts,
  runRowToDto,
  summarizeMatch,
  type ArenaRunRow,
  type BallotRow,
  type EndedRun,
  type LimitKindOf,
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
/** A waiting match whose estimate grew by more than this is no longer the one the owner confirmed. */
const MAX_WAITING_GROWTH = 1.25;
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
  /** The subscription an account spends from, by the owner's provider settings. */
  kindOf?: LimitKindOf;
  /** The folder of a project, for a task made from it. */
  projectDir?: (projectId: string) => string | undefined;
  readCommit?: ReadCommit;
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

const refuse = (
  status: ArenaErrorResult["status"],
  error: string,
  message: string,
): ArenaErrorResult => ({ ok: false, status, error, message });

const MATCH_IN_PROGRESS = refuse(
  409,
  "match_in_progress",
  "Another Arena match is already running.",
);
const AUDIT_UNAVAILABLE = refuse(503, "audit_unavailable", "Unable to record audit entry.");
const matchNotFound = (id: string) =>
  refuse(404, "match_not_found", `Match "${id}" was not found.`);
const taskNotFound = (id: string) => refuse(404, "task_not_found", `Task "${id}" was not found.`);

const newMatchId = (): string => `match-${randomBytes(8).toString("hex")}`;

interface PlannedRun extends NewArenaRun {
  recipe: StoredRecipe;
}

interface ActiveMatchState {
  matchId: string;
  task: LoadedArenaTask;
  pending: PlannedRun[];
  busyAccounts: Set<string>;
  /** What each run that holds a slot is doing. */
  inFlight: Map<string, ArenaRunPhase>;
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

function taskSummaryOf(
  { id, version, manifest }: LoadedArenaTask,
  source: ArenaTaskSummaryDto["source"],
): ArenaTaskSummaryDto {
  return {
    id,
    title: manifest.title,
    summary: manifest.summary,
    tier: manifest.tier,
    kind: manifest.kind,
    source,
    has_check: manifest.check_command !== undefined,
    cases: manifest.cases ?? null,
    time_limit_seconds: manifest.time_limit_seconds,
    version,
  };
}

/**
 * What the owner confirms: the versions, the runs and their cost. Whether a tool is ready this
 * minute is no part of it.
 */
function computeEstimateHash(estimate: Omit<ArenaEstimateResponse, "estimate_hash">): string {
  const setups = estimate.setups.map((setup) => ({ ...setup, unavailable_reason: null }));
  return createHash("sha256")
    .update("holt-arena-estimate-v2\0")
    .update(JSON.stringify({ ...estimate, setups }), "utf8")
    .digest("hex");
}

function parseTimestampMs(value: string, fallback: number): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Null when one of them is unknown. */
function sumKnown(values: readonly (number | null)[]): number | null {
  return values.reduce<number | null>(
    (sum, value) => (sum === null || value === null ? null : sum + value),
    0,
  );
}

const hasGrown = (now: number | null, confirmed: number | null): boolean =>
  now !== null && confirmed !== null && now > confirmed * MAX_WAITING_GROWTH;

export class ArenaService {
  readonly recipes: RecipeStore;
  readonly store: ArenaStore;
  private readonly evidenceFiles: EvidenceStore;
  private readonly ownTasks: OwnTasks;
  private readonly recipeNames = new Map<string, string>();
  private readonly kindOf: LimitKindOf;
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

  constructor(private readonly options: ArenaServiceOptions) {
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
    this.evidenceFiles = new EvidenceStore(options.dataDir);
    this.ownTasks = new OwnTasks(join(options.dataDir, "arena", "tasks"), this.logger);
    this.kindOf = (account) => options.kindOf?.(account) ?? limitProviderOf(account);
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
    if (this.db.open) {
      this.store.interruptInProgress(new Date(this.now()).toISOString());
    }
    await this.stop(state, "interrupted");
  }

  /** Ends what runs and what waits for a slot, and waits a moment for it to unwind. */
  private async stop(
    state: ActiveMatchState,
    reason: NonNullable<ActiveMatchState["stopReason"]>,
  ): Promise<void> {
    state.stopReason = reason;
    state.pending.length = 0;
    state.controller.abort();
    // With no run in flight nothing else would end the match.
    this.pump(state);
    await Promise.race([state.settled, sleep(CANCEL_SETTLE_TIMEOUT_MS)]);
  }

  // --- tasks ---------------------------------------------------------------

  /** Smallest first, starters and the owner's own together. */
  async listTasks(): Promise<ArenaTaskSummaryDto[]> {
    const starters = existsSync(this.tasksDir) ? await loadArenaTasks(this.tasksDir) : [];
    return [
      ...starters.map((task) => taskSummaryOf(task, "starter")),
      ...(await this.ownTasks.list()).map((task) => taskSummaryOf(task, "own")),
    ].sort(
      (a, b) =>
        ARENA_TASK_TIERS.indexOf(a.tier) - ARENA_TASK_TIERS.indexOf(b.tier) ||
        a.title.localeCompare(b.title),
    );
  }

  private async loadStarter(taskId: string): Promise<LoadedArenaTask | undefined> {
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

  private async loadTaskById(taskId: string): Promise<LoadedArenaTask | undefined> {
    if (!ARENA_ID_RE.test(taskId)) return undefined;
    return (await this.loadStarter(taskId)) ?? this.ownTasks.get(taskId);
  }

  async getTask(id: string): Promise<ArenaTaskDetailResponse | undefined> {
    const task = await this.loadTaskById(id);
    if (task === undefined) return undefined;
    const { source } = task.manifest;
    return {
      task: taskSummaryOf(task, this.ownTasks.has(task.id) ? "own" : "starter"),
      instructions: task.instructions,
      files: [...task.startingPointFiles],
      ...(source === undefined ? {} : { skipped: source.skipped }),
    };
  }

  async createTask(
    request: ArenaCreateTaskRequest,
    context: ArenaActorContext,
  ): Promise<ArenaOutcome<{ detail: ArenaTaskDetailResponse }>> {
    const dir = this.options.projectDir?.(request.project_id);
    if (dir === undefined) {
      return refuse(404, "project_not_found", "This project was not found.");
    }
    let task: LoadedArenaTask;
    try {
      const read = this.options.readCommit ?? createCommitReader();
      task = await this.ownTasks.create(request, await read(dir, request.start_at));
    } catch (error) {
      if (error instanceof ArenaTaskError) {
        return refuse(400, "invalid_task", error.message);
      }
      this.logger?.warn({ err: error }, "an Arena task could not be made from a project");
      return refuse(503, "project_unreadable", "Holt could not copy this project's files.");
    }
    const audited = this.audit({
      ...context,
      action: "arena.task_create",
      target: task.id,
      result: "ok",
      detail: {
        task_version: task.version,
        project_id: request.project_id,
        file_count: task.startingPointFiles.length,
        has_check: request.check_command !== null,
      },
    });
    if (!audited.ok) {
      await this.ownTasks.remove(task.id);
      return AUDIT_UNAVAILABLE;
    }
    return { ok: true, detail: (await this.getTask(task.id))! };
  }

  /** The results of a deleted task stay readable. */
  async deleteTask(id: string, context: ArenaActorContext): Promise<ArenaOutcome<object>> {
    const task = await this.loadTaskById(id);
    if (task === undefined) return taskNotFound(id);
    if (!this.ownTasks.has(task.id)) {
      return refuse(409, "starter_task", "Only your own tasks can be deleted.");
    }
    if (this.activeMatch?.task.id === id) {
      return refuse(
        409,
        "task_in_use",
        "A running match uses this task. Wait for it or cancel it.",
      );
    }
    const audited = this.audit({
      ...context,
      action: "arena.task_delete",
      target: id,
      result: "ok",
    });
    if (!audited.ok) return AUDIT_UNAVAILABLE;
    await this.ownTasks.remove(id);
    return { ok: true };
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
    if (task === undefined) return taskNotFound(request.task_id);

    const recipes: StoredRecipe[] = [];
    const seen = new Set<string>();
    for (const ref of request.setups) {
      let stored: StoredRecipe | undefined;
      try {
        stored = this.recipes.get(ref.recipe_id, ref.recipe_version);
      } catch (error) {
        if (error instanceof ArenaRecipeError) {
          return refuse(400, "invalid_recipe", error.message);
        }
        throw error;
      }
      if (stored === undefined) {
        const version = ref.recipe_version === undefined ? "" : ` v${ref.recipe_version}`;
        return refuse(
          404,
          "recipe_not_found",
          `Recipe "${ref.recipe_id}"${version} was not found.`,
        );
      }
      const key = `${stored.id}\0${stored.version}`;
      if (seen.has(key)) {
        return refuse(
          400,
          "duplicate_setup",
          `Recipe "${stored.id}" v${stored.version} is listed more than once.`,
        );
      }
      seen.add(key);
      recipes.push(stored);
    }

    return { ok: true, task, recipes };
  }

  /** The earlier runs of a setup on this very task that say what one more will use. */
  private measuredRuns(task: LoadedArenaTask, recipe: StoredRecipe): ArenaRunRow[] {
    return this.store
      .listRuns({
        task_id: task.id,
        task_version: task.version,
        recipe_id: recipe.id,
        recipe_version: recipe.version,
      })
      .filter(isMeasured);
  }

  private buildEstimate(
    task: LoadedArenaTask,
    recipes: readonly StoredRecipe[],
    repeats: number,
  ): ArenaEstimateResponse {
    const setups = recipes.map((recipe): ArenaSetupEstimateDto => {
      const runs = this.measuredRuns(task, recipe);
      const usages = [
        ...queryRunsUsage(
          this.db,
          this.catalog,
          runs.map((run) => run.session_id),
        ).values(),
      ];
      const costs = usages.map((usage) => usage.cost_usd);
      const tokens = medianOf(usages.map((usage) => usage.total_tokens));
      const cost = medianOf(costs);
      const duration = medianOf(runs.map((run) => run.duration_ms));
      const tokensPerRun = tokens === null ? null : Math.round(tokens);
      const durationPerRun = duration === null ? null : Math.round(duration);
      return {
        recipe_id: recipe.id,
        recipe_version: recipe.version,
        recipe_name: recipe.name,
        provider_account: recipe.provider_account,
        provider_accounts: recipeAccounts(recipe),
        sample_count: runs.length,
        cost_sample_count: costs.filter((known) => known !== null).length,
        status: tokensPerRun === null ? "unknown" : "known",
        tokens_per_run: tokensPerRun,
        cost_usd_per_run: cost === null ? null : roundUsd(cost),
        duration_ms_per_run: durationPerRun,
        estimated_tokens: tokensPerRun === null ? null : tokensPerRun * repeats,
        estimated_cost_usd: cost === null ? null : roundUsd(cost * repeats),
        estimated_duration_ms: durationPerRun === null ? null : durationPerRun * repeats,
        unavailable_reason:
          this.runner === undefined
            ? "No Arena runner is configured."
            : this.runner.unavailable(recipe),
      };
    });
    const totalCost = sumKnown(setups.map((setup) => setup.estimated_cost_usd));
    const base: Omit<ArenaEstimateResponse, "estimate_hash"> = {
      task_id: task.id,
      task_version: task.version,
      repeats,
      total_runs: recipes.length * repeats,
      status: setups.every((setup) => setup.status === "known") ? "known" : "unknown",
      setups,
      total_tokens: sumKnown(setups.map((setup) => setup.estimated_tokens)),
      total_cost_usd: totalCost === null ? null : roundUsd(totalCost),
    };
    return { ...base, estimate_hash: computeEstimateHash(base) };
  }

  /** What the match will use, and which of its tools cannot start right now. */
  async estimateMatch(
    request: ArenaEstimateRequest,
  ): Promise<ArenaOutcome<{ estimate: ArenaEstimateResponse }>> {
    const resolved = await this.resolveMatchInputs(request);
    if (!resolved.ok) return resolved;
    const { task, recipes } = resolved;
    const estimate = this.buildEstimate(task, recipes, request.repeats);
    // One question for each tool: they share its sandbox and its login.
    const asked = new Map<string, Promise<string | null>>();
    for (const [index, recipe] of recipes.entries()) {
      if (estimate.setups[index]!.unavailable_reason === null && !asked.has(recipe.tool)) {
        asked.set(recipe.tool, this.askReady(recipe, task));
      }
    }
    for (const [index, recipe] of recipes.entries()) {
      const setup = estimate.setups[index]!;
      setup.unavailable_reason ??= (await asked.get(recipe.tool)) ?? null;
    }
    return { ok: true, estimate };
  }

  private async askReady(recipe: StoredRecipe, task: LoadedArenaTask): Promise<string | null> {
    try {
      return await this.runner!.notReady(recipe, task.manifest.time_limit_seconds);
    } catch (error) {
      this.logger?.warn({ err: error }, "an Arena tool could not be checked");
      return "Holt could not check whether this tool is ready.";
    }
  }

  // --- matches -------------------------------------------------------------

  private recipeName(id: string, version: number): string {
    const key = `${id}\0${version}`;
    let name = this.recipeNames.get(key);
    if (name !== undefined) return name;
    try {
      name = this.recipes.get(id, version)?.name;
    } catch (error) {
      if (!(error instanceof ArenaRecipeError)) throw error;
    }
    if (name === undefined) return id;
    this.recipeNames.set(key, name);
    return name;
  }

  listMatches(): ArenaMatchSummaryDto[] {
    const runs = groupBy(this.store.listRuns(), (run) => run.match_id);
    const ballots = groupBy(this.store.ballots(), (ballot) => ballot.match_id);
    return this.store
      .listMatches()
      .map((match) =>
        summarizeMatch(
          match,
          runs.get(match.id) ?? [],
          ballots.get(match.id) ?? [],
          this.recipeName.bind(this),
        ),
      );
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
    this.store.measureLimits(this.kindOf, this.now());
    const rows = this.store.listRuns({ match_id: id });
    const usage = queryRunsUsage(
      this.db,
      this.catalog,
      rows.map((row) => row.session_id),
    );
    const phases = this.activeMatch?.inFlight;
    return {
      ...summarizeMatch(match, rows, this.store.ballots(id), this.recipeName.bind(this)),
      runs: rows.map((row) =>
        runRowToDto(
          row,
          usage.get(row.session_id)!,
          row.status === "running" ? phases?.get(row.id) : null,
        ),
      ),
    };
  }

  private matchInProgress(): boolean {
    return this.activeMatch !== undefined || this.store.getActiveMatch() !== undefined;
  }

  /** The match the owner confirmed, if it can still run as they saw it. */
  private async confirmed(request: ArenaCreateMatchRequest): Promise<
    ArenaOutcome<{
      task: LoadedArenaTask;
      recipes: StoredRecipe[];
      estimate: ArenaEstimateResponse;
    }>
  > {
    if (this.runner === undefined) {
      return refuse(503, "runner_unavailable", "No Arena runner is configured.");
    }
    const resolved = await this.resolveMatchInputs(request);
    if (!resolved.ok) return resolved;
    const estimate = this.buildEstimate(resolved.task, resolved.recipes, request.repeats);
    if (estimate.estimate_hash !== request.estimate_hash) {
      const fresh = await this.estimateMatch(request);
      if (!fresh.ok) return fresh;
      return {
        ...refuse(
          409,
          "estimate_changed",
          "The estimate changed before the match started. Review and confirm again.",
        ),
        estimate: fresh.estimate,
      };
    }

    const unavailable = estimate.setups.find((setup) => setup.unavailable_reason !== null);
    if (unavailable !== undefined) {
      return refuse(
        400,
        "recipe_unavailable",
        `Recipe "${unavailable.recipe_id}" cannot run here: ${unavailable.unavailable_reason}`,
      );
    }

    return { ...resolved, estimate };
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
    const off = refuse(
      409,
      "leftover_off",
      "Using quota before it resets is off. Turn it on in Usage, under Limits.",
    );
    if (isOff()) return off;
    const resolved = await this.confirmed(request);
    if (!resolved.ok) return resolved;
    if (isOff()) return off;
    if (this.store.waiting().length >= ARENA_MAX_WAITING) {
      return refuse(
        409,
        "waiting_full",
        `${ARENA_MAX_WAITING} matches are waiting already. Remove one first.`,
      );
    }
    const { task, recipes, estimate } = resolved;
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
      total_tokens: estimate.total_tokens,
      total_cost_usd: estimate.total_cost_usd,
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
      for (const waiting of this.store.waiting()) {
        const { id, ...request } = waiting;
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
          resolved.task.version !== waiting.task_version ||
          hasGrown(estimate.total_tokens, waiting.total_tokens) ||
          hasGrown(estimate.total_cost_usd, waiting.total_cost_usd) ||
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
    this.store.measureLimits(this.kindOf, this.now());
    const needs = new Map<LimitProvider, MatchNeed>();
    for (const [index, recipe] of recipes.entries()) {
      const runs = this.measuredRuns(task, recipe);
      const durationMs = setups[index]?.estimated_duration_ms ?? null;
      for (const kind of new Set(recipeAccounts(recipe).map(this.kindOf))) {
        if (kind === undefined) return undefined;
        const before = needs.get(kind) ?? {
          percent: { "5h": 0, "7d": 0 },
          durationMs: 0,
          since: this.store.lastRunStart(kind, this.kindOf),
        };
        const percent = { ...before.percent };
        for (const window of LIMIT_WINDOWS) {
          const used = runs.flatMap((run) => run[`limit_${window}_delta`] ?? []);
          const most = used.length === 0 ? null : Math.max(LEAST_RUN_PERCENT, ...used) * repeats;
          percent[window] = sumKnown([percent[window], most]);
        }
        needs.set(kind, {
          ...before,
          percent,
          durationMs: sumKnown([before.durationMs, durationMs]),
        });
      }
    }
    return needs;
  }

  async cancelMatch(
    id: string,
    context: ArenaActorContext,
  ): Promise<ArenaOutcome<{ match: ArenaMatchDetailDto }>> {
    const existing = this.store.getMatch(id);
    if (existing === undefined) return matchNotFound(id);
    if (existing.status !== "running") {
      return refuse(409, "match_not_running", `Match "${id}" is already ${existing.status}.`);
    }

    const nowIso = new Date(this.now()).toISOString();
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

    if (this.activeMatch?.matchId === id) await this.stop(this.activeMatch, "cancelled");
    return { ok: true, match: this.getMatch(id)! };
  }

  /** Forgets an ended match: its runs, what they left and the votes. Usage records stay. */
  deleteMatch(id: string, context: ArenaActorContext): ArenaOutcome<object> {
    const match = this.store.getMatch(id);
    if (match === undefined) return matchNotFound(id);
    // A cancelled match may still have a run that is ending.
    if (match.status === "running" || this.activeMatch?.matchId === id) {
      return refuse(409, "match_running", "This match still runs. Cancel it or wait for its end.");
    }
    const runs = this.store.listRuns({ match_id: id });
    const audited = this.audit({
      ...context,
      action: "arena.match_delete",
      target: id,
      result: "ok",
      detail: { run_count: runs.length },
    });
    if (!audited.ok) return AUDIT_UNAVAILABLE;
    for (const run of runs) this.evidenceFiles.remove(run.id);
    this.store.deleteMatch(id);
    return { ok: true };
  }

  // --- what a run left, and blind votes ---------------------------------------

  /** Undefined when there is no such run, or it left nothing. */
  evidence(runId: string): ArenaRunEvidenceDto | undefined {
    return ARENA_ID_RE.test(runId) ? this.evidenceFiles.read(runId) : undefined;
  }

  /** Two results to choose between, without a word on who made them; undefined for no match. */
  ballot(matchId: string): ArenaBallotResponse | undefined {
    if (this.store.getMatch(matchId) === undefined) return undefined;
    for (;;) {
      const ballots = this.store.ballots(matchId);
      const open = openPairs(this.store.listRuns({ match_id: matchId }), ballots);
      if (open.length === 0) return { ballot: null, remaining: 0 };
      // One that was shown already comes back as it was, so a reload gives nothing away.
      const shown = ballots.find(
        ({ vote, left_run_id, right_run_id }) =>
          vote === null &&
          open.some((pair) => pair.every(({ id }) => id === left_run_id || id === right_run_id)),
      );
      const { id, ...sides } = shown ?? this.newBallot(matchId, open[randomInt(open.length)]!);
      const left = this.evidenceFiles.read(sides.left_run_id);
      const right = this.evidenceFiles.read(sides.right_run_id);
      if (left !== undefined && right !== undefined) {
        const side = ({ diff, diff_cut, answer }: ArenaRunEvidenceDto) => ({
          diff,
          diff_cut,
          answer,
        });
        return {
          ballot: { id, left: side(left), right: side(right) },
          remaining: open.length,
        };
      }
      if (left === undefined) this.store.forgetEvidence(sides.left_run_id);
      if (right === undefined) this.store.forgetEvidence(sides.right_run_id);
    }
  }

  private newBallot(matchId: string, pair: [ArenaRunRow, ArenaRunRow]): Omit<BallotRow, "vote"> {
    const [left, right] = randomInt(2) === 0 ? pair : [pair[1], pair[0]];
    const ballot = {
      id: `ballot-${randomBytes(8).toString("hex")}`,
      match_id: matchId,
      left_run_id: left.id,
      right_run_id: right.id,
    };
    this.store.addBallot(ballot, new Date(this.now()).toISOString());
    return ballot;
  }

  vote(
    ballotId: string,
    vote: ArenaVote,
    context: ArenaActorContext,
  ): ArenaOutcome<{ result: ArenaVoteResponse }> {
    const ballot = this.store.getBallot(ballotId);
    if (ballot === undefined) return refuse(404, "ballot_not_found", "This pair was not found.");
    if (ballot.vote !== null) {
      return refuse(409, "already_voted", "You voted on this pair already.");
    }
    const { match_id, left_run_id, right_run_id } = ballot;
    const audited = this.audit({
      ...context,
      action: "arena.vote",
      target: ballotId,
      result: "ok",
      detail: { match_id },
    });
    if (!audited.ok) return AUDIT_UNAVAILABLE;
    this.store.castVote(ballotId, vote, new Date(this.now()).toISOString());
    const { length: remaining } = openPairs(
      this.store.listRuns({ match_id }),
      this.store.ballots(match_id),
    );
    return { ok: true, result: { vote, left_run_id, right_run_id, remaining } };
  }

  // --- results -------------------------------------------------------------

  async results(
    filter: { taskId?: string; taskVersion?: string } = {},
  ): Promise<ArenaResultsResponse> {
    let tasks: ArenaTaskSummaryDto[] = [];
    try {
      tasks = await this.listTasks();
    } catch {
      // Historical results stay readable even if a task folder has been edited or removed.
    }
    this.store.measureLimits(this.kindOf, this.now());
    return queryArenaResults({
      db: this.db,
      catalog: this.catalog,
      tasks,
      nameOf: this.recipeName.bind(this),
      ...filter,
    });
  }

  // --- scheduler -----------------------------------------------------------

  private finishActiveMatch(state: ActiveMatchState): void {
    if (this.activeMatch === state) this.activeMatch = undefined;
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
      void this.executeRun(state, candidate);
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

  /** One run, from its login check to its row. */
  private async executeRun(state: ActiveMatchState, run: PlannedRun): Promise<void> {
    const startedMs = this.now();
    const ended = (status: EndedRun["status"], failure: string | null = null): EndedRun => {
      const endedMs = Math.max(startedMs, this.now());
      return {
        status,
        failure,
        check_passed: null,
        check_exit_code: null,
        cases_passed: null,
        cases_total: null,
        files_changed: null,
        lines_added: null,
        lines_removed: null,
        has_evidence: false,
        started_at: new Date(startedMs).toISOString(),
        ended_at: new Date(endedMs).toISOString(),
        duration_ms: endedMs - startedMs,
        questions: 0,
        refusals: 0,
        stops: 0,
      };
    };
    this.store.markRunRunning(run.id, new Date(startedMs).toISOString());
    state.inFlight.set(run.id, "signing_in");
    try {
      // Lets `pump` finish its round first, so that a runner that throws at once does not re-enter it.
      await null;
      const { recipe, session_id: sessionId } = run;
      const { task } = state;
      const notReady = await this.runner!.notReady(recipe, task.manifest.time_limit_seconds);
      let result: ArenaRunResult | undefined;
      if (notReady === null && state.stopReason === null) {
        const onPhase = (phase: ArenaRunPhase) => {
          if (state.inFlight.has(run.id)) state.inFlight.set(run.id, phase);
        };
        result = await this.runner!.run(
          { sessionId, task, recipe, onPhase },
          state.controller.signal,
        );
        await this.collectUsage?.(sessionId, run.provider_account).catch(() => undefined);
      }
      if (!this.db.open) return;
      if (state.stopReason !== null) {
        this.store.completeRun(run.id, ended(state.stopReason));
      } else if (result !== undefined) {
        this.store.completeRun(run.id, {
          ...ended(result.outcome),
          ...this.outcomeOf(task, result, startedMs),
          has_evidence: result.evidence !== null && this.saveEvidence(run.id, result.evidence),
        });
      } else if (notReady !== null) {
        // The rest of this setup would be told the same.
        const isSame = (other: PlannedRun) =>
          other.recipe_id === recipe.id && other.recipe_version === recipe.version;
        const others = state.pending.filter(isSame);
        state.pending = state.pending.filter((other) => !isSame(other));
        const failed = ended("failed", "not_ready");
        for (const { id } of [run, ...others]) {
          this.store.completeRun(id, {
            ...failed,
            ...(id === run.id ? {} : { started_at: null, duration_ms: null }),
            has_evidence: this.saveEvidence(id, errorEvidence(notReady)),
          });
        }
      }
    } catch (error) {
      if (!this.db.open) return;
      const { matchId: match_id, stopReason } = state;
      this.logger?.warn({ err: error, match_id, run_id: run.id }, "arena run failed");
      this.store.completeRun(
        run.id,
        stopReason === null ? ended("failed", "runner_error") : ended(stopReason),
      );
    } finally {
      state.inFlight.delete(run.id);
      for (const account of run.provider_accounts) state.busyAccounts.delete(account);
      this.pump(state);
    }
  }

  private outcomeOf(
    { manifest }: LoadedArenaTask,
    { check, changes, evidence, ...result }: ArenaRunResult,
    launchedMs: number,
  ): Partial<EndedRun> {
    const startedMs = parseTimestampMs(result.startedAt, launchedMs);
    const endedMs = Math.max(startedMs, parseTimestampMs(result.endedAt, this.now()));
    const total = manifest.cases;
    const cases = evidence?.cases;
    // No case at all with a check that passed means its report was not understood.
    const isCounted =
      total !== undefined &&
      check !== null &&
      cases !== undefined &&
      (cases.length > 0 || !check.passed);
    const passed = isCounted ? cases.filter((one) => one.passed).length : null;
    const count = (value: number | undefined) =>
      value === undefined ? null : Math.max(0, Math.trunc(value));
    return {
      failure: result.outcome === "failed" ? sanitizeFailureCode(result.failure) : null,
      // Code that ends the test program early must not pass by the tests that never ran.
      check_passed: check && check.passed && (passed === null || passed >= total!),
      check_exit_code: check?.exitCode ?? null,
      cases_passed: passed,
      cases_total: passed === null ? null : total!,
      files_changed: count(changes?.files),
      lines_added: count(changes?.added),
      lines_removed: count(changes?.removed),
      started_at: new Date(startedMs).toISOString(),
      ended_at: new Date(endedMs).toISOString(),
      duration_ms: endedMs - startedMs,
      questions: count(result.questions)!,
      refusals: count(result.refusals)!,
      stops: count(result.stops)!,
    };
  }

  /** Whether it was kept. A run counts all the same without it. */
  private saveEvidence(runId: string, evidence: NewEvidence): boolean {
    try {
      this.evidenceFiles.save(runId, evidence);
      return true;
    } catch (error) {
      this.logger?.warn({ err: error, run_id: runId }, "what a run left could not be kept");
      return false;
    }
  }
}
