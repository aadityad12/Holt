import type { EvaluationGroup, EvaluationsResponse } from "@holt/shared";

function group(n: number): EvaluationGroup {
  const rate = {
    n,
    count: 5,
    interval: n < 10 ? null : { lower: 0.23659, upper: 0.76341 },
  };
  const median = { n, value: 1200, iqr: { lower: 900, upper: 1400 } };
  return {
    provider: "claude",
    model: `example-${n}`,
    mode: null,
    task_kind: null,
    sessions: n,
    tests_passed: rate,
    pr_opened: rate,
    pr_merged: rate,
    pr_closed: rate,
    changes_requested: { n: 0, count: 0, interval: null },
    review_rounds: { n: 4, value: null, iqr: null },
    cost: { n: n - 1, value: 0.5, iqr: { lower: 0.2, upper: 0.6 } },
    unknown_cost: 1,
    tokens: median,
    duration_seconds: median,
    days_to_merge: median,
    cost_per_merge: { n: 3, value: 0.75, excluded: 2 },
  };
}

export const EVALUATIONS: EvaluationsResponse = {
  min_comparison_samples: 10,
  by_model: [group(9), group(10)],
  by_mode_and_task_kind: [{ ...group(10), mode: "draft", task_kind: "test" }],
};
