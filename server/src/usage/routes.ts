import {
  isSessionId,
  limitAlertRequestSchema,
  limitPlanRequestSchema,
  limitsResponseSchema,
  manualLimitRequestSchema,
  quotaResponseSchema,
  quotaRuleSchema,
  quotaSettingsSchema,
  unattendedSettingsSchema,
  usageByKeyResponseSchema,
  usageResponseSchema,
  usageSessionResponseSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestHookHandler } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { Db } from "../db.js";
import { queryLimits } from "../limits/analysis.js";
import type { QuotaSaver } from "../limits/quota.js";
import {
  saveLimitPlan,
  saveLimitSettings,
  storeManualLimit,
  type LimitSnapshot,
} from "../limits/store.js";
import { redactText } from "../redact.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { saveUnattendedSettings } from "../sessions/unattended.js";
import { MAX_USAGE_TS_MS, type UsageIngestSummary } from "./ingest.js";
import { registerUsagePushApi } from "./push.js";
import { isValidIsoDate, type PriceCatalog } from "./prices.js";
import {
  buildUsageCsv,
  querySessionUsage,
  queryUsageByKey,
  queryUsageSummary,
  streamUsageEventsCsv,
  type CsvGroup,
} from "./store.js";

export interface UsageServices {
  db: Db;
  catalog: PriceCatalog;
  audit: AuditFn;
  /** Which subscription the jobs of the apps use (#70). */
  quota?: QuotaSaver;
  now?: () => number;
  onLimits?: (snapshots: readonly LimitSnapshot[]) => void;
  /** Told about usage rows a paired device pushed (#36), for the metrics. */
  onIngest?: (summary: UsageIngestSummary) => void;
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface UsageRouteOptions extends UsageServices {
  publicOrigin?: string;
}

const VALID_CSV_GROUPS: ReadonlySet<string> = new Set([
  "events",
  "app",
  "session",
  "model",
  "key",
  "day",
  "week",
  "month",
]);

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

function parseTimeBound(
  raw: unknown,
  opts: { endOfDay?: boolean } = {},
): number | undefined | null {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string") {
    return null;
  }
  if (/^\d{1,16}$/.test(raw)) {
    const num = Number(raw);
    return Number.isSafeInteger(num) && num <= MAX_USAGE_TS_MS ? num : null;
  }
  if (DATE_ONLY_RE.test(raw)) {
    if (!isValidIsoDate(raw)) {
      return null;
    }
    const startMs = Date.parse(`${raw}T00:00:00.000Z`);
    return opts.endOfDay ? startMs + MS_PER_DAY - 1 : startMs;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_USAGE_TS_MS ? parsed : null;
}

function parseCsvGroup(raw: unknown): CsvGroup | undefined | null {
  if (raw === undefined || raw === "" || raw === "event") {
    return "events";
  }
  if (typeof raw === "string" && VALID_CSV_GROUPS.has(raw)) {
    return raw as CsvGroup;
  }
  return null;
}

function contextOf(request: FastifyRequest): { actor: string; peer: string } {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

const missingAudit = new Error("limit audit write failed");

function auditedLimitWrite(
  options: UsageServices,
  request: FastifyRequest,
  action: string,
  target: string,
  write: () => { saved: boolean; detail: Record<string, unknown> } | null,
): { saved: boolean } | null | undefined {
  try {
    return options.db
      .transaction(() => {
        const result = write();
        if (result === null) return null;
        if (
          !options.audit({
            ...contextOf(request),
            action,
            target,
            result: "ok",
            detail: result.detail,
          }).ok
        )
          throw missingAudit;
        return { saved: result.saved };
      })
      .immediate();
  } catch (error) {
    if (error === missingAudit) return undefined;
    throw error;
  }
}

/** What the jobs of the apps spend from: the rules, what waits, and the last choices. */
function registerQuotaApi(
  api: FastifyInstance,
  options: UsageServices,
  quota: QuotaSaver,
  onRequest: onRequestHookHandler[],
): void {
  const answer = (reply: FastifyReply, saved: { saved: boolean } | null | undefined) => {
    if (saved === null)
      return reply.code(400).send({ error: "This app cannot use one of these providers." });
    if (saved === undefined)
      return reply.code(503).send({ error: "Unable to record audit entry." });
    quota.changed();
    return quotaResponseSchema.parse(quota.view());
  };

  api.get("/usage/quota", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return quotaResponseSchema.parse(quota.view());
  });

  api.put("/usage/quota", { onRequest }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = quotaSettingsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: "Enter a percentage from 1 to 99 and from 1 to 24 hours." });
    const settings = parsed.data;
    const saved = auditedLimitWrite(options, request, "quota.settings", "quota", () => {
      quota.saveSettings(settings);
      return { saved: true, detail: { ...settings } };
    });
    return answer(reply, saved);
  });

  api.put("/usage/quota/apps", { onRequest }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = quotaRuleSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid rule." });
    const rule = parsed.data;
    const saved = auditedLimitWrite(options, request, "quota.rule", rule.app, () =>
      quota.saveRule(rule)
        ? { saved: true, detail: { when_low: rule.when_low, also: rule.also.join(", ") } }
        : null,
    );
    return answer(reply, saved);
  });
}

/**
 * Registers the usage meter and limit tracker in the sign-in-protected `/api` scope.
 */
export function registerUsageApi(api: FastifyInstance, options: UsageRouteOptions): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
  const now = options.now ?? Date.now;
  const refuseAgentRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
  const hooks = [refuseForeignOrigin(options.publicOrigin), refuseAgentRead];

  registerUsagePushApi(api, {
    db: options.db,
    catalog: options.catalog,
    audit: options.audit,
    now,
    ownerHooks: hooks,
    ...(options.onLimits === undefined ? {} : { onLimits: options.onLimits }),
    ...(options.onIngest === undefined ? {} : { onIngest: options.onIngest }),
  });

  const { quota } = options;
  if (quota !== undefined) registerQuotaApi(api, options, quota, hooks);

  api.get("/usage/limits", { onRequest: hooks }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return limitsResponseSchema.parse(queryLimits(options.db, options.catalog, now()));
  });

  api.post("/usage/limits/snapshots", { onRequest: hooks }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = manualLimitRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid snapshot." });
    const input = parsed.data;
    let snapshot: LimitSnapshot | undefined;
    const result = auditedLimitWrite(
      options,
      request,
      "usage.limit_snapshot",
      input.provider,
      () => {
        const stored = storeManualLimit(options.db, input, now());
        if (stored === null) return null;
        snapshot = stored.latest;
        return { saved: stored.saved, detail: { window: input.window, saved: stored.saved } };
      },
    );
    if (result === null) {
      return reply
        .code(400)
        .send({ error: "Observation and reset times must fit the selected window." });
    }
    if (result === undefined)
      return reply.code(503).send({ error: "Unable to record audit entry." });
    if (snapshot !== undefined) options.onLimits?.([snapshot]);
    return result;
  });

  api.put("/usage/limits/plan", { onRequest: hooks }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = limitPlanRequestSchema.safeParse(request.body);
    if (!parsed.success || redactText(parsed.data.name) !== parsed.data.name) {
      return reply
        .code(400)
        .send({ error: "Enter a short plan name, a valid date and a USD price." });
    }
    const plan = parsed.data;
    const result = auditedLimitWrite(options, request, "usage.limit_plan", plan.provider, () => {
      saveLimitPlan(options.db, plan);
      return { saved: true, detail: { effective_date: plan.effective_date } };
    });
    return result ?? reply.code(503).send({ error: "Unable to record audit entry." });
  });

  api.put("/usage/limits/alerts", { onRequest: hooks }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = limitAlertRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "Enter thresholds from 1 to 99 in increasing order." });
    const settings = parsed.data;
    const result = auditedLimitWrite(
      options,
      request,
      "usage.limit_alert_settings",
      settings.provider,
      () => {
        saveLimitSettings(options.db, settings);
        return {
          saved: true,
          detail: {
            window: settings.window,
            threshold: settings.threshold,
            second_threshold: settings.second_threshold,
          },
        };
      },
    );
    return result ?? reply.code(503).send({ error: "Unable to record audit entry." });
  });

  api.put("/usage/limits/unattended", { onRequest: hooks }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const parsed = unattendedSettingsSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: "Enter a percentage from 0 to 90 and from 1 to 24 hours." });
    const settings = parsed.data;
    const result = auditedLimitWrite(
      options,
      request,
      "usage.unattended_settings",
      "unattended",
      () => {
        saveUnattendedSettings(options.db, settings);
        return { saved: true, detail: { ...settings } };
      },
    );
    return result ?? reply.code(503).send({ error: "Unable to record audit entry." });
  });

  api.get<{ Querystring: { from?: string; to?: string } }>(
    "/usage",
    { onRequest: hooks },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const fromMs = parseTimeBound(request.query.from);
      const toMs = parseTimeBound(request.query.to, { endOfDay: true });
      if (fromMs === null || toMs === null) {
        return reply.code(400).send({ error: "bad time filter" });
      }
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        return reply.code(400).send({ error: "from must not exceed to" });
      }
      return usageResponseSchema.parse(
        queryUsageSummary(
          options.db,
          options.catalog,
          {
            ...(fromMs === undefined ? {} : { fromMs }),
            ...(toMs === undefined ? {} : { toMs }),
          },
          now(),
        ),
      );
    },
  );

  api.get<{ Params: { id: string } }>(
    "/usage/session/:id",
    { onRequest: hooks },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!isSessionId(id)) {
        return reply.code(400).send({ error: "bad session id" });
      }
      const result = querySessionUsage(options.db, options.catalog, id, now());
      if (result === undefined) {
        return reply.code(404).send({ error: "no such session" });
      }
      return usageSessionResponseSchema.parse(result);
    },
  );

  api.get("/usage/by-key", { onRequest: hooks }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return usageByKeyResponseSchema.parse(queryUsageByKey(options.db, options.catalog, now()));
  });

  api.get<{ Querystring: { from?: string; to?: string; group?: string } }>(
    "/usage.csv",
    { onRequest: hooks },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const fromMs = parseTimeBound(request.query.from);
      const toMs = parseTimeBound(request.query.to, { endOfDay: true });
      const group = parseCsvGroup(request.query.group);
      if (fromMs === null || toMs === null || group === null) {
        return reply.code(400).send({ error: "bad export parameters" });
      }
      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        return reply.code(400).send({ error: "from must not exceed to" });
      }

      const context = contextOf(request);
      const auditExport = (rowCount: number) => {
        options.audit({
          actor: context.actor,
          peer: context.peer,
          action: "usage.export",
          target: "usage.csv",
          result: "ok",
          detail: {
            row_count: rowCount,
            from: fromMs === undefined ? null : new Date(fromMs).toISOString(),
            to: toMs === undefined ? null : new Date(toMs).toISOString(),
          },
        });
      };

      if (group === undefined || group === "events") {
        const stream = streamUsageEventsCsv(
          options.db,
          options.catalog,
          {
            ...(fromMs === undefined ? {} : { fromMs }),
            ...(toMs === undefined ? {} : { toMs }),
            onComplete: auditExport,
          },
          now(),
        );
        return reply
          .type("text/csv; charset=utf-8")
          .header("content-disposition", 'attachment; filename="holt-usage.csv"')
          .send(stream);
      }

      const exported = buildUsageCsv(
        options.db,
        options.catalog,
        {
          ...(fromMs === undefined ? {} : { fromMs }),
          ...(toMs === undefined ? {} : { toMs }),
          group,
        },
        now(),
      );
      auditExport(exported.rowCount);

      return reply
        .type("text/csv; charset=utf-8")
        .header("content-disposition", 'attachment; filename="holt-usage.csv"')
        .send(exported.csv);
    },
  );
}
