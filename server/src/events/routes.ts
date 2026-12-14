/**
 * The agent socket's own router. It serves `POST /internal/agent-event` and
 * nothing else: every other path, method and file answers 404, and none of the
 * web app's routes, sign-in rules or static files exist here.
 *
 * The caller is a hook of an agent session, on a Unix socket the agent user can
 * reach. What authorizes it is the session's own token (`Authorization: Bearer`),
 * which names one session. There is no tailnet identity and no cookie on this
 * socket, and the token is not accepted anywhere else.
 */
import { randomUUID } from "node:crypto";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import type { Logger } from "pino";
import { rejectClientError, type HoltApp } from "../http.js";
import { knownErrorCode } from "../logger.js";
import { sanitizeUrlPath } from "../safe-url.js";
import { applySecurityHeaders, enforceSecurityHeadersAtWrite } from "../security-headers.js";
import { markAgentSocketRequest } from "../sessions/channel.js";
import {
  agentEventSchema,
  EVENT_BODY_LIMIT,
  type AgentEventName,
  type AgentEventService,
} from "./service.js";
import { bearerToken, type SessionTokens } from "./tokens.js";

export const AGENT_EVENT_PATH = "/internal/agent-event";

export interface AgentAppDependencies {
  logger: Logger;
  tokens: Pick<SessionTokens, "check">;
  events: Pick<AgentEventService, "apply">;
}

const CLIENT_ERROR_BODY = '{"error":"bad_request"}';

/** The session a request's token belongs to, kept for the handler. */
const tokenSessions = new WeakMap<FastifyRequest, string>();

export function buildAgentApp(deps: AgentAppDependencies): HoltApp {
  const app = Fastify({
    loggerInstance: deps.logger,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: EVENT_BODY_LIMIT,
    // A hook reports after every tool call: one line for each would drown the log.
    logController: new LogController({ disableRequestLogging: true }),
    clientErrorHandler: (error, socket) => {
      rejectClientError(deps.logger, error, socket);
    },
    frameworkErrors: (error, request, reply) => {
      request.log.info(
        {
          method: request.method,
          path: sanitizeUrlPath(request.raw.url),
          reason: knownErrorCode((error as { code?: unknown }).code) ?? "other",
        },
        "bad request",
      );
      const plain: FastifyReply = reply;
      applySecurityHeaders(plain, true);
      return plain.code(400).type("application/json; charset=utf-8").send(CLIENT_ERROR_BODY);
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    // First of all, so a route that is for the owner alone can tell where this came from.
    markAgentSocketRequest(request.raw);
    applySecurityHeaders(reply, true);
    enforceSecurityHeadersAtWrite(reply.raw, true);
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    applySecurityHeaders(reply, true);
    return payload;
  });

  app.setNotFoundHandler((request, reply) => {
    request.log.info(
      { method: request.method, path: sanitizeUrlPath(request.url) },
      "route not found",
    );
    return reply.code(404).send({ error: "not_found" });
  });

  app.setErrorHandler((error: { statusCode?: unknown; code?: unknown }, request, reply) => {
    const status =
      typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    request.log.info(
      { reason: knownErrorCode(error.code) ?? "other", status },
      "agent event request failed",
    );
    const text =
      status === 413
        ? "payload_too_large"
        : status === 415
          ? "unsupported_media_type"
          : status >= 500
            ? "internal_error"
            : "bad_request";
    return reply.code(status).send({ error: text });
  });

  // The token comes first: a refused caller learns nothing about the body, and a
  // body that was refused changes nothing.
  const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
    const checked = deps.tokens.check(bearerToken(request.headers.authorization));
    if (!checked.ok) {
      request.log.info({ reason: checked.reason }, "agent event refused: no valid token");
      return reply.code(401).header("www-authenticate", "Bearer").send({ error: "unauthorized" });
    }
    tokenSessions.set(request, checked.sessionId);
    return undefined;
  };

  app.post(
    AGENT_EVENT_PATH,
    { onRequest: authorize, bodyLimit: EVENT_BODY_LIMIT },
    async (request, reply) => {
      const type = request.headers["content-type"] ?? "";
      if (!/^application\/json\s*(;|$)/i.test(type)) {
        return reply.code(415).send({ error: "unsupported_media_type" });
      }
      const sessionId = tokenSessions.get(request);
      const parsed = agentEventSchema.safeParse(request.body);
      if (!parsed.success || sessionId === undefined) {
        return reply.code(400).send({ error: "bad_request" });
      }
      // A token speaks for its own session only.
      if (parsed.data.session_id !== sessionId) {
        request.log.info({ session: sessionId }, "agent event refused: another session's token");
        return reply.code(403).send({ error: "forbidden" });
      }
      const event: AgentEventName = parsed.data.event;
      const outcome = deps.events.apply(sessionId, event, parsed.data.message);
      if (!outcome.ok) {
        return reply.code(409).send({ error: "session_not_active" });
      }
      return { ok: true };
    },
  );

  return app;
}
