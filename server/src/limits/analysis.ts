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
import { unattendedSettings } from "../sessions/unattended.js";
import { listUsageDevices } from "../usage/push.js";
import { priceForRecord, type PriceCatalog, type UsageCostInput } from "../usage/prices.js";
import { utcMonthKey } from "../usage/store.js";
import { latestLimit, limitSettings, type LimitSnapshot } from "./store.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** More than every completed window of 90 days, for both providers and durations. */
const MAX_CACHED_WINDOWS = 1_024;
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

  copy(): UsageTotal {
    return Object.assign(new UsageTotal(), this);
  }

  merge(other: UsageTotal): void {
    this.tokens += other.tokens;
    this.cache += other.cache;
    this.cost += other.cost;
    this.priced += other.priced;
    this.unpriced += other.unpriced;
  }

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

/** The usage of one completed window, which is all of its analysis that reads usage history. */
interface WindowUsage {
  revision: number;
  last_ts: number | null;
  usage: LimitUsage;
  cost_by_model: [string, number][];
}

/** A value computed from the usage of whole hours [from, until). */
interface SpanEntry {
  from: number;
  until: number;
  revision: number;
  value: unknown;
}

interface HistoryCache {
  catalogHash: string;
  windows: Map<string, WindowUsage>;
  spans: Map<string, SpanEntry>;
}

const historyCaches = new WeakMap<Db, HistoryCache>();

/** Counts the history reads the cache could not answer, for tests. */
export const limitHistoryStats = { reads: 0 };

function historyCache(db: Db, catalog: PriceCatalog): HistoryCache {
  let cache = historyCaches.get(db);
  if (cache?.catalogHash !== catalog.hash) {
    cache = { catalogHash: catalog.hash, windows: new Map(), spans: new Map() };
    historyCaches.set(db, cache);
  }
  return cache;
}

/**
 * Sums the usage revisions of the hours a window covers. Revisions only grow, and every insert,
 * update or delete of a usage row raises one, so an unchanged sum means unchanged usage.
 */
function revisionReader(db: Db, provider: LimitProvider, from: number, until: number) {
  const rows = db
    .prepare(
      "SELECT hour, revision FROM usage_revisions WHERE provider = ? AND hour BETWEEN ? AND ?",
    )
    .all(provider, Math.floor(from / HOUR_MS), Math.floor(until / HOUR_MS)) as {
    hour: number;
    revision: number;
  }[];
  const revisions = new Map(rows.map((row) => [row.hour, row.revision]));
  return (start: number, end: number): number => {
    let total = 0;
    for (let hour = Math.floor(start / HOUR_MS); hour <= Math.floor((end - 1) / HOUR_MS); hour += 1)
      total += revisions.get(hour) ?? 0;
    return total;
  };
}

type RevisionOf = (start: number, end: number) => number;

/** Reuses a value for whole hours of usage until those hours change or the span moves. */
function cachedSpan<T>(
  cache: HistoryCache,
  key: string,
  revisionOf: RevisionOf,
  from: number,
  until: number,
  compute: () => T,
): T {
  const revision = revisionOf(from, until);
  const cached = cache.spans.get(key);
  if (cached?.from === from && cached.until === until && cached.revision === revision)
    return cached.value as T;
  limitHistoryStats.reads += 1;
  const value = compute();
  cache.spans.set(key, { from, until, revision, value });
  return value;
}

type FinalReading = Pick<LimitSnapshot, "observed_at" | "used_percent" | "resets_at" | "source">;

/** The last reading of each confirmed window that reset within [cutoff, now]. */
function completedWindows(
  db: Db,
  cache: HistoryCache,
  provider: LimitProvider,
  window: LimitWindow,
  cutoff: number,
  now: number,
): FinalReading[] {
  const from = Math.ceil(cutoff / 1_000);
  const until = Math.floor(now / 1_000);
  // Readings since the start of the cutoff's UTC day, so the cache moves once a day.
  const since = Math.floor(from / 86_400) * 86_400;
  const revision =
    (db
      .prepare("SELECT revision FROM limit_snapshot_revisions WHERE provider = ? AND window = ?")
      .pluck()
      .get(provider, window) as number | undefined) ?? 0;
  const finals = cachedSpan(
    cache,
    `${provider}:${window}:readings`,
    () => revision,
    since,
    since,
    () =>
      db
        .prepare(
          "SELECT observed_at, used_percent, resets_at, source FROM (" +
            "SELECT observed_at, used_percent, resets_at, source, " +
            "ROW_NUMBER() OVER (PARTITION BY resets_at ORDER BY observed_at DESC, id DESC) AS rank, " +
            // One confirming reading confirms the whole window.
            "MIN(reset_inferred) OVER (PARTITION BY resets_at) AS inferred " +
            "FROM limit_snapshots WHERE provider = ? AND window = ? AND resets_at >= ? " +
            "AND observed_at BETWEEN resets_at * 1000 - window_minutes * 60000 AND resets_at * 1000" +
            ") WHERE rank = 1 AND inferred = 0 AND used_percent >= ? ORDER BY resets_at DESC",
        )
        .all(provider, window, since, LIMIT_RULES.minFinalPercent) as FinalReading[],
  );
  return finals.filter((final) => final.resets_at >= from && final.resets_at <= until);
}

function distinctModels(db: Db, provider: LimitProvider, from: number, until: number): string[] {
  return db
    .prepare("SELECT DISTINCT model FROM usage_events WHERE provider = ? AND ts >= ? AND ts < ?")
    .pluck()
    .all(provider, from, until) as string[];
}

/** Models with usage in [from, until), with the whole hours between cached. */
function modelsBetween(
  db: Db,
  cache: HistoryCache,
  key: string,
  revisionOf: RevisionOf,
  provider: LimitProvider,
  from: number,
  until: number,
): string[] {
  const firstHour = Math.min(Math.ceil(from / HOUR_MS) * HOUR_MS, until);
  const lastHour = Math.max(Math.floor(until / HOUR_MS) * HOUR_MS, firstHour);
  const models = new Set([
    ...distinctModels(db, provider, from, firstHour),
    ...cachedSpan(cache, key, revisionOf, firstHour, lastHour, () =>
      distinctModels(db, provider, firstHour, lastHour),
    ),
    ...distinctModels(db, provider, lastHour, until),
  ]);
  return [...models].sort();
}

function readWindowUsage(
  db: Db,
  catalog: PriceCatalog,
  provider: LimitProvider,
  start: number,
  end: number,
  revision: number,
): WindowUsage {
  limitHistoryStats.reads += 1;
  const rows = readUsage(db, catalog, provider, start, end);
  const costByModel = new Map<string, number>();
  for (const row of rows) {
    costByModel.set(row.model, (costByModel.get(row.model) ?? 0) + (row.cost ?? 0));
  }
  return {
    revision,
    last_ts: rows.at(-1)?.ts ?? null,
    usage: summarize(rows),
    cost_by_model: [...costByModel],
  };
}

/**
 * Completed windows don't change after they reset, so their usage is cached per database, keyed
 * by the window and the revision of its hours. The final readings are cached until any reading
 * for this provider and window changes. A new price catalog starts a new cache.
 */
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
  const cache = historyCache(db, catalog);
  const prefix = `${provider}:${window}:`;
  const revisionOf = revisionReader(db, provider, cutoff - duration, now);
  const knownModels = modelsBetween(
    db,
    cache,
    `${prefix}models`,
    revisionOf,
    provider,
    cutoff - duration,
    now + 1,
  );
  for (const model of knownModels) modelRates.set(model, { tokens: [], dollars: [] });

  const current = new Set<string>();
  const completed = completedWindows(db, cache, provider, window, cutoff, now);
  for (const snapshot of completed) {
    const end = snapshot.resets_at * 1_000;
    const key = `${prefix}${snapshot.resets_at}`;
    const revision = revisionOf(end - duration, end);
    let cached = cache.windows.get(key);
    if (cached?.revision !== revision) {
      cached = readWindowUsage(db, catalog, provider, end - duration, end, revision);
      cache.windows.delete(key);
      cache.windows.set(key, cached);
    }
    current.add(key);
    const { last_ts: lastTs, usage } = cached;
    if (
      lastTs === null ||
      snapshot.observed_at < lastTs ||
      snapshot.observed_at - lastTs > LIMIT_RULES.maxUsageGapMs
    )
      continue;

    const priced = usage.cost_usd !== null && usage.unpriced === 0;
    windows.push({ ...snapshot, priced });
    tokenRates.push(usage.tokens / snapshot.used_percent);
    if (!priced || usage.cost_usd === null) continue;
    dollarRates.push(usage.cost_usd / snapshot.used_percent);
    if (usage.cost_usd <= 0) continue;

    for (const [model, cost] of cached.cost_by_model) {
      const share = cost / usage.cost_usd;
      if (share < LIMIT_RULES.modelShare - Number.EPSILON) continue;
      const rates = modelRates.get(model)!;
      rates.tokens.push((usage.tokens * 100) / snapshot.used_percent);
      rates.dollars.push((usage.cost_usd * 100) / snapshot.used_percent);
    }
  }
  for (const key of cache.windows.keys()) {
    if (key.startsWith(prefix) && !current.has(key)) cache.windows.delete(key);
  }
  for (const key of cache.windows.keys()) {
    if (cache.windows.size <= MAX_CACHED_WINDOWS) break;
    cache.windows.delete(key);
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
  allDevicesRecent = false,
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
    ...analyzeCompletedWindows(db, catalog, provider, window, now, allDevicesRecent),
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
  const cache = historyCache(db, catalog);
  const lastHour = Math.max(Math.floor(now / HOUR_MS) * HOUR_MS, monthStart);
  const overall = new UsageTotal();
  const providers = LIMIT_PROVIDERS.map((provider) => {
    const plan = planQuery.get(provider, date) as LimitPlanRequest | undefined;
    const revisionOf = revisionReader(db, provider, monthStart, now);
    const totals = cachedSpan(cache, `${provider}:month`, revisionOf, monthStart, lastHour, () => {
      const hours = new UsageTotal();
      for (const row of readUsage(db, catalog, provider, monthStart, lastHour)) hours.add(row);
      return hours;
    }).copy();
    for (const row of readUsage(db, catalog, provider, lastHour, now + 1)) totals.add(row);
    overall.merge(totals);
    const usage = totals.value();
    return {
      provider,
      plan: plan ?? null,
      ...monthValue(usage.cost_usd, usage.unpriced, plan?.price_usd ?? null, fraction),
    };
  });
  const relevant = providers.filter(
    (entry) =>
      entry.plan_usd !== null ||
      (entry.cost_usd !== null && entry.cost_usd > 0) ||
      entry.unpriced > 0,
  );
  const plans =
    relevant.length > 0 && relevant.every((entry) => entry.plan_usd !== null)
      ? relevant.reduce((sum, entry) => sum + (entry.plan_usd ?? 0), 0)
      : null;
  const total = overall.value();
  return {
    month,
    projection_deferred: projectionDeferred,
    providers,
    total: monthValue(total.cost_usd, total.unpriced, plans, fraction),
  };
}

/**
 * The devices that push usage (#36), and whether every one of them pushed
 * recently. A revoked device counts only while its last push is recent. With no such device Holt can't tell whether usage happened
 * elsewhere, so the answer is false.
 */
function pushDevices(db: Db, now: number): NonNullable<LimitsResponse["devices"]> {
  return listUsageDevices(db, now)
    .devices.filter((device) => !(device.revoked && device.stale))
    .map((device) => ({
      label: device.label,
      last_push_at: device.last_push_at,
      recent: !device.stale,
    }));
}

export function queryLimits(db: Db, catalog: PriceCatalog, now: number): LimitsResponse {
  const devices = pushDevices(db, now);
  const allDevicesRecent = devices.length > 0 && devices.every((device) => device.recent);
  return {
    windows: LIMIT_PROVIDERS.flatMap((provider) =>
      LIMIT_WINDOWS.map((window) =>
        windowView(db, catalog, provider, window, now, allDevicesRecent),
      ),
    ),
    devices,
    settings: LIMIT_PROVIDERS.flatMap((provider) =>
      LIMIT_WINDOWS.map((window) => limitSettings(db, provider, window)),
    ),
    unattended: unattendedSettings(db),
    monthly: queryMonthlyValue(db, catalog, now),
  };
}
