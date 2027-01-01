import {
  actionDispatchResponseSchema,
  availabilityResponseSchema,
  chatModelsResponseSchema,
  chatPermissionStateSchema,
  cleanupResponseSchema,
  contextNoteResponseSchema,
  contextResponseSchema,
  deleteAttachmentResponseSchema,
  pendingResponseSchema,
  projectResponseSchema,
  projectsResponseSchema,
  pullResponseSchema,
  pullsResponseSchema,
  runAgainResponseSchema,
  runsResponseSchema,
  scoutItemResponseSchema,
  scoutSummaryResponseSchema,
  sendChatMessageResponseSchema,
  sessionResponseSchema,
  sessionsResponseSchema,
  statusResponseSchema,
  uploadAttachmentResponseSchema,
  type ActionDispatchResponse,
  type AvailabilityResponse,
  type ContextNote,
  type ChatEffort,
  type ChatModelChoice,
  type ChatModelsResponse,
  type ChatPermission,
  type ChatPermissionState,
  type CleanupRequest,
  type CleanupResponse,
  type CreateProjectRequest,
  type DeleteAttachmentResponse,
  type PendingResponse,
  type ProjectDto,
  type PullDto,
  type PullsResponse,
  type RunAgainResponse,
  type RunsResponse,
  type ScoutItemResponse,
  type ScoutSummaryResponse,
  type SendChatMessageRequest,
  type SendChatMessageResponse,
  type SessionResponse,
  type SessionsResponse,
  type StartGeneralChatRequest,
  type StatusResponse,
  type UploadAttachmentResponse,
} from "@holt/shared";
import { z } from "zod";
import { notifyProjectsChanged } from "./use-projects.js";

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
  /** What a refusal listed, such as the problems of a text check. */
  readonly problems: readonly string[];
  /** The refusal's parsed JSON body, unchecked, for routes that send more than a code. */
  readonly body: unknown;

  constructor(
    status: number,
    detail?: string,
    problems: readonly string[] = [],
    body: unknown = undefined,
  ) {
    super(`API request failed with status ${status}`);
    this.name = "ApiResponseError";
    this.status = status;
    this.detail = detail;
    this.problems = problems;
    this.body = body;
  }
}

export function redirectToPair(): void {
  if (typeof window !== "undefined") {
    const { pathname, search, hash } = window.location;
    const next = `${pathname}${search}`;
    const query =
      next !== "" && next !== "/" && !pathname.startsWith("/pair")
        ? `?next=${encodeURIComponent(next)}`
        : "";
    window.location.replace(`/pair${query}${hash}`);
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
    let problems: string[] = [];
    let errorBody: unknown;
    try {
      errorBody = await response.json();
      if (typeof errorBody === "object" && errorBody !== null) {
        const { error, reason, problems: listed } = errorBody as Record<string, unknown>;
        // Publish says `reason`, and may list `problems`; every other route says `error`.
        if (typeof error === "string") detail = error;
        else if (typeof reason === "string") detail = reason;
        if (Array.isArray(listed)) {
          problems = listed.filter((line): line is string => typeof line === "string");
        }
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    throw new ApiResponseError(response.status, detail, problems, errorBody);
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

/** Whether the issues of the picks are still free, or of one item. */
export async function fetchAvailability(
  slug?: string,
  options: FetchStatusOptions = {},
): Promise<AvailabilityResponse> {
  const query = slug === undefined ? "" : `?slug=${encodeURIComponent(slug)}`;
  return apiRequest(`/api/scout/availability${query}`, {
    schema: availabilityResponseSchema,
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

export async function postCleanup(
  id: string,
  body: CleanupRequest,
  options: FetchStatusOptions = {},
): Promise<CleanupResponse> {
  return apiRequest(`/api/sessions/${id}/cleanup`, {
    method: "POST",
    json: body,
    schema: cleanupResponseSchema,
    ...options,
  });
}

/**
 * Continues a chat that is paused, or whose agent has ended, in the same folder. `goOn`: the
 * agent also finishes the turn that was cut short.
 */
export async function postContinueSession(
  id: string,
  goOn: boolean,
  options: FetchStatusOptions = {},
  choice?: ChatModelChoice,
): Promise<SessionResponse> {
  return apiRequest(`/api/sessions/${id}/continue`, {
    method: "POST",
    json: {
      ...(goOn ? { go_on: true } : {}),
      ...(choice === undefined ? {} : { choice }),
    },
    schema: sessionResponseSchema,
    ...options,
  });
}

export async function postStopSession(
  id: string,
  options: FetchStatusOptions = {},
): Promise<SessionResponse> {
  return apiRequest(`/api/sessions/${id}/stop`, {
    method: "POST",
    json: {},
    schema: sessionResponseSchema,
    ...options,
  });
}

export async function postStopWork(
  id: string,
  workId: string,
  options: FetchStatusOptions = {},
): Promise<SessionResponse> {
  return apiRequest(
    `/api/sessions/${encodeURIComponent(id)}/work/${encodeURIComponent(workId)}/stop`,
    {
      method: "POST",
      json: {},
      schema: sessionResponseSchema,
      ...options,
    },
  );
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
  action: string;
  title?: string;
  body?: string;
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
  /** `chat` for a chat session; a terminal session when left out. */
  kind?: "terminal" | "chat";
  model?: string;
  effort?: ChatEffort | null;
  task_kind?: string;
  skip_experiment?: boolean;
  start_anyway?: boolean;
}

export async function postSession(
  body: PostSessionBody | StartGeneralChatRequest,
  options: FetchStatusOptions = {},
): Promise<SessionResponse> {
  return apiRequest("/api/sessions", {
    method: "POST",
    json: body,
    schema: sessionResponseSchema,
    ...options,
  });
}

export async function patchSessionTitle(id: string, title: string): Promise<SessionResponse> {
  return apiRequest(`/api/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    json: { title },
    schema: sessionResponseSchema,
  });
}

export async function fetchProjects(options: FetchStatusOptions = {}): Promise<ProjectDto[]> {
  return (await apiRequest("/api/projects", { schema: projectsResponseSchema, ...options }))
    .projects;
}

/** The owner's notes for the models they chat with. */
export async function fetchNotes(options: FetchStatusOptions = {}): Promise<ContextNote[]> {
  return (await apiRequest("/api/context", { schema: contextResponseSchema, ...options })).notes;
}

/** Saves a whole note over the `rev` it was read at. */
export async function putNote(note: ContextNote): Promise<ContextNote> {
  return (
    await apiRequest("/api/context", {
      method: "PUT",
      json: note,
      schema: contextNoteResponseSchema,
    })
  ).note;
}

/** Adds a project. A repository is cloned first, which can take minutes. */
export async function postProject(body: CreateProjectRequest): Promise<ProjectDto> {
  const { project } = await apiRequest("/api/projects", {
    method: "POST",
    json: body,
    schema: projectResponseSchema,
  });
  notifyProjectsChanged();
  return project;
}

export async function fetchChatModels(
  options: FetchStatusOptions = {},
): Promise<ChatModelsResponse> {
  return apiRequest("/api/chat/models", {
    schema: chatModelsResponseSchema,
    ...options,
  });
}

export async function putChatPreferences(
  choice: ChatModelChoice,
  options: FetchStatusOptions = {},
): Promise<ChatModelsResponse> {
  return apiRequest("/api/chat/preferences", {
    method: "PUT",
    json: choice,
    schema: chatModelsResponseSchema,
    ...options,
  });
}

export async function uploadChatAttachment(
  file: File,
  options: FetchStatusOptions & { sessionId?: string } = {},
): Promise<UploadAttachmentResponse> {
  const fetchImpl = options.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/octet-stream",
    "X-Attachment-Name": encodeURIComponent(file.name || "attachment"),
  };
  if (options.sessionId !== undefined) {
    headers["X-Attachment-Session"] = options.sessionId;
  }
  const init: RequestInit = {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: file,
  };
  if (options.signal !== undefined) {
    init.signal = options.signal;
  }
  const response = await fetchImpl("/api/chat/attachments", init);
  if (response.status === 401) {
    (options.onUnauthorized ?? redirectToPair)();
    throw new UnauthorizedError();
  }
  if (!response.ok) {
    let detail: string | undefined;
    let errorBody: unknown;
    try {
      errorBody = await response.json();
      if (typeof errorBody === "object" && errorBody !== null) {
        const { error } = errorBody as Record<string, unknown>;
        if (typeof error === "string") detail = error;
      }
    } catch {
      // Ignore non-JSON error responses.
    }
    throw new ApiResponseError(response.status, detail, [], errorBody);
  }
  const data: unknown = await response.json();
  return uploadAttachmentResponseSchema.parse(data);
}

export async function deleteChatAttachment(
  id: string,
  options: FetchStatusOptions = {},
): Promise<DeleteAttachmentResponse> {
  return apiRequest(`/api/chat/attachments/${encodeURIComponent(id)}`, {
    method: "DELETE",
    json: {},
    schema: deleteAttachmentResponseSchema,
    ...options,
  });
}

export async function postChatMessage(
  sessionId: string,
  body: SendChatMessageRequest,
  options: FetchStatusOptions = {},
): Promise<SendChatMessageResponse> {
  return apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST",
    json: body,
    schema: sendChatMessageResponseSchema,
    ...options,
  });
}

export async function putChatPermission(
  sessionId: string,
  permission: ChatPermission,
  options: FetchStatusOptions = {},
): Promise<ChatPermissionState> {
  return apiRequest(`/api/sessions/${encodeURIComponent(sessionId)}/permission`, {
    method: "PUT",
    json: { permission },
    schema: chatPermissionStateSchema,
    ...options,
  });
}

export function fetchPulls(options: FetchStatusOptions = {}): Promise<PullsResponse> {
  return apiRequest("/api/scout/pulls", { schema: pullsResponseSchema, ...options });
}

/** Everything the owner does to a followed pull request, except to stop following it. */
export async function postPull(
  action: "" | "/check" | "/settle" | "/chats",
  json: object,
  options: FetchStatusOptions = {},
): Promise<PullDto> {
  return (
    await apiRequest(`/api/scout/pulls${action}`, {
      method: "POST",
      json,
      schema: pullResponseSchema,
      ...options,
    })
  ).pull;
}
