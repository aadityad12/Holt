export interface LatencyStats {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentile(sorted: readonly number[], pct: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
}

/** Computes min, p50, p95, p99, max, and mean (in ms) over a list of samples. */
export function computeStats(samplesMs: readonly number[]): LatencyStats {
  if (samplesMs.length === 0) {
    return {
      count: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (const sample of sorted) {
    sum += sample;
  }
  return {
    count: sorted.length,
    minMs: roundMs(sorted[0] ?? 0),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    p99Ms: roundMs(percentile(sorted, 99)),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
    meanMs: roundMs(sum / sorted.length),
  };
}

export const MARKDOWN_TABLE_HEADER =
  "| Benchmark | Samples | p50 (ms) | p95 (ms) | p99 (ms) | min (ms) | max (ms) | Lost |\n" +
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";

function fmt(value: number): string {
  return value.toFixed(2);
}

/** Formats one Markdown results row from computed latency statistics. */
export function formatMarkdownRow(
  benchmark: string,
  stats: LatencyStats,
  lost: number | string = 0,
): string {
  return (
    `| ${benchmark} | ${stats.count} | ${fmt(stats.p50Ms)} | ${fmt(stats.p95Ms)} | ` +
    `${fmt(stats.p99Ms)} | ${fmt(stats.minMs)} | ${fmt(stats.maxMs)} | ${lost} |`
  );
}
