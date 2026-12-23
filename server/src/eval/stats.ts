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
