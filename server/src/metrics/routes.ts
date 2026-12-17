import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { refuseForeignOrigin } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { MetricsRegistry } from "./registry.js";

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export interface MetricsServices {
  registry: MetricsRegistry;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface MetricsRouteOptions extends MetricsServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

/**
 * Registers `GET /metrics` inside a sign-in-protected scope.
 * Enforces foreign-Origin refusal, agent-socket refusal (403), and `cache-control: no-store`.
 */
export function registerMetricsRoute(app: FastifyInstance, options: MetricsRouteOptions): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
  const refuseAgentRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(options.publicOrigin), refuseAgentRead];

  app.get("/metrics", { onRequest }, async (_request, reply) => {
    return reply
      .header("cache-control", "no-store")
      .type(PROMETHEUS_CONTENT_TYPE)
      .send(options.registry.render());
  });
}
