/**
 * `POST /api/approvals/:id` and `GET /api/sessions/:id/approvals`, under /api.
 *
 * The plugin's hooks require sign-in, and the Origin rule of every mutating route
 * applies before a handler runs: without a cookie the answer is 401, with a wrong
 * Origin 403, and nothing is decided. The cookie's age is not asked here: an answer
 * can only let the agent act as `agent` and under the guard, never publish. "Allow and stop
 * asking" gives no more than `PUT /api/sessions/:id/permission`, which asks for the same.
 */
import {
  approvalResponseSchema,
  approvalsResponseSchema,
  decideApprovalRequestSchema,
  isApprovalId,
  isSessionId,
} from "@holt/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { ApprovalService } from "./service.js";

export interface ApprovalServices {
  service: Pick<ApprovalService, "decide" | "list">;
  /** Whether a session of this id exists. */
  sessionExists: (id: string) => boolean;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface ApprovalApiDependencies extends ApprovalServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

const DECIDE_BODY_LIMIT = 4096;

export function registerApprovalApi(api: FastifyInstance, deps: ApprovalApiDependencies): void {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const onRequest = refuseForeignOrigin(deps.publicOrigin);

  api.get<{ Params: { id: string } }>(
    "/sessions/:id/approvals",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!isSessionId(id)) return reply.code(400).send({ error: "bad session id" });
      if (!deps.sessionExists(id)) return reply.code(404).send({ error: "no such session" });
      return approvalsResponseSchema.parse({ approvals: deps.service.list(id) });
    },
  );

  api.post<{ Params: { id: string } }>(
    "/approvals/:id",
    { bodyLimit: DECIDE_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const session = sessionOf(request);
      // Only the owner's browser answers: not the agent's socket, nobody without a sign-in.
      if (session === undefined || isAgentRequest(request)) {
        return reply.code(403).send({ error: "forbidden" });
      }
      const { id } = request.params;
      const parsed = decideApprovalRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "bad request" });
      if (!isApprovalId(id)) return reply.code(404).send({ error: "no such approval" });
      const outcome = deps.service.decide(id, parsed.data, {
        actor: `owner:${session.device_label}`,
        device: session.device_label,
        peer: peerOf(request),
      });
      if (!outcome.ok) {
        return reply.code(outcome.status).send({
          error: outcome.error,
          ...(outcome.approval === undefined ? {} : { approval: outcome.approval }),
        });
      }
      return reply.code(200).send(approvalResponseSchema.parse({ approval: outcome.approval }));
    },
  );
}
