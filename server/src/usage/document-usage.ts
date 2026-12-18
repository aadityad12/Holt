import { z } from "zod";
import type { Db } from "../db.js";
import { extractedUsageRecordSchema, MAX_TOKEN_VALUE, type UsageIngestSummary } from "./ingest.js";
import type { PriceCatalog } from "./prices.js";
import { prepareUsageUpsert } from "./store.js";

const tokenCount = z.number().int().nonnegative().lt(MAX_TOKEN_VALUE);
const modelUsageSchema = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  thinkingTokens: tokenCount.optional(),
  cacheReadInputTokens: tokenCount,
  cacheCreationInputTokens: tokenCount,
  cacheCreationEphemeral5mInputTokens: tokenCount.optional(),
  cacheCreationEphemeral1hInputTokens: tokenCount.optional(),
  webSearchRequests: tokenCount.optional(),
});
const cacheSplitSchema = z.object({
  ephemeral_5m_input_tokens: tokenCount.optional(),
  ephemeral_1h_input_tokens: tokenCount.optional(),
});
const resultSchema = z.object({
  session_id: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  usage: z
    .object({
      service_tier: z.unknown().optional(),
      speed: z.unknown().optional(),
      cache_creation: cacheSplitSchema.optional().catch(undefined),
    })
    .nullish(),
  modelUsage: z.record(z.string(), z.unknown()),
});

/** Records only final-result counters. The raw result and document text are never stored here. */
export function recordDocumentUsage(
  db: Db,
  catalog: PriceCatalog,
  app: string,
  result: unknown,
  ts = Date.now(),
): UsageIngestSummary | undefined {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(app)) return;
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) return;
  const session = parsed.data.session_id.toLowerCase();
  const usage = parsed.data.usage;
  const rawTier = usage?.speed === "fast" ? "fast" : usage?.service_tier;
  const tier = extractedUsageRecordSchema.shape.service_tier.safeParse(
    rawTier === "" ? "standard" : (rawTier ?? "standard"),
  );
  const models = Object.entries(parsed.data.modelUsage);
  // The result's cache split is a run total, so it can only be attributed to a single model.
  const runSplit = models.length === 1 ? usage?.cache_creation : undefined;
  const upsert = prepareUsageUpsert(db, catalog);
  const deltas = db
    .transaction(() => {
      const entries: UsageIngestSummary["deltas"] = [];
      for (const [model, rawCounts] of models) {
        const modelUsage = modelUsageSchema.safeParse(rawCounts);
        if (!modelUsage.success) continue;
        const counts = modelUsage.data;
        const thinking = counts.thinkingTokens ?? 0;
        let cache5m = counts.cacheCreationEphemeral5mInputTokens ?? 0;
        let cache1h = counts.cacheCreationEphemeral1hInputTokens ?? 0;
        if (
          counts.cacheCreationEphemeral5mInputTokens === undefined &&
          counts.cacheCreationEphemeral1hInputTokens === undefined &&
          runSplit !== undefined
        ) {
          const run5m = runSplit.ephemeral_5m_input_tokens ?? 0;
          const run1h = runSplit.ephemeral_1h_input_tokens ?? 0;
          if (run5m + run1h === counts.cacheCreationInputTokens) {
            cache5m = run5m;
            cache1h = run1h;
          }
        }
        const unsplitCache = counts.cacheCreationInputTokens - cache5m - cache1h;
        if (unsplitCache < 0) continue;
        // Same convention as the log extractor: thinking larger than output was counted separately.
        const visibleOutput =
          thinking > counts.outputTokens ? counts.outputTokens : counts.outputTokens - thinking;

        const record = extractedUsageRecordSchema.safeParse({
          ts,
          provider: "claude",
          model,
          native_session_id: session,
          dedupe_id: `document:${session}:${model}`,
          service_tier: tier.success ? tier.data : "unknown",
          input_tokens: counts.inputTokens,
          cache_read_tokens: counts.cacheReadInputTokens,
          cache_write_5m_tokens: cache5m + unsplitCache,
          cache_write_1h_tokens: cache1h,
          output_tokens: visibleOutput,
          reasoning_tokens: thinking,
          web_search_requests: counts.webSearchRequests ?? 0,
          cache_split_assumed: unsplitCache > 0,
          parser_version: 1,
        });
        if (!record.success) continue;
        const delta = upsert(record.data, null, app);
        if (delta !== undefined) entries.push(delta);
      }
      return entries;
    })
    .immediate();
  if (deltas.length === 0) return;
  return {
    sessionId: session,
    providerGroup: "claude",
    skippedUnparsed: 0,
    skippedUnknownShape: 0,
    ingestedAtSeconds: ts / 1000,
    deltas,
  };
}
