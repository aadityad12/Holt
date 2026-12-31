/**
 * What results say, in words. Tasks, kinds of task and single matches are first brought to the
 * same rows, so all of them read alike. A setup is only called better where the server's own
 * comparison names it (`better_setup`); nothing here decides that by itself.
 */
import {
  arenaRunVerdict,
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
  votes: ArenaVoteCountsDto;
  /** Of a typical run. */
  cost: number | null;
  tokens: number | null;
  limit5h: number | null;
  limit7d: number | null;
  time: number | null;
  lines: number | null;
}

/** Best result first, and of two alike the cheaper one. Without tests, by the votes won. */
const byResult = (a: Row, b: Row): number =>
  (b.score ?? -1) - (a.score ?? -1) ||
  b.votes.won - b.votes.lost - (a.votes.won - a.votes.lost) ||
  (a.cost ?? Infinity) - (b.cost ?? Infinity);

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

export function rowsOfRanking(ranking: ArenaRankingDto, recipes: Catalog["recipes"]): Row[] {
  const names = setupNames(ranking.rows, recipes);
  return ranking.rows
    .map((row) => ({
      key: setupKey(row),
      name: names.get(setupKey(row))!,
      runs: row.runs,
      score: row.score,
      passed: row.pass_rate === null ? null : formatRate(row.pass_rate),
      votes: row.votes,
      cost: row.cost_usd,
      tokens: row.tokens,
      limit5h: row.limit_5h_percent,
      limit7d: row.limit_7d_percent,
      time: row.duration_ms,
      lines: null,
    }))
    .sort(byResult);
}

/** One setup of a match: its runs, and the row they add up to. */
export interface Contender extends Row {
  all: ArenaRunDto[];
  totalCost: number | null;
  broken: ArenaRunDto[];
}

/** In the order of the schedule, so that a setup keeps its column while the match runs. */
export function contendersOf(match: ArenaMatchDetailDto, recipes: Catalog["recipes"]): Contender[] {
  const names = setupNames([...match.contenders, ...match.runs], recipes);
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

export type Certainty = "early" | "unclear" | "clear";

export interface Answer {
  lead: string;
  /** What the lead is weighed against; empty when there is nothing to add. */
  rest: string;
  /** Absent while there is nothing to compare. */
  label?: { certainty: Certainty; text: string; why: string };
}

export interface Evidence {
  /** The server's comparisons, for one version of one task. */
  comparisons?: ArenaTaskVersionResultsDto["comparisons"] | undefined;
  /** How many tasks the rows are over. */
  tasks?: number | undefined;
  /** Runs of each setup before the server may name a better one. Without it nothing is weighed. */
  needed?: number;
  /** False when a run is only known to have passed or not. */
  hasCases: boolean;
}

function runsEach(rows: readonly Row[]): string {
  const counts = rows.map(({ runs }) => runs);
  const [least, most] = [Math.min(...counts), Math.max(...counts)];
  return least === most ? `${plural(least, "run")} each` : `${least} to ${most} runs each`;
}

function certaintyOf(rows: readonly Row[], best: Row, evidence: Evidence): Certainty {
  const others = rows.filter((row) => row !== best);
  const pairs = (evidence.comparisons ?? []).filter(({ left, right }) =>
    [setupKey(left), setupKey(right)].includes(best.key),
  );
  const outcomes = others.map((other): Certainty => {
    const metrics = pairs
      .find(({ left, right }) => [setupKey(left), setupKey(right)].includes(other.key))
      ?.metrics.filter(({ metric }) => metric === "score" || metric === "pass_rate");
    if (metrics === undefined || metrics.every(({ status }) => status === "too_few_to_compare"))
      return "early";
    return metrics.some(
      ({ better_setup: better }) => better !== null && setupKey(better) === best.key,
    )
      ? "clear"
      : "unclear";
  });
  return outcomes.includes("early") ? "early" : outcomes.includes("unclear") ? "unclear" : "clear";
}

function labelOf(rows: readonly Row[], certainty: Certainty, evidence: Evidence): Answer["label"] {
  const { needed } = evidence;
  if (needed === undefined) return undefined;
  const each = runsEach(rows);
  if (evidence.tasks !== undefined) {
    return {
      certainty: "early",
      text: `${plural(evidence.tasks, "task")}, ${each}`,
      why: "Each task counts the same, however many runs it has. This shows a direction. Holt only calls a setup better on a single task, where it can work out the odds.",
    };
  }
  switch (certainty) {
    case "early":
      return {
        certainty,
        text: `Early, ${each}`,
        why: `The same setup does better on one run and worse on the next, so a few runs can mislead. From ${needed} runs of each, Holt can say whether one is better.`,
      };
    case "unclear":
      return {
        certainty,
        text: "No clear difference",
        why: `After ${each}, the gap is small enough to be chance. More runs may settle it. Until then, cost is the better reason to choose.`,
      };
    case "clear":
      return {
        certainty,
        text: "Clear difference",
        why: `After ${each}, the gap is wider than chance would explain. It holds for this task and these versions of the setups.`,
      };
  }
}

/** Which setup to use and what it costs, leading with what was seen. Rows are best first. */
export function answerOf(all: readonly Row[], evidence: Evidence): Answer {
  const rows = all.filter((row) => row.score !== null);
  const best = rows[0];
  if (best === undefined) return voteAnswer(all);
  const what = evidence.hasCases ? "of tests passed" : "of runs passed";
  const rate = (row: Row) => formatRate(row.score!);
  const at = (row: Row) => (row.cost === null ? "" : ` at ${formatDollars(row.cost)} a run`);
  if (rows.length === 1) {
    return {
      lead: `${best.name}: ${rate(best)} ${what}${at(best)}.`,
      rest: "Run a second setup to compare it.",
    };
  }

  const certainty = certaintyOf(rows, best, evidence);
  const weighed = labelOf(rows, certainty, evidence);
  const label = weighed === undefined ? {} : { label: weighed };
  const level = rows.filter((row) => rate(row) === rate(best));
  if (level.length > 1) {
    const names = listOf(level.map(({ name }) => name));
    const both = level.length === 2 ? "both" : "all";
    const lead =
      best.score === 0
        ? `None ${evidence.hasCases ? "of the tests" : "of the runs"} passed with ${names}.`
        : `${names} ${both} reached ${rate(best)} ${what}.`;
    const dearest = Math.max(...level.map(({ cost }) => cost ?? 0));
    const saves = best.cost !== null && best.cost > 0 && best.cost < dearest * 0.95;
    return {
      lead,
      rest: saves
        ? `${best.name} costs the least: ${formatDollars(best.cost!)} a run against ${formatDollars(dearest)}.`
        : "",
      ...label,
    };
  }

  const lead = `${best.name} is ${certainty === "clear" ? "better" : "ahead so far"}: ${rate(best)} ${what}${at(best)}.`;
  // The next best that saves something; without one, simply the next best.
  const others = rows.slice(1);
  const cheaper = others.find(
    ({ cost, score }) => score! > 0 && cost !== null && best.cost !== null && cost < best.cost,
  );
  const next = cheaper ?? others[0]!;
  const rest =
    cheaper !== undefined
      ? `${next.name} reached ${rate(next)} ${fractionOf(next.cost!, best.cost!)}.`
      : `${next.name} reached ${rate(next)}${at(next)}.`;
  return { lead, rest, ...label };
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
        ? `Your votes are even: ${best.name} and ${next.name} each won ${won(best)}.`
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
    needed: results.min_difference_samples,
    hasCases: task === undefined || task.cases !== null,
  });
}
