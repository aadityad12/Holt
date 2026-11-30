import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from "fastify";
import type { Logger } from "pino";
import { denyAllUntilSignIn, denyApiPathUntilSignIn } from "./auth/deny-all.js";
import type { Db } from "./db.js";
import { knownErrorCode } from "./logger.js";
import { sanitizeUrlPath } from "./safe-url.js";
import { collectStatus } from "./status.js";

export interface AppDependencies {
  db: Db;
  logger: Logger;
  /** When the server started, as Date.now() milliseconds. */
  startedAtMs?: number;
}

const CLIENT_ERROR_BODY = '{"error":"bad_request"}';

/**
 * Answers a request that Node's HTTP parser rejected (garbage bytes, bad
 * framing, a header that is too large) and drops the connection.
 *
 * Fastify's default handler logs the whole parser error. That error carries
 * `rawPacket`, the raw bytes the client sent, which may hold credentials. This
 * handler logs only the parser error identifier (reason) and the status it answered with.
 */
export function rejectClientError(log: Logger, error: NodeJS.ErrnoException, socket: Duplex): void {
  // A reset connection is already gone; there is nothing to answer.
  if (error.code === "ECONNRESET" || socket.destroyed) {
    return;
  }
  let status = 400;
  if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
    status = 408;
  } else if (error.code === "HPE_HEADER_OVERFLOW") {
    status = 431;
  }
  const reason = knownErrorCode(error.code) ?? "other";
  // The key is not called `code`: the logger redacts that name.
  log.trace({ clientError: { reason, status } }, "client error");
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Bad Request"}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${CLIENT_ERROR_BODY.length}\r\n` +
        `Connection: close\r\n\r\n${CLIENT_ERROR_BODY}`,
    );
  }
  socket.destroy();
}

export type HoltApp = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>;

export function buildApp(deps: AppDependencies): HoltApp {
  const startedAtMs = deps.startedAtMs ?? Date.now();

  const app = Fastify({
    loggerInstance: deps.logger,
    // Every request gets a fresh id. A client-supplied id is never trusted.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    clientErrorHandler: (error, socket) => {
      rejectClientError(deps.logger, error, socket);
    },
    // Fastify's own answer to a URL it cannot decode (`/a%ZZ`) echoes the
    // request target, query string included. Send a fixed body instead.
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
      return plain.code(400).type("application/json; charset=utf-8").send(CLIENT_ERROR_BODY);
    },
  });

  // A route's own log serializers would replace the ones that redact, and the
  // logger refuses them with a TypeError when the first request arrives. Fail
  // when the route is registered instead.
  app.addHook("onRoute", (route) => {
    if (route.logSerializers !== undefined) {
      throw new Error(
        `route ${route.method.toString()} ${route.url}: logSerializers is not allowed`,
      );
    }
  });

  // Until sign-in exists (#6), nothing under /api/ is reachable, whichever
  // plugin or file registered the route. This runs for every request, so a
  // route added at the root as app.get("/api/x") is closed too.
  app.addHook("onRequest", denyApiPathUntilSignIn);

  // Fastify's default 404 handler puts the raw URL, query string included, in
  // its log line and its response body. Log the path only and send a fixed body.
  app.setNotFoundHandler((request, reply) => {
    request.log.info(
      { method: request.method, path: sanitizeUrlPath(request.url) },
      "route not found",
    );
    return reply.code(404).send({ error: "not_found" });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "request failed");
    const status =
      typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    // Never send error text or stack traces back to the client.
    return reply.code(status).send({ error: status >= 500 ? "internal_error" : "bad_request" });
  });

  // Liveness only: the body is exactly {"ok":true}. No version, no paths.
  app.get(
    "/healthz",
    {
      schema: {
        response: {
          200: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      },
    },
    async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { ok: true };
    },
  );

  // Routes meant for signed-in users go in this plugin, behind the auth hook.
  // Until sign-in (#6) exists the hook, like the root hook above, denies all.
  void app.register(
    async (api) => {
      api.addHook("onRequest", denyAllUntilSignIn);
      api.get("/status", async () => collectStatus(deps.db, startedAtMs));
    },
    { prefix: "/api" },
  );

  return app;
}
