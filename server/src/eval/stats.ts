export const MIN_COMPARISON_SAMPLES = 10;
export const MIN_DIFFERENCE_SAMPLES = 30;
export const MIN_MEDIAN_SAMPLES = 5;

export interface Interval {
  lower: number;
  upper: number;
}

/** Two-sided 95% Wilson score interval. */
export function wilsonInterval(successes: number, total: number): Interval | null {
  if (total === 0) return null;
  const z = 1.959963984540054;
  const rate = successes / total;
  const adjustment = (z * z) / total;
  const center = (rate + adjustment / 2) / (1 + adjustment);
  const radius = (z * Math.sqrt((rate * (1 - rate) + adjustment / 4) / total)) / (1 + adjustment);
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

/** Two-sided 95% percentile bootstrap interval for statistic(right) - statistic(left). */
function bootstrapDifference(
  left: readonly number[],
  right: readonly number[],
  seed: number,
  statistic: (sample: number[]) => number,
): Interval | null {
  if (left.length === 0 || right.length === 0) return null;
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const resampled = (values: readonly number[]) =>
    statistic(
      Array.from({ length: values.length }, () => values[Math.floor(random() * values.length)]!),
    );
  const differences = Array.from({ length: 2_000 }, () => resampled(right) - resampled(left)).sort(
    (a, b) => a - b,
  );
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

export function bootstrapMedianDifference(
  left: readonly number[],
  right: readonly number[],
  seed: number,
): Interval | null {
  return bootstrapDifference(left, right, seed, median);
}

export function bootstrapMeanDifference(
  left: readonly number[],
  right: readonly number[],
  seed: number,
): Interval | null {
  return bootstrapDifference(left, right, seed, mean);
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
  const pLeft = leftSuccesses / leftTotal;
  const pRight = rightSuccesses / rightTotal;
  const diff = pRight - pLeft;
  const lowerDelta = Math.hypot(pRight - right.lower, left.upper - pLeft);
  const upperDelta = Math.hypot(right.upper - pRight, pLeft - left.lower);
  return {
    lower: Math.max(-1, diff - lowerDelta),
    upper: Math.min(1, diff + upperDelta),
  };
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
