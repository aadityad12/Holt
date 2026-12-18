import {
  isSessionId,
  usageByKeyResponseSchema,
  usageResponseSchema,
  usageSessionResponseSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { MAX_USAGE_TS_MS } from "./ingest.js";
import { isValidIsoDate, type PriceCatalog } from "./prices.js";
import {
  buildUsageCsv,
  querySessionUsage,
  queryUsageByKey,
  queryUsageSummary,
  type CsvGroup,
} from "./store.js";

export interface UsageServices {
  db: Db;
  catalog: PriceCatalog;
  audit: AuditFn;
  now?: () => number;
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

/**
 * Registers `/api/usage`, `/api/usage/session/:id`, `/api/usage/by-key`, and `/api/usage.csv`
 * inside the sign-in-protected `/api` scope.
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

      const exported = buildUsageCsv(
        options.db,
        options.catalog,
        {
          ...(fromMs === undefined ? {} : { fromMs }),
          ...(toMs === undefined ? {} : { toMs }),
          ...(group === undefined ? {} : { group }),
        },
        now(),
      );

      const context = contextOf(request);
      options.audit({
        actor: context.actor,
        peer: context.peer,
        action: "usage.export",
        target: "usage.csv",
        result: "ok",
        detail: {
          row_count: exported.rowCount,
          from: fromMs === undefined ? null : new Date(fromMs).toISOString(),
          to: toMs === undefined ? null : new Date(toMs).toISOString(),
        },
      });

      return reply
        .type("text/csv; charset=utf-8")
        .header("content-disposition", 'attachment; filename="holt-usage.csv"')
        .send(exported.csv);
    },
  );
}
