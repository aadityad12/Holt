import { evaluationsResponseSchema } from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { evaluationsCsv, queryEvaluations } from "./comparison.js";

export interface EvaluationServices {
  db: Db;
  rebuild: () => void;
  audit: AuditFn;
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export function registerEvaluationApi(
  api: FastifyInstance,
  options: EvaluationServices & { publicOrigin?: string },
): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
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
      actor: `owner:${sessionOf(request)?.device_label ?? ""}`,
      peer: peerOf(request),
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
}
