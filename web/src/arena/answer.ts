/**
 * What results say, in words. Tasks, kinds of task and single matches are first brought to the
 * same rows, so all of them read alike. A setup is only called better where the server's own
 * comparison names it (`better_setup`); nothing here decides that by itself.
 */
import {
  arenaRunVerdict,
  type ArenaComparisonStatus,
  type ArenaMatchDetailDto,
  type ArenaRankingDto,
  type ArenaResultsResponse,
  type ArenaRunDto,
  type ArenaRunVerdict,
  type ArenaTaskSummaryDto,
  type ArenaTaskVersionResultsDto,
  type ArenaTroubleCountsDto,
} from "@holt/shared";
import {
  formatDollars,
  formatRate,
  listOf,
  median,
  plural,
  runCost,
  runLabel,
  setupKey,
  setupNames,
  type Catalog,
} from "./format.js";

/** What a run uses. */
export type Usage = "cost" | "tokens" | "limit5h" | "limit7d" | "time";

export interface Row extends Record<Usage, number | null> {
  key: string;
  name: string;
  /** Runs that count. */
  runs: number;
  /** 0 to 1; null when no test judged a run. */
  score: number | null;
  /** Runs that passed every test: "3 of 4", or a share where tasks are averaged. */
  passed: string | null;
  /** The same, 0 to 1. */
  passRate: number | null;
  /** The test cases, where there was one run only and it says how many passed. */
  cases?: { passed: number; total: number };
  /** What went against it in the runs that count, in a line. */
  trouble?: string;
  /** Where to inspect an affected run. */
  troubleTo?: string;
  /** How many of the runs have each usage, where that is known. The usage is their median. */
  readings?: Record<Usage, number>;
  /** Why there is no result, for a setup without a run that counts. */
  note?: string;
}

/** Best result first, by the rule of the server's rankings. */
export const byResult = (a: Row, b: Row): number =>
  (b.score ?? -1) - (a.score ?? -1) || (b.passRate ?? -1) - (a.passRate ?? -1);

const sameNumber = (a: number | null, b: number | null) =>
  a === b || (a !== null && b !== null && Math.abs(a - b) < 1e-9);

/** The top-scoring row(s), returning more than one on a tie (or when no test judged the runs). */
export function topRows<T extends Row>(rows: readonly T[]): T[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort(byResult);
  const [best] = sorted as [T];
  return sorted.filter(
    (entry) => sameNumber(entry.score, best.score) && sameNumber(entry.passRate, best.passRate),
  );
}

const troubleLink = (matchId: string, runId: string): string =>
  `/arena/${matchId}/runs/${runId}?tab=steps`;

/** "Ran out of time · changed no files", with how many of the runs where there were several. */
export function troubleText(
  trouble: Pick<
    ArenaTroubleCountsDto,
    "timed_out_runs" | "refusal_runs" | "refusals" | "no_change_runs"
  >,
  totalRuns: number,
): string {
  const text = (
    [
      ["ran out of time", trouble.timed_out_runs],
      [`${plural(trouble.refusals, "command")} refused`, trouble.refusal_runs],
      ["changed no files", trouble.no_change_runs],
    ] satisfies [string, number][]
  )
    .filter(([, runs]) => runs > 0)
    .map(([what, runs]) => (totalRuns === 1 ? what : `${what} in ${runs} of ${totalRuns} runs`))
    .join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function troubleFields(
  trouble: ArenaTroubleCountsDto,
  totalRuns: number,
): Pick<Row, "trouble" | "troubleTo"> {
  const text = troubleText(trouble, totalRuns);
  if (text === "") return {};
  return {
    trouble: text,
    ...(trouble.sample_run === null
      ? {}
      : { troubleTo: troubleLink(trouble.sample_run.match_id, trouble.sample_run.run_id) }),
  };
}

export function rowsOfGroup(group: ArenaTaskVersionResultsDto, recipes: Catalog["recipes"]): Row[] {
  const names = setupNames(group.setups, recipes);
  return group.setups
    .filter((setup) => setup.runs > 0)
    .map((setup) => {
      const { pass_rate, cost_usd, tokens, limit_5h_percent, limit_7d_percent, duration_ms } =
        setup;
      return {
        key: setupKey(setup),
        name: names.get(setupKey(setup))!,
        runs: setup.runs,
        score: setup.score.mean,
        passed: pass_rate.n === 0 ? null : `${pass_rate.passed} of ${pass_rate.n}`,
        passRate: pass_rate.rate,
        ...troubleFields(setup.trouble, setup.runs),
        cost: cost_usd.median,
        tokens: tokens.median,
        limit5h: limit_5h_percent.median,
        limit7d: limit_7d_percent.median,
        time: duration_ms.median,
        readings: {
          cost: cost_usd.n,
          tokens: tokens.n,
          limit5h: limit_5h_percent.n,
          limit7d: limit_7d_percent.n,
          time: duration_ms.n,
        },
      };
    })
    .sort(byResult);
}

/** In the server's order. */
export function rowsOfRanking(ranking: ArenaRankingDto, recipes: Catalog["recipes"]): Row[] {
  const names = setupNames(ranking.rows, recipes);
  return ranking.rows.map((row) => ({
    key: setupKey(row),
    name: names.get(setupKey(row))!,
    runs: row.runs,
    score: row.score,
    passed: row.pass_rate === null ? null : formatRate(row.pass_rate),
    passRate: row.pass_rate,
    ...troubleFields(row.trouble, row.runs),
    cost: row.cost_usd,
    tokens: row.tokens,
    limit5h: row.limit_5h_percent,
    limit7d: row.limit_7d_percent,
    time: row.duration_ms,
  }));
}

const USED: Record<Usage, (run: ArenaRunDto) => number | null> = {
  cost: runCost,
  tokens: ({ usage }) => usage.total_tokens,
  limit5h: (run) => run.limit_5h.delta_percent,
  limit7d: (run) => run.limit_7d.delta_percent,
  time: (run) => run.duration_ms,
};

const byUsage = <T>(make: (used: (typeof USED)[Usage]) => T): Record<Usage, T> => ({
  cost: make(USED.cost),
  tokens: make(USED.tokens),
  limit5h: make(USED.limit5h),
  limit7d: make(USED.limit7d),
  time: make(USED.time),
});

/** One setup of a match: its runs, and the row they add up to. */
export interface Contender extends Row {
  all: ArenaRunDto[];
  broken: ArenaRunDto[];
  /** It was refused something and left no work, which need not be its own doing. */
  isHeldBack: boolean;
}

function troubleOfRuns(counted: readonly ArenaRunDto[]): Pick<Row, "trouble" | "troubleTo"> {
  const affected = counted.filter(
    (run) => run.status === "timed_out" || run.refusals > 0 || run.files_changed === 0,
  );
  const latest = affected.at(-1);
  return troubleFields(
    {
      timed_out_runs: counted.filter((run) => run.status === "timed_out").length,
      refusal_runs: counted.filter((run) => run.refusals > 0).length,
      refusals: counted.reduce((sum, run) => sum + run.refusals, 0),
      no_change_runs: counted.filter((run) => run.files_changed === 0).length,
      sample_run: latest === undefined ? null : { match_id: latest.match_id, run_id: latest.id },
    },
    counted.length,
  );
}

/** In the order of the schedule, so that a setup keeps its place while the match runs. */
export function contendersOf(match: ArenaMatchDetailDto, recipes: Catalog["recipes"]): Contender[] {
  // The match has the names from when it ran; its runs have none.
  const names = setupNames([...match.runs, ...match.contenders], recipes);
  const keys = [...new Set(match.runs.map(setupKey))];
  return keys.map((key) => {
    const all = match.runs
      .filter((run) => setupKey(run) === key)
      .sort((a, b) => a.repeat_number - b.repeat_number);
    const of = (...verdicts: ArenaRunVerdict[]) =>
      all.filter((run) => verdicts.includes(arenaRunVerdict(run)));
    const counted = of("passed", "failed", "ungraded");
    const graded = of("passed", "failed");
    const passed = of("passed").length;
    const broken = of("broken");
    const { cases_passed = null, cases_total = null } = graded[0] ?? {};
    return {
      key,
      name: names.get(key)!,
      runs: counted.length,
      score:
        graded.length === 0
          ? null
          : (match.contenders.find((entry) => setupKey(entry) === key)?.score ??
            passed / graded.length),
      passed: graded.length === 0 ? null : `${passed} of ${graded.length}`,
      passRate: graded.length === 0 ? null : passed / graded.length,
      ...(match.repeats === 1 && cases_passed !== null && cases_total !== null
        ? { cases: { passed: cases_passed, total: cases_total } }
        : {}),
      ...troubleOfRuns(counted),
      ...byUsage((used) => median(counted.map(used))),
      readings: byUsage((used) => counted.filter((run) => used(run) !== null).length),
      ...(counted.length > 0
        ? {}
        : {
            note:
              of("active").length > 0
                ? "No result yet"
                : broken.length > 0
                  ? "Couldn’t run"
                  : runLabel(all[0]!),
          }),
      all,
      broken,
      isHeldBack:
        counted.some((run) => run.refusals > 0) && counted.every((run) => run.files_changed === 0),
    };
  });
}

/** `mixed`: one setup has the better score, and another passes every test more often. */
type Certainty = "early" | "unclear" | "mixed" | "clear";

export interface Answer {
  /** What was seen. */
  lead: string;
  /** How much that says, and why. Absent with nothing to compare. */
  label?: { text: string; why: string };
}

export interface Evidence {
  /** The server's comparisons on the tasks the rows are over. */
  comparisons: ArenaTaskVersionResultsDto["comparisons"];
  limits: Pick<ArenaResultsResponse, "min_comparison_samples" | "min_difference_samples">;
  /** More than one where the rows are averages, which the server does not compare. */
  tasks: number;
  /** False when a run is only known to have passed or not. */
  hasCases: boolean;
}

const TOO_FEW: ArenaComparisonStatus = "too_few_to_compare";

function runsEach(rows: readonly Row[]): string {
  const counts = rows.map(({ runs }) => runs);
  const [least, most] = [Math.min(...counts), Math.max(...counts)];
  return least === most ? `${plural(least, "run")} each` : `${least} to ${most} runs each`;
}

/**
 * What the server says of the best setup against each other one. The weakest answer counts. Only
 * the score is shown as the result, so only the score can make a setup better.
 */
function certaintyOf(
  rows: readonly Row[],
  { comparisons, tasks }: Evidence,
): { certainty: Certainty; rival?: Row } {
  const [best, ...others] = rows as [Row, ...Row[]];
  const outcomes = others.flatMap((other): { certainty: Certainty; rival?: Row }[] => {
    const pairs = comparisons.filter(({ left, right }) =>
      [best.key, other.key].every((key) => [setupKey(left), setupKey(right)].includes(key)),
    );
    if (pairs.length === 0) return [{ certainty: "early" }];
    return pairs.map(({ metrics }) => {
      const [score, passRate] = (["score", "pass_rate"] as const).map((name) =>
        metrics.find(({ metric }) => metric === name),
      );
      if ([score, passRate].every((one) => (one?.status ?? TOO_FEW) === TOO_FEW))
        return { certainty: "early" };
      const names = (one: typeof score, row: Row) =>
        tasks === 1 && one?.better_setup != null && setupKey(one.better_setup) === row.key;
      if (names(passRate, other)) return { certainty: "mixed", rival: other };
      return { certainty: names(score, best) ? "clear" : "unclear" };
    });
  });
  return (["early", "mixed", "unclear"] as const)
    .flatMap((weak) => outcomes.find(({ certainty }) => certainty === weak) ?? [])
    .concat({ certainty: "clear" })[0]!;
}

const LABELS: Record<Certainty, string> = {
  early: "Early result",
  unclear: "No clear difference",
  mixed: "Mixed result",
  clear: "Clear difference",
};

function labelOf(
  rows: readonly Row[],
  certainty: Certainty,
  { limits, tasks }: Pick<Evidence, "limits" | "tasks">,
): NonNullable<Answer["label"]> {
  const chance = "The same setup does better on one run and worse on the next.";
  const why = {
    early: `${chance} Holt compares setups from ${plural(limits.min_comparison_samples, "run")} each on a task, and can name a better one from ${limits.min_difference_samples}.`,
    unclear: `${chance} Holt names a better setup from ${plural(limits.min_difference_samples, "run")} each on one task, when the gap is wider than chance explains. Without one, the setups may still differ.`,
    mixed:
      "Both gaps are wider than chance explains. Look at the score if a part of the work is worth something to you, and at the successful runs if only all of it is.",
    clear: "The gap is wider than chance explains, for this task and these versions of the setups.",
  }[certainty];
  const over = tasks > 1 ? ` over ${tasks} tasks` : "";
  return { text: `${LABELS[certainty]} · ${runsEach(rows)}${over}`, why };
}

/** The server's, which a match does not carry. */
const LIMITS = { min_comparison_samples: 10, min_difference_samples: 30 };

/** That one match has few runs. Undefined with enough, or without two results to compare. */
export function earlyLabel(all: readonly Row[]): Answer["label"] {
  const rows = all.filter((row) => row.score !== null);
  return rows.length > 1 && rows.some(({ runs }) => runs < LIMITS.min_comparison_samples)
    ? labelOf(rows, "early", { limits: LIMITS, tasks: 1 })
    : undefined;
}

/** A sentence for the setups that were held back. Empty without one. */
export function heldBackText(contenders: readonly Contender[]): string {
  const names = contenders.filter(({ isHeldBack }) => isHeldBack).map(({ name }) => name);
  if (names.length === 0) return "";
  return names.length === 1
    ? `${names[0]!} was refused a command and changed no files, so this may not show what it can do.`
    : `${listOf(names)} were refused a command and changed no files, so this may not show what they can do.`;
}

const rate = (row: Row) => formatRate(row.score!);
const of = (hasCases: boolean) => (hasCases ? "of tests" : "of runs");
/** "92% of tests", or "all 16 tests" and "1 of 16 tests" of a single run. */
const share = (row: Row, hasCases: boolean): string => {
  if (row.cases === undefined) return `${rate(row)} ${of(hasCases)}`;
  const { passed, total } = row.cases;
  return `${passed === total ? "all" : `${passed} of`} ${plural(total, "test")}`;
};
const at = (row: Row) => (row.cost === null ? "" : ` at ${formatDollars(row.cost)} a run`);

/** What was seen, best row first, without calling a setup better. Empty without a tested run. */
export function observed(all: readonly Row[], hasCases: boolean): string {
  const rows = all.filter((row) => row.score !== null);
  const [best] = rows;
  if (best === undefined) return "";
  if (best.score === 0) return `No ${hasCases ? "test" : "run"} passed.`;
  if (rows.length < 3)
    return rows.map((row) => `${row.name} passed ${share(row, hasCases)}${at(row)}.`).join(" ");
  const most = share(best, hasCases);
  const level = rows.filter((row) => share(row, hasCases) === most);
  if (level.length === rows.length) return `All ${rows.length} setups passed ${most}.`;
  return `Best score: ${listOf(level.map(({ name }) => name))}, ${most}${
    level.length === 1 ? at(best) : " each"
  }.`;
}

/** What was seen, and how far the server's comparison goes. Best row first. */
export function answerOf(all: readonly Row[], evidence: Evidence): Answer {
  const { hasCases } = evidence;
  const rows = all.filter((row) => row.score !== null);
  const [best] = rows;
  if (best === undefined) return { lead: "No automated check. Compare the work in each match." };
  const lead = observed(rows, hasCases);
  if (rows.length === 1) return { lead };
  const { certainty, rival } = certaintyOf(rows, evidence);
  const label = labelOf(rows, certainty, evidence);
  if (certainty === "clear")
    return { lead: `${best.name} is better: ${rate(best)} ${of(hasCases)}${at(best)}.`, label };
  if (rival === undefined) return { lead, label };
  return {
    lead: `${best.name} has the better score, ${rate(best)} against ${rate(rival)} ${of(hasCases)}. ${rival.name} passed every test more often, in ${rival.passed} runs against ${best.passed}.`,
    label,
  };
}

export const groupKey = (group: ArenaTaskVersionResultsDto): string =>
  `${group.task_id}@${group.task_version}`;

/** What one task's results say. */
export function answerOfGroup(
  group: ArenaTaskVersionResultsDto,
  rows: readonly Row[],
  results: ArenaResultsResponse,
  task: ArenaTaskSummaryDto | undefined,
): Answer {
  return answerOf(rows, {
    comparisons: group.comparisons,
    limits: results,
    tasks: 1,
    hasCases: task === undefined || task.cases !== null,
  });
}
