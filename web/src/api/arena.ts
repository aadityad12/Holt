import {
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
  type ArenaCreateMatchRequest,
  type ArenaCreateTaskRequest,
  type ArenaEstimateRequest,
  type ArenaEstimateResponse,
  type ArenaMatchResponse,
  type ArenaMatchesResponse,
  type ArenaRecipeDetailResponse,
  type ArenaRecipeDto,
  type ArenaRecipeMutationResponse,
  type ArenaRecipesResponse,
  type ArenaResultsResponse,
  type ArenaRunEvidenceDto,
  type ArenaTaskDetailResponse,
  type ArenaTasksResponse,
} from "@holt/shared";
import { ApiResponseError, apiRequest, type FetchStatusOptions } from "../api.js";

/** A setup recipe as it is created or saved: what the owner writes, without what the server adds. */
export type ArenaRecipeInput = Omit<
  ArenaRecipeDto,
  "schema_version" | "id" | "version" | "created_at" | "content_hash"
>;

export function fetchArenaTasks(options: FetchStatusOptions = {}): Promise<ArenaTasksResponse> {
  return apiRequest("/api/arena/tasks", { schema: arenaTasksResponseSchema, ...options });
}

export function fetchArenaTask(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaTaskDetailResponse> {
  return apiRequest(`/api/arena/tasks/${encodeURIComponent(id)}`, {
    schema: arenaTaskDetailResponseSchema,
    ...options,
  });
}

export function createArenaTask(
  request: ArenaCreateTaskRequest,
  options: FetchStatusOptions = {},
): Promise<ArenaTaskDetailResponse> {
  return apiRequest("/api/arena/tasks", {
    ...options,
    method: "POST",
    json: arenaCreateTaskRequestSchema.parse(request),
    schema: arenaTaskDetailResponseSchema,
  });
}

/** The tasks that are left. */
export function deleteArenaTask(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaTasksResponse> {
  return apiRequest(`/api/arena/tasks/${encodeURIComponent(id)}`, {
    ...options,
    method: "DELETE",
    json: {},
    schema: arenaTasksResponseSchema,
  });
}

export function fetchArenaRecipes(options: FetchStatusOptions = {}): Promise<ArenaRecipesResponse> {
  return apiRequest("/api/arena/recipes", { schema: arenaRecipesResponseSchema, ...options });
}

export function fetchArenaRecipe(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaRecipeDetailResponse> {
  return apiRequest(`/api/arena/recipes/${encodeURIComponent(id)}`, {
    schema: arenaRecipeDetailResponseSchema,
    ...options,
  });
}

/** Creates a setup at version 1. */
export function createArenaRecipe(
  id: string,
  input: ArenaRecipeInput,
  options: FetchStatusOptions = {},
): Promise<ArenaRecipeMutationResponse> {
  return apiRequest("/api/arena/recipes", {
    ...options,
    method: "POST",
    json: { id, ...input },
    schema: arenaRecipeMutationResponseSchema,
  });
}

/** Saves an edit as a new immutable version of an existing setup. */
export function updateArenaRecipe(
  id: string,
  input: ArenaRecipeInput,
  options: FetchStatusOptions = {},
): Promise<ArenaRecipeMutationResponse> {
  return apiRequest(`/api/arena/recipes/${encodeURIComponent(id)}`, {
    ...options,
    method: "PUT",
    json: input,
    schema: arenaRecipeMutationResponseSchema,
  });
}

export function estimateArenaMatch(
  request: ArenaEstimateRequest,
  options: FetchStatusOptions = {},
): Promise<ArenaEstimateResponse> {
  return apiRequest("/api/arena/estimate", {
    ...options,
    method: "POST",
    json: arenaEstimateRequestSchema.parse(request),
    schema: arenaEstimateResponseSchema,
  });
}

export function startArenaMatch(
  request: ArenaCreateMatchRequest,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchResponse> {
  return apiRequest("/api/arena/matches", {
    ...options,
    method: "POST",
    json: arenaCreateMatchRequestSchema.parse(request),
    schema: arenaMatchResponseSchema,
  });
}

export function fetchArenaMatches(options: FetchStatusOptions = {}): Promise<ArenaMatchesResponse> {
  return apiRequest("/api/arena/matches", { schema: arenaMatchesResponseSchema, ...options });
}

/** Keeps a confirmed match until quota is left over. */
export function waitArenaMatch(
  request: ArenaCreateMatchRequest,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchesResponse> {
  return apiRequest("/api/arena/waiting", {
    ...options,
    method: "POST",
    json: arenaCreateMatchRequestSchema.parse(request),
    schema: arenaMatchesResponseSchema,
  });
}

export function removeWaitingArenaMatch(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchesResponse> {
  return apiRequest(`/api/arena/waiting/${encodeURIComponent(id)}`, {
    ...options,
    method: "DELETE",
    json: {},
    schema: arenaMatchesResponseSchema,
  });
}

export function fetchArenaMatch(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchResponse> {
  return apiRequest(`/api/arena/matches/${encodeURIComponent(id)}`, {
    schema: arenaMatchResponseSchema,
    ...options,
  });
}

export function cancelArenaMatch(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchResponse> {
  return apiRequest(`/api/arena/matches/${encodeURIComponent(id)}/cancel`, {
    ...options,
    method: "POST",
    json: {},
    schema: arenaMatchResponseSchema,
  });
}

/** The matches that are left. */
export function deleteArenaMatch(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ArenaMatchesResponse> {
  return apiRequest(`/api/arena/matches/${encodeURIComponent(id)}`, {
    ...options,
    method: "DELETE",
    json: {},
    schema: arenaMatchesResponseSchema,
  });
}

export function fetchArenaRunEvidence(
  runId: string,
  options: FetchStatusOptions = {},
): Promise<ArenaRunEvidenceDto> {
  return apiRequest(`/api/arena/runs/${encodeURIComponent(runId)}/evidence`, {
    schema: arenaRunEvidenceSchema,
    ...options,
  });
}

/** Every task's results, or those of one task version. */
export function fetchArenaResults({
  task,
  ...options
}: FetchStatusOptions & {
  task?: { id: string; version: string };
} = {}): Promise<ArenaResultsResponse> {
  const query =
    task === undefined
      ? ""
      : `?${new URLSearchParams({ task_id: task.id, task_version: task.version }).toString()}`;
  return apiRequest(`/api/arena/results${query}`, {
    schema: arenaResultsResponseSchema,
    ...options,
  });
}

/** What an Arena refusal said: its code, the server's message, and a new estimate if it sent one. */
export interface ArenaRefusal {
  status: number;
  error: string | undefined;
  message: string | undefined;
  estimate: ArenaEstimateResponse | undefined;
}

export function arenaRefusal(failure: unknown): ArenaRefusal | undefined {
  if (!(failure instanceof ApiResponseError)) return undefined;
  const body =
    typeof failure.body === "object" && failure.body !== null
      ? (failure.body as Record<string, unknown>)
      : {};
  const estimate = arenaEstimateResponseSchema.safeParse(body.estimate);
  return {
    status: failure.status,
    error: failure.detail,
    message: typeof body.message === "string" && body.message !== "" ? body.message : undefined,
    estimate: estimate.success ? estimate.data : undefined,
  };
}
