import type { ActionDispatchResponse, PendingResponse, RunAgainResponse } from "@holt/shared";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { ACT_CONTRACT } from "./contract.js";
import type { ActionDispatcher, DispatchContext, DispatchOutcome } from "./dispatcher.js";
import type { PendingStore } from "./pending.js";
import type { RunAgainDispatcher, RunAgainOutcome } from "./run-again.js";
import {
  inspectionBody,
  inspectActionText,
  parseActionTextInput,
  type TextCheckOptions,
} from "./text-gate.js";
import { isJsonObject } from "./validate.js";

export interface ActionServices {
  dispatcher: ActionDispatcher;
  store: PendingStore;
  /** Scout text check for `POST /api/actions/check-text`. The dispatch path has its own. */
  textCheck?: TextCheckOptions;
}

export interface ActionApiDependencies extends ActionServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

export interface RunAgainServices {
  dispatcher: RunAgainDispatcher;
}

const RUN_AGAIN_BODY_LIMIT = 1024;
const NOT_JSON = Symbol("not JSON");

/** No body, or `{}`. */
function isEmptyBody(body: unknown): boolean {
  return body === undefined || (isJsonObject(body) && Object.keys(body).length === 0);
}

/** Who is asking: the signed-in session and the peer, never anything the request says. */
function contextOf(request: FastifyRequest): DispatchContext {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

function answer(reply: FastifyReply, outcome: DispatchOutcome) {
  // A tracked dispatch always has its row: only a dry run has none, and the API makes no dry runs.
  const body: ActionDispatchResponse = outcome.ok
    ? { ok: true, pending: outcome.pending! }
    : { ok: false, error: outcome.error };
  return reply.code(outcome.status).header("cache-control", "no-store").send(body);
}

function answerRunAgain(reply: FastifyReply, outcome: RunAgainOutcome) {
  const body: RunAgainResponse = outcome.ok
    ? { ok: true, dispatch: outcome.dispatch }
    : { ok: false, error: outcome.error };
  return reply.code(outcome.status).header("cache-control", "no-store").send(body);
}

/** The action routes, under /api. The plugin's hooks require sign-in. */
export function registerActionApi(api: FastifyInstance, deps: ActionApiDependencies): void {
  api.get(
    "/pending",
    { onRequest: refuseForeignOrigin(deps.publicOrigin) },
    async (_request, reply): Promise<PendingResponse> => {
      reply.header("cache-control", "no-store");
      return { pending: deps.store.list() };
    },
  );

  // A plugin of its own: its JSON parser, which lets a bad body reach the
  // handler to be recorded, is not the one the other routes use. It inherits
  // the sign-in hooks of `api`.
  void api.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        try {
          done(null, JSON.parse(String(body)) as unknown);
        } catch {
          done(null, NOT_JSON);
        }
      },
    );

    scope.post(
      "/actions",
      {
        bodyLimit: ACT_CONTRACT.limits.max_request_bytes,
        // A refused attempt to act is recorded, also before sign-in.
        config: { auditRefusals: true },
        errorHandler: (error: FastifyError, request, reply) => {
          if (error.statusCode === 413) {
            return answer(
              reply,
              deps.dispatcher.refuse(413, "request too large", contextOf(request)),
            );
          }
          if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
            deps.dispatcher.refuse(400, "bad request", contextOf(request));
          }
          // The app's own handler answers everything else.
          throw error;
        },
      },
      async (request, reply) => {
        const context = contextOf(request);
        const outcome =
          request.body === NOT_JSON
            ? deps.dispatcher.refuse(400, "bad JSON", context)
            : await deps.dispatcher.dispatchAction(request.body, context);
        return answer(reply, outcome);
      },
    );

    scope.post(
      "/actions/check-text",
      {
        bodyLimit: ACT_CONTRACT.limits.max_request_bytes,
        onRequest: refuseForeignOrigin(deps.publicOrigin),
        config: { auditRefusals: true },
        errorHandler: (error: FastifyError, _request, reply) => {
          if (error.statusCode === 413) {
            return reply
              .code(413)
              .header("cache-control", "no-store")
              .send({ ok: false, error: "request too large", problems: [] });
          }
          throw error;
        },
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (request.body === NOT_JSON) {
          return reply.code(400).send({ ok: false, error: "bad JSON", problems: [] });
        }
        const parsed = parseActionTextInput(request.body);
        if (parsed === undefined) {
          return reply.code(400).send({ ok: false, error: "bad request", problems: [] });
        }
        const inspected = await inspectActionText(deps.textCheck ?? { directory: "" }, parsed);
        if (!inspected.ok && inspected.error !== undefined && inspected.problems.length === 0) {
          return reply.code(502).send({ ok: false, error: inspected.error, problems: [] });
        }
        return inspectionBody(inspected);
      },
    );
  });
}

/**
 * `POST /api/run-again`, under /api. It takes no body and is not an `act.yml`
 * action. The plugin's hooks require sign-in and check the Origin.
 */
export function registerRunAgainApi(api: FastifyInstance, deps: RunAgainServices): void {
  void api.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        const text = String(body);
        try {
          done(null, text === "" ? undefined : (JSON.parse(text) as unknown));
        } catch {
          done(null, NOT_JSON);
        }
      },
    );

    scope.post(
      "/run-again",
      {
        bodyLimit: RUN_AGAIN_BODY_LIMIT,
        config: { auditRefusals: true },
        errorHandler: (error: FastifyError, request, reply) => {
          if (error.statusCode === 413) {
            return answerRunAgain(
              reply,
              deps.dispatcher.refuse(413, "request too large", contextOf(request)),
            );
          }
          if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
            deps.dispatcher.refuse(400, "bad request", contextOf(request));
          }
          // The app's own handler answers everything else.
          throw error;
        },
      },
      async (request, reply) => {
        const context = contextOf(request);
        if (request.body === NOT_JSON) {
          return answerRunAgain(reply, deps.dispatcher.refuse(400, "bad JSON", context));
        }
        if (!isEmptyBody(request.body)) {
          return answerRunAgain(
            reply,
            deps.dispatcher.refuse(400, "run again takes no body", context),
          );
        }
        return answerRunAgain(reply, await deps.dispatcher.dispatch(context));
      },
    );
  });
}
