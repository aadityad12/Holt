import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

z.config({ jitless: true });

const REPO_PRICES_PATH = fileURLToPath(new URL("../../../prices/models.toml", import.meta.url));
const LOCAL_PRICES_PATH = fileURLToPath(new URL("../../prices/models.toml", import.meta.url));
export const DEFAULT_PRICES_PATH = existsSync(REPO_PRICES_PATH)
  ? REPO_PRICES_PATH
  : LOCAL_PRICES_PATH;

export const STALE_PRICES_DAYS = 90;
const MS_PER_DAY = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MODEL_ID_RE = /^[A-Za-z0-9._:/@-]{1,100}$/;

export function isValidIsoDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

const nonNegativePrice = z.number().finite().nonnegative();
const isoDateString = z
  .string()
  .refine(isValidIsoDate, { error: "must be a valid YYYY-MM-DD calendar date" });

const rawModelPriceSchema = z.strictObject({
  provider: z.enum(["claude", "codex", "gemini"]),
  id: z.string().regex(MODEL_ID_RE),
  aliases: z.array(z.string().regex(MODEL_ID_RE)).default([]),
  service_tier: z.enum(["standard", "priority", "batch", "flex", "scale", "fast"]),
  effective_from: isoDateString,
  effective_to: isoDateString.optional(),
  input_per_mtok: nonNegativePrice,
  output_per_mtok: nonNegativePrice,
  cache_write_5m_per_mtok: nonNegativePrice.optional(),
  cache_write_1h_per_mtok: nonNegativePrice.optional(),
  cache_read_per_mtok: nonNegativePrice.optional(),
  reasoning_per_mtok: nonNegativePrice.optional(),
  web_search_per_1000: nonNegativePrice.optional(),
  source: z.string().trim().min(1),
  checked: isoDateString,
});

const rawPricesFileSchema = z.strictObject({
  schema: z.literal(1),
  version: z.number().int().positive(),
  model: z.array(rawModelPriceSchema).min(1),
});

export type ModelPriceEntry = z.infer<typeof rawModelPriceSchema>;

export interface PriceCatalog {
  readonly schema: 1;
  readonly version: number;
  readonly hash: string;
  readonly newestChecked: string;
  readonly oldestChecked: string;
  readonly models: readonly ModelPriceEntry[];
}

export interface UsagePriceResult {
  readonly priceStatus: "known" | "unknown";
  readonly costUsd: number | null;
}

export interface UsageCostInput {
  readonly ts: number;
  readonly provider: string;
  readonly model: string;
  readonly service_tier: string;
  readonly input_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_write_5m_tokens: number;
  readonly cache_write_1h_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly web_search_requests: number;
}

/**
 * Parses and validates a pricing TOML payload, rejecting missing metadata,
 * invalid dates, negative prices, and overlapping effective date ranges.
 */
export function parsePriceCatalog(tomlText: string): PriceCatalog {
  const parsedToml = parseToml(tomlText);
  const parsed = rawPricesFileSchema.parse(parsedToml);

  const rangesByKey = new Map<string, { from: string; to: string; label: string }[]>();
  let newestChecked = "";
  let oldestChecked = "";

  for (const entry of parsed.model) {
    if (entry.effective_to !== undefined && entry.effective_to < entry.effective_from) {
      throw new Error(
        `effective_to (${entry.effective_to}) is before effective_from (${entry.effective_from}) for ${entry.provider}/${entry.id}`,
      );
    }
    if (entry.checked > newestChecked) {
      newestChecked = entry.checked;
    }
    if (oldestChecked === "" || entry.checked < oldestChecked) {
      oldestChecked = entry.checked;
    }

    const names = [entry.id, ...entry.aliases];
    const seenInEntry = new Set<string>();
    for (const name of names) {
      if (seenInEntry.has(name)) {
        throw new Error(`duplicate alias ${name} in entry ${entry.provider}/${entry.id}`);
      }
      seenInEntry.add(name);

      const key = `${entry.provider}\0${name}\0${entry.service_tier}`;
      const from = entry.effective_from;
      const to = entry.effective_to ?? "9999-12-31";
      const existing = rangesByKey.get(key) ?? [];
      for (const prev of existing) {
        if (from <= prev.to && prev.from <= to) {
          throw new Error(
            `overlapping effective date ranges for (${entry.provider}, ${name}, ${entry.service_tier}): [${prev.from}, ${prev.to}] and [${from}, ${to}]`,
          );
        }
      }
      existing.push({ from, to, label: entry.id });
      rangesByKey.set(key, existing);
    }
  }

  const hash = createHash("sha256").update(tomlText, "utf8").digest("hex").slice(0, 12);
  return {
    schema: 1,
    version: parsed.version,
    hash,
    newestChecked,
    oldestChecked,
    models: parsed.model,
  };
}

export function loadPriceCatalog(filePath: string = DEFAULT_PRICES_PATH): PriceCatalog {
  const text = readFileSync(filePath, "utf8");
  return parsePriceCatalog(text);
}

export function isPriceCatalogStale(catalog: PriceCatalog, nowMs: number = Date.now()): boolean {
  const checkedMs = Date.parse(`${catalog.oldestChecked}T00:00:00Z`);
  if (!Number.isFinite(checkedMs)) {
    return true;
  }
  return nowMs - checkedMs > STALE_PRICES_DAYS * MS_PER_DAY;
}

export function priceMetadata(
  catalog: PriceCatalog,
  nowMs: number = Date.now(),
): {
  version: number;
  hash: string;
  newest_checked: string;
  oldest_checked: string;
  stale: boolean;
} {
  return {
    version: catalog.version,
    hash: catalog.hash,
    newest_checked: catalog.newestChecked,
    oldest_checked: catalog.oldestChecked,
    stale: isPriceCatalogStale(catalog, nowMs),
  };
}

const catalogIndexCache = new WeakMap<PriceCatalog, Map<string, ModelPriceEntry[]>>();

function indexOfCatalog(catalog: PriceCatalog): Map<string, ModelPriceEntry[]> {
  let index = catalogIndexCache.get(catalog);
  if (index !== undefined) return index;
  index = new Map<string, ModelPriceEntry[]>();
  for (const entry of catalog.models) {
    for (const name of [entry.id, ...entry.aliases]) {
      const key = `${entry.provider}\0${name}\0${entry.service_tier}`;
      let list = index.get(key);
      if (list === undefined) {
        list = [];
        index.set(key, list);
      }
      list.push(entry);
    }
  }
  catalogIndexCache.set(catalog, index);
  return index;
}

function findMatchingEntry(
  catalog: PriceCatalog,
  provider: string,
  model: string,
  serviceTier: string,
  utcDate: string,
): ModelPriceEntry | undefined {
  const candidates = indexOfCatalog(catalog).get(`${provider}\0${model}\0${serviceTier}`);
  if (candidates === undefined) {
    return undefined;
  }
  for (const entry of candidates) {
    if (utcDate < entry.effective_from) {
      continue;
    }
    if (entry.effective_to !== undefined && utcDate > entry.effective_to) {
      continue;
    }
    return entry;
  }
  return undefined;
}

/**
 * Computes the API-equivalent cost in USD at read time for a normalized usage record.
 * Never guesses from a similar model name and returns unknown whenever any nonzero
 * token bucket lacks an explicit rate.
 */
export function priceForRecord(catalog: PriceCatalog, record: UsageCostInput): UsagePriceResult {
  if (!Number.isFinite(record.ts) || record.ts < 0) {
    return { priceStatus: "unknown", costUsd: null };
  }
  const utcDate = new Date(record.ts).toISOString().slice(0, 10);
  const entry = findMatchingEntry(
    catalog,
    record.provider,
    record.model,
    record.service_tier,
    utcDate,
  );
  if (entry === undefined) {
    return { priceStatus: "unknown", costUsd: null };
  }

  if (record.cache_read_tokens > 0 && entry.cache_read_per_mtok === undefined) {
    return { priceStatus: "unknown", costUsd: null };
  }
  if (record.cache_write_5m_tokens > 0 && entry.cache_write_5m_per_mtok === undefined) {
    return { priceStatus: "unknown", costUsd: null };
  }
  if (record.cache_write_1h_tokens > 0 && entry.cache_write_1h_per_mtok === undefined) {
    return { priceStatus: "unknown", costUsd: null };
  }
  if (record.web_search_requests > 0 && entry.web_search_per_1000 === undefined) {
    return { priceStatus: "unknown", costUsd: null };
  }

  const reasoningRate = entry.reasoning_per_mtok ?? entry.output_per_mtok;
  const costUsd =
    (record.input_tokens * entry.input_per_mtok +
      record.cache_read_tokens * (entry.cache_read_per_mtok ?? 0) +
      record.cache_write_5m_tokens * (entry.cache_write_5m_per_mtok ?? 0) +
      record.cache_write_1h_tokens * (entry.cache_write_1h_per_mtok ?? 0) +
      record.output_tokens * entry.output_per_mtok +
      record.reasoning_tokens * reasoningRate) /
      1_000_000 +
    (record.web_search_requests * (entry.web_search_per_1000 ?? 0)) / 1_000;

  return { priceStatus: "known", costUsd };
}
