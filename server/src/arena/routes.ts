/**
 * HTTP routes for Arena under `/api/arena`.
 *
 * Enforces the same owner sign-in, foreign Origin refusal, agent-socket refusal,
 * and `cache-control: no-store` rules as the usage and evaluation APIs.
 */
import {
  ARENA_ID_RE,
  ARENA_SHA256_RE,
  arenaBallotResponseSchema,
  arenaCreateMatchRequestSchema,
  arenaCreateTaskRequestSchema,
  arenaEstimateRequestSchema,
  arenaEstimateResponseSchema,
  arenaMatchResponseSchema,
  arenaMatchesResponseSchema,
  arenaRecipeDetailResponseSchema,
  arenaRecipeMutationResponseSchema,
  arenaRecipesResponseSchema,
  arenaResultsResponseSchema,
  arenaRunEvidenceSchema,
  arenaTaskDetailResponseSchema,
  arenaTasksResponseSchema,
  arenaVoteRequestSchema,
  arenaVoteResponseSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import type { ArenaActorContext, ArenaErrorResult, ArenaService } from "./match.js";

/** Recipe payloads can carry up to 1 MiB of skill files plus a 64 KiB prompt. */
const ARENA_RECIPE_BODY_LIMIT = 2 * 1024 * 1024;
/** Sixteen hidden files of 256 KiB, whose quotes and line ends take two bytes each. */
const ARENA_TASK_BODY_LIMIT = 9 * 1024 * 1024;
const ARENA_SMALL_BODY_LIMIT = 64 * 1024;

export interface ArenaServices {
  service: ArenaService;
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface ArenaRouteOptions extends ArenaServices {
  publicOrigin?: string;
}

interface ById {
  Params: { id: string };
}

function actorContextOf(request: FastifyRequest): ArenaActorContext {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

function sendRefusal(reply: FastifyReply, { status, error, message, estimate }: ArenaErrorResult) {
  return reply
    .code(status)
    .send({ error, message, ...(estimate === undefined ? {} : { estimate }) });
}

export function registerArenaApi(api: FastifyInstance, options: ArenaRouteOptions): void {
  const isAgentRequest = options.isAgentRequest ?? isAgentSocketRequest;
  const requireOwner = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    if (isAgentRequest(request)) return reply.code(403).send({ error: "forbidden" });
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(options.publicOrigin), requireOwner];
  const small = { onRequest, bodyLimit: ARENA_SMALL_BODY_LIMIT };
  const { service } = options;

  api.get("/arena/tasks", { onRequest }, async () =>
    arenaTasksResponseSchema.parse({ tasks: await service.listTasks() }),
  );

  api.get<ById>("/arena/tasks/:id", { onRequest }, async (request, reply) => {
    const detail = await service.getTask(request.params.id);
    if (detail === undefined) return reply.code(404).send({ error: "task_not_found" });
    return arenaTaskDetailResponseSchema.parse(detail);
  });

  api.post(
    "/arena/tasks",
    { onRequest, bodyLimit: ARENA_TASK_BODY_LIMIT },
    async (request, reply) => {
      const parsed = arenaCreateTaskRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_task" });
      const outcome = await service.createTask(parsed.data, actorContextOf(request));
      if (!outcome.ok) return sendRefusal(reply, outcome);
      return reply.code(201).send(arenaTaskDetailResponseSchema.parse(outcome.detail));
    },
  );

  api.delete<ById>("/arena/tasks/:id", { onRequest }, async (request, reply) => {
    const outcome = await service.deleteTask(request.params.id, actorContextOf(request));
    if (!outcome.ok) return sendRefusal(reply, outcome);
    return arenaTasksResponseSchema.parse({ tasks: await service.listTasks() });
  });

  api.get("/arena/recipes", { onRequest }, async () =>
    arenaRecipesResponseSchema.parse({ recipes: service.listRecipes() }),
  );

  api.get<ById>("/arena/recipes/:id", { onRequest }, async (request, reply) => {
    const detail = service.getRecipe(request.params.id);
    if (detail === undefined) return reply.code(404).send({ error: "recipe_not_found" });
    return arenaRecipeDetailResponseSchema.parse(detail);
  });

  api.post(
    "/arena/recipes",
    { onRequest, bodyLimit: ARENA_RECIPE_BODY_LIMIT },
    async (request, reply) => {
      const body = request.body;
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return reply.code(400).send({ error: "invalid_recipe" });
      }
      const { id, ...spec } = body as Record<string, unknown>;
      if (typeof id !== "string" || !ARENA_ID_RE.test(id)) {
        return reply.code(400).send({ error: "invalid_recipe", message: "invalid recipe id" });
      }
      const outcome = service.createRecipe(id, spec, actorContextOf(request));
      if (!outcome.ok) return sendRefusal(reply, outcome);
      return reply
        .code(201)
        .send(arenaRecipeMutationResponseSchema.parse({ recipe: outcome.recipe }));
    },
  );

  api.put<ById>(
    "/arena/recipes/:id",
    { onRequest, bodyLimit: ARENA_RECIPE_BODY_LIMIT },
    async (request, reply) => {
      const { id } = request.params;
      if (!ARENA_ID_RE.test(id)) return reply.code(404).send({ error: "recipe_not_found" });
      const outcome = service.updateRecipe(id, request.body, actorContextOf(request));
      if (!outcome.ok) return sendRefusal(reply, outcome);
      return reply
        .code(201)
        .send(arenaRecipeMutationResponseSchema.parse({ recipe: outcome.recipe }));
    },
  );

  api.post("/arena/estimate", small, async (request, reply) => {
    const parsed = arenaEstimateRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_estimate_request" });
    const outcome = await service.estimateMatch(parsed.data);
    if (!outcome.ok) return sendRefusal(reply, outcome);
    return arenaEstimateResponseSchema.parse(outcome.estimate);
  });

  api.get("/arena/matches", { onRequest }, async () =>
    arenaMatchesResponseSchema.parse(service.overview()),
  );

  api.post("/arena/waiting", small, async (request, reply) => {
    const parsed = arenaCreateMatchRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_match_request" });
    const outcome = await service.waitForLeftover(parsed.data, actorContextOf(request));
    if (!outcome.ok) return sendRefusal(reply, outcome);
    return reply.code(201).send(arenaMatchesResponseSchema.parse(service.overview()));
  });

  api.delete<ById>("/arena/waiting/:id", { onRequest }, async (request, reply) => {
    if (!service.removeWaiting(request.params.id, actorContextOf(request))) {
      return reply.code(404).send({ error: "match_not_found" });
    }
    return arenaMatchesResponseSchema.parse(service.overview());
  });

  api.get<ById>("/arena/matches/:id", { onRequest }, async (request, reply) => {
    const match = service.getMatch(request.params.id);
    if (match === undefined) return reply.code(404).send({ error: "match_not_found" });
    return arenaMatchResponseSchema.parse({ match });
  });

  api.post("/arena/matches", small, async (request, reply) => {
    const parsed = arenaCreateMatchRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_match_request" });
    const outcome = await service.createMatch(parsed.data, actorContextOf(request));
    if (!outcome.ok) return sendRefusal(reply, outcome);
    return reply.code(201).send(arenaMatchResponseSchema.parse({ match: outcome.match }));
  });

  api.post<ById>(
    "/arena/matches/:id/cancel",
    { onRequest, bodyLimit: 1024 },
    async (request, reply) => {
      const outcome = await service.cancelMatch(request.params.id, actorContextOf(request));
      if (!outcome.ok) return sendRefusal(reply, outcome);
      return arenaMatchResponseSchema.parse({ match: outcome.match });
    },
  );

  api.delete<ById>("/arena/matches/:id", { onRequest }, async (request, reply) => {
    const outcome = service.deleteMatch(request.params.id, actorContextOf(request));
    if (!outcome.ok) return sendRefusal(reply, outcome);
    return arenaMatchesResponseSchema.parse(service.overview());
  });

  api.get<ById>("/arena/runs/:id/evidence", { onRequest }, async (request, reply) => {
    const evidence = service.evidence(request.params.id);
    if (evidence === undefined) return reply.code(404).send({ error: "evidence_not_found" });
    return arenaRunEvidenceSchema.parse(evidence);
  });

  api.get<ById>("/arena/matches/:id/ballot", { onRequest }, async (request, reply) => {
    const ballot = service.ballot(request.params.id);
    if (ballot === undefined) return reply.code(404).send({ error: "match_not_found" });
    return arenaBallotResponseSchema.parse(ballot);
  });

  api.post<ById>(
    "/arena/ballots/:id/vote",
    { onRequest, bodyLimit: 1024 },
    async (request, reply) => {
      const parsed = arenaVoteRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "invalid_vote" });
      const outcome = service.vote(request.params.id, parsed.data.vote, actorContextOf(request));
      if (!outcome.ok) return sendRefusal(reply, outcome);
      return arenaVoteResponseSchema.parse(outcome.result);
    },
  );

  api.get<{ Querystring: { task_id?: string; task_version?: string } }>(
    "/arena/results",
    { onRequest },
    async (request, reply) => {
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
