/** How Arena's numbers, names and codes read on the page. A missing value is never shown as 0. */
import type {
  ArenaMatchSummaryDto,
  ArenaRecipeDto,
  ArenaRunDto,
  ArenaSetupKeyDto,
  ArenaTaskSummaryDto,
  ChatEffort,
  ChatProviderModelsDto,
} from "@holt/shared";
import { formatEffortLabel, formatModelLabel } from "../components/ModelPicker.js";

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export const formatRate = (rate: number): string => percent.format(rate);
export const formatPlan = (value: number): string => `${decimal.format(value)}%`;
export const formatCount = (value: number): string => decimal.format(value);
export const formatTokens = (value: number): string => compact.format(value);

export function formatDollars(cost: number): string {
  return `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "A", "A and B", "A, B and C". */
export function listOf(items: readonly string[]): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;
}

/** The middle value, or null of nothing. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** What the pages need to name tasks and setups. Null: could not be loaded. */
export interface Catalog {
  tasks: readonly ArenaTaskSummaryDto[] | null;
  recipes: readonly ArenaRecipeDto[] | null;
  /** The models Holt can chat with, for their display names. Empty when unknown. */
  providers: readonly ChatProviderModelsDto[];
}

export const taskTitle = (id: string, tasks: Catalog["tasks"]): string =>
  tasks?.find((task) => task.id === id)?.title ?? id;

export const setupKey = (setup: ArenaSetupKeyDto): string =>
  `${setup.recipe_id}@${setup.recipe_version}`;

/** A name for each setup, with its version or id only where two would read the same. */
export function setupNames(
  setups: readonly (ArenaSetupKeyDto & { recipe_name?: string })[],
  recipes: Catalog["recipes"],
): ReadonlyMap<string, string> {
  const unique = [...new Map(setups.map((setup) => [setupKey(setup), setup])).values()];
  const base = (setup: (typeof unique)[number]) =>
    setup.recipe_name ??
    recipes?.find((recipe) => recipe.id === setup.recipe_id)?.name ??
    setup.recipe_id;
  return new Map(
    unique.map((setup) => {
      const same = unique.filter((other) => base(other) === base(setup));
      const details = [
        ...(same.some((other) => other.recipe_id !== setup.recipe_id) ? [setup.recipe_id] : []),
        ...(same.some((other) => other.recipe_id === setup.recipe_id && other !== setup)
          ? [`version ${setup.recipe_version}`]
          : []),
      ];
      return [
        setupKey(setup),
        details.length === 0 ? base(setup) : `${base(setup)} (${details.join(", ")})`,
      ];
    }),
  );
}

/** "Opus 5.5, high effort": what a setup is called when the owner gives it no name. */
export function autoSetupName(model: string, effort: ChatEffort | null | undefined): string {
  return effort === null || effort === undefined
    ? model
    : `${model}, ${formatEffortLabel(effort).toLowerCase()} effort`;
}

const modelName = (recipe: ArenaRecipeDto, providers: Catalog["providers"]): string =>
  formatModelLabel(recipe.model, providers) ?? recipe.model;

const helpers = ({ helper_agents: { length } }: ArenaRecipeDto): string[] =>
  length > 0 ? [plural(length, "helper")] : [];

/** "Opus 5.5 · High effort · 1 helper" */
export function describeRecipe(recipe: ArenaRecipeDto, providers: Catalog["providers"]): string {
  const effort = formatEffortLabel(recipe.effort);
  return [
    modelName(recipe, providers),
    recipe.effort === null || recipe.effort === undefined ? effort : `${effort} effort`,
    ...helpers(recipe),
  ].join(" · ");
}

/**
 * What a result says under a setup's name, when that version of it is in the catalog. A name
 * Holt made from the model and effort already says both, so only the rest is left.
 */
export function setupModel(setup: ArenaSetupKeyDto, catalog: Catalog): string | undefined {
  const recipe = catalog.recipes?.find(
    (entry) => entry.id === setup.recipe_id && entry.version === setup.recipe_version,
  );
  if (recipe === undefined) return undefined;
  const auto = autoSetupName(modelName(recipe, catalog.providers), recipe.effort);
  if (recipe.name !== auto) return describeRecipe(recipe, catalog.providers);
  return helpers(recipe)[0];
}

const lookup = (table: Readonly<Record<string, string>>, code: string): string | undefined =>
  Object.hasOwn(table, code) ? table[code] : undefined;

const BLANK_REASONS: Readonly<Record<string, string>> = {
  unsupported_provider: "Holt has no plan readings for this tool",
  multiple_accounts: "it uses more than one account",
  missing_before_reading: "no reading before the run",
  stale_before_reading: "the reading before the run was too old",
  missing_after_reading: "no reading after the run",
  stale_after_reading: "the reading after the run was too old",
  window_reset: "the plan’s limit reset during the run",
  other_account_usage: "something else used the account during the run",
  run_not_finished: "the run did not finish",
};

/** Why a share of the plan is not known. */
export const blankReason = (code: string | null): string =>
  lookup(BLANK_REASONS, code ?? "") ?? "no reading";

const FAILURES: Readonly<Record<string, string>> = {
  login_unavailable: "Holt could not use this account’s sign-in. Sign in to the tool again.",
  login_too_close_to_expiry:
    "This account’s sign-in was about to expire. Sign in to the tool again.",
  sandbox_unavailable: "The isolated workspace could not be created on this machine.",
  task_permissions: "The task files on the server have unsafe permissions.",
  hidden_tests: "The hidden tests could not be copied in.",
  check_failed: "The hidden tests could not be run.",
  agent_failed: "The agent stopped with an error.",
  start_failed: "The agent could not be started.",
  unavailable: "This setup cannot run on this Holt.",
  cleanup_failed: "The run’s files could not be removed.",
  runner_error: "Holt hit an error while running it.",
};

export const failureText = (code: string | null): string =>
  lookup(FAILURES, code ?? "") ?? `The run failed${code === null ? "." : ` (${code}).`}`;

/** Why a setup cannot run here, without the server's own terms. */
export const unavailableText = (reason: string): string =>
  reason === "No Arena runner is configured."
    ? "Matches are not turned on in this Holt’s server yet."
    : reason;

export type Outcome = "passed" | "failed" | "error" | "active" | "stopped";

/** A run counts as passed only if it finished in time and its hidden tests passed. */
export function runOutcome(run: ArenaRunDto): { outcome: Outcome; label: string } {
  switch (run.status) {
    case "queued":
      return { outcome: "active", label: "Waiting" };
    case "running":
      return { outcome: "active", label: "Running" };
    case "finished":
      return run.check_passed === true
        ? { outcome: "passed", label: "Passed" }
        : { outcome: "failed", label: "Failed the tests" };
    case "timed_out":
      return { outcome: "failed", label: "Ran out of time" };
    case "failed":
      return { outcome: "error", label: "Did not run properly" };
    case "cancelled":
      return { outcome: "stopped", label: "Cancelled" };
    case "interrupted":
      return { outcome: "stopped", label: "Interrupted" };
  }
}

export function matchState(match: ArenaMatchSummaryDto): string {
  switch (match.status) {
    case "running":
      return `Running · ${match.completed_runs} of ${match.total_runs}`;
    case "completed":
      return "Finished";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Interrupted";
  }
}

/** One setup's part of a match. */
export interface Contender {
  key: string;
  setup: ArenaSetupKeyDto;
  account: string;
  runs: ArenaRunDto[];
  /** Runs that count: finished, out of time or failed. */
  counted: number;
  passed: number;
}

export function contendersOf(runs: readonly ArenaRunDto[]): Contender[] {
  const contenders = new Map<string, Contender>();
  for (const run of runs) {
    const key = setupKey(run);
    let contender = contenders.get(key);
    if (contender === undefined) {
      contender = {
        key,
        setup: { recipe_id: run.recipe_id, recipe_version: run.recipe_version },
        account: run.provider_accounts.join(", "),
        runs: [],
        counted: 0,
        passed: 0,
      };
      contenders.set(key, contender);
    }
    contender.runs.push(run);
    const { outcome } = runOutcome(run);
    if (outcome === "passed") contender.passed += 1;
    if (outcome !== "active" && outcome !== "stopped") contender.counted += 1;
  }
  return [...contenders.values()];
}
