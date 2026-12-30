import {
  USAGE_PUSH_RULES,
  usageDevicesResponseSchema,
  type UsageDevice,
  type UsageDevicesResponse,
  type UsageIngestResponse,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuditFn } from "../audit.js";
import { peerOf, sessionOf } from "../auth/rules.js";
import { listLiveSessions } from "../auth/sessions.js";
import type { Db } from "../db.js";
import { extractedLimitSchema, storeCodexReadings, type LimitSnapshot } from "../limits/store.js";
import { extractedUsageRecordSchema, type UsageIngestSummary } from "./ingest.js";
import type { PriceCatalog } from "./prices.js";
import { prepareUsageUpsert } from "./store.js";

/**
 * Usage import from other devices (#36). A laptop paired with a `usage:push`
 * session sends the records `deploy/agentctl/usage_extract.py` builds from its
 * own Claude Code and Codex logs:
 *
 *   POST /api/usage/ingest   {records, limits} -> {inserted, updated, duplicate, rejected}
 *   GET  /api/usage/devices  the devices and when each last pushed (owner only)
 *
 * The ingest route is the only route a `usage:push` session may call (it opts
 * in with `config.scopes`, see auth/rules.ts), and a full session may not call
 * it. Every row it stores gets the session's device label as its `source` and
 * no Holt session; nothing about the device is read from the body.
 */

z.config({ jitless: true });

/** How far ahead of the server's clock a device's timestamps may be. */
export const PUSH_CLOCK_SKEW_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

/** A Codex reading as a device sends it: the extractor's fields without `credits`. */
export const pushedLimitSchema = z.discriminatedUnion("window", [
  extractedLimitSchema.options[0].omit({ credits: true }),
  extractedLimitSchema.options[1].omit({ credits: true }),
]);

/** The body. Strict at every level: an unknown field is a 400, so a parser change fails loudly. */
export const usageIngestBodySchema = z.strictObject({
  records: z.array(extractedUsageRecordSchema).max(USAGE_PUSH_RULES.maxRecords),
  limits: z.array(pushedLimitSchema).max(USAGE_PUSH_RULES.maxLimits),
});

export type UsageIngestBody = z.infer<typeof usageIngestBodySchema>;

export interface UsagePushServices {
  db: Db;
  catalog: PriceCatalog;
  audit: AuditFn;
  now: () => number;
  onLimits?: (snapshots: readonly LimitSnapshot[]) => void;
  onIngest?: (summary: UsageIngestSummary) => void;
  /** Answers 403 to an agent's request, for the owner-only devices list. */
  ownerHooks: ((request: FastifyRequest, reply: FastifyReply) => Promise<unknown>)[];
}

/** At most `limit` requests per key within an hour, in memory. A restart clears it. */
export class PushRateLimiter {
  private readonly seen = new Map<string, number[]>();

  constructor(
    private readonly limit: number = USAGE_PUSH_RULES.maxRequestsPerHour,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts a request. Returns the seconds to wait when it is over the limit, or 0. */
  take(key: string): number {
    const now = this.now();
    const recent = (this.seen.get(key) ?? []).filter((at) => now - at < HOUR_MS && at <= now);
    if (recent.length >= this.limit) {
      this.seen.set(key, recent);
      return Math.max(1, Math.ceil((recent[0]! + HOUR_MS - now) / 1000));
    }
    recent.push(now);
    this.seen.set(key, recent);
    if (this.seen.size > 1024) {
      const oldest = this.seen.keys().next();
      if (oldest.done !== true && oldest.value !== key) this.seen.delete(oldest.value);
    }
    return 0;
  }
}

const auditFailed = new Error("usage ingest audit write failed");

interface DeviceRow {
  label: string;
  first_push_at: string;
  last_push_at: string;
  pushes: number;
  received: number;
  inserted: number;
  updated: number;
  duplicate: number;
  rejected: number;
}

/**
 * Every device that has pushed or holds a live `usage:push` session, by label,
 * with when it last pushed and how many usage rows carry its label.
 */
export function listUsageDevices(db: Db, nowMs: number): UsageDevicesResponse {
  const pushed = db
    .prepare(
      "SELECT label, first_push_at, last_push_at, pushes, received, inserted, updated, duplicate, " +
        "rejected FROM usage_devices ORDER BY label",
    )
    .all() as DeviceRow[];
  const rows = new Map(
    (
      db
        .prepare(
          "SELECT source, count(*) AS n FROM usage_events WHERE source != 'box' GROUP BY source",
        )
        .all() as { source: string; n: number }[]
    ).map((row) => [row.source, row.n]),
  );
  const sessions = new Map<string, string>();
  for (const session of listLiveSessions(db, nowMs)) {
    if (session.scope !== "usage:push") continue;
    const seen = sessions.get(session.device_label);
    if (seen === undefined || session.last_seen_at > seen) {
      sessions.set(session.device_label, session.last_seen_at);
    }
  }
  // Labels whose newest session the owner revoked, as opposed to one that expired.
  const revoked = new Set(
    (
      db
        .prepare(
          "SELECT device_label, revoked_at, max(id) FROM sessions WHERE scope = 'usage:push' " +
            "GROUP BY device_label",
        )
        .all() as { device_label: string; revoked_at: string | null }[]
    )
      .filter((row) => row.revoked_at !== null)
      .map((row) => row.device_label),
  );
  const devices = new Map<string, UsageDevice>();
  const stale = (lastPush: string | null) =>
    lastPush === null || nowMs - Date.parse(lastPush) > USAGE_PUSH_RULES.staleAfterMs;
  for (const row of pushed) {
    devices.set(row.label, {
      ...row,
      paired: sessions.has(row.label),
      revoked: revoked.has(row.label) && !sessions.has(row.label),
      last_seen_at: sessions.get(row.label) ?? null,
      rows: rows.get(row.label) ?? 0,
      stale: stale(row.last_push_at),
    });
  }
  for (const [label, lastSeen] of sessions) {
    if (devices.has(label)) continue;
    devices.set(label, {
      label,
      paired: true,
      revoked: false,
      last_seen_at: lastSeen,
      first_push_at: null,
      last_push_at: null,
      pushes: 0,
      received: 0,
      inserted: 0,
      updated: 0,
      duplicate: 0,
      rejected: 0,
      rows: rows.get(label) ?? 0,
      stale: true,
    });
  }
  return {
    stale_after_hours: USAGE_PUSH_RULES.staleAfterMs / HOUR_MS,
    devices: [...devices.values()].sort((a, b) => a.label.localeCompare(b.label)),
  };
}

/**
 * Stores one validated body for `label` in one transaction with its
 * `usage_devices` row and its `usage.ingest` audit row. Throws when the audit
 * row cannot be written, and then nothing is stored.
 */
export function ingestPushedUsage(
  services: Pick<UsagePushServices, "db" | "catalog" | "audit">,
  body: UsageIngestBody,
  label: string,
  context: { actor: string; peer: string; nowMs: number },
): {
  counts: UsageIngestResponse;
  snapshots: LimitSnapshot[];
  deltas: UsageIngestSummary["deltas"];
} {
  const { db, catalog } = services;
  const upsert = prepareUsageUpsert(db, catalog);
  const exists = db.prepare("SELECT 1 FROM usage_events WHERE provider = ? AND dedupe_id = ?");
  const latest = context.nowMs + PUSH_CLOCK_SKEW_MS;
  return db
    .transaction(() => {
      const counts = { inserted: 0, updated: 0, duplicate: 0, rejected: 0 };
      const deltas: UsageIngestSummary["deltas"] = [];
      for (const record of body.records) {
        if (record.ts > latest) {
          counts.rejected += 1;
          continue;
        }
        const existed = exists.get(record.provider, record.dedupe_id) !== undefined;
        const delta = upsert(record, null, null, label);
        if (delta === undefined) {
          counts.duplicate += 1;
        } else {
          deltas.push(delta);
          counts[existed ? "updated" : "inserted"] += 1;
        }
      }
      // Clamp slight forward laptop clock skew (within PUSH_CLOCK_SKEW_MS) to server `nowMs`
      // so alerts, unattended quota, and the active Limits chart immediately see the reading,
      // while leaving >latest readings unclamped so storeCodexReadings rejects them as future.
      const clampedLimits = body.limits.map((item) =>
        item.observed_at > context.nowMs && item.observed_at <= latest
          ? { ...item, observed_at: context.nowMs }
          : item,
      );
      const readings = storeCodexReadings(db, clampedLimits, latest, label);
      counts.inserted += readings.stored;
      counts.duplicate += readings.duplicate;
      counts.rejected += readings.future;
      const at = new Date(context.nowMs).toISOString();
      db.prepare(
        "INSERT INTO usage_devices (label, first_push_at, last_push_at, pushes, received, inserted, " +
          "updated, duplicate, rejected) VALUES (@label, @at, @at, 1, @received, @inserted, @updated, " +
          "@duplicate, @rejected) ON CONFLICT (label) DO UPDATE SET last_push_at = excluded.last_push_at, " +
          "pushes = pushes + 1, received = received + excluded.received, " +
          "inserted = inserted + excluded.inserted, updated = updated + excluded.updated, " +
          "duplicate = duplicate + excluded.duplicate, rejected = rejected + excluded.rejected",
      ).run({
        label,
        at,
        received: body.records.length + body.limits.length,
        ...counts,
      });
      const written = services.audit({
        actor: context.actor,
        peer: context.peer,
        action: "usage.ingest",
        target: `device:${label}`,
        result: "ok",
        detail: { device_label: label, ...counts },
      });
      if (!written.ok) throw auditFailed;
      return { counts, snapshots: readings.snapshots, deltas };
    })
    .immediate();
}

/** POST /api/usage/ingest and GET /api/usage/devices, inside the /api plugin. */
export function registerUsagePushApi(api: FastifyInstance, services: UsagePushServices): void {
  const limiter = new PushRateLimiter(USAGE_PUSH_RULES.maxRequestsPerHour, services.now);

  api.post(
    "/usage/ingest",
    {
      config: { scopes: ["usage:push"] },
      bodyLimit: USAGE_PUSH_RULES.maxBodyBytes,
      // After the request rules, before the body is read: a device over its
      // limit is refused without parsing what it sent.
      preParsing: async (request, reply) => {
        const session = sessionOf(request);
        if (session?.scope !== "usage:push") {
          return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
        }
        const wait = limiter.take(session.device_label);
        if (wait > 0) {
          return reply
            .code(429)
            .header("retry-after", String(wait))
            .header("cache-control", "no-store")
            .send({ error: "too_many_requests" });
        }
        return undefined;
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const session = sessionOf(request);
      if (session?.scope !== "usage:push") {
        return reply.code(403).send({ error: "forbidden" });
      }
      const parsed = usageIngestBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "bad_request" });
      }
      const label = session.device_label;
      const nowMs = services.now();
      let result: ReturnType<typeof ingestPushedUsage>;
      try {
        result = ingestPushedUsage(services, parsed.data, label, {
          actor: `device:${label}`,
          peer: peerOf(request),
          nowMs,
        });
      } catch (error) {
        if (error === auditFailed) {
          return reply.code(503).send({ error: "Unable to record audit entry." });
        }
        throw error;
      }
      if (result.snapshots.length > 0) services.onLimits?.(result.snapshots);
      if (result.deltas.length > 0) {
        services.onIngest?.({
          sessionId: `device:${label}`,
          providerGroup: "unknown",
          skippedUnparsed: 0,
          skippedUnknownShape: 0,
          ingestedAtSeconds: nowMs / 1000,
          deltas: result.deltas,
        });
      }
      return result.counts;
    },
  );

  api.get("/usage/devices", { onRequest: services.ownerHooks }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return usageDevicesResponseSchema.parse(listUsageDevices(services.db, services.now()));
  });
}
