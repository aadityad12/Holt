export const MIN_COMPARISON_SAMPLES = 10;
export const MIN_DIFFERENCE_SAMPLES = 30;
export const MIN_MEDIAN_SAMPLES = 5;

/** The 97.5% quantile of the normal distribution. */
const Z = 1.959963984540054;

export interface Interval {
  lower: number;
  upper: number;
}

/** Two-sided 95% Wilson score interval. */
export function wilsonInterval(successes: number, total: number): Interval | null {
  if (total === 0) return null;
  const rate = successes / total;
  const adjustment = (Z * Z) / total;
  const center = (rate + adjustment / 2) / (1 + adjustment);
  const radius = (Z * Math.sqrt((rate * (1 - rate) + adjustment / 4) / total)) / (1 + adjustment);
  return {
    lower: successes === 0 ? 0 : center - radius,
    upper: successes === total ? 1 : center + radius,
  };
}

/** Linear interpolation between adjacent observations in a nonempty sorted sample. */
export function quantile(sorted: readonly number[], fraction: number): number {
  const position = (sorted.length - 1) * fraction;
  const index = Math.floor(position);
  const lower = sorted[index]!;
  const upper = sorted[Math.ceil(position)]!;
  return lower + (upper - lower) * (position - index);
}

/** Two-sided 95% percentile bootstrap interval for median(right) - median(left). */
export function bootstrapMedianDifference(
  left: readonly number[],
  right: readonly number[],
  seed: number,
): Interval | null {
  if (left.length === 0 || right.length === 0) return null;
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const resampledMedian = (values: readonly number[]) => {
    const sample = Array.from(
      { length: values.length },
      () => values[Math.floor(random() * values.length)]!,
    );
    sample.sort((a, b) => a - b);
    return quantile(sample, 0.5);
  };
  const differences = Array.from(
    { length: 2_000 },
    () => resampledMedian(right) - resampledMedian(left),
  ).sort((a, b) => a - b);
  return { lower: quantile(differences, 0.025), upper: quantile(differences, 0.975) };
}

export function median(values: readonly number[]): number {
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );
}

export function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** A statistic of one sample, with its own two-sided 95% interval. */
export interface Estimate extends Interval {
  value: number;
}

/**
 * The median between two of the observations, ranked by the normal approximation to the binomial.
 * It assumes nothing about how the values are spread, ties included. Null under 6 observations,
 * where no two of them are far enough apart.
 */
export function medianEstimate(values: readonly number[]): Estimate | null {
  const { length: n } = values;
  const rank = Math.floor((n + 1 - Z * Math.sqrt(n)) / 2);
  if (rank < 1) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { value: quantile(sorted, 0.5), lower: sorted[rank - 1]!, upper: sorted[n - rank]! };
}

/** The mean with its Student t interval. Null under 2 observations. */
export function meanEstimate(values: readonly number[]): Estimate | null {
  const df = values.length - 1;
  if (df < 1) return null;
  const value = mean(values);
  const variance = values.reduce((sum, one) => sum + (one - value) ** 2, 0) / df;
  // The quantile of t by its Cornish-Fisher expansion, within 0.001 from 10 observations on.
  const t =
    Z +
    (Z ** 3 + Z) / (4 * df) +
    (5 * Z ** 5 + 16 * Z ** 3 + 3 * Z) / (96 * df ** 2) +
    (3 * Z ** 7 + 19 * Z ** 5 + 17 * Z ** 3 - 15 * Z) / (384 * df ** 3);
  const radius = t * Math.sqrt(variance / values.length);
  return { value, lower: value - radius, upper: value + radius };
}

/**
 * Two-sided 95% interval for right - left out of the 95% intervals of the two (MOVER, Zou and
 * Donner 2008): what Newcombe's Method 10 does with two Wilson intervals, for any statistic.
 */
export function differenceInterval(left: Estimate, right: Estimate): Interval {
  const difference = right.value - left.value;
  return {
    lower: difference - Math.hypot(right.value - right.lower, left.upper - left.value),
    upper: difference + Math.hypot(right.upper - right.value, left.value - left.lower),
  };
}

/**
 * Two-sided 95% Newcombe (Method 10) interval for rate(right) - rate(left),
 * built from the two independent 95% Wilson score intervals.
 */
export function newcombeInterval(
  leftSuccesses: number,
  leftTotal: number,
  rightSuccesses: number,
  rightTotal: number,
): Interval | null {
  const left = wilsonInterval(leftSuccesses, leftTotal);
  const right = wilsonInterval(rightSuccesses, rightTotal);
  if (left === null || right === null) return null;
  const { lower, upper } = differenceInterval(
    { value: leftSuccesses / leftTotal, ...left },
    { value: rightSuccesses / rightTotal, ...right },
  );
  return { lower: Math.max(-1, lower), upper: Math.min(1, upper) };
}

export function intervalExcludesZero(interval: Interval | null): boolean {
  return interval !== null && (interval.lower > 0 || interval.upper < 0);
}

export type ComparisonVerdict = "too_few" | "inconclusive" | "difference_found" | "no_difference";

export const COMPARISON_VERDICT_LABELS: Readonly<Record<ComparisonVerdict, string>> = {
  too_few: "too few to compare",
  inconclusive: "inconclusive",
  difference_found: "difference found in this sample",
  no_difference: "no clear difference in this sample",
};

export function comparisonVerdict(
  leftN: number,
  rightN: number,
  diffInterval: Interval | null,
): ComparisonVerdict {
  const smallest = Math.min(leftN, rightN);
  if (smallest < MIN_COMPARISON_SAMPLES) return "too_few";
  if (smallest < MIN_DIFFERENCE_SAMPLES) return "inconclusive";
  return intervalExcludesZero(diffInterval) ? "difference_found" : "no_difference";
}

export function multipleComparisonsNote(metricCount: number): string {
  return `We compared ${metricCount} metrics; at 95 percent about 1 in 20 can look different by chance.`;
}
