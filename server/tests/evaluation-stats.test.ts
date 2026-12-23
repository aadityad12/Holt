import { describe, expect, it } from "vitest";
import {
  bootstrapMedianDifference,
  MIN_COMPARISON_SAMPLES,
  MIN_DIFFERENCE_SAMPLES,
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
});
