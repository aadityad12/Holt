/**
 * HTTP routes for Arena under `/api/arena`.
 *
 * Enforces the same owner sign-in, foreign Origin refusal, agent-socket refusal,
 * and `cache-control: no-store` rules as the usage and evaluation APIs.
 */
import {
  ARENA_ID_RE,
  ARENA_MATCH_ID_RE,
  ARENA_SHA256_RE,
  arenaCreateMatchRequestSchema,
  arenaEstimateRequestSchema,
  arenaEstimateResponseSchema,
  arenaMatchResponseSchema,
  arenaMatchesResponseSchema,
  arenaRecipeDetailResponseSchema,
  arenaRecipeMutationResponseSchema,
  arenaRecipesResponseSchema,
  arenaResultsResponseSchema,
  arenaTasksResponseSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { ArenaActorContext, ArenaService } from "./match.js";

/** Recipe payloads can carry up to 1 MiB of skill files plus a 64 KiB prompt. */
const ARENA_RECIPE_BODY_LIMIT = 2 * 1024 * 1024;
const ARENA_SMALL_BODY_LIMIT = 64 * 1024;

export interface ArenaServices {
  service: ArenaService;
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface ArenaRouteOptions extends ArenaServices {
  publicOrigin?: string;
}

function actorContextOf(request: FastifyRequest): ArenaActorContext {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

export function registerArenaApi(api: FastifyInstance, options: ArenaRouteOptions): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(options.publicOrigin), requireOwner];
  const { service } = options;

  api.get("/arena/tasks", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const tasks = await service.listTasks();
    return arenaTasksResponseSchema.parse({ tasks });
  });

  api.get("/arena/recipes", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const recipes = service.listRecipes();
    return arenaRecipesResponseSchema.parse({ recipes });
  });

  api.get<{ Params: { id: string } }>(
    "/arena/recipes/:id",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!ARENA_ID_RE.test(id)) {
        return reply.code(404).send({ error: "recipe_not_found" });
      }
      const detail = service.getRecipe(id);
      if (detail === undefined) {
        return reply.code(404).send({ error: "recipe_not_found" });
      }
      return arenaRecipeDetailResponseSchema.parse(detail);
    },
  );

  api.post(
    "/arena/recipes",
    { onRequest, bodyLimit: ARENA_RECIPE_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const body = request.body;
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return reply.code(400).send({ error: "invalid_recipe" });
      }
      const { id, ...spec } = body as Record<string, unknown>;
      if (typeof id !== "string" || !ARENA_ID_RE.test(id)) {
        return reply.code(400).send({ error: "invalid_recipe", message: "invalid recipe id" });
      }
      const outcome = service.createRecipe(id, spec, actorContextOf(request));
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
      }
      return reply
        .code(201)
        .send(arenaRecipeMutationResponseSchema.parse({ recipe: outcome.recipe }));
    },
  );

  api.put<{ Params: { id: string } }>(
    "/arena/recipes/:id",
    { onRequest, bodyLimit: ARENA_RECIPE_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!ARENA_ID_RE.test(id)) {
        return reply.code(404).send({ error: "recipe_not_found" });
      }
      const outcome = service.updateRecipe(id, request.body, actorContextOf(request));
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
      }
      return reply
        .code(201)
        .send(arenaRecipeMutationResponseSchema.parse({ recipe: outcome.recipe }));
    },
  );

  api.post(
    "/arena/estimate",
    { onRequest, bodyLimit: ARENA_SMALL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const parsed = arenaEstimateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_estimate_request" });
      }
      const outcome = await service.estimateMatch(parsed.data);
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
      }
      return arenaEstimateResponseSchema.parse(outcome.estimate);
    },
  );

  api.get("/arena/matches", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return arenaMatchesResponseSchema.parse(service.overview());
  });

  api.post(
    "/arena/waiting",
    { onRequest, bodyLimit: ARENA_SMALL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const parsed = arenaCreateMatchRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_match_request" });
      }
      const outcome = await service.waitForLeftover(parsed.data, actorContextOf(request));
      if (!outcome.ok) {
        const { status, error, message, estimate } = outcome;
        return reply
          .code(status)
          .send({ error, message, ...(estimate === undefined ? {} : { estimate }) });
      }
      return reply.code(201).send(arenaMatchesResponseSchema.parse(service.overview()));
    },
  );

  api.delete<{ Params: { id: string } }>(
    "/arena/waiting/:id",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!service.removeWaiting(request.params.id, actorContextOf(request))) {
        return reply.code(404).send({ error: "match_not_found" });
      }
      return arenaMatchesResponseSchema.parse(service.overview());
    },
  );

  api.get<{ Params: { id: string } }>(
    "/arena/matches/:id",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!ARENA_MATCH_ID_RE.test(id)) {
        return reply.code(404).send({ error: "match_not_found" });
      }
      const match = service.getMatch(id);
      if (match === undefined) {
        return reply.code(404).send({ error: "match_not_found" });
      }
      return arenaMatchResponseSchema.parse({ match });
    },
  );

  api.post(
    "/arena/matches",
    { onRequest, bodyLimit: ARENA_SMALL_BODY_LIMIT },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const parsed = arenaCreateMatchRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_match_request" });
      }
      const outcome = await service.createMatch(parsed.data, actorContextOf(request));
      if (!outcome.ok) {
        return reply.code(outcome.status).send({
          error: outcome.error,
          message: outcome.message,
          ...(outcome.estimate === undefined ? {} : { estimate: outcome.estimate }),
        });
      }
      return reply.code(201).send(arenaMatchResponseSchema.parse({ match: outcome.match }));
    },
  );

  api.post<{ Params: { id: string } }>(
    "/arena/matches/:id/cancel",
    { onRequest, bodyLimit: 1024 },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!ARENA_MATCH_ID_RE.test(id)) {
        return reply.code(404).send({ error: "match_not_found" });
      }
      const outcome = await service.cancelMatch(id, actorContextOf(request));
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
      }
      return arenaMatchResponseSchema.parse({ match: outcome.match });
    },
  );

  api.get<{ Querystring: { task_id?: string; task_version?: string } }>(
    "/arena/results",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { task_id: taskId, task_version: taskVersion } = request.query;
      if (taskId !== undefined && taskId !== "" && !ARENA_ID_RE.test(taskId)) {
        return reply.code(400).send({ error: "invalid_task_id" });
      }
      if (taskVersion !== undefined && taskVersion !== "" && !ARENA_SHA256_RE.test(taskVersion)) {
        return reply.code(400).send({ error: "invalid_task_version" });
      }
      const result = await service.results({
        ...(taskId !== undefined && taskId !== "" ? { taskId } : {}),
        ...(taskVersion !== undefined && taskVersion !== "" ? { taskVersion } : {}),
      });
      return arenaResultsResponseSchema.parse(result);
    },
  );
}
