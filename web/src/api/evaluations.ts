import {
  evaluationsResponseSchema,
  experimentResponseSchema,
  experimentsResponseSchema,
  type CreateExperimentRequest,
  type EvaluationsResponse,
  type ExperimentResponse,
  type ExperimentsResponse,
} from "@holt/shared";
import { apiRequest, type FetchStatusOptions } from "../api.js";

export function fetchEvaluations(options: FetchStatusOptions = {}): Promise<EvaluationsResponse> {
  return apiRequest("/api/evaluations", { schema: evaluationsResponseSchema, ...options });
}

export function rebuildEvaluations(options: FetchStatusOptions = {}): Promise<EvaluationsResponse> {
  return apiRequest("/api/evaluations/rebuild", {
    method: "POST",
    json: {},
    schema: evaluationsResponseSchema,
    ...options,
  });
}

export function fetchExperiments(options: FetchStatusOptions = {}): Promise<ExperimentsResponse> {
  return apiRequest("/api/evaluations/experiments", {
    schema: experimentsResponseSchema,
    ...options,
  });
}

export function postExperiment(
  body: CreateExperimentRequest,
  options: FetchStatusOptions = {},
): Promise<ExperimentResponse> {
  return apiRequest("/api/evaluations/experiments", {
    method: "POST",
    json: body,
    schema: experimentResponseSchema,
    ...options,
  });
}

export function postStopExperiment(
  id: number,
  options: FetchStatusOptions = {},
): Promise<ExperimentResponse> {
  return apiRequest(`/api/evaluations/experiments/${id}/stop`, {
    method: "POST",
    json: {},
    schema: experimentResponseSchema,
    ...options,
  });
}
