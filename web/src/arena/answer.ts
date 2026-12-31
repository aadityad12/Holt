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
  type ArenaTaskSummaryDto,
  type ArenaTaskVersionResultsDto,
  type ArenaVoteCountsDto,
} from "@holt/shared";
import {
  formatDollars,
  formatRate,
  listOf,
  median,
  plural,
  runCost,
  setupKey,
  setupNames,
  type Catalog,
} from "./format.js";

export interface Row {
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
  votes: ArenaVoteCountsDto;
  /** Of a typical run. */
  cost: number | null;
  tokens: number | null;
  limit5h: number | null;
  limit7d: number | null;
  time: number | null;
  lines: number | null;
}

/** Best result first, by the rule of the server's rankings. Without tests, by the votes won. */
export const byResult = (a: Row, b: Row): number =>
  (b.score ?? -1) - (a.score ?? -1) ||
  (b.passRate ?? -1) - (a.passRate ?? -1) ||
  (a.score === null ? b.votes.won - b.votes.lost - (a.votes.won - a.votes.lost) : 0);

export function rowsOfGroup(group: ArenaTaskVersionResultsDto, recipes: Catalog["recipes"]): Row[] {
  const names = setupNames(group.setups, recipes);
  return group.setups
    .filter((setup) => setup.runs > 0)
    .map((setup) => ({
      key: setupKey(setup),
      name: names.get(setupKey(setup))!,
      runs: setup.runs,
      score: setup.score.mean,
      passed: setup.pass_rate.n === 0 ? null : `${setup.pass_rate.passed} of ${setup.pass_rate.n}`,
      passRate: setup.pass_rate.rate,
      votes: setup.votes,
      cost: setup.cost_usd.median,
      tokens: setup.tokens.median,
      limit5h: setup.limit_5h_percent.median,
      limit7d: setup.limit_7d_percent.median,
      time: setup.duration_ms.median,
      lines: setup.lines_changed.median,
    }))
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
    votes: row.votes,
    cost: row.cost_usd,
    tokens: row.tokens,
    limit5h: row.limit_5h_percent,
    limit7d: row.limit_7d_percent,
    time: row.duration_ms,
    lines: null,
  }));
}

/** One setup of a match: its runs, and the row they add up to. */
export interface Contender extends Row {
  all: ArenaRunDto[];
  /** What is known of the cost of its runs. */
  totalCost: number | null;
  /** False when a run that started has a cost that is not known, or not all of it. */
  isTotalWhole: boolean;
  broken: ArenaRunDto[];
}

/** In the order of the schedule, so that a setup keeps its column while the match runs. */
export function contendersOf(match: ArenaMatchDetailDto, recipes: Catalog["recipes"]): Contender[] {
  // The match has the names from when it ran; its runs have none.
  const names = setupNames([...match.runs, ...match.contenders], recipes);
  const keys = [...new Set(match.runs.map(setupKey))];
  return keys.map((key) => {
    const all = match.runs
      .filter((run) => setupKey(run) === key)
      .sort((a, b) => a.repeat_number - b.repeat_number);
    const counted = all.filter((run) =>
      ["passed", "failed", "ungraded"].includes(arenaRunVerdict(run)),
    );
    const graded = counted.filter((run) => arenaRunVerdict(run) !== "ungraded");
    const passed = graded.filter((run) => arenaRunVerdict(run) === "passed").length;
    const known = all.map(runCost).filter((cost) => cost !== null);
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
      votes: { won: 0, lost: 0, tied: 0 },
      cost: median(counted.map(runCost)),
      tokens: median(counted.map(({ usage }) => usage.total_tokens)),
      limit5h: median(counted.map((run) => run.limit_5h.delta_percent)),
      limit7d: median(counted.map((run) => run.limit_7d.delta_percent)),
      time: median(counted.map((run) => run.duration_ms)),
      lines: median(
        counted.map((run) =>
          run.lines_added === null || run.lines_removed === null
            ? null
            : run.lines_added + run.lines_removed,
        ),
      ),
      all,
      totalCost: known.length === 0 ? null : known.reduce((sum, cost) => sum + cost, 0),
      isTotalWhole: all.every(
        (run) =>
          run.started_at === null ||
          run.failure === "not_ready" ||
          (runCost(run) !== null && run.usage.unpriced_events === 0),
      ),
      broken: all.filter((run) => arenaRunVerdict(run) === "broken"),
    };
  });
}

const FRACTIONS: readonly (readonly [number, string])[] = [
  [0.75, "three quarters"],
  [0.667, "two thirds"],
  [0.5, "half"],
  [0.333, "a third"],
  [0.25, "a quarter"],
  [0.2, "a fifth"],
  [0.1, "a tenth"],
];

/** "for a third of that": a lower cost beside a higher one. */
export function fractionOf(low: number, high: number): string {
  const share = low / high;
  if (share < 0.08) return "for less than a tenth of that";
  if (share > 0.87) return "for a little less";
  const [near, words] = FRACTIONS.reduce((best, next) =>
    Math.abs(next[0] - share) < Math.abs(best[0] - share) ? next : best,
  );
  return `for ${Math.abs(near - share) / near > 0.07 ? "about " : ""}${words} of that`;
}

/** `mixed`: one setup has the better score, and another passes every test more often. */
export type Certainty = "early" | "unclear" | "mixed" | "clear";

export interface Answer {
  lead: string;
  /** What was seen so far; empty when there is nothing to add. */
  rest: string;
  /** How many runs this is based on, and what that means. Absent with nothing to compare. */
  label?: { certainty: Certainty; text: string; why: string };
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

function labelOf(
  rows: readonly Row[],
  certainty: Certainty,
  { limits, tasks }: Evidence,
): NonNullable<Answer["label"]> {
  const each = runsEach(rows);
  const text = tasks > 1 ? `${each} over ${tasks} tasks` : each;
  const chance = "The same setup does better on one run and worse on the next.";
  const why = {
    early: `${chance} From ${plural(limits.min_comparison_samples, "run")} of each on a task, Holt compares them, and from ${limits.min_difference_samples} it can name a better one.`,
    unclear: `${chance} Holt names a better setup from ${plural(limits.min_difference_samples, "run")} of each on one task, and only when the gap is wider than chance explains. Until then, cost is the better reason to choose.`,
    mixed:
      "The gap in runs that passed every test is wider than chance explains. Take the better score if a part of the work is worth something to you, and the other setup if only all of it is.",
    clear:
      "The gap is wider than chance explains. It holds for this task and these versions of the setups.",
  }[certainty];
  return { certainty, text, why };
}

const what = (hasCases: boolean) => (hasCases ? "of tests passed" : "of runs passed");
const rate = (row: Row) => formatRate(row.score!);
const at = (row: Row) => (row.cost === null ? "" : ` at ${formatDollars(row.cost)} a run`);

/** The next best that saves something; without one, simply the next best. */
function nextLine([best, ...others]: readonly Row[]): string {
  const cheaper = others.find(
    ({ cost, score }) => score! > 0 && cost !== null && best!.cost !== null && cost < best!.cost,
  );
  const next = cheaper ?? others[0]!;
  return `${next.name} reached ${rate(next)}${cheaper === undefined ? at(next) : ` ${fractionOf(next.cost!, best!.cost!)}`}.`;
}

/** The best result so far beside the next one, which names no winner. Empty without a tested run. */
export function bestLine(
  all: readonly Row[],
  hasCases: boolean,
  start = "Best score so far",
): string {
  const rows = all.filter((row) => row.score !== null);
  const [best] = rows;
  if (best === undefined) return "";
  if (rows.length === 1)
    return `${best.name} passed ${rate(best)} ${hasCases ? "of tests" : "of its runs"}${at(best)}.`;
  if (best.score === 0) return `None of the ${hasCases ? "tests" : "runs"} passed.`;
  const level = rows.filter((row) => rate(row) === rate(best));
  if (level.length === 1)
    return `${start}: ${best.name}, ${rate(best)} ${what(hasCases)}${at(best)}. ${nextLine(rows)}`;
  const costs = level.map(({ cost }) => cost ?? 0);
  const [least, dearest] = [Math.min(...costs), Math.max(...costs)];
  // One unknown cost, and none can be said to be the least.
  const saves = least > 0 && least < dearest * 0.95;
  return `${start}: ${listOf(level.map(({ name }) => name))}, ${rate(best)} ${what(hasCases)} each.${
    saves
      ? ` ${level[costs.indexOf(least)]!.name} costs the least: ${formatDollars(least)} a run against ${formatDollars(dearest)}.`
      : ""
  }`;
}

/** Which setup to use and what it costs, as far as the server's comparison goes. Best row first. */
export function answerOf(all: readonly Row[], evidence: Evidence): Answer {
  const { hasCases } = evidence;
  const rows = all.filter((row) => row.score !== null);
  const [best] = rows;
  if (best === undefined) return voteAnswer(all);
  if (rows.length === 1)
    return { lead: bestLine(rows, hasCases), rest: "Run a second setup to compare it." };
  const { certainty, rival } = certaintyOf(rows, evidence);
  const label = labelOf(rows, certainty, evidence);
  if (certainty === "clear") {
    return {
      lead: `${best.name} is better: ${rate(best)} ${what(hasCases)}${at(best)}.`,
      rest: nextLine(rows),
      label,
    };
  }
  if (rival !== undefined) {
    return {
      lead: "No clear winner: it depends on what you count.",
      rest: `${best.name} has the better score, ${rate(best)} against ${rate(rival)} ${what(hasCases)}, but ${rival.name} passed every test more often, in ${rival.passed} runs against ${best.passed}.`,
      label,
    };
  }
  return {
    lead: certainty === "early" ? "Too few runs to compare yet." : "No clear winner yet.",
    rest: bestLine(rows, hasCases),
    label,
  };
}

/** For tasks that no test checks. */
function voteAnswer(rows: readonly Row[]): Answer {
  if (rows.length === 0) return { lead: "No run has finished yet.", rest: "" };
  const voted = ({ votes }: Row) => votes.won + votes.lost + votes.tied;
  const ordered = rows
    .filter((row) => voted(row) > 0)
    .sort((a, b) => b.votes.won / voted(b) - a.votes.won / voted(a));
  const [best, next] = ordered;
  if (best === undefined || next === undefined) {
    return {
      lead: "Your blind votes decide this one.",
      rest: "No test checks the result. Compare the runs to see which setup is ahead.",
    };
  }
  const won = (row: Row) => `${row.votes.won} of ${voted(row)}`;
  return {
    rest: "No test checks this task, so only your blind votes count.",
    lead:
      best.votes.won / voted(best) === next.votes.won / voted(next)
        ? won(best) === won(next)
          ? `Your votes are even: ${best.name} and ${next.name} each won ${won(best)}.`
          : `Your votes are even: ${best.name} won ${won(best)} and ${next.name} won ${won(next)}.`
        : `You preferred ${best.name} in ${won(best)} blind votes${best.cost === null ? "" : `, at ${formatDollars(best.cost)} a run`}.`,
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
