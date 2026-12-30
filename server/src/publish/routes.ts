/**
 * `GET /api/publish/preview`, `POST /api/publish/check-text` and `POST
 * /api/publish`, under /api. The plugin's hooks require sign-in. Each refuses a
 * foreign Origin, the agent socket and a request with no signed-in session.
 */
import {
  publishErrorSchema,
  publishPreviewSchema,
  publishRequestSchema,
  publishResponseSchema,
  publishTextRequestSchema,
  publishTextResponseSchema,
  isSessionId,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { PublishFailure, PublishService } from "./service.js";

/** 60,000 characters can be six bytes each once escaped, and the rest is small. */
const BODY_LIMIT = 512 * 1024;

export interface PublishServices {
  service: Pick<PublishService, "preview" | "checkText" | "publish">;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface PublishApiDependencies extends PublishServices {
  publicOrigin?: string;
}

function fail(reply: FastifyReply, failure: PublishFailure) {
  return reply
    .code(failure.status)
    .header("cache-control", "no-store")
    .send(
      publishErrorSchema.parse({
        ok: false,
        reason: failure.reason,
        ...(failure.problems === undefined ? {} : { problems: failure.problems }),
      }),
    );
}

function refuse(reply: FastifyReply, status: 400 | 403, reason: string) {
  return fail(reply, { ok: false, status, reason });
}

export function registerPublishApi(api: FastifyInstance, deps: PublishApiDependencies): void {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const onRequest = [
    refuseForeignOrigin(deps.publicOrigin),
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (isAgentRequest(request)) {
        return refuse(reply, 403, "publishing cannot be done from the agent socket");
      }
      if (sessionOf(request) === undefined) {
        return refuse(reply, 403, "publishing needs a signed-in browser");
      }
      return undefined;
    },
  ];
  const options = { onRequest, config: { auditRefusals: true } };

  api.get<{ Querystring: { session?: unknown } }>(
    "/publish/preview",
    options,
    async (request, reply) => {
      const id = request.query.session;
      if (!isSessionId(id)) {
        return refuse(reply, 400, "bad session id");
      }
      const outcome = await deps.service.preview(id);
      if (!outcome.ok) return fail(reply, outcome);
      reply.header("cache-control", "no-store");
      return publishPreviewSchema.parse(outcome.preview);
    },
  );

  api.post("/publish/check-text", { ...options, bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const parsed = publishTextRequestSchema.safeParse(request.body);
    if (!parsed.success || !isSessionId(parsed.data.session_id)) {
      return refuse(reply, 400, "bad request: session_id, title and body only");
    }
    const outcome = await deps.service.checkText(parsed.data);
    if (!outcome.ok) return fail(reply, outcome);
    reply.header("cache-control", "no-store");
    return publishTextResponseSchema.parse(outcome.result);
  });

  api.post("/publish", { ...options, bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const session = sessionOf(request);
    if (session === undefined) {
      return refuse(reply, 403, "publishing needs a signed-in browser");
    }
    const parsed = publishRequestSchema.safeParse(request.body);
    if (!parsed.success || !isSessionId(parsed.data.session_id)) {
      return refuse(reply, 400, "bad request: session_id, title, body, head and attested only");
    }
    const outcome = await deps.service.publish(parsed.data, {
      actor: `owner:${session.device_label}`,
      peer: peerOf(request),
      signedInAt: session.verified_at,
    });
    if (!outcome.ok) return fail(reply, outcome);
    reply.header("cache-control", "no-store");
    return publishResponseSchema.parse(outcome.result);
  });
}
