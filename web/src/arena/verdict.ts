/**
 * What the results of one task say, in words. A setup is only called better where the
 * server's own comparison names it (`better_setup`); nothing here decides that by itself.
 */
import type {
  ArenaComparisonMetricName,
  ArenaSetupResultDto,
  ArenaTaskVersionResultsDto,
} from "@holt/shared";
import {
  formatDollars,
  formatDuration,
  formatRate,
  listOf,
  plural,
  setupKey,
  type Catalog,
  setupNames,
} from "./format.js";

export interface Verdict {
  /** Whether a winner is named. */
  decided: boolean;
  headline: string;
  reason: string;
  /** The verdict in one line, where the counts are shown beside it. */
  short: string;
  /** Other differences the server found. */
  facts: string[];
}

export function verdictOf(
  group: ArenaTaskVersionResultsDto,
  /** Runs per setup before a difference may be named. */
  needed: number,
  recipes: Catalog["recipes"] = null,
): Verdict {
  const names = setupNames(group.setups, recipes);
  const name = (setup: ArenaSetupResultDto) => names.get(setupKey(setup))!;
  const beats = (
    metric: ArenaComparisonMetricName,
    winner: ArenaSetupResultDto,
    loser: ArenaSetupResultDto,
  ): boolean =>
    group.comparisons.some(
      (pair) =>
        [setupKey(pair.left), setupKey(pair.right)].includes(setupKey(loser)) &&
        pair.metrics.some(
          (entry) =>
            entry.metric === metric &&
            entry.better_setup !== null &&
            setupKey(entry.better_setup) === setupKey(winner),
        ) &&
        setupKey(winner) !== setupKey(loser),
    );
  /** The setup that beats every other one of `field`. */
  const best = (metric: ArenaComparisonMetricName, field: readonly ArenaSetupResultDto[]) =>
    field.find((setup) => field.every((other) => other === setup || beats(metric, setup, other)));

  const played = group.setups.filter((setup) => setup.runs > 0);
  if (played.length < 2) {
    return {
      decided: false,
      headline: "Nothing to compare yet",
      reason:
        played.length === 0
          ? "No run of this task has finished."
          : `Only ${name(played[0]!)} has finished runs on this task.`,
      short: "nothing to compare yet.",
      facts: [],
    };
  }

  const passedOf = (setup: ArenaSetupResultDto) =>
    `${name(setup)} passed ${setup.pass_rate.passed} of ${setup.pass_rate.n}`;
  const ready = played.filter((setup) => setup.runs >= needed);
  const early = played.filter((setup) => setup.runs < needed);
  if (ready.length < 2) {
    return {
      decided: false,
      headline: "Too few runs to name a winner",
      reason: `So far ${listOf(played.map(passedOf))}. Arena needs ${needed} runs of each setup on this task.`,
      short: `too few runs to name a winner. Arena needs ${needed} of each setup.`,
      facts: [],
    };
  }

  const facts: string[] = [];
  const cheapest = best("cost_usd", ready);
  if (cheapest !== undefined && cheapest.cost_usd.median !== null) {
    facts.push(
      `${name(cheapest)} costs the least: ${formatDollars(cheapest.cost_usd.median)} for a typical run.`,
    );
  }
  const fastest = best("duration_ms", ready);
  if (fastest !== undefined && fastest.duration_ms.median !== null) {
    facts.push(
      `${name(fastest)} is the fastest: ${formatDuration(fastest.duration_ms.median)} for a typical run.`,
    );
  }
  if (early.length > 0) {
    facts.push(
      `Not compared yet: ${listOf(early.map((setup) => `${name(setup)} (${plural(setup.runs, "run")})`))}.`,
    );
  }

  const winner = best("pass_rate", ready);
  if (winner !== undefined) {
    const others = ready.filter((setup) => setup !== winner);
    // With others still short of runs, it has only beaten the ones named here.
    const headline =
      early.length === 0
        ? `${name(winner)} wins`
        : `${name(winner)} beats ${listOf(others.map(name))}`;
    return {
      decided: true,
      headline,
      reason: `It passed the hidden tests in ${formatRate(winner.pass_rate.rate ?? 0)} of its runs. ${listOf(
        others.map((setup) => `${name(setup)} passed ${formatRate(setup.pass_rate.rate ?? 0)}`),
      )}.`,
      short: `${headline}.`,
      facts,
    };
  }

  const partial = ready.flatMap((setup) => {
    const beaten = ready.filter((other) => beats("pass_rate", setup, other));
    return beaten.length === 0
      ? []
      : [`${name(setup)} passes more often than ${listOf(beaten.map(name))}.`];
  });
  return {
    decided: false,
    headline: "No clear winner",
    reason:
      partial.length > 0
        ? "No setup beats all the others at passing the hidden tests."
        : `${listOf(ready.map((setup) => `${name(setup)} passed ${formatRate(setup.pass_rate.rate ?? 0)}`))}. The gap could be chance.`,
    short: "no clear winner.",
    facts: [...partial, ...facts],
  };
}
