import {
  LIMIT_PROVIDERS,
  LIMIT_RULES,
  LIMIT_WINDOWS,
  LIMIT_WINDOW_MINUTES,
  type LimitEstimate,
  type LimitModel,
  type LimitMonthlyValue,
  type LimitPlanRequest,
  type LimitProvider,
  type LimitReading,
  type LimitsResponse,
  type LimitUsage,
  type LimitWindow,
  type LimitWindowView,
} from "@holt/shared";
import type { Db } from "../db.js";
import { priceForRecord, type PriceCatalog, type UsageCostInput } from "../usage/prices.js";
import { utcMonthKey } from "../usage/store.js";
import { latestLimit, limitSettings, type LimitSnapshot } from "./store.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
type PricedUsage = {
  ts: number;
  model: string;
  tokens: number;
  cache: number;
  cost: number | null;
};

function readUsage(
  db: Db,
  catalog: PriceCatalog,
  provider: LimitProvider,
  from: number,
  until: number,
): PricedUsage[] {
  const rows = db
    .prepare(
      "SELECT ts, provider, model, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, " +
        "cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests FROM usage_events " +
        "WHERE provider = ? AND ts >= ? AND ts < ? ORDER BY ts, id",
    )
    .all(provider, from, until) as UsageCostInput[];
  return rows.map((row) => ({
    ts: row.ts,
    model: row.model,
    tokens:
      row.input_tokens +
      row.cache_write_5m_tokens +
      row.cache_write_1h_tokens +
      row.output_tokens +
      row.reasoning_tokens,
    cache: row.cache_read_tokens,
    cost: priceForRecord(catalog, row).costUsd,
  }));
}

class UsageTotal {
  private tokens = 0;
  private cache = 0;
  private cost = 0;
  private priced = 0;
  private unpriced = 0;

  add(row: PricedUsage): void {
    this.tokens += row.tokens;
    this.cache += row.cache;
    if (row.cost === null) {
      this.unpriced += 1;
    } else {
      this.cost += row.cost;
      this.priced += 1;
    }
  }

  value(): LimitUsage {
    return {
      tokens: this.tokens,
      cache_read_tokens: this.cache,
      cost_usd: this.priced === 0 && this.unpriced > 0 ? null : this.cost,
      unpriced: this.unpriced,
    };
  }
}

function summarize(rows: PricedUsage[]): LimitUsage {
  const totals = new UsageTotal();
  for (const row of rows) totals.add(row);
  return totals.value();
}

function quantile(sorted: number[], fraction: number): number {
  const index = (sorted.length - 1) * fraction;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low);
}

function distribution(values: number[]): LimitEstimate["tokens"] {
  if (values.length < LIMIT_RULES.minEstimateWindows) return null;
  const ordered = values.toSorted((a, b) => a - b);
  const median = quantile(ordered, 0.5);
  const q1 = quantile(ordered, 0.25);
  const q3 = quantile(ordered, 0.75);
  return { median, q1, q3, spread: median > 0 ? (q3 - q1) / median : null, samples: values.length };
}

function proxyFor(
  tokens: LimitEstimate["tokens"],
  dollars: LimitEstimate["dollars"],
): LimitEstimate["better_proxy"] {
  const tokenSpread = tokens?.spread ?? Infinity;
  const dollarSpread = dollars?.spread ?? Infinity;
  if (tokenSpread === dollarSpread) return null;
  return tokenSpread < dollarSpread ? "tokens" : "dollars";
}

function confidenceOf(
  value: NonNullable<LimitEstimate["tokens"]> | null,
  allDevicesRecent: boolean,
): LimitEstimate["confidence"] {
  if (value?.spread === null || value === null) return "low";
  if (
    allDevicesRecent &&
    value.samples >= LIMIT_RULES.highWindows &&
    value.spread <= LIMIT_RULES.highSpread
  ) {
    return "high";
  }
  if (value.samples >= LIMIT_RULES.mediumWindows && value.spread <= LIMIT_RULES.mediumSpread)
    return "medium";
  return "low";
}

function completedWindows(
  db: Db,
  provider: LimitProvider,
  window: LimitWindow,
  cutoff: number,
  now: number,
): Pick<LimitSnapshot, "observed_at" | "used_percent" | "resets_at" | "source">[] {
  return db
    .prepare(
      "SELECT observed_at, used_percent, resets_at, source FROM (" +
        "SELECT observed_at, used_percent, resets_at, source, " +
        "ROW_NUMBER() OVER (PARTITION BY resets_at ORDER BY observed_at DESC, id DESC) AS rank, " +
        "MAX(reset_inferred) OVER (PARTITION BY resets_at) AS inferred " +
        "FROM limit_snapshots WHERE provider = ? AND window = ? AND resets_at BETWEEN ? AND ? " +
        "AND observed_at BETWEEN resets_at * 1000 - window_minutes * 60000 AND resets_at * 1000" +
        ") WHERE rank = 1 AND inferred = 0 AND used_percent >= ? ORDER BY resets_at DESC",
    )
    .all(
      provider,
      window,
      Math.ceil(cutoff / 1_000),
      Math.floor(now / 1_000),
      LIMIT_RULES.minFinalPercent,
    ) as Pick<LimitSnapshot, "observed_at" | "used_percent" | "resets_at" | "source">[];
}

export function analyzeCompletedWindows(
  db: Db,
  catalog: PriceCatalog,
  provider: LimitProvider,
  window: LimitWindow,
  now: number,
  allDevicesRecent = false,
): { estimate: LimitEstimate; models: LimitModel[] } {
  const tokenRates: number[] = [];
  const dollarRates: number[] = [];
  const windows: LimitEstimate["windows"] = [];
  const modelRates = new Map<string, { tokens: number[]; dollars: number[] }>();
  const cutoff = now - LIMIT_RULES.estimateHistoryDays * DAY_MS;
  const duration = LIMIT_WINDOW_MINUTES[window] * MINUTE_MS;
  const knownModels = db
    .prepare(
      "SELECT DISTINCT model FROM usage_events WHERE provider = ? AND ts BETWEEN ? AND ? ORDER BY model",
    )
    .pluck()
    .all(provider, cutoff - duration, now) as string[];
  for (const model of knownModels) modelRates.set(model, { tokens: [], dollars: [] });

  for (const snapshot of completedWindows(db, provider, window, cutoff, now)) {
    const end = snapshot.resets_at * 1_000;
    const rows = readUsage(db, catalog, provider, end - duration, end);
    const last = rows.at(-1);
    if (
      last === undefined ||
      snapshot.observed_at < last.ts ||
      snapshot.observed_at - last.ts > LIMIT_RULES.maxUsageGapMs
    )
      continue;

    const usage = summarize(rows);
    const priced = usage.cost_usd !== null && usage.unpriced === 0;
    windows.push({ ...snapshot, priced });
    tokenRates.push(usage.tokens / snapshot.used_percent);
    if (!priced || usage.cost_usd === null) continue;
    dollarRates.push(usage.cost_usd / snapshot.used_percent);
    if (usage.cost_usd <= 0) continue;

    const costByModel = new Map<string, number>();
    for (const row of rows) {
      costByModel.set(row.model, (costByModel.get(row.model) ?? 0) + (row.cost ?? 0));
    }
    for (const [model, cost] of costByModel) {
      const share = cost / usage.cost_usd;
      if (share < LIMIT_RULES.modelShare - Number.EPSILON) continue;
      const rates = modelRates.get(model)!;
      rates.tokens.push((usage.tokens * 100) / snapshot.used_percent);
      rates.dollars.push((usage.cost_usd * 100) / snapshot.used_percent);
    }
  }

  const tokens = distribution(tokenRates);
  const dollars = distribution(dollarRates);
  const betterProxy = proxyFor(tokens, dollars);
  const confidence = confidenceOf(
    betterProxy === "dollars" ? dollars : (tokens ?? dollars),
    allDevicesRecent,
  );

  return {
    estimate: { windows, tokens, dollars, better_proxy: betterProxy, confidence },
    models: [...modelRates].map(([model, rates]) => ({
      model,
      windows: rates.tokens.length,
      tokens: distribution(rates.tokens)?.median ?? null,
      cost_usd: distribution(rates.dollars)?.median ?? null,
    })),
  };
}

function cumulative(
  rows: PricedUsage[],
  start: number,
  end: number,
): LimitWindowView["cumulative_usage"] {
  const totals = new UsageTotal();
  const points = [{ ts: start, ...totals.value() }];
  const interval = (end - start) / 120;
  let previousBucket = -1;
  for (const row of rows) {
    const bucket = Math.floor((row.ts - start) / interval);
    totals.add(row);
    const point = { ts: row.ts, ...totals.value() };
    if (bucket === previousBucket) {
      points[points.length - 1] = point;
    } else {
      points.push(point);
      previousBucket = bucket;
    }
  }
  return points;
}

export function projectRunway(
  readings: readonly LimitReading[],
  now: number,
  end: number,
): number | null {
  const last = readings.at(-1);
  if (last === undefined || now - last.observed_at > LIMIT_RULES.alertFreshForMs) return null;
  if (last.used_percent >= 100) return last.observed_at;
  // A decrease can indicate a change in how the provider counts. Start again there.
  let start = readings[0]!;
  for (let index = 1; index < readings.length; index += 1) {
    if (readings[index]!.used_percent < readings[index - 1]!.used_percent) start = readings[index]!;
  }
  const elapsed = last.observed_at - start.observed_at;
  const increase = last.used_percent - start.used_percent;
  if (elapsed <= 0 || increase <= 0) return null;
  const projected = Math.ceil(last.observed_at + ((100 - last.used_percent) * elapsed) / increase);
  return projected >= now && projected < end ? projected : null;
}

function windowView(
  db: Db,
  catalog: PriceCatalog,
  provider: LimitProvider,
  window: LimitWindow,
  now: number,
): LimitWindowView {
  const snapshot = latestLimit(db, provider, window);
  const reset = snapshot === undefined ? null : snapshot.resets_at * 1_000;
  const active = snapshot !== undefined && reset !== null && reset > now;
  const end = active ? reset : now;
  const start = Math.max(0, end - LIMIT_WINDOW_MINUTES[window] * MINUTE_MS);
  const readings = active
    ? (db
        .prepare(
          "SELECT observed_at, used_percent, source FROM limit_snapshots WHERE provider = ? AND window = ? " +
            "AND resets_at = ? AND observed_at BETWEEN ? AND ? ORDER BY observed_at, id",
        )
        .all(provider, window, snapshot.resets_at, start, now) as LimitReading[])
    : [];
  const latest = readings.at(-1) ?? null;
  const rows = readUsage(db, catalog, provider, start, Math.min(end, now + 1));
  return {
    provider,
    window,
    start,
    end,
    latest,
    last_reset_at: !active && snapshot !== undefined ? snapshot.resets_at : null,
    reset_inferred: active && snapshot.reset_inferred === 1,
    readings,
    cumulative_usage: end > start ? cumulative(rows, start, end) : [],
    usage: summarize(rows),
    runway_at: active ? projectRunway(readings, now, end) : null,
    ...analyzeCompletedWindows(db, catalog, provider, window, now),
  };
}

function monthValue(
  cost: number | null,
  unpriced: number,
  price: number | null,
  elapsedFraction: number | null,
): LimitMonthlyValue {
  const projected = cost !== null && elapsedFraction !== null ? cost / elapsedFraction : null;
  return {
    cost_usd: cost,
    unpriced,
    plan_usd: price,
    projected_usd: projected,
    ratio: cost !== null && price !== null && price > 0 ? cost / price : null,
    projected_ratio: projected !== null && price !== null && price > 0 ? projected / price : null,
  };
}

export function queryMonthlyValue(
  db: Db,
  catalog: PriceCatalog,
  now: number,
): LimitsResponse["monthly"] {
  const month = utcMonthKey(now);
  const monthStart = Date.parse(`${month}-01T00:00:00Z`);
  const nextMonth = new Date(monthStart);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const elapsed = now - monthStart;
  const projectionDeferred = elapsed < DAY_MS;
  const fraction = projectionDeferred ? null : elapsed / (nextMonth.getTime() - monthStart);
  const date = new Date(now).toISOString().slice(0, 10);
  const planQuery = db.prepare(
    "SELECT provider, name, price_usd, effective_date FROM plans WHERE provider = ? AND effective_date <= ? " +
      "ORDER BY effective_date DESC LIMIT 1",
  );
  const overall = new UsageTotal();
  const providers = LIMIT_PROVIDERS.map((provider) => {
    const plan = planQuery.get(provider, date) as LimitPlanRequest | undefined;
    const rows = readUsage(db, catalog, provider, monthStart, now + 1);
    for (const row of rows) overall.add(row);
    const usage = summarize(rows);
    return {
      provider,
      plan: plan ?? null,
      ...monthValue(usage.cost_usd, usage.unpriced, plan?.price_usd ?? null, fraction),
    };
  });
  const plans = providers.every((entry) => entry.plan_usd !== null)
    ? providers.reduce((sum, entry) => sum + (entry.plan_usd ?? 0), 0)
    : null;
  const total = overall.value();
  return {
    month,
    projection_deferred: projectionDeferred,
    providers,
    total: monthValue(total.cost_usd, total.unpriced, plans, fraction),
  };
}

export function queryLimits(db: Db, catalog: PriceCatalog, now: number): LimitsResponse {
  return {
    windows: LIMIT_PROVIDERS.flatMap((provider) =>
      LIMIT_WINDOWS.map((window) => windowView(db, catalog, provider, window, now)),
    ),
    settings: LIMIT_PROVIDERS.flatMap((provider) =>
      LIMIT_WINDOWS.map((window) => limitSettings(db, provider, window)),
    ),
    monthly: queryMonthlyValue(db, catalog, now),
  };
}
