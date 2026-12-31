import { describe, expect, it } from "vitest";
import {
  bootstrapMedianDifference,
  COMPARISON_VERDICT_LABELS,
  comparisonVerdict,
  differenceInterval,
  intervalExcludesZero,
  meanEstimate,
  medianEstimate,
  MIN_COMPARISON_SAMPLES,
  MIN_DIFFERENCE_SAMPLES,
  multipleComparisonsNote,
  newcombeInterval,
  wilsonInterval,
} from "../src/eval/stats.js";

describe("evaluation statistics", () => {
  it("computes the 95% Wilson bounds", () => {
    const rounded = (successes: number, total: number) => {
      const interval = wilsonInterval(successes, total)!;
      return [interval.lower.toFixed(3), interval.upper.toFixed(3)];
    };
    expect(rounded(5, 10)).toEqual(["0.237", "0.763"]);
    expect(rounded(0, 10)).toEqual(["0.000", "0.278"]);
    expect(rounded(10, 10)).toEqual(["0.722", "1.000"]);
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  it("uses 2,000 reproducible resamples for the difference in medians", () => {
    const left = [1, 2, 3, 4, 5];
    const right = [9, 10, 11, 12, 13];
    const interval = bootstrapMedianDifference(left, right, 42);
    expect(interval).toEqual(bootstrapMedianDifference(left, right, 42));
    expect(interval).toEqual({ lower: 5, upper: 11 });
    expect(bootstrapMedianDifference([2], [1], 0)).toEqual({ lower: -1, upper: -1 });
    expect(bootstrapMedianDifference([], right, 42)).toBeNull();
    expect(MIN_COMPARISON_SAMPLES).toBe(10);
    expect(MIN_DIFFERENCE_SAMPLES).toBe(30);
  });

  it("puts the median between two observations that hold it 95% of the time", () => {
    const upTo = (n: number) => Array.from({ length: n }, (_, index) => n - index);
    expect(medianEstimate(upTo(5))).toBeNull();
    expect(medianEstimate(upTo(10))).toEqual({ value: 5.5, lower: 2, upper: 9 });
    expect(medianEstimate(upTo(30))).toEqual({ value: 15.5, lower: 10, upper: 21 });
    for (let n = 6; n <= 1_000; n += 1) {
      // Each observation falls below the median with an even chance: too few of them do, or not.
      const { lower: rank } = medianEstimate(upTo(n))!;
      let chance = 0.5 ** n;
      let missed = 0;
      for (let below = 0; below < rank; below += 1) {
        missed += 2 * chance;
        chance *= (n - below) / (below + 1);
      }
      expect(missed, `of ${n}`).toBeLessThan(0.05);
    }
  });

  it("puts the mean in the interval of Student's t", () => {
    expect(meanEstimate([1])).toBeNull();
    for (const [n, t] of [
      [10, 2.2622],
      [30, 2.0452],
      [50, 2.0096],
    ] as const) {
      // Half zeros and half ones.
      const { value, lower, upper } = meanEstimate(Array.from({ length: n }, (_, i) => i % 2))!;
      const error = Math.sqrt(0.25 / (n - 1));
      expect(value).toBe(0.5);
      expect((upper - value) / error).toBeCloseTo(t, 2);
      expect((value - lower) / error).toBeCloseTo(t, 2);
    }
  });

  it("takes the interval of a difference from those of its two sides", () => {
    const left = { value: 10, lower: 7, upper: 14 };
    const right = { value: 20, lower: 17, upper: 32 };
    // 10 - |(3, 4)| and 10 + |(12, 3)|.
    expect(differenceInterval(left, right)).toEqual({ lower: 5, upper: 10 + Math.hypot(12, 3) });
    expect(differenceInterval(left, left)).toEqual({ lower: -5, upper: 5 });
  });

  it("computes 95% Newcombe intervals for differences between two rates", () => {
    const clear = newcombeInterval(2, 30, 28, 30)!;
    expect(clear.lower).toBeGreaterThan(0.6);
    expect(clear.upper).toBeLessThanOrEqual(1);
    expect(intervalExcludesZero(clear)).toBe(true);

    const equal = newcombeInterval(15, 30, 15, 30)!;
    expect(equal.lower).toBeLessThan(0);
    expect(equal.upper).toBeGreaterThan(0);
    expect(equal.lower).toBeCloseTo(-equal.upper, 10);
    expect(intervalExcludesZero(equal)).toBe(false);

    const flipped = newcombeInterval(28, 30, 2, 30)!;
    expect(flipped.lower).toBeCloseTo(-clear.upper, 10);
    expect(flipped.upper).toBeCloseTo(-clear.lower, 10);
    expect(newcombeInterval(0, 0, 5, 10)).toBeNull();
  });

  it("gates verdicts by per-arm thresholds 10 and 30 without forbidden words", () => {
    const nonzero = { lower: 0.2, upper: 0.5 };
    const zeroCrossing = { lower: -0.1, upper: 0.2 };
    expect(comparisonVerdict(9, 30, nonzero)).toBe("too_few");
    expect(comparisonVerdict(10, 29, nonzero)).toBe("inconclusive");
    expect(comparisonVerdict(20, 20, nonzero)).toBe("inconclusive");
    expect(comparisonVerdict(30, 30, nonzero)).toBe("difference_found");
    expect(comparisonVerdict(30, 30, zeroCrossing)).toBe("no_difference");
    expect(COMPARISON_VERDICT_LABELS.too_few).toBe("too few to compare");
    expect(COMPARISON_VERDICT_LABELS.inconclusive).toBe("inconclusive");
    expect(COMPARISON_VERDICT_LABELS.difference_found).toBe("difference found in this sample");
    expect(multipleComparisonsNote(10)).toBe(
      "We compared 10 metrics; at 95 percent about 1 in 20 can look different by chance.",
    );
    for (const label of Object.values(COMPARISON_VERDICT_LABELS)) {
      expect(label).not.toMatch(/significant|proves/i);
    }
  });
});
