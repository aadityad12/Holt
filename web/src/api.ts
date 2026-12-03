import {
  scoutSummaryResponseSchema,
  statusResponseSchema,
  type ScoutSummaryResponse,
  type StatusResponse,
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

  constructor(status: number) {
    super(`API request failed with status ${status}`);
    this.name = "ApiResponseError";
    this.status = status;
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
    throw new ApiResponseError(response.status);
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
