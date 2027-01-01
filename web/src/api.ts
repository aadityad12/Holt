import {
  fileContentSchema,
  fileListSchema,
  issueResponseSchema,
  saveFileResponseSchema,
  type FileContent,
  type FileList,
  type IssueResponse,
  type SaveFileRequest,
  type SaveFileResponse,
  availabilityResponseSchema,
  type AvailabilityResponse,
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
  actionDispatchResponseSchema,
  approvalResponseSchema,
  approvalsResponseSchema,
  chatModelsResponseSchema,
  chatPermissionStateSchema,
  cleanupResponseSchema,
  deleteAttachmentResponseSchema,
  evaluationsResponseSchema,
  experimentResponseSchema,
  experimentsResponseSchema,
  historyResponseSchema,
  inboxDeleteResponseSchema,
  inboxEntryResponseSchema,
  inboxListResponseSchema,
  limitMutationResponseSchema,
  limitsResponseSchema,
  ownerShellRefusalSchema,
  ownerShellResponseSchema,
  pendingResponseSchema,
  projectCopiesResponseSchema,
  projectErrorSchema,
  projectOkResponseSchema,
  projectResponseSchema,
  projectsResponseSchema,
  publishPreviewSchema,
  pullDetailResponseSchema,
  pullKeyParts,
  pullResponseSchema,
  pullsResponseSchema,
  publishResponseSchema,
  publishTextResponseSchema,
  runAgainResponseSchema,
  runsResponseSchema,
  scoutItemResponseSchema,
  scoutSummaryResponseSchema,
  sendChatMessageResponseSchema,
  sessionResponseSchema,
  sessionsResponseSchema,
  statusResponseSchema,
  transcriptResponseSchema,
  uploadAttachmentResponseSchema,
  usageByKeyResponseSchema,
  usageDevicesResponseSchema,
  usageResponseSchema,
  usageSessionResponseSchema,
  type ActionDispatchResponse,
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
  type ApprovalResponse,
  type ApprovalsResponse,
  type ChatEffort,
  type ChatModelChoice,
  type ChatModelsResponse,
  type ChatPermission,
  type ChatPermissionState,
  type CleanupRequest,
  type CleanupResponse,
  type CreateExperimentRequest,
  type CreateProjectRequest,
  type DecideApprovalRequest,
  type DeleteAttachmentResponse,
  type EvaluationsResponse,
  type ExperimentResponse,
  type ExperimentsResponse,
  type HistoryResponse,
  type InboxCreateRequest,
  type InboxDeleteResponse,
  type InboxEntryResponse,
  type InboxEntryStatus,
  type InboxListResponse,
  type InboxUpdateRequest,
  type LimitAlertRequest,
  type LimitPlanRequest,
  type LimitsResponse,
  type ManualLimitRequest,
  type OwnerShellRefusal,
  type OwnerShellResponse,
  type PendingResponse,
  type ProjectCopyDto,
  type ProjectDto,
  type RemoveProjectRequest,
  type PublishPreview,
  type PullDetailResponse,
  type PullDto,
  type PullsResponse,
  type PublishResponse,
  type PublishTextResponse,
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
  type TranscriptResponse,
  type UploadAttachmentResponse,
  type UsageByKeyResponse,
  type UnattendedSettings,
  type UsageDevicesResponse,
  type UsageResponse,
  type UsageSessionResponse,
  createdPairingCodeSchema,
  devicesResponseSchema,
  pairingCodeStatusSchema,
  providerCheckResultSchema,
  providersStatusResponseSchema,
  setupStatusSchema,
  type CreatedPairingCodeDto,
  type CreatePairingCodeRequestDto,
  type DevicesResponseDto,
  type PairingCodeStatusDto,
  type ProviderCheckResultDto,
  type ProvidersStatusResponseDto,
  type SetupStatusDto,
  type UpdateSetupRequestDto,
  quotaResponseSchema,
  type QuotaResponse,
  type QuotaRule,
  type QuotaSettings,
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

/** The requests for approval of a session, and where each stands. */
export async function fetchApprovals(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<ApprovalsResponse> {
  return apiRequest(`/api/sessions/${sessionId}/approvals`, {
    schema: approvalsResponseSchema,
    ...options,
  });
}

/** Answers one request. A 409 (already answered) or 410 (expired) is an `ApiResponseError`. */
export async function postApproval(
  id: string,
  body: DecideApprovalRequest,
  options: FetchStatusOptions = {},
): Promise<ApprovalResponse> {
  return apiRequest(`/api/approvals/${id}`, {
    method: "POST",
    json: body,
    schema: approvalResponseSchema,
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

export type OwnerShellPreflight =
  | { ok: true; shell: OwnerShellResponse }
  | { ok: false; status: number; refusal: OwnerShellRefusal | undefined };

/**
 * Asks whether the owner shell may be opened for a session. A refusal is an
 * answer, not an error: it says why, which `apiRequest` would throw away.
 */
export async function fetchOwnerShell(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<OwnerShellPreflight> {
  const response = await (options.fetchFn ?? fetch)(
    `/api/owner-shell?sessionId=${encodeURIComponent(sessionId)}`,
    {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  if (response.status === 401) {
    (options.onUnauthorized ?? redirectToPair)();
    throw new UnauthorizedError();
  }
  if (response.ok) {
    return { ok: true, shell: ownerShellResponseSchema.parse(await response.json()) };
  }
  const body: unknown = await response.json().catch(() => undefined);
  const refusal = ownerShellRefusalSchema.safeParse(body);
  return { ok: false, status: response.status, refusal: refusal.data };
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

/** Adds a project. A repository is cloned first, which can take minutes. */
export async function postProject(body: CreateProjectRequest): Promise<ProjectDto> {
  return (
    await apiRequest("/api/projects", { method: "POST", json: body, schema: projectResponseSchema })
  ).project;
}

const projectPath = (id: string): string => `/api/projects/${encodeURIComponent(id)}`;

export async function patchProjectName(id: string, name: string): Promise<ProjectDto> {
  return (
    await apiRequest(projectPath(id), {
      method: "PATCH",
      json: { name },
      schema: projectResponseSchema,
    })
  ).project;
}

export async function postRemoveProject(id: string, body: RemoveProjectRequest): Promise<void> {
  await apiRequest(`${projectPath(id)}/remove`, {
    method: "POST",
    json: body,
    schema: projectOkResponseSchema,
  });
}

export async function fetchProjectCopies(
  id: string,
  options: FetchStatusOptions = {},
): Promise<ProjectCopyDto[]> {
  return (
    await apiRequest(`${projectPath(id)}/copies`, {
      schema: projectCopiesResponseSchema,
      ...options,
    })
  ).copies;
}

/** `confirmed` deletes also work that is only in the copy. */
export async function postDeleteCopy(
  id: string,
  copyId: string,
  confirmed: boolean,
): Promise<void> {
  await apiRequest(`${projectPath(id)}/copies/${encodeURIComponent(copyId)}/delete`, {
    method: "POST",
    json: confirmed ? { confirm_unsaved: true } : {},
    schema: projectOkResponseSchema,
  });
}

/** The refusal is about work that would be lost: the owner may confirm it. */
export function isUnsavedRefusal(error: unknown): boolean {
  return (
    error instanceof ApiResponseError &&
    projectErrorSchema.safeParse(error.body).data?.unsaved === true
  );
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

export async function fetchPublishPreview(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<PublishPreview> {
  return apiRequest(`/api/publish/preview?session=${encodeURIComponent(sessionId)}`, {
    schema: publishPreviewSchema,
    ...options,
  });
}

export async function checkActionText(
  body: { key?: string; action: string; title?: string; body?: string; disclosure?: string | null },
  options: FetchStatusOptions = {},
): Promise<PublishTextResponse> {
  return apiRequest("/api/actions/check-text", {
    method: "POST",
    json: body,
    schema: publishTextResponseSchema,
    ...options,
  });
}

export async function checkPublishText(
  body: { session_id: string; title: string; body: string },
  options: FetchStatusOptions = {},
): Promise<PublishTextResponse> {
  return apiRequest("/api/publish/check-text", {
    method: "POST",
    json: body,
    schema: publishTextResponseSchema,
    ...options,
  });
}

export async function postPublish(
  body: { session_id: string; title: string; body: string; head: string; attested?: boolean },
  options: FetchStatusOptions = {},
): Promise<PublishResponse> {
  return apiRequest("/api/publish", {
    method: "POST",
    json: body,
    schema: publishResponseSchema,
    ...options,
  });
}

export interface UsageFilterParams {
  from?: string;
  to?: string;
}

export function usageCsvUrl(params: UsageFilterParams & { group?: string } = {}): string {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.group) qs.set("group", params.group);
  const query = qs.toString();
  return query ? `/api/usage.csv?${query}` : "/api/usage.csv";
}

export async function fetchUsage(
  params: UsageFilterParams = {},
  options: FetchStatusOptions = {},
): Promise<UsageResponse> {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  const query = qs.toString();
  return apiRequest(query ? `/api/usage?${query}` : "/api/usage", {
    schema: usageResponseSchema,
    ...options,
  });
}

export async function fetchSessionUsage(
  sessionId: string,
  options: FetchStatusOptions = {},
): Promise<UsageSessionResponse> {
  return apiRequest(`/api/usage/session/${encodeURIComponent(sessionId)}`, {
    schema: usageSessionResponseSchema,
    ...options,
  });
}

export async function fetchUsageByKey(
  options: FetchStatusOptions = {},
): Promise<UsageByKeyResponse> {
  return apiRequest("/api/usage/by-key", {
    schema: usageByKeyResponseSchema,
    ...options,
  });
}

export async function fetchUsageDevices(
  options: FetchStatusOptions = {},
): Promise<UsageDevicesResponse> {
  return apiRequest("/api/usage/devices", { schema: usageDevicesResponseSchema, ...options });
}

export async function fetchLimits(options: FetchStatusOptions = {}): Promise<LimitsResponse> {
  return apiRequest("/api/usage/limits", { schema: limitsResponseSchema, ...options });
}

export async function saveLimit(
  change: LimitChange,
  options: FetchStatusOptions = {},
): Promise<{ saved: boolean }> {
  return apiRequest(`/api/usage/limits/${change.path}`, {
    ...options,
    method: change.path === "snapshots" ? "POST" : "PUT",
    json: change.input,
    schema: limitMutationResponseSchema,
  });
}

export function fetchQuota(options: FetchStatusOptions = {}): Promise<QuotaResponse> {
  return apiRequest("/api/usage/quota", { schema: quotaResponseSchema, ...options });
}

export function saveQuota(
  change: QuotaSettings | QuotaRule,
  options: FetchStatusOptions = {},
): Promise<QuotaResponse> {
  return apiRequest(`/api/usage/quota${"app" in change ? "/apps" : ""}`, {
    ...options,
    method: "PUT",
    json: change,
    schema: quotaResponseSchema,
  });
}

export type LimitChange =
  | { path: "snapshots"; input: ManualLimitRequest }
  | { path: "plan"; input: LimitPlanRequest }
  | { path: "alerts"; input: LimitAlertRequest }
  | { path: "unattended"; input: UnattendedSettings };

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

export function fetchInbox(
  status?: InboxEntryStatus,
  options: FetchStatusOptions = {},
): Promise<InboxListResponse> {
  const query = status === undefined ? "" : `?${new URLSearchParams({ status }).toString()}`;
  return apiRequest(`/api/inbox${query}`, {
    schema: inboxListResponseSchema,
    ...options,
  });
}

export function postInboxItem(
  body: InboxCreateRequest,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest("/api/inbox", {
    method: "POST",
    json: body,
    schema: inboxEntryResponseSchema,
    ...options,
  });
}

const filesUrl = (id: string, what: "files" | "file") =>
  `/api/sessions/${encodeURIComponent(id)}/${what}`;

/** The files of the clone a chat works in. */
export function fetchFiles(id: string, options: FetchStatusOptions = {}): Promise<FileList> {
  return apiRequest(filesUrl(id, "files"), { schema: fileListSchema, ...options });
}

export function fetchFile(
  id: string,
  path: string,
  options: FetchStatusOptions = {},
): Promise<FileContent> {
  return apiRequest(`${filesUrl(id, "file")}?path=${encodeURIComponent(path)}`, {
    schema: fileContentSchema,
    ...options,
  });
}

export function putFile(
  id: string,
  body: SaveFileRequest,
  options: FetchStatusOptions = {},
): Promise<SaveFileResponse> {
  return apiRequest(filesUrl(id, "file"), {
    method: "PUT",
    json: body,
    schema: saveFileResponseSchema,
    ...options,
  });
}

/** An issue as GitHub has it, by `owner/repo#number`. */
export function fetchIssue(key: string, options: FetchStatusOptions = {}): Promise<IssueResponse> {
  const parts = pullKeyParts(key);
  if (parts === undefined) return Promise.reject(new Error("Not an issue."));
  return apiRequest(`/api/scout/issues/${parts.repo}/${parts.number}`, {
    schema: issueResponseSchema,
    ...options,
  });
}

export function fetchPulls(options: FetchStatusOptions = {}): Promise<PullsResponse> {
  return apiRequest("/api/scout/pulls", { schema: pullsResponseSchema, ...options });
}

export function fetchPull(
  key: string,
  options: FetchStatusOptions = {},
): Promise<PullDetailResponse> {
  const parts = pullKeyParts(key);
  if (parts === undefined) return Promise.reject(new Error("Not a pull request."));
  return apiRequest(`/api/scout/pulls/${parts.repo}/${parts.number}`, {
    schema: pullDetailResponseSchema,
    ...options,
  });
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

export async function postPullUnfollow(
  key: string,
  options: FetchStatusOptions = {},
): Promise<void> {
  await apiRequest("/api/scout/pulls/unfollow", {
    method: "POST",
    json: { key },
    schema: z.object({ ok: z.literal(true) }),
    ...options,
  });
}

export function patchInboxItem(
  id: string,
  body: InboxUpdateRequest,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}`, {
    method: "PATCH",
    json: body,
    schema: inboxEntryResponseSchema,
    ...options,
  });
}

export function deleteInboxItem(
  id: string,
  options: FetchStatusOptions = {},
): Promise<InboxDeleteResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}`, {
    method: "DELETE",
    json: {},
    schema: inboxDeleteResponseSchema,
    ...options,
  });
}

export function postInboxSummarize(
  id: string,
  options: FetchStatusOptions = {},
): Promise<InboxEntryResponse> {
  return apiRequest(`/api/inbox/${encodeURIComponent(id)}/summarize`, {
    method: "POST",
    json: {},
    schema: inboxEntryResponseSchema,
    ...options,
  });
}

/** Whether each chat provider is signed in. `refresh` asks the box again instead of its cache. */
export function fetchProviders({
  refresh = false,
  ...options
}: FetchStatusOptions & { refresh?: boolean } = {}): Promise<ProvidersStatusResponseDto> {
  return apiRequest(`/api/providers${refresh ? "?refresh=1" : ""}`, {
    schema: providersStatusResponseSchema,
    ...options,
  });
}

/** Asks one provider's CLI now. It sends no prompt. */
export function postProviderCheck(
  name: string,
  options: FetchStatusOptions = {},
): Promise<ProviderCheckResultDto> {
  return apiRequest(`/api/providers/${encodeURIComponent(name)}/check`, {
    method: "POST",
    json: {},
    schema: providerCheckResultSchema,
    ...options,
  });
}

/** Everything signed in to this Holt: browsers, and laptops that send usage. */
export function fetchDevices(options: FetchStatusOptions = {}): Promise<DevicesResponseDto> {
  return apiRequest("/api/devices", { schema: devicesResponseSchema, ...options });
}

/** Makes a code that pairs one device. It ends any unused code this browser made before. */
export function postDevicePairingCode(
  body: CreatePairingCodeRequestDto,
  options: FetchStatusOptions = {},
): Promise<CreatedPairingCodeDto> {
  return apiRequest("/api/devices/pairing-codes", {
    method: "POST",
    json: body,
    schema: createdPairingCodeSchema,
    ...options,
  });
}

export function fetchDevicePairingCodeStatus(
  id: number,
  options: FetchStatusOptions = {},
): Promise<PairingCodeStatusDto> {
  return apiRequest(`/api/devices/pairing-codes/${id}`, {
    schema: pairingCodeStatusSchema,
    ...options,
  });
}

const okSchema = z.object({ ok: z.literal(true) });

export async function deleteDevicePairingCode(
  id: number,
  options: FetchStatusOptions = {},
): Promise<void> {
  await apiRequest(`/api/devices/pairing-codes/${id}`, {
    method: "DELETE",
    json: {},
    schema: okSchema,
    ...options,
  });
}

/** Signs a device out. */
export async function deleteDevice(id: number, options: FetchStatusOptions = {}): Promise<void> {
  await apiRequest(`/api/devices/${id}`, {
    method: "DELETE",
    json: {},
    schema: okSchema,
    ...options,
  });
}

/** How far the owner is with setting Holt up. */
export function fetchSetup(options: FetchStatusOptions = {}): Promise<SetupStatusDto> {
  return apiRequest("/api/setup", { schema: setupStatusSchema, ...options });
}

export function putSetup(
  body: UpdateSetupRequestDto,
  options: FetchStatusOptions = {},
): Promise<SetupStatusDto> {
  return apiRequest("/api/setup", {
    method: "PUT",
    json: body,
    schema: setupStatusSchema,
    ...options,
  });
}
