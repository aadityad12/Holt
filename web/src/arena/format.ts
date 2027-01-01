/** How Arena's numbers, names and codes read on the page. A missing value is never shown as 0. */
import {
  arenaRunVerdict,
  type ArenaRecipeDto,
  type ArenaRunDto,
  type ArenaSetupKeyDto,
  type ArenaSetupRef,
  type ArenaTaskKind,
  type ArenaTaskSummaryDto,
  type ArenaTaskTier,
  type ChatEffort,
  type ChatModelChoice,
  type ChatProviderModelsDto,
} from "@holt/shared";
import { formatEffortLabel, formatModelLabel } from "../components/ModelPicker.js";

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export const formatRate = (rate: number): string => percent.format(rate);
export const formatPlan = (value: number): string => `${decimal.format(value)}%`;
export const formatCount = (value: number): string => value.toLocaleString("en-US");
export const formatTokens = (value: number): string => compact.format(value);

export function formatDollars(cost: number): string {
  return `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const hours = `${Math.floor(minutes / 60)} h`;
    return minutes % 60 === 0 ? hours : `${hours} ${minutes % 60} min`;
  }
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

/** The middle of the known values, or null when none is known. */
export function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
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

export const TIERS: Readonly<Record<ArenaTaskTier, string>> = {
  S: "Small",
  M: "Medium",
  L: "Large",
};

export const KINDS: Readonly<Record<ArenaTaskKind, string>> = {
  "bulk-implementation": "Build something",
  debugging: "Find and fix a bug",
  refactor: "Rework code",
  "test-writing": "Write tests",
  "code-review": "Review code",
};

/** The owner's own tasks first, then the small ones. */
export const inOrder = (tasks: readonly ArenaTaskSummaryDto[]): ArenaTaskSummaryDto[] => {
  const place = ({ source, tier }: ArenaTaskSummaryDto) =>
    Object.keys(TIERS).indexOf(tier) + (source === "own" ? 0 : 3);
  return [...tasks].sort((a, b) => place(a) - place(b));
};

export const DELETED_TASK = "Deleted task";

export const taskTitle = (id: string, tasks: Catalog["tasks"]): string =>
  tasks === null ? "Task" : (tasks.find((task) => task.id === id)?.title ?? DELETED_TASK);

export const setupKey = (setup: ArenaSetupKeyDto): string =>
  `${setup.recipe_id}@${setup.recipe_version}`;

/** "opus-high@2" or "opus-high", as a link names a setup. */
export function parseSetup(text: string): ArenaSetupRef | undefined {
  const [, recipe_id = "", version] =
    /^([a-z0-9][a-z0-9_-]{0,63})(?:@([1-9]\d{0,5}))?$/.exec(text) ?? [];
  if (recipe_id === "") return undefined;
  return version === undefined ? { recipe_id } : { recipe_id, recipe_version: Number(version) };
}

/** A name for each setup, with its version or id only where two would read the same. */
export function setupNames(
  setups: readonly (ArenaSetupKeyDto & { recipe_name?: string })[],
  recipes: Catalog["recipes"],
): ReadonlyMap<string, string> {
  const unique = [...new Map(setups.map((setup) => [setupKey(setup), setup])).values()];
  // Another version of the setup may have had another name.
  const base = (setup: (typeof unique)[number]) =>
    setup.recipe_name ??
    recipes?.find(({ id, version }) => id === setup.recipe_id && version === setup.recipe_version)
      ?.name ??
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

/** A model as people call it, or its id where Holt has no name for it. */
export const modelLabel = (model: string, providers: Catalog["providers"]): string =>
  formatModelLabel(model, providers) ?? model;

/** "High effort", or "Default effort" where none was chosen. */
export const effortWords = (effort: ChatEffort | null | undefined): string =>
  `${formatEffortLabel(effort).replace(/ effort$/, "")} effort`;

/** "Opus 5.5, high effort": what a setup is called when the owner gives it no name. */
export const autoSetupName = (model: string, effort: ChatEffort | null | undefined): string =>
  `${model}, ${effortWords(effort).toLowerCase()}`;

/** The folder names of a setup's skills. */
export const skillNames = ({
  skill_files: files,
}: Pick<ArenaRecipeDto, "skill_files">): string[] => [
  ...new Set(files.map(({ path }) => path.split("/")[0]!)),
];

const normWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();

/** What a setup is made of beside its name: "Opus 5.5", "High effort", "review skill", "2 helpers". */
export function describeRecipe(recipe: ArenaRecipeDto, providers: Catalog["providers"]): string[] {
  const model = modelLabel(recipe.model, providers);
  const [skill, ...others] = skillNames(recipe);
  const auto = autoSetupName(model, recipe.effort);
  const nameNorm = normWords(recipe.name);
  const autoNorm = normWords(auto);
  // "Opus 5.5, high effort" says it, and "Opus 5.5, high effort + review" too.
  // Normalize separators so "Gemini 4 Carbon, default effort" matches "gemini-4-carbon".
  const isNamed =
    nameNorm.startsWith(autoNorm) &&
    /^($| \+ | without |, other )/.test(nameNorm.slice(autoNorm.length));
  return [
    ...(isNamed ? [] : [model, effortWords(recipe.effort)]),
    ...(recipe.prompt === undefined ? [] : ["Extra instructions"]),
    ...(skill === undefined
      ? []
      : [
          others.length === 0
            ? `${skill} skill`
            : `${skill} and ${plural(others.length, "more skill")}`,
        ]),
    ...(recipe.helper_agents.length > 0 ? [plural(recipe.helper_agents.length, "helper")] : []),
  ].filter((part) => normWords(part) !== nameNorm);
}

/** A new match with this setup, and the form for one that differs from it. */
export const variationPath = (
  setup: Pick<ArenaRecipeDto, "id" | "version"> | ArenaSetupKeyDto,
  task?: string,
): string => {
  const key = "recipe_id" in setup ? setupKey(setup) : `${setup.id}@${setup.version}`;
  return `/arena/new?${new URLSearchParams({
    ...(task === undefined ? {} : { task }),
    setup: key,
    vary: key,
  }).toString()}`;
};

export interface ArenaChatHandoff {
  modelChoice: ChatModelChoice;
  prefillMessage?: string;
  /** One-line note of setup parts chat cannot carry over, if any. */
  prefillNote?: string;
}

/** What of an Arena setup can open in New chat, and what cannot. Null if its model is unavailable. */
export function chatHandoffOf(
  recipe: ArenaRecipeDto,
  providers: Catalog["providers"],
): ArenaChatHandoff | null {
  const group = providers.find(
    (entry) => entry.provider === recipe.provider_account && entry.unavailable === undefined,
  );
  if (group === undefined) return null;
  const model =
    group.models.find((m) => m.id === recipe.model) ??
    group.models.find((m) => m.resolved_model === recipe.model && m.id !== "default") ??
    group.models.find((m) => m.resolved_model === recipe.model);
  if (model === undefined) return null;

  const dropped: string[] = [];
  let effort: ChatEffort | null = recipe.effort ?? null;
  if (effort !== null && !model.supported_efforts.includes(effort)) {
    dropped.push(effortWords(effort).toLowerCase());
    effort = null;
  }
  const skills = skillNames(recipe);
  if (skills.length === 1) dropped.push(`the ${skills[0]!} skill`);
  else if (skills.length > 1) dropped.push(`the ${listOf(skills)} skills`);
  const helpers = recipe.helper_agents.map((helper) => helper.name);
  if (helpers.length === 1) dropped.push(`the ${helpers[0]!} helper`);
  else if (helpers.length > 1) dropped.push(`the ${listOf(helpers)} helpers`);

  const prompt = recipe.prompt?.trim() ?? "";
  return {
    modelChoice: { provider: group.provider, model: model.id, effort },
    ...(prompt === "" ? {} : { prefillMessage: prompt }),
    ...(dropped.length === 0
      ? {}
      : { prefillNote: `Not carried over to chat: ${listOf(dropped)}.` }),
  };
}

/** The setups with one just saved, in the order Holt lists them. */
export const withSetup = (recipes: Catalog["recipes"], saved: ArenaRecipeDto): Catalog["recipes"] =>
  recipes &&
  [...recipes.filter(({ id }) => id !== saved.id), saved].sort((a, b) => (a.id < b.id ? -1 : 1));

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

/** Why a run broke, and what to do about it. */
const FAILURES: Readonly<Record<string, string>> = {
  not_ready: "The tool could not start on this machine.",
  login_unavailable:
    "Holt could not use this account’s sign-in. Sign in to the tool again, then repeat.",
  login_too_close_to_expiry:
    "This account’s sign-in was about to expire. Sign in to the tool again, then repeat.",
  sandbox_unavailable:
    "The closed workspace could not be made on this machine. Update Holt, then repeat.",
  task_permissions: "The task’s files on this machine are not safe to use. Update Holt.",
  hidden_tests: "The hidden tests could not be added. Repeat the run.",
  check_failed: "The tests could not be started. Repeat the run.",
  usage_limit:
    "This account reached the limit of its plan. Repeat the run when the limit has been reset.",
  agent_failed: "The tool stopped with an error of its own. Repeat the run.",
  start_failed: "The tool could not be started. Repeat the run.",
  unavailable: "This setup cannot run on this Holt. Change the setup.",
  cleanup_failed: "The run’s files could not be cleared away. Repeat the run.",
  overdue: "The run did not end in time, so Holt ended it. Repeat the run.",
  runner_error: "Holt hit an error of its own. Repeat the run.",
};

export const failureText = (code: string | null): string =>
  lookup(FAILURES, code ?? "") ?? "The run stopped for a reason Holt does not know. Repeat it.";

export const PHASES: Readonly<Record<NonNullable<ArenaRunDto["phase"]>, string>> = {
  working: "Working",
  checking: "Testing the result",
};

/** A run in a few words: "14 of 16", "Out of time", "Broken". */
export function runLabel(run: ArenaRunDto): string {
  const cases =
    run.cases_passed === null || run.cases_total === null
      ? undefined
      : `${run.cases_passed} of ${run.cases_total}`;
  switch (arenaRunVerdict(run)) {
    case "passed":
      return cases ?? "Passed";
    case "failed":
      return run.status === "timed_out"
        ? `Out of time${cases === undefined ? "" : `, ${cases}`}`
        : (cases ?? "Failed");
    case "ungraded":
      return run.status === "timed_out" ? "Out of time" : "Finished";
    case "broken":
      return "Broken";
    case "active":
      return run.status === "queued"
        ? "Waiting"
        : run.phase === null
          ? "Running"
          : PHASES[run.phase];
    case "stopped":
      return run.status === "cancelled" ? "Cancelled" : "Interrupted";
  }
}

/** The cost of a run, null when nothing was recorded or a price is missing. */
export const runCost = ({ usage }: ArenaRunDto): number | null =>
  usage.usage_events === 0 ? null : usage.cost_usd;

const ESC = String.fromCharCode(27);
const TERMINAL_CODES = new RegExp(
  [
    // Titles, links and other strings to the terminal, up to their end.
    `${ESC}[\\]PX^_][^${ESC}\\x07]*(?:\\x07|${ESC}\\\\|$)`,
    // Colours and cursor moves, then every other short code.
    `(?:${ESC}\\[|\\x9b)[0-?]*[ -/]*[@-~]?`,
    `${ESC}[ -/]*[0-~]?`,
  ].join("|"),
  "g",
);
// Finding control characters is the point.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/** What an agent or a test wrote, without terminal codes or characters that hide or reorder text. */
export const plainText = (text: string): string =>
  text.replace(TERMINAL_CODES, "").replace(/\r\n?/g, "\n").replace(CONTROL, "");
