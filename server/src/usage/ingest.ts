import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Db } from "../db.js";
import {
  extractedLimitSchema,
  storeCodexLimits,
  storeProviderLimits,
  type LimitSnapshot,
} from "../limits/store.js";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";
import type { PriceCatalog } from "./prices.js";
import { prepareUsageUpsert } from "./store.js";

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
  provider: z.enum(["claude", "codex", "gemini"]),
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
  readUsageBatch?(requests: readonly { id8: string; cursor: string }[]): Promise<unknown>;
}

const USAGE_BATCH_SIZE = 7;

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
    async readUsageBatch(requests) {
      if (requests.length === 0) return { results: [] };
      const pairArgs: string[] = [];
      for (const req of requests) {
        if (!ID8_RE.test(req.id8)) {
          throw new Error("bad session id");
        }
        if (Buffer.byteLength(req.cursor, "utf8") > MAX_USAGE_CURSOR_BYTES) {
          throw new Error("cursor exceeds 256 bytes");
        }
        pairArgs.push(req.id8, req.cursor);
      }
      const { stdout } = await exec(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, "usage-read-batch", ...pairArgs],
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
  provider: "claude" | "codex" | "gemini";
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
  providerGroup: "claude" | "codex" | "gemini" | "unknown";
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

function safeErrorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactText(raw)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ERROR_CHARS);
}

function providerGroupOf(providerName: string): "claude" | "codex" | "gemini" | "unknown" {
  const lower = providerName.toLowerCase();
  if (lower.includes("claude")) {
    return "claude";
  }
  if (lower.includes("codex")) {
    return "codex";
  }
  if (lower.includes("gemini") || lower.includes("antigravity") || lower === "agy") {
    return "gemini";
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
      const sessionCandidates = this.options.db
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

      const arenaCandidates = this.options.db
        .prepare(
          "SELECT r.session_id AS id, r.provider_account AS provider, r.status, r.ended_at " +
            "FROM arena_runs r " +
            "LEFT JOIN usage_cursors c ON c.session_id = r.session_id " +
            "WHERE r.status = 'running' " +
            "   OR (r.ended_at IS NOT NULL AND r.ended_at >= ?) " +
            "   OR (r.ended_at IS NOT NULL AND r.ended_at >= ? AND (c.updated_at IS NULL OR c.updated_at < r.ended_at)) " +
            "ORDER BY r.started_at, r.session_id",
        )
        .all(postExitCutoff, finalCatchupCutoff) as SessionCandidateRow[];

      const seen = new Set<string>();
      const candidates: SessionCandidateRow[] = [];
      for (const row of [...sessionCandidates, ...arenaCandidates]) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        candidates.push(row);
      }

      if (candidates.length > 1 && typeof this.options.reader.readUsageBatch === "function") {
        await this.pollCandidatesBatched(candidates);
      } else {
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
      }
    } finally {
      this.polling = false;
    }
  }

  /** Polls usage and limit logs immediately for one session (e.g. at the end of an Arena run). */
  async pollSessionById(sessionId: string, provider: string): Promise<void> {
    await this.pollSession({ id: sessionId, provider, status: "ended", ended_at: null });
  }

  private async pollCandidatesBatched(candidates: readonly SessionCandidateRow[]): Promise<void> {
    const readBatch = this.options.reader.readUsageBatch!;
    const selectCursor = this.options.db.prepare(
      "SELECT cursor, updated_at FROM usage_cursors WHERE session_id = ?",
    );
    const prepared: {
      session: SessionCandidateRow;
      id8: string;
      cursor: string;
      existingRow: { cursor: string; updated_at: string } | undefined;
    }[] = [];
    for (const session of candidates) {
      const id8 = id8Of(session.id);
      if (id8 === undefined) continue;
      const existingRow = selectCursor.get(session.id) as
        { cursor: string; updated_at: string } | undefined;
      const cursor = existingRow?.cursor ?? "";
      if (Buffer.byteLength(cursor, "utf8") > MAX_USAGE_CURSOR_BYTES) continue;
      prepared.push({ session, id8, cursor, existingRow });
    }
    for (let offset = 0; offset < prepared.length; offset += USAGE_BATCH_SIZE) {
      const slice = prepared.slice(offset, offset + USAGE_BATCH_SIZE);
      let rawBatch: unknown;
      try {
        rawBatch = await readBatch(slice.map(({ id8, cursor }) => ({ id8, cursor })));
      } catch {
        for (const item of slice) {
          try {
            await this.pollSession(item.session);
          } catch (error) {
            this.options.logger?.warn(
              { session_id: item.session.id, reason: safeErrorSummary(error) },
              "usage poll for session failed; continuing",
            );
          }
        }
        continue;
      }
      const results =
        typeof rawBatch === "object" &&
        rawBatch !== null &&
        Array.isArray((rawBatch as { results?: unknown }).results)
          ? (rawBatch as { results: unknown[] }).results
          : undefined;
      if (results === undefined || results.length !== slice.length) {
        for (const item of slice) {
          try {
            await this.pollSession(item.session);
          } catch (error) {
            this.options.logger?.warn(
              { session_id: item.session.id, reason: safeErrorSummary(error) },
              "usage poll for session failed; continuing",
            );
          }
        }
        continue;
      }
      for (let i = 0; i < slice.length; i += 1) {
        const item = slice[i]!;
        try {
          this.handlePollPayload(item.session, item.cursor, item.existingRow, results[i]);
        } catch (error) {
          this.options.logger?.warn(
            { session_id: item.session.id, reason: safeErrorSummary(error) },
            "usage poll for session failed; continuing",
          );
        }
      }
    }
  }

  private async pollSession(session: SessionCandidateRow): Promise<void> {
    const id8 = id8Of(session.id);
    if (id8 === undefined) {
      return;
    }
    const existingRow = this.options.db
      .prepare("SELECT cursor, updated_at FROM usage_cursors WHERE session_id = ?")
      .get(session.id) as { cursor: string; updated_at: string } | undefined;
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

    this.handlePollPayload(session, cursor, existingRow, raw);
  }

  private handlePollPayload(
    session: SessionCandidateRow,
    cursor: string,
    existingRow: { cursor: string; updated_at: string } | undefined,
    raw: unknown,
  ): void {
    const parsed = usageReadOutputSchema.safeParse(raw);
    if (!parsed.success) {
      this.options.logger?.warn(
        { session_id: session.id, reason: "usage-read output failed validation" },
        "usage read returned invalid payload; cursor unchanged",
      );
      return;
    }

    const output = parsed.data;
    const isIdleNoOp =
      existingRow !== undefined &&
      output.cursor === cursor &&
      output.records.length === 0 &&
      (output.limits?.length ?? 0) === 0 &&
      output.skipped_unparsed === 0 &&
      output.skipped_unknown_shape === 0 &&
      (session.ended_at === null || existingRow.updated_at >= session.ended_at);
    if (isIdleNoOp) {
      return;
    }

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
    providerGroup: "claude" | "codex" | "gemini" | "unknown",
    output: UsageReadOutput,
    nowMs: number,
    nowIso: string,
  ): { deltas: UsageIngestEventDelta[]; snapshots: LimitSnapshot[] } {
    const { db, catalog } = this.options;
    const upsertEvent = prepareUsageUpsert(db, catalog);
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

    const isArena =
      db.prepare("SELECT 1 FROM arena_runs WHERE session_id = ?").get(sessionId) !== undefined;
    const deltas: UsageIngestEventDelta[] = [];

    let snapshots: LimitSnapshot[] = [];
    db.transaction(() => {
      for (const rec of output.records) {
        const delta = upsertEvent(rec, sessionId, isArena ? "arena" : null);
        if (delta !== undefined) deltas.push(delta);
      }
      upsertCursor.run(
        sessionId,
        providerGroup,
        output.cursor,
        output.skipped_unparsed,
        output.skipped_unknown_shape,
        nowIso,
      );
      if (output.limits !== undefined && output.limits.length > 0) {
        const codexLimits = output.limits.filter((item) => (item.provider ?? "codex") === "codex");
        const geminiLimits = output.limits.filter((item) => item.provider === "gemini");
        const stored: LimitSnapshot[] = [];
        if (codexLimits.length > 0) {
          stored.push(...storeCodexLimits(db, codexLimits, nowMs));
        }
        if (geminiLimits.length > 0) {
          stored.push(...storeProviderLimits(db, "gemini", geminiLimits, nowMs, "gemini_usage"));
        }
        snapshots = stored;
      }
    }).immediate();

    return { deltas, snapshots };
  }
}
