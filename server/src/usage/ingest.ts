import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Db } from "../db.js";
import { extractedLimitSchema, storeCodexLimits, type LimitSnapshot } from "../limits/store.js";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";
import { priceForRecord, type PriceCatalog } from "./prices.js";

z.config({ jitless: true });

export const USAGE_POLL_INTERVAL_MS = 5_000;
export const USAGE_POST_EXIT_WINDOW_MS = 30_000;
export const USAGE_READ_TIMEOUT_MS = 15_000;
export const USAGE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_USAGE_CURSOR_BYTES = 256;
export const MAX_TOKEN_VALUE = 1_000_000_000;
export const MAX_USAGE_TS_MS = 253_402_300_799_999;

const ID8_RE = /^[0-9a-f]{8}$/;
const MODEL_RE = /^[A-Za-z0-9._:/@-]{1,100}$/;
const MAX_ERROR_CHARS = 200;

export const extractedUsageRecordSchema = z.strictObject({
  ts: z.number().int().min(0).max(MAX_USAGE_TS_MS),
  provider: z.enum(["claude", "codex"]),
  model: z.string().regex(MODEL_RE),
  native_session_id: z.string().min(1).max(100),
  dedupe_id: z.string().min(1).max(200),
  service_tier: z.enum(["standard", "priority", "batch", "flex", "scale", "fast", "unknown"]),
  input_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  cache_read_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  cache_write_5m_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  cache_write_1h_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  output_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  reasoning_tokens: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  web_search_requests: z.number().int().nonnegative().lt(MAX_TOKEN_VALUE),
  cache_split_assumed: z.boolean(),
  parser_version: z.number().int().positive(),
});

export type ExtractedUsageRecord = z.infer<typeof extractedUsageRecordSchema>;

export const usageReadOutputSchema = z
  .strictObject({
    records: z.array(extractedUsageRecordSchema),
    limits: z.array(extractedLimitSchema).optional(),
    cursor: z
      .string()
      .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_USAGE_CURSOR_BYTES, {
        error: "cursor exceeds 256 bytes",
      }),
    skipped_unparsed: z.number().int().nonnegative(),
    skipped_unknown_shape: z.number().int().nonnegative(),
  })
  .refine((value) => value.records.length + (value.limits?.length ?? 0) <= 5_000);

export type UsageReadOutput = z.infer<typeof usageReadOutputSchema>;

export interface UsageReader {
  readUsage(id8: string, cursor: string): Promise<unknown>;
}

export type UsageExecFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

const defaultExecFile: UsageExecFn = async (file, args, options) => {
  const { stdout } = await promisify(execFile)(file, [...args], { ...options, encoding: "utf8" });
  return { stdout };
};

export function createAgentctlUsageReader(options: { execFile?: UsageExecFn } = {}): UsageReader {
  const exec = options.execFile ?? defaultExecFile;
  return {
    async readUsage(id8, cursor) {
      if (!ID8_RE.test(id8)) {
        throw new Error("bad session id");
      }
      if (Buffer.byteLength(cursor, "utf8") > MAX_USAGE_CURSOR_BYTES) {
        throw new Error("cursor exceeds 256 bytes");
      }
      const { stdout } = await exec(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, "usage-read", id8, cursor],
        {
          timeout: USAGE_READ_TIMEOUT_MS,
          maxBuffer: USAGE_MAX_OUTPUT_BYTES,
          env: { PATH: "/usr/bin:/bin" },
        },
      );
      return JSON.parse(stdout) as unknown;
    },
  };
}

export interface UsageIngestEventDelta {
  provider: "claude" | "codex";
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number | null;
  unpriced_delta: number;
}

export interface UsageIngestSummary {
  sessionId: string;
  providerGroup: "claude" | "codex" | "unknown";
  skippedUnparsed: number;
  skippedUnknownShape: number;
  ingestedAtSeconds: number;
  deltas: UsageIngestEventDelta[];
}

export interface UsageCollectorOptions {
  db: Db;
  reader: UsageReader;
  catalog: PriceCatalog;
  onIngest?: (summary: UsageIngestSummary) => void;
  onLimits?: (snapshots: readonly LimitSnapshot[]) => void;
  logger?: { warn: (fields: object, message: string) => void };
  now?: () => number;
  pollIntervalMs?: number;
}

interface SessionCandidateRow {
  id: string;
  provider: string;
  status: string;
  ended_at: string | null;
}

interface ExistingEventRow {
  ts: number;
  model: string;
  service_tier: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  web_search_requests: number;
}

function safeErrorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactText(raw)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

function providerGroupOf(providerName: string): "claude" | "codex" | "unknown" {
  const lower = providerName.toLowerCase();
  if (lower.includes("claude")) {
    return "claude";
  }
  if (lower.includes("codex")) {
    return "codex";
  }
  return "unknown";
}

function id8Of(sessionId: string): string | undefined {
  if (!sessionId.startsWith("holt-")) {
    return undefined;
  }
  const id8 = sessionId.slice("holt-".length);
  return ID8_RE.test(id8) ? id8 : undefined;
}

export class UsageCollector {
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(private readonly options: UsageCollectorOptions) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? USAGE_POLL_INTERVAL_MS;
  }

  start(): void {
    if (this.timer !== undefined) {
      return;
    }
    this.timer = setInterval(() => {
      void this.pollOnce().catch((error: unknown) => {
        this.options.logger?.warn(
          { reason: safeErrorSummary(error) },
          "usage poll iteration failed",
        );
      });
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      const nowMs = this.now();
      const postExitCutoff = new Date(nowMs - USAGE_POST_EXIT_WINDOW_MS).toISOString();
      const finalCatchupCutoff = new Date(nowMs - 5 * 60_000).toISOString();
      const candidates = this.options.db
        .prepare(
          "SELECT s.id, s.provider, s.status, s.ended_at " +
            "FROM agent_sessions s " +
            "LEFT JOIN usage_cursors c ON c.session_id = s.id " +
            "WHERE s.status IN ('pending_attach', 'starting', 'running', 'waiting') " +
            "   OR (s.ended_at IS NOT NULL AND s.ended_at >= ?) " +
            "   OR (s.ended_at IS NOT NULL AND s.ended_at >= ? AND (c.updated_at IS NULL OR c.updated_at < s.ended_at)) " +
            "ORDER BY s.started_at, s.id",
        )
        .all(postExitCutoff, finalCatchupCutoff) as SessionCandidateRow[];

      for (const session of candidates) {
        try {
          await this.pollSession(session);
        } catch (error) {
          this.options.logger?.warn(
            { session_id: session.id, reason: safeErrorSummary(error) },
            "usage poll for session failed; continuing",
          );
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollSession(session: SessionCandidateRow): Promise<void> {
    const id8 = id8Of(session.id);
    if (id8 === undefined) {
      return;
    }
    const existingRow = this.options.db
      .prepare("SELECT cursor FROM usage_cursors WHERE session_id = ?")
      .get(session.id) as { cursor: string } | undefined;
    const cursor = existingRow?.cursor ?? "";
    if (Buffer.byteLength(cursor, "utf8") > MAX_USAGE_CURSOR_BYTES) {
      return;
    }

    let raw: unknown;
    try {
      raw = await this.options.reader.readUsage(id8, cursor);
    } catch (error) {
      this.options.logger?.warn(
        { session_id: session.id, reason: safeErrorSummary(error) },
        "usage read failed; will retry",
      );
      return;
    }

    const parsed = usageReadOutputSchema.safeParse(raw);
    if (!parsed.success) {
      this.options.logger?.warn(
        { session_id: session.id, reason: "usage-read output failed validation" },
        "usage read returned invalid payload; cursor unchanged",
      );
      return;
    }

    const output = parsed.data;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const group = providerGroupOf(session.provider);
    const { deltas, snapshots } = this.applyPollResult(session.id, group, output, nowMs, nowIso);
    if (snapshots.length > 0) this.options.onLimits?.(snapshots);

    this.options.onIngest?.({
      sessionId: session.id,
      providerGroup: group,
      skippedUnparsed: output.skipped_unparsed,
      skippedUnknownShape: output.skipped_unknown_shape,
      ingestedAtSeconds: nowMs / 1000,
      deltas,
    });
  }

  private applyPollResult(
    sessionId: string,
    providerGroup: "claude" | "codex" | "unknown",
    output: UsageReadOutput,
    nowMs: number,
    nowIso: string,
  ): { deltas: UsageIngestEventDelta[]; snapshots: LimitSnapshot[] } {
    const { db, catalog } = this.options;
    const selectExisting = db.prepare(
      "SELECT ts, model, service_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens, " +
        "cache_write_1h_tokens, output_tokens, reasoning_tokens, web_search_requests " +
        "FROM usage_events WHERE provider = ? AND dedupe_id = ?",
    );
    const upsertEvent = db.prepare(
      "INSERT INTO usage_events (" +
        "ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier, " +
        "input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, " +
        "output_tokens, reasoning_tokens, web_search_requests, cache_split_assumed, parser_version" +
        ") VALUES (?, ?, ?, ?, 'box', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (provider, dedupe_id) DO UPDATE SET " +
        "ts = excluded.ts, " +
        "model = excluded.model, " +
        "session_id = COALESCE(usage_events.session_id, excluded.session_id), " +
        "native_session_id = excluded.native_session_id, " +
        "service_tier = excluded.service_tier, " +
        "input_tokens = excluded.input_tokens, " +
        "cache_read_tokens = excluded.cache_read_tokens, " +
        "cache_write_5m_tokens = excluded.cache_write_5m_tokens, " +
        "cache_write_1h_tokens = excluded.cache_write_1h_tokens, " +
        "output_tokens = excluded.output_tokens, " +
        "reasoning_tokens = excluded.reasoning_tokens, " +
        "web_search_requests = excluded.web_search_requests, " +
        "cache_split_assumed = excluded.cache_split_assumed, " +
        "parser_version = excluded.parser_version " +
        "WHERE usage_events.provider = 'claude' " +
        "  AND ((excluded.output_tokens + excluded.reasoning_tokens) > (usage_events.output_tokens + usage_events.reasoning_tokens) " +
        "    OR ((excluded.output_tokens + excluded.reasoning_tokens) = (usage_events.output_tokens + usage_events.reasoning_tokens) " +
        "      AND excluded.output_tokens > usage_events.output_tokens))",
    );
    const upsertCursor = db.prepare(
      "INSERT INTO usage_cursors (session_id, provider, cursor, skipped_unparsed, skipped_unknown_shape, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (session_id) DO UPDATE SET " +
        "provider = excluded.provider, " +
        "cursor = excluded.cursor, " +
        "skipped_unparsed = usage_cursors.skipped_unparsed + excluded.skipped_unparsed, " +
        "skipped_unknown_shape = usage_cursors.skipped_unknown_shape + excluded.skipped_unknown_shape, " +
        "updated_at = excluded.updated_at",
    );

    const deltas: UsageIngestEventDelta[] = [];

    let snapshots: LimitSnapshot[] = [];
    db.transaction(() => {
      for (const rec of output.records) {
        const existing = selectExisting.get(rec.provider, rec.dedupe_id) as
          ExistingEventRow | undefined;
        const result = upsertEvent.run(
          rec.ts,
          rec.provider,
          rec.model,
          sessionId,
          rec.native_session_id,
          rec.dedupe_id,
          rec.service_tier,
          rec.input_tokens,
          rec.cache_read_tokens,
          rec.cache_write_5m_tokens,
          rec.cache_write_1h_tokens,
          rec.output_tokens,
          rec.reasoning_tokens,
          rec.web_search_requests,
          rec.cache_split_assumed ? 1 : 0,
          rec.parser_version,
        );
        if (result.changes === 0) {
          continue;
        }
        if (existing === undefined) {
          const priced = priceForRecord(catalog, rec);
          deltas.push({
            provider: rec.provider,
            model: rec.model,
            input_tokens: rec.input_tokens,
            cache_read_tokens: rec.cache_read_tokens,
            cache_write_5m_tokens: rec.cache_write_5m_tokens,
            cache_write_1h_tokens: rec.cache_write_1h_tokens,
            output_tokens: rec.output_tokens,
            reasoning_tokens: rec.reasoning_tokens,
            cost_usd: priced.costUsd,
            unpriced_delta: priced.priceStatus === "unknown" ? 1 : 0,
          });
        } else {
          const oldPriced = priceForRecord(catalog, {
            ...existing,
            provider: rec.provider,
          });
          const newPriced = priceForRecord(catalog, rec);
          const costDelta =
            newPriced.costUsd !== null && oldPriced.costUsd !== null
              ? Math.max(0, newPriced.costUsd - oldPriced.costUsd)
              : newPriced.costUsd;
          deltas.push({
            provider: rec.provider,
            model: rec.model,
            input_tokens: Math.max(0, rec.input_tokens - existing.input_tokens),
            cache_read_tokens: Math.max(0, rec.cache_read_tokens - existing.cache_read_tokens),
            cache_write_5m_tokens: Math.max(
              0,
              rec.cache_write_5m_tokens - existing.cache_write_5m_tokens,
            ),
            cache_write_1h_tokens: Math.max(
              0,
              rec.cache_write_1h_tokens - existing.cache_write_1h_tokens,
            ),
            output_tokens: Math.max(0, rec.output_tokens - existing.output_tokens),
            reasoning_tokens: Math.max(0, rec.reasoning_tokens - existing.reasoning_tokens),
            cost_usd: costDelta,
            unpriced_delta:
              oldPriced.priceStatus === "known" && newPriced.priceStatus === "unknown" ? 1 : 0,
          });
        }
      }
      upsertCursor.run(
        sessionId,
        providerGroup,
        output.cursor,
        output.skipped_unparsed,
        output.skipped_unknown_shape,
        nowIso,
      );
      if (providerGroup === "codex" && output.limits !== undefined) {
        snapshots = storeCodexLimits(db, output.limits, nowMs);
      }
    }).immediate();

    return { deltas, snapshots };
  }
}
