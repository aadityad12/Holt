import type { EvaluationGroup } from "@holt/shared";
import type { Db } from "../db.js";
import type { PriceCatalog } from "../usage/prices.js";
import { summarizeOutcomes, type OutcomeMetricSamples } from "./comparison.js";
import {
  loadExperimentAssignments,
  loadExperimentSkips,
  loadExperimentWithArms,
  type ExperimentArmRow,
  type ExperimentAssignmentDetail,
} from "./experiments.js";
import {
  bootstrapMedianDifference,
  COMPARISON_VERDICT_LABELS,
  comparisonVerdict,
  MIN_COMPARISON_SAMPLES,
  MIN_DIFFERENCE_SAMPLES,
  MIN_MEDIAN_SAMPLES,
  multipleComparisonsNote,
  newcombeInterval,
  type ComparisonVerdict,
  type Interval,
} from "./stats.js";

export interface ExperimentReportOptions {
  /** Removes issue keys, project names, session ids and the experiment's free-text name. */
  public?: boolean;
  /** Fixed ISO timestamp for deterministic output. */
  dataCutTime: string;
}

const PCT = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const NUM = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const INT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

function formatSigned(value: number, formatMagnitude: (n: number) => string): string {
  if (value === 0 || Object.is(value, -0)) return formatMagnitude(0);
  return `${value > 0 ? "+" : "-"}${formatMagnitude(Math.abs(value))}`;
}

function formatRateCell(rate: EvaluationGroup["tests_passed"]): string {
  if (rate.n === 0) return "unknown (n = 0)";
  if (rate.n < MIN_COMPARISON_SAMPLES || rate.interval === null) {
    return `${rate.count} of ${rate.n} (n = ${rate.n}, too few)`;
  }
  return `${rate.count} of ${rate.n} (95% interval ${PCT.format(rate.interval.lower)} to ${PCT.format(rate.interval.upper)})`;
}

function formatMedianCell(
  median: EvaluationGroup["cost"],
  formatValue: (n: number) => string,
): string {
  if (median.n < MIN_MEDIAN_SAMPLES || median.value === null || median.iqr === null) {
    return `n/a (n = ${median.n}${median.n < MIN_COMPARISON_SAMPLES ? ", too few" : ""})`;
  }
  const suffix = median.n < MIN_COMPARISON_SAMPLES ? ", too few" : "";
  return `${formatValue(median.value)} (IQR ${formatValue(median.iqr.lower)} to ${formatValue(median.iqr.upper)}, n = ${median.n}${suffix})`;
}

function armSetupLabel(arm: ExperimentArmRow): string {
  return arm.model === null ? arm.provider : `${arm.provider} / ${arm.model}`;
}

function metricSeed(experimentSeed: number, metricIndex: number): number {
  return (experimentSeed ^ Math.imul(metricIndex + 1, 2_654_435_761)) >>> 0;
}

interface MetricComparisonRow {
  label: string;
  armA: string;
  armB: string;
  diffText: string;
  verdict: ComparisonVerdict;
}

function rateMetricRow(
  label: string,
  left: EvaluationGroup["tests_passed"],
  right: EvaluationGroup["tests_passed"],
): MetricComparisonRow {
  const minN = Math.min(left.n, right.n);
  const diffInterval =
    minN < MIN_COMPARISON_SAMPLES
      ? null
      : newcombeInterval(left.count, left.n, right.count, right.n);
  const verdict = comparisonVerdict(left.n, right.n, diffInterval);
  const diffText =
    diffInterval === null
      ? COMPARISON_VERDICT_LABELS.too_few
      : `${formatSigned(right.count / right.n - left.count / left.n, (n) => PCT.format(n))} (95% interval ${formatSigned(diffInterval.lower, (n) => PCT.format(n))} to ${formatSigned(diffInterval.upper, (n) => PCT.format(n))})`;
  return {
    label,
    armA: formatRateCell(left),
    armB: formatRateCell(right),
    diffText,
    verdict,
  };
}

function medianMetricRow(
  label: string,
  leftMedian: EvaluationGroup["cost"],
  rightMedian: EvaluationGroup["cost"],
  leftValues: readonly number[],
  rightValues: readonly number[],
  seed: number,
  formatValue: (n: number) => string,
): MetricComparisonRow {
  const minN = Math.min(leftMedian.n, rightMedian.n);
  const diffInterval: Interval | null =
    minN < MIN_COMPARISON_SAMPLES ? null : bootstrapMedianDifference(leftValues, rightValues, seed);
  const verdict = comparisonVerdict(leftMedian.n, rightMedian.n, diffInterval);
  const diffText =
    diffInterval === null || leftMedian.value === null || rightMedian.value === null
      ? COMPARISON_VERDICT_LABELS.too_few
      : `${formatSigned(rightMedian.value - leftMedian.value, formatValue)} (95% interval ${formatSigned(diffInterval.lower, formatValue)} to ${formatSigned(diffInterval.upper, formatValue)})`;
  return {
    label,
    armA: formatMedianCell(leftMedian, formatValue),
    armB: formatMedianCell(rightMedian, formatValue),
    diffText,
    verdict,
  };
}

interface ArmPartition {
  arm: ExperimentArmRow;
  assigned: ExperimentAssignmentDetail[];
  unfinished: ExperimentAssignmentDetail[];
  excluded: ExperimentAssignmentDetail[];
  settingChangedCount: number;
  modelMixedCount: number;
  included: ExperimentAssignmentDetail[];
  samples: OutcomeMetricSamples;
}

function partitionArm(
  arm: ExperimentArmRow,
  assignments: readonly ExperimentAssignmentDetail[],
  taskKind: string,
): ArmPartition {
  const assigned = assignments.filter((row) => row.arm_id === arm.id);
  const unfinished: ExperimentAssignmentDetail[] = [];
  const excluded: ExperimentAssignmentDetail[] = [];
  const included: ExperimentAssignmentDetail[] = [];
  let settingChangedCount = 0;
  let modelMixedCount = 0;
  for (const row of assigned) {
    if (row.outcome === null) {
      unfinished.push(row);
      continue;
    }
    if (row.setting_changed) settingChangedCount += 1;
    if (row.model_mixed) modelMixedCount += 1;
    if (row.setting_changed || row.model_mixed) {
      excluded.push(row);
    } else {
      included.push(row);
    }
  }
  const samples = summarizeOutcomes(
    { provider: arm.provider, model: arm.model, mode: null, task_kind: taskKind },
    included.map((row) => row.outcome!),
  );
  return {
    arm,
    assigned,
    unfinished,
    excluded,
    settingChangedCount,
    modelMixedCount,
    included,
    samples,
  };
}

function formatCostPerMerge(group: EvaluationGroup): string {
  const { n, value, excluded } = group.cost_per_merge;
  const base = value === null ? `n/a (n = ${n})` : `${USD.format(value)} (n = ${n})`;
  return excluded > 0 ? `${base}; price unknown for ${excluded} merged PRs` : base;
}

/**
 * Generates a deterministic Markdown report for one experiment.
 * Same database state, price catalog and `dataCutTime` always produce the same text.
 */
export function buildExperimentReport(
  db: Db,
  experimentId: number,
  catalog: PriceCatalog,
  options: ExperimentReportOptions,
): string | undefined {
  const experiment = loadExperimentWithArms(db, experimentId);
  if (experiment === undefined) return undefined;

  const isPublic = options.public === true;
  const assignments = loadExperimentAssignments(db, experiment.id);
  const skips = loadExperimentSkips(db, experiment.id);

  const armA = partitionArm(experiment.arms[0], assignments, experiment.task_kind);
  const armB = partitionArm(experiment.arms[1], assignments, experiment.task_kind);

  const timestamps = [
    ...assignments.map((row) => row.assigned_at),
    ...assignments.map((row) => row.ended_at).filter((t): t is string => t !== null),
  ].sort();
  const rangeStart = timestamps[0] ?? experiment.created_at;
  const rangeEnd = timestamps.at(-1) ?? experiment.stopped_at ?? options.dataCutTime;

  const durationFormat = (minutes: number) => `${NUM.format(minutes)} min`;
  const daysFormat = (days: number) => `${NUM.format(days)} days`;
  const roundsFormat = (rounds: number) => NUM.format(rounds);
  const tokensFormat = (tokens: number) => INT.format(tokens);
  const costFormat = (usd: number) => USD.format(usd);

  const aGroup = armA.samples.group;
  const bGroup = armB.samples.group;
  const metrics: MetricComparisonRow[] = [
    rateMetricRow("Tests passed", aGroup.tests_passed, bGroup.tests_passed),
    rateMetricRow("PRs opened", aGroup.pr_opened, bGroup.pr_opened),
    rateMetricRow("PRs merged", aGroup.pr_merged, bGroup.pr_merged),
    rateMetricRow("PRs closed", aGroup.pr_closed, bGroup.pr_closed),
    rateMetricRow("Changes requested", aGroup.changes_requested, bGroup.changes_requested),
    medianMetricRow(
      "Median review rounds",
      aGroup.review_rounds,
      bGroup.review_rounds,
      armA.samples.reviewRounds,
      armB.samples.reviewRounds,
      metricSeed(experiment.seed, 0),
      roundsFormat,
    ),
    medianMetricRow(
      "Median cost (USD)",
      aGroup.cost,
      bGroup.cost,
      armA.samples.costs,
      armB.samples.costs,
      metricSeed(experiment.seed, 1),
      costFormat,
    ),
    medianMetricRow(
      "Median tokens",
      aGroup.tokens,
      bGroup.tokens,
      armA.samples.tokens,
      armB.samples.tokens,
      metricSeed(experiment.seed, 2),
      tokensFormat,
    ),
    medianMetricRow(
      "Median duration",
      {
        n: aGroup.duration_seconds.n,
        value: aGroup.duration_seconds.value === null ? null : aGroup.duration_seconds.value / 60,
        iqr:
          aGroup.duration_seconds.iqr === null
            ? null
            : {
                lower: aGroup.duration_seconds.iqr.lower / 60,
                upper: aGroup.duration_seconds.iqr.upper / 60,
              },
      },
      {
        n: bGroup.duration_seconds.n,
        value: bGroup.duration_seconds.value === null ? null : bGroup.duration_seconds.value / 60,
        iqr:
          bGroup.duration_seconds.iqr === null
            ? null
            : {
                lower: bGroup.duration_seconds.iqr.lower / 60,
                upper: bGroup.duration_seconds.iqr.upper / 60,
              },
      },
      armA.samples.durationMinutes,
      armB.samples.durationMinutes,
      metricSeed(experiment.seed, 3),
      durationFormat,
    ),
    medianMetricRow(
      "Median days to merge",
      aGroup.days_to_merge,
      bGroup.days_to_merge,
      armA.samples.daysToMerge,
      armB.samples.daysToMerge,
      metricSeed(experiment.seed, 4),
      daysFormat,
    ),
  ];

  const minIncluded = Math.min(armA.included.length, armB.included.length);
  const lines: string[] = [];

  lines.push(isPublic ? "# Experiment report" : `# Experiment report: ${experiment.name}`);
  lines.push("");

  lines.push("## Question");
  lines.push(
    `Does changing \`${experiment.variable}\` between Arm A (\`${armSetupLabel(armA.arm)}\`) and Arm B (\`${armSetupLabel(armB.arm)}\`) change real outcomes or estimated cost on \`${experiment.task_kind}\` tasks?`,
  );
  lines.push("");

  lines.push("## Scope and data");
  lines.push(`- Status: ${experiment.status}`);
  lines.push(`- Date range: ${rangeStart} to ${rangeEnd}`);
  lines.push(`- Data cut time: ${options.dataCutTime}`);
  lines.push(`- Price file: version ${catalog.version}, sha256 ${catalog.hash}`);
  lines.push("");

  lines.push("## Method");
  lines.push(
    `- Arm assignment: server-side permuted blocks of 4 drawn from seed \`${experiment.seed}\` stored with the experiment.`,
  );
  lines.push(
    `- Task kind: \`${experiment.task_kind}\`, chosen by the owner when starting a chat (never inferred from issue text).`,
  );
  lines.push(
    `- Sample-size gates: per arm under ${MIN_COMPARISON_SAMPLES} blocks comparison; ${MIN_COMPARISON_SAMPLES} to ${MIN_DIFFERENCE_SAMPLES - 1} shows intervals without claiming a difference; ${MIN_DIFFERENCE_SAMPLES} or more reports a sample difference only for a metric whose 95 percent interval for the difference excludes zero.`,
  );
  lines.push(
    "- Intervals: 95 percent Wilson intervals for per-arm rates, 95 percent Newcombe intervals built from the Wilson intervals for differences between two rates, and 95 percent seeded percentile bootstrap intervals (2,000 resamples) for differences in medians. No p-values.",
  );
  lines.push("");

  lines.push("## Sample sizes");
  lines.push(
    "| Arm | Setup | Assigned | Finished included | Excluded | Unfinished | Unknown cost |",
  );
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [label, part] of [
    ["Arm A", armA],
    ["Arm B", armB],
  ] as const) {
    lines.push(
      `| ${label} | \`${armSetupLabel(part.arm)}\` | ${part.assigned.length} | ${part.included.length} | ${part.excluded.length} | ${part.unfinished.length} | ${part.samples.group.unknown_cost} |`,
    );
  }
  lines.push("");
  lines.push(`- Skipped experiment sessions: ${skips.length}`);
  lines.push("");

  lines.push("## Summary");
  if (minIncluded < MIN_COMPARISON_SAMPLES) {
    lines.push(
      `Status: ${COMPARISON_VERDICT_LABELS.too_few} (${armA.included.length} included in Arm A, ${armB.included.length} included in Arm B; at least ${MIN_COMPARISON_SAMPLES} per arm are required to compare and ${MIN_DIFFERENCE_SAMPLES} per arm to note a difference).`,
    );
  } else if (minIncluded < MIN_DIFFERENCE_SAMPLES) {
    lines.push(
      `Status: ${COMPARISON_VERDICT_LABELS.inconclusive} (${armA.included.length} included in Arm A, ${armB.included.length} included in Arm B; at least ${MIN_DIFFERENCE_SAMPLES} per arm are required before noting a difference).`,
    );
  } else {
    const diffs = metrics.filter((row) => row.verdict === "difference_found");
    if (diffs.length === 0) {
      lines.push(
        "Status: no metric has a 95 percent difference interval excluding zero in this sample.",
      );
    } else {
      lines.push("Metrics with a 95 percent difference interval excluding zero:");
      for (const row of diffs) {
        lines.push(
          `- ${row.label}: ${COMPARISON_VERDICT_LABELS.difference_found} (Arm B minus Arm A: ${row.diffText}).`,
        );
      }
    }
  }
  lines.push("");
  lines.push(multipleComparisonsNote(metrics.length));
  lines.push("");

  lines.push("## Comparison table");
  lines.push("| Metric | Arm A | Arm B | Difference (Arm B - Arm A) | Status |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const row of metrics) {
    lines.push(
      `| ${row.label} | ${row.armA} | ${row.armB} | ${row.diffText} | ${COMPARISON_VERDICT_LABELS[row.verdict]} |`,
    );
  }
  lines.push("");
  lines.push(
    `- Cost per merged PR: Arm A = ${formatCostPerMerge(aGroup)}; Arm B = ${formatCostPerMerge(bGroup)}.`,
  );
  lines.push(
    `- Unknown cost excluded from cost medians: Arm A = ${aGroup.unknown_cost}, Arm B = ${bGroup.unknown_cost}.`,
  );
  lines.push("");

  const totalSettingChanged = armA.settingChangedCount + armB.settingChangedCount;
  const totalModelMixed = armA.modelMixedCount + armB.modelMixedCount;
  const totalExcluded = armA.excluded.length + armB.excluded.length;
  const totalUnfinished = armA.unfinished.length + armB.unfinished.length;
  const totalUnknownCost = aGroup.unknown_cost + bGroup.unknown_cost;

  lines.push("## Excluded sessions");
  lines.push(`- Excluded from experiment results: ${totalExcluded}`);
  lines.push(`  - Mid-session provider, model or effort change: ${totalSettingChanged}`);
  lines.push(`  - Mixed models (\`model_mixed\`): ${totalModelMixed}`);
  lines.push(`- Unfinished sessions (not yet in outcomes): ${totalUnfinished}`);
  lines.push(`- Unknown cost (excluded from cost medians only): ${totalUnknownCost}`);
  lines.push(`- Skipped experiment (\`experiment.skipped\`): ${skips.length}`);

  if (!isPublic) {
    const detailedEntries: string[] = [];
    for (const [armLabel, part] of [
      ["Arm A", armA],
      ["Arm B", armB],
    ] as const) {
      for (const row of part.excluded) {
        const reasons: string[] = [];
        if (row.setting_changed) reasons.push("mid-session setting change");
        if (row.model_mixed) reasons.push("model_mixed");
        detailedEntries.push(
          `- \`${row.session_id}\` (${row.key ?? "unknown key"}, ${armLabel}): ${reasons.join(", ")}`,
        );
      }
      for (const row of part.unfinished) {
        detailedEntries.push(
          `- \`${row.session_id}\` (${row.key ?? "unknown key"}, ${armLabel}): unfinished`,
        );
      }
      for (const row of part.included) {
        if (row.outcome?.cost_usd === null) {
          detailedEntries.push(
            `- \`${row.session_id}\` (${row.key ?? "unknown key"}, ${armLabel}): unknown cost (excluded from cost median)`,
          );
        }
      }
    }
    for (const skip of skips) {
      const id = skip.session_id ?? "unknown session";
      detailedEntries.push(`- \`${id}\` (${skip.key ?? "unknown key"}): skipped experiment`);
    }
    if (detailedEntries.length > 0) {
      lines.push("");
      lines.push(...detailedEntries);
    }
  }
  lines.push("");

  lines.push("## Limits");
  lines.push(
    "- Not blinded: the owner can see the assigned provider and model while working on the session.",
  );
  lines.push(
    "- Merge rate depends heavily on the project and on the owner's edits and replies, so a merge rate compares setups only weakly. Compare within a project mode and a task kind.",
  );
  lines.push(
    "- Review rounds are counted from nightly Scout snapshots; a round that starts and ends between two snapshots is missed.",
  );
  lines.push(
    "- Each issue is worked once, so arms compare different issues of the same task kind rather than paired runs on the same issue.",
  );
  lines.push("");

  return lines.join("\n");
}
