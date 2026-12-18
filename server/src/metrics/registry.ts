/**
 * Self-contained Prometheus text exposition format (0.0.4) registry.
 * Generic core telemetry with zero domain coupling.
 */

export type Labels = Readonly<Record<string, string>>;

export interface CounterOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
}

export interface GaugeOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
  /** Pull-based collector evaluated on each scrape (unlabeled gauges only). */
  collect?: () => number;
  collectSeries?: () => Iterable<{ labels: Labels; value: number }>;
}

export interface HistogramOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
  buckets: readonly number[];
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertValidMetricName(name: string): void {
  if (!METRIC_NAME_RE.test(name)) {
    throw new RangeError(`invalid metric name: ${name}`);
  }
}

function validateLabelNames(
  labelNames: readonly string[] | undefined,
  forbidden?: string,
): readonly string[] {
  const list = labelNames ?? [];
  const seen = new Set<string>();
  for (const label of list) {
    if (!LABEL_NAME_RE.test(label) || label.startsWith("__") || label === forbidden) {
      throw new RangeError(`invalid label name: ${label}`);
    }
    if (seen.has(label)) {
      throw new RangeError(`duplicate label name: ${label}`);
    }
    seen.add(label);
  }
  return [...list];
}

function escapeHelp(text: string): string {
  return text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}

function escapeLabelValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    return "0";
  }
  return String(value);
}

function labelValuesFor(labelNames: readonly string[], labels?: Labels): string[] {
  return labelNames.map((name) => labels?.[name] ?? "");
}

function labelKeyFor(values: readonly string[]): string {
  return JSON.stringify(values);
}

function formatLabelPairs(
  labelNames: readonly string[],
  values: readonly string[],
  extra?: [string, string],
): string {
  const parts: string[] = [];
  for (let i = 0; i < labelNames.length; i += 1) {
    const name = labelNames[i]!;
    const value = escapeLabelValue(values[i] ?? "");
    parts.push(`${name}="${value}"`);
  }
  if (extra !== undefined) {
    parts.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
  }
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

export interface Counter {
  inc(labels?: Labels, value?: number): void;
}

export interface Gauge {
  set(value: number, labels?: Labels): void;
  inc(labels?: Labels, value?: number): void;
  dec(labels?: Labels, value?: number): void;
}

export interface Histogram {
  observe(value: number, labels?: Labels): void;
}

interface MetricEntry {
  name: string;
  help: string;
  type: "counter" | "gauge" | "histogram";
  renderLines(): string[];
}

class CounterMetric implements Counter, MetricEntry {
  readonly type = "counter" as const;
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];
  private readonly series = new Map<string, { values: string[]; value: number }>();

  constructor(options: CounterOptions) {
    assertValidMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames);
    if (this.labelNames.length === 0) {
      this.series.set(labelKeyFor([]), { values: [], value: 0 });
    }
  }

  inc(labels?: Labels, value = 1): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError("counter increment must be a finite non-negative number");
    }
    const values = labelValuesFor(this.labelNames, labels);
    const key = labelKeyFor(values);
    const existing = this.series.get(key);
    if (existing !== undefined) {
      existing.value += value;
    } else {
      this.series.set(key, { values, value });
    }
  }

  renderLines(): string[] {
    const lines: string[] = [];
    for (const entry of this.series.values()) {
      const suffix = formatLabelPairs(this.labelNames, entry.values);
      lines.push(`${this.name}${suffix} ${formatNumber(entry.value)}`);
    }
    return lines;
  }
}

class GaugeMetric implements Gauge, MetricEntry {
  readonly type = "gauge" as const;
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];
  private readonly collect: GaugeOptions["collect"];
  private readonly collectSeries: GaugeOptions["collectSeries"];
  private readonly series = new Map<string, { values: string[]; value: number }>();

  constructor(options: GaugeOptions) {
    assertValidMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames);
    this.collect = options.collect;
    this.collectSeries = options.collectSeries;
    if (this.collect !== undefined && this.labelNames.length > 0) {
      throw new RangeError("collector gauges cannot have label names");
    }
    if (this.labelNames.length === 0) {
      this.series.set(labelKeyFor([]), { values: [], value: 0 });
    }
  }

  set(value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) {
      throw new RangeError("gauge value must be finite");
    }
    const values = labelValuesFor(this.labelNames, labels);
    const key = labelKeyFor(values);
    this.series.set(key, { values, value });
  }

  inc(labels?: Labels, value = 1): void {
    this.add(labels, value);
  }

  dec(labels?: Labels, value = 1): void {
    this.add(labels, -value);
  }

  private add(labels: Labels | undefined, delta: number): void {
    if (!Number.isFinite(delta)) {
      throw new RangeError("gauge delta must be finite");
    }
    const values = labelValuesFor(this.labelNames, labels);
    const key = labelKeyFor(values);
    const existing = this.series.get(key);
    if (existing !== undefined) {
      existing.value += delta;
    } else {
      this.series.set(key, { values, value: delta });
    }
  }

  renderLines(): string[] {
    if (this.collect !== undefined) {
      const collected = this.collect();
      return [`${this.name} ${formatNumber(Number.isFinite(collected) ? collected : 0)}`];
    }
    if (this.collectSeries !== undefined) {
      return [...this.collectSeries()].map(({ labels, value }) => {
        const suffix = formatLabelPairs(this.labelNames, labelValuesFor(this.labelNames, labels));
        return `${this.name}${suffix} ${formatNumber(value)}`;
      });
    }
    const lines: string[] = [];
    for (const entry of this.series.values()) {
      const suffix = formatLabelPairs(this.labelNames, entry.values);
      lines.push(`${this.name}${suffix} ${formatNumber(entry.value)}`);
    }
    return lines;
  }
}

interface HistogramBucketState {
  values: string[];
  bucketCounts: number[];
  sum: number;
  count: number;
}

class HistogramMetric implements Histogram, MetricEntry {
  readonly type = "histogram" as const;
  readonly name: string;
  readonly help: string;
  private readonly labelNames: readonly string[];
  private readonly buckets: readonly number[];
  private readonly series = new Map<string, HistogramBucketState>();

  constructor(options: HistogramOptions) {
    assertValidMetricName(options.name);
    this.name = options.name;
    this.help = options.help;
    this.labelNames = validateLabelNames(options.labelNames, "le");
    if (options.buckets.length === 0) {
      throw new RangeError("histogram buckets must not be empty");
    }
    let prev = 0;
    for (const bound of options.buckets) {
      if (!Number.isFinite(bound) || bound <= prev) {
        throw new RangeError(
          "histogram buckets must be strictly increasing finite positive numbers",
        );
      }
      prev = bound;
    }
    this.buckets = [...options.buckets];
    if (this.labelNames.length === 0) {
      this.series.set(labelKeyFor([]), this.newBucketState([]));
    }
  }

  observe(value: number, labels?: Labels): void {
    if (!Number.isFinite(value)) {
      return;
    }
    const clamped = Math.max(0, value);
    const values = labelValuesFor(this.labelNames, labels);
    const key = labelKeyFor(values);
    let state = this.series.get(key);
    if (state === undefined) {
      state = this.newBucketState(values);
      this.series.set(key, state);
    }
    state.sum += clamped;
    state.count += 1;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (clamped <= this.buckets[i]!) {
        state.bucketCounts[i] = (state.bucketCounts[i] ?? 0) + 1;
        break;
      }
    }
  }

  private newBucketState(values: string[]): HistogramBucketState {
    return {
      values,
      bucketCounts: new Array<number>(this.buckets.length).fill(0),
      sum: 0,
      count: 0,
    };
  }

  renderLines(): string[] {
    const lines: string[] = [];
    for (const state of this.series.values()) {
      let cumulative = 0;
      for (let i = 0; i < this.buckets.length; i += 1) {
        cumulative += state.bucketCounts[i] ?? 0;
        const suffix = formatLabelPairs(this.labelNames, state.values, [
          "le",
          String(this.buckets[i]!),
        ]);
        lines.push(`${this.name}_bucket${suffix} ${cumulative}`);
      }
      const infSuffix = formatLabelPairs(this.labelNames, state.values, ["le", "+Inf"]);
      lines.push(`${this.name}_bucket${infSuffix} ${state.count}`);
      const labelSuffix = formatLabelPairs(this.labelNames, state.values);
      lines.push(`${this.name}_sum${labelSuffix} ${formatNumber(state.sum)}`);
      lines.push(`${this.name}_count${labelSuffix} ${state.count}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricEntry>();

  counter(options: CounterOptions): Counter {
    this.assertUnused(options.name);
    const metric = new CounterMetric(options);
    this.metrics.set(options.name, metric);
    return metric;
  }

  gauge(options: GaugeOptions): Gauge {
    this.assertUnused(options.name);
    const metric = new GaugeMetric(options);
    this.metrics.set(options.name, metric);
    return metric;
  }

  histogram(options: HistogramOptions): Histogram {
    this.assertUnused(options.name);
    const metric = new HistogramMetric(options);
    this.metrics.set(options.name, metric);
    return metric;
  }

  /** Renders all registered metrics in Prometheus text exposition format (0.0.4). */
  render(): string {
    const lines: string[] = [];
    for (const metric of this.metrics.values()) {
      lines.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      lines.push(...metric.renderLines());
    }
    return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  }

  private assertUnused(name: string): void {
    if (this.metrics.has(name)) {
      throw new RangeError(`duplicate metric name: ${name}`);
    }
  }
}
