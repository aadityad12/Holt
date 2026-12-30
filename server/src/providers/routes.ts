/**
 * REST routes under `/api` for whether each chat provider is ready:
 *   GET  /api/providers[?refresh=1]
 *   POST /api/providers/:name/check
 */
import {
  providerCheckResultSchema,
  providersStatusResponseSchema,
  type ProviderCheckResultDto,
  type ProvidersStatusResponseDto,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { ProviderReadinessService } from "./readiness.js";

export interface ProviderRouteServices {
  readiness: ProviderReadinessService;
  audit?: AuditFn;
  publicOrigin?: string;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export function registerProviderRoutes(api: FastifyInstance, deps: ProviderRouteServices): void {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const refuseAgent = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(deps.publicOrigin), refuseAgent];

  api.get(
    "/providers",
    { onRequest },
    async (request, reply): Promise<ProvidersStatusResponseDto> => {
      reply.header("cache-control", "no-store");
      const query = request.query as Record<string, unknown>;
      return providersStatusResponseSchema.parse({
        providers: await deps.readiness.list({ refresh: query["refresh"] === "1" }),
      });
    },
  );

  api.post(
    "/providers/:name/check",
    { onRequest, bodyLimit: 1024 },
    async (request, reply): Promise<ProviderCheckResultDto | { error: string }> => {
      reply.header("cache-control", "no-store");
      const { name } = request.params as { name: string };
      // Only a name the config has for a chat provider is checked, audited or echoed.
      if (!deps.readiness.isChatProvider(name)) {
        return reply.code(404).send({ error: "no such provider" });
      }
      const checked = providerCheckResultSchema.parse(await deps.readiness.check(name));
      deps.audit?.({
        actor: `owner:${sessionOf(request)?.device_label ?? "unknown"}`,
        peer: peerOf(request),
        action: "provider.check",
        target: `provider:${name}`,
        result: "ok",
        detail: { state: checked.state, ok: checked.ok },
      });
      return checked;
    },
  );
}
