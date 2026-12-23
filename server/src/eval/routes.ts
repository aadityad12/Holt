import {
  DEFAULT_TASK_KINDS,
  evaluationsResponseSchema,
  experimentResponseSchema,
  experimentsResponseSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { ChatModelRegistry } from "../chat/models.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { loadPriceCatalog, type PriceCatalog } from "../usage/prices.js";
import { evaluationsCsv, queryEvaluations } from "./comparison.js";
import { createExperiment, listExperiments, stopExperiment } from "./experiments.js";
import { buildExperimentReport } from "./report.js";

export interface EvaluationServices {
  db: Db;
  rebuild: () => void;
  audit: AuditFn;
  catalog?: PriceCatalog;
  chatModels?: ChatModelRegistry;
  taskKinds?: readonly string[];
  now?: () => number;
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

function parseExperimentId(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,8}$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

function actorContext(request: FastifyRequest) {
  return {
    actor: `owner:${sessionOf(request)?.device_label ?? ""}`,
    peer: peerOf(request),
  };
}

export function registerEvaluationApi(
  api: FastifyInstance,
  options: EvaluationServices & { publicOrigin?: string },
): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
  const now = options.now ?? Date.now;
  let cachedCatalog: PriceCatalog | undefined = options.catalog;
  const priceCatalog = (): PriceCatalog => {
    cachedCatalog ??= loadPriceCatalog();
    return cachedCatalog;
  };
  const taskKinds = options.taskKinds ?? DEFAULT_TASK_KINDS;
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) return reply.code(403).send({ error: "forbidden" });
    if (sessionOf(request) === undefined)
      return reply.code(401).send({ error: "sign_in_required" });
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(options.publicOrigin), requireOwner];
  api.get("/evaluations", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return evaluationsResponseSchema.parse(queryEvaluations(options.db));
  });
  api.post("/evaluations/rebuild", { onRequest, bodyLimit: 1024 }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    options.rebuild();
    return evaluationsResponseSchema.parse(queryEvaluations(options.db));
  });
  api.get("/evaluations.csv", { onRequest }, async (request, reply) => {
    const { csv, count } = evaluationsCsv(options.db);
    options.audit({
      ...actorContext(request),
      action: "evaluations.export",
      target: "",
      result: "ok",
      detail: { row_count: count },
    });
    return reply
      .header("cache-control", "no-store")
      .header("content-disposition", 'attachment; filename="evaluations.csv"')
      .type("text/csv; charset=utf-8")
      .send(csv);
  });

  api.get("/evaluations/experiments", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return experimentsResponseSchema.parse({
      experiments: listExperiments(options.db),
      task_kinds: [...taskKinds],
    });
  });

  api.post("/evaluations/experiments", { onRequest, bodyLimit: 4096 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const outcome = createExperiment(options.db, request.body, {
      ...(options.chatModels === undefined ? {} : { chatModels: options.chatModels }),
      taskKinds,
      audit: options.audit,
      context: actorContext(request),
      now,
    });
    if (!outcome.ok) {
      return reply.code(outcome.status).send({ error: outcome.error });
    }
    return reply.code(201).send(experimentResponseSchema.parse({ experiment: outcome.experiment }));
  });

  api.post<{ Params: { id: string } }>(
    "/evaluations/experiments/:id/stop",
    { onRequest, bodyLimit: 1024 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const id = parseExperimentId(request.params.id);
      if (id === undefined) {
        return reply.code(400).send({ error: "bad experiment id" });
      }
      const outcome = stopExperiment(options.db, id, {
        audit: options.audit,
        context: actorContext(request),
        now,
      });
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error });
      }
      return experimentResponseSchema.parse({ experiment: outcome.experiment });
    },
  );

  api.get<{ Querystring: { experiment?: unknown; public?: unknown } }>(
    "/evaluations/report.md",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const id = parseExperimentId(request.query.experiment);
      if (id === undefined) {
        return reply
          .code(400)
          .send({ error: "experiment query parameter must be an experiment id" });
      }
      const rawPublic = request.query.public;
      if (rawPublic !== undefined && rawPublic !== "" && rawPublic !== "0" && rawPublic !== "1") {
        return reply.code(400).send({ error: "public must be 0 or 1" });
      }
      const isPublic = rawPublic === "1";
      const markdown = buildExperimentReport(options.db, id, priceCatalog(), {
        public: isPublic,
        dataCutTime: new Date(now()).toISOString(),
      });
      if (markdown === undefined) {
        return reply.code(404).send({ error: "no such experiment" });
      }
      const filename = isPublic
        ? `experiment-${id}-public-report.md`
        : `experiment-${id}-report.md`;
      return reply
        .header("content-disposition", `attachment; filename="${filename}"`)
        .type("text/markdown; charset=utf-8")
        .send(markdown);
    },
  );
}
