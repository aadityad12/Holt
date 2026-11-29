import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import { denyAllUntilSignIn } from "./auth/deny-all.js";
import type { Db } from "./db.js";
import { collectStatus } from "./status.js";

export interface AppDependencies {
  db: Db;
  logger: Logger;
  /** When the server started, as Date.now() milliseconds. */
  startedAtMs?: number;
}

export type HoltApp = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>;

export function buildApp(deps: AppDependencies): HoltApp {
  const startedAtMs = deps.startedAtMs ?? Date.now();

  const app = Fastify({
    loggerInstance: deps.logger,
    // Every request gets a fresh id. A client-supplied id is never trusted.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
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

  // Everything under /api sits behind the auth hook, which denies all until
  // sign-in (#6) exists.
  void app.register(
    async (api) => {
      api.addHook("onRequest", denyAllUntilSignIn);
      api.get("/status", async () => collectStatus(deps.db, startedAtMs));
    },
    { prefix: "/api" },
  );

  return app;
}
