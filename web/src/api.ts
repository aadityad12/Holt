import {
  actionDispatchResponseSchema,
  cleanupResponseSchema,
  historyResponseSchema,
  pendingResponseSchema,
  runAgainResponseSchema,
  runsResponseSchema,
  scoutItemResponseSchema,
  scoutSummaryResponseSchema,
  sessionResponseSchema,
  sessionsResponseSchema,
  statusResponseSchema,
  transcriptResponseSchema,
  type ActionDispatchResponse,
  type CleanupResponse,
  type HistoryResponse,
  type PendingResponse,
  type RunAgainResponse,
  type RunsResponse,
  type ScoutItemResponse,
  type ScoutSummaryResponse,
  type SessionResponse,
  type SessionsResponse,
  type StatusResponse,
  type TranscriptResponse,
} from "@holt/shared";
import { z } from "zod";

z.config({ jitless: true });

export class UnauthorizedError extends Error {
  constructor() {
    super("Session is not authenticated");
    this.name = "UnauthorizedError";
  }
}

export class ApiResponseError extends Error {
  readonly status: number;
  readonly detail: string | undefined;

  constructor(status: number, detail?: string) {
    super(`API request failed with status ${status}`);
    this.name = "ApiResponseError";
    this.status = status;
    this.detail = detail;
  }
}

export function redirectToPair(): void {
  if (typeof window !== "undefined") {
    window.location.replace("/pair");
  }
}

export interface ApiRequestOptions<T> {
  schema: z.ZodType<T>;
  method?: string;
  json?: unknown;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onUnauthorized?: () => void;
}

export async function apiRequest<T>(path: string, options: ApiRequestOptions<T>): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const fetchImpl = options.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let body: string | undefined;
  if (options.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.json);
  }

  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers,
  };
  if (body !== undefined) {
    init.body = body;
  }
  if (options.signal !== undefined) {
    init.signal = options.signal;
  }

  const response = await fetchImpl(path, init);

  if (response.status === 401) {
    // Redirect immediately and never parse or return the 401 response body.
    (options.onUnauthorized ?? redirectToPair)();
    throw new UnauthorizedError();
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      const errorBody: unknown = await response.json();
      if (
        typeof errorBody === "object" &&
        errorBody !== null &&
        typeof (errorBody as { error?: unknown }).error === "string"
      ) {
        detail = (errorBody as { error: string }).error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    throw new ApiResponseError(response.status, detail);
  }

  const data: unknown = await response.json();
  return options.schema.parse(data);
}

export interface FetchStatusOptions {
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onUnauthorized?: () => void;
}

export async function fetchStatus(options: FetchStatusOptions = {}): Promise<StatusResponse> {
  return apiRequest("/api/status", {
    schema: statusResponseSchema,
    ...options,
  });
}

export async function fetchScout(options: FetchStatusOptions = {}): Promise<ScoutSummaryResponse> {
  return apiRequest("/api/scout", {
    schema: scoutSummaryResponseSchema,
    ...options,
  });
}

export async function fetchRuns(options: FetchStatusOptions = {}): Promise<RunsResponse> {
  return apiRequest("/api/runs", {
    schema: runsResponseSchema,
    ...options,
  });
}

export async function fetchPending(options: FetchStatusOptions = {}): Promise<PendingResponse> {
  return apiRequest("/api/pending", {
    schema: pendingResponseSchema,
    ...options,
  });
}

export async function fetchSession(
  id: string,
  options: FetchStatusOptions = {},
): Promise<SessionResponse> {
  return apiRequest(`/api/sessions/${id}`, {
    schema: sessionResponseSchema,
    ...options,
  });
}

export async function fetchHistory(options: FetchStatusOptions = {}): Promise<HistoryResponse> {
  return apiRequest("/api/history", {
    schema: historyResponseSchema,
    ...options,
  });
}

export async function fetchTranscript(
  id: number,
  options: FetchStatusOptions = {},
): Promise<TranscriptResponse> {
  return apiRequest(`/api/history/${id}/transcript`, {
    schema: transcriptResponseSchema,
    ...options,
  });
}

export async function postCleanup(
  id: string,
  body: { stopFirst?: boolean; force?: boolean; confirmKey?: string },
  options: FetchStatusOptions = {},
): Promise<CleanupResponse> {
  return apiRequest(`/api/sessions/${id}/cleanup`, {
    method: "POST",
    json: body,
    schema: cleanupResponseSchema,
    ...options,
  });
}

export async function postRunAgain(options: FetchStatusOptions = {}): Promise<RunAgainResponse> {
  return apiRequest("/api/run-again", {
    method: "POST",
    json: {},
    schema: runAgainResponseSchema,
    ...options,
  });
}

export async function fetchScoutItem(
  slug: string,
  options: FetchStatusOptions = {},
): Promise<ScoutItemResponse> {
  return apiRequest(`/api/scout/item/${encodeURIComponent(slug)}`, {
    schema: scoutItemResponseSchema,
    ...options,
  });
}

export interface PostActionBody {
  key: string;
  action: "later" | "skip";
}

export async function postAction(
  body: PostActionBody,
  options: FetchStatusOptions = {},
): Promise<ActionDispatchResponse> {
  return apiRequest("/api/actions", {
    method: "POST",
    json: body,
    schema: actionDispatchResponseSchema,
    ...options,
  });
}

export async function fetchSessions(options: FetchStatusOptions = {}): Promise<SessionsResponse> {
  return apiRequest("/api/sessions", {
    schema: sessionsResponseSchema,
    ...options,
  });
}

export interface PostSessionBody {
  key: string;
  provider: string;
}

export async function postSession(
  body: PostSessionBody,
  options: FetchStatusOptions = {},
): Promise<SessionResponse> {
  return apiRequest("/api/sessions", {
    method: "POST",
    json: body,
    schema: sessionResponseSchema,
    ...options,
  });
}
