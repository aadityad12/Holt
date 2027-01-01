import { z } from "zod";
import { isValidScoutSlug } from "./dashboard.js";
import {
  EVALUATION_NAME_RE,
  runningExperimentSummarySchema,
  sessionExperimentSchema,
  testsResultSchema,
} from "./evaluations.js";
import { CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE, isAttachmentId } from "./attachments.js";
import {
  CHAT_MAX_USER_MESSAGE_BYTES,
  chatEffortSchema,
  chatModelChoiceSchema,
  isSafeModelName,
} from "./chat-models.js";
import { chatPermissionSchema } from "./permissions.js";
import { isProjectId, projectRefSchema } from "./projects.js";

// Disable Zod v4 JIT (new Function) so schema parsing obeys strict CSP (`script-src 'self'`).
// Set here too, so importing only this module is safe. It must run before any schema is built.
z.config({ jitless: true });

/** Where a session is in its life. The first four are "active". */
export const SESSION_STATUSES = [
  "pending_attach",
  "starting",
  "running",
  "waiting",
  "exited",
  "ended",
] as const;

export const sessionStatusSchema = z.enum(SESSION_STATUSES);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/** The statuses of a session that holds its project and counts toward the limit. */
export const ACTIVE_SESSION_STATUSES: readonly SessionStatus[] = [
  "pending_attach",
  "starting",
  "running",
  "waiting",
];

export function isActiveSessionStatus(status: SessionStatus): boolean {
  return ACTIVE_SESSION_STATUSES.includes(status);
}

/** What an agent session may do. `guide` in the scout's data means `pair`. */
export const SESSION_MODES = ["draft", "pair", "own"] as const;
export const sessionModeSchema = z.enum(SESSION_MODES);
export type SessionMode = z.infer<typeof sessionModeSchema>;

/**
 * How a session is watched: `terminal` is the agent's own screen in tmux, `chat`
 * is the structured chat (events over `/ws/chat/:sessionId`). Sessions made
 * before chat existed are `terminal`.
 */
export const SESSION_KINDS = ["terminal", "chat"] as const;
export const sessionKindSchema = z.enum(SESSION_KINDS);
export type SessionKind = z.infer<typeof sessionKindSchema>;

/**
 * Why Holt paused the work of a chat: nobody answered a request for approval, the subscription
 * is close to its limit, nobody watched for long, or Holt restarted in the middle of a turn.
 */
export const PAUSE_REASONS = ["approval", "quota", "time", "restart"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

/** The banner an `own` session shows once its project's files changed. */
export const OWN_CHANGED_BANNER = "files changed in an own project";

/** A session is named `holt-` and eight hex digits, as its tmux session is. */
export const SESSION_ID_RE = /^holt-[0-9a-f]{8}$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_RE.test(value);
}

/** A provider is named in the config as `[providers.<name>]`. */
export const PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function isProviderName(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_NAME_RE.test(value);
}

/**
 * `owner/repo#number`, spelled with nothing a shell, a prompt or a terminal
 * would read as more than text. Checked before a key is put into a prompt.
 */
const SAFE_ISSUE_KEY_RE =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}#[0-9]{1,9}$/;

export function isSafeIssueKey(value: unknown): value is string {
  if (typeof value !== "string" || !SAFE_ISSUE_KEY_RE.test(value)) {
    return false;
  }
  return value
    .slice(0, value.indexOf("#"))
    .split("/")
    .every((part) => part !== "." && part !== "..");
}

/** The scout's slug of an item: `owner/repo#12` is `owner__repo__12`. */
export function slugOfKey(key: string): string | undefined {
  if (!isSafeIssueKey(key)) {
    return undefined;
  }
  const slug = key.replace("/", "__").replace("#", "__");
  return isValidScoutSlug(slug) ? slug : undefined;
}

export type ProjectModeResult = { ok: true; mode: SessionMode } | { ok: false; reason: string };

const MAX_SHOWN_MODE_CHARS = 40;

/**
 * The session mode of a project's `mode` in the scout data. A project with no
 * mode is `draft`, and the older name `guide` is `pair`. Anything else is
 * refused rather than guessed at.
 */
export function resolveProjectMode(raw: unknown): ProjectModeResult {
  if (raw === undefined || raw === null) {
    return { ok: true, mode: "draft" };
  }
  if (raw === "guide") {
    return { ok: true, mode: "pair" };
  }
  if (raw === "draft" || raw === "pair" || raw === "own") {
    return { ok: true, mode: raw };
  }
  const shown =
    typeof raw === "string"
      ? JSON.stringify(raw.replace(/[^\x20-\x7e]/g, "?").slice(0, MAX_SHOWN_MODE_CHARS))
      : typeof raw;
  return { ok: false, reason: `unknown project mode ${shown}` };
}

/** `POST /api/sessions`. Nothing else may be in the body. */
export const startPickSessionRequestSchema = z.strictObject({
  source: z.literal("pick").optional(),
  key: z.string().refine(isSafeIssueKey, { error: "must be owner/repo#number" }),
  provider: z.string().refine(isProviderName, { error: "must be a provider name" }),
  kind: sessionKindSchema.optional(),
  model: z.string().refine(isSafeModelName, { error: "must be a safe model name" }).optional(),
  effort: chatEffortSchema.nullable().optional(),
  task_kind: z.string().regex(EVALUATION_NAME_RE).optional(),
  skip_experiment: z.boolean().optional(),
  /** The owner saw that the issue may be taken, and starts all the same. */
  start_anyway: z.boolean().optional(),
});

export const SESSION_TITLE_LIMIT = 120;
export const sessionTitleSchema = z.string().trim().min(1).max(SESSION_TITLE_LIMIT);

/**
 * A pull request to review, at the commit it was read at. The chat gets a copy of the project of
 * its own at that commit, which is the one the owner's message and its file are about.
 */
export const reviewRefSchema = z.strictObject({
  key: z.string().refine(isSafeIssueKey),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  /** The branch it goes into. */
  base: z.string().min(1).max(200),
});
export type ReviewRef = z.infer<typeof reviewRefSchema>;

export const startGeneralChatRequestSchema = z
  .strictObject({
    source: z.literal("general"),
    request_id: z.uuid(),
    provider: z.string().refine(isProviderName),
    model: z.string().refine(isSafeModelName),
    effort: chatEffortSchema.nullable(),
    message: z.string().max(CHAT_MAX_USER_MESSAGE_BYTES),
    /** Without it, the first line of the message. */
    title: sessionTitleSchema.optional(),
    attachment_ids: z
      .array(z.string().refine(isAttachmentId, { error: "must be a valid attachment id" }))
      .max(CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE)
      .optional(),
    /** The project to work in. Without it, the chat has a private folder of its own. */
    project_id: z.string().refine(isProjectId, { error: "must be a project id" }).optional(),
    /** It is to review this pull request of the project. */
    review: reviewRefSchema.optional(),
    /** Without it, the server's default for the place. A retry never gets more than it had. */
    permission: chatPermissionSchema.optional(),
    /** False: this chat is given none of the owner's notes, for as long as it lasts. */
    use_notes: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.attachment_ids === undefined ||
      new Set(data.attachment_ids).size === data.attachment_ids.length,
    { error: "duplicate attachment id" },
  )
  .refine((data) => data.message.trim() !== "" || (data.attachment_ids?.length ?? 0) > 0, {
    error: "message or attachment is required",
  });

export const startSessionRequestSchema = z.discriminatedUnion("source", [
  startPickSessionRequestSchema,
  startGeneralChatRequestSchema,
]);

export const renameSessionRequestSchema = z.strictObject({ title: sessionTitleSchema });
export type StartGeneralChatRequest = z.infer<typeof startGeneralChatRequestSchema>;

/** One entry of what a chat left running: `<pid>-<start time>`, as the chat broker names it. */
export const CHAT_WORK_ID_RE = /^[1-9][0-9]{0,9}-[0-9]{1,20}$/;

/**
 * A command a chat left running after its turn, at its top: a build, not each compiler. Its
 * text comes from the agent's side: cleaned of secrets, cut short, and only ever shown as text.
 * Whether it worked is never known, only that it runs or that it ended.
 */
export const chatWorkSchema = z.object({
  id: z.string().regex(CHAT_WORK_ID_RE),
  command: z.string(),
  started_at: z.string(),
  /** The last line it wrote to its file, when its output is a file Holt could read. */
  line: z.string().nullable(),
  /** From `[182/289]` or `45%` in that line; nothing else counts as progress. */
  progress: z
    .object({ done: z.number().int().nonnegative(), total: z.number().int().positive() })
    .nullable(),
  /** False while Holt cannot reach the chat service: it may have ended since. */
  checked: z.boolean(),
});

/** What the agent of a running chat does now. `waiting`: for the owner's answer to a request. */
export const agentStateSchema = z.enum(["starting", "idle", "working", "waiting"]);
export type AgentState = z.infer<typeof agentStateSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  key: z.string().nullable(),
  slug: z.string().nullable(),
  repo: z.string().nullable(),
  title: z.string().nullable(),
  /** The project whose folder it works in; null or absent for a private folder. */
  project: projectRefSchema.nullable().optional(),
  /** The chat whose agent started this one as its helper; null or absent for any other. */
  parent_id: z.string().nullable().optional(),
  /** It works in a separate copy of the project, not in its main folder. */
  separate_copy: z.boolean().optional(),
  /** The pull request it was begun to review. */
  review: reviewRefSchema.nullable().optional(),
  mode: sessionModeSchema,
  /** Absent in an answer of an older server: a `terminal` session. */
  kind: sessionKindSchema.optional(),
  provider: z.string(),
  /** Chosen model for a chat session; absent or null for terminal or default. */
  model: z.string().nullable().optional(),
  /** Chosen effort level for a chat session; absent or null for default. */
  effort: chatEffortSchema.nullable().optional(),
  /** What the agent of a chat may do without asking; absent for a `terminal` session. */
  permission: chatPermissionSchema.optional(),
  /** Task kind chosen when starting the session, if any. */
  task_kind: z.string().nullable().optional(),
  /** Experiment arm assigned by the server, if any. */
  experiment: sessionExperimentSchema.nullable().optional(),
  tmux_name: z.string(),
  status: sessionStatusSchema,
  /** Absent while no agent of a chat runs, for a terminal session or an older server. */
  agent_state: agentStateSchema.optional(),
  started_at: z.string(),
  agent_started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  exit_code: z.number().int().nullable(),
  /** Why the session ended, such as `stopped`, `attach_timeout`, `idle` or `paused`. */
  end_reason: z.string().nullable(),
  /** It ended, and a new message continues it. Absent in an answer of an older server. */
  can_continue: z.boolean().optional(),
  /** It ended, and another chat works in its folder now: it cannot go on before that one ends. */
  folder_busy: z.boolean().optional(),
  /** Holt paused its work, which goes on when the owner says so. */
  paused: z
    .object({ reason: z.enum(PAUSE_REASONS), at: z.string() })
    .nullable()
    .optional(),
  started_by: z.string(),
  /** Since when nobody watches a session that is running. */
  unattended_since: z.string().nullable(),
  own_changed: z.boolean(),
  own_changed_at: z.string().nullable(),
  /** Set to `OWN_CHANGED_BANNER` while `own_changed` is true. */
  own_banner: z.string().nullable(),
  /** How many viewers are attached now. */
  viewers: z.number().int().nonnegative(),
  /** What a chat left running, oldest first. Absent for a terminal session or an older server. */
  work: z.array(chatWorkSchema).optional(),
});

export const sessionProviderSchema = z.object({
  name: z.string(),
  supports_read_only: z.boolean(),
  /** Why `pair` and `own` sessions are refused for this provider; empty when they are not. */
  problems: z.array(z.string()),
  /** Session modes this provider may run. */
  modes: z.array(sessionModeSchema).optional(),
  /** Whether this provider may run `chat` sessions. Absent in an answer of an older server. */
  chat: z.boolean().optional(),
});

/** `GET /api/sessions`. */
export const sessionsResponseSchema = z.object({
  sessions: z.array(sessionSchema),
  providers: z.array(sessionProviderSchema),
  max_sessions: z.number().int().positive(),
  evaluation_task_kinds: z.array(z.string().regex(EVALUATION_NAME_RE)).optional(),
  running_experiments: z.array(runningExperimentSummarySchema).optional(),
});

/** `GET /api/sessions/:id`, `POST /api/sessions` and `POST /api/sessions/:id/stop`. */
export const sessionResponseSchema = z.object({
  session: sessionSchema,
  /** Whether the owner shell is enabled on this server. Absent in answers from older servers. */
  owner_shell_enabled: z.boolean().optional(),
  evaluation_task_kinds: z.array(z.string().regex(EVALUATION_NAME_RE)).optional(),
});

/** `POST /api/sessions/:id/continue`. `go_on`: the agent finishes the turn a pause cut short. */
export const continueSessionRequestSchema = z.strictObject({
  go_on: z.boolean().optional(),
  choice: chatModelChoiceSchema.optional(),
});
export type ContinueSessionRequest = z.infer<typeof continueSessionRequestSchema>;

/** `POST /api/sessions/:id/cleanup`. Every field is optional; `force` needs `confirmKey`. */
export const cleanupRequestSchema = z.strictObject({
  stopFirst: z.boolean().optional(),
  deleteFiles: z.literal(true).optional(),
  force: z.boolean().optional(),
  confirmKey: z.string().max(300).optional(),
  tests_result: testsResultSchema.optional(),
  task_kind: z.string().regex(EVALUATION_NAME_RE).nullable().optional(),
});

/** One cleaned-up session, as `GET /api/history` lists it. */
export const historyEntrySchema = z.object({
  id: z.number().int().positive(),
  session_id: z.string(),
  key: z.string().nullable(),
  repo: z.string().nullable(),
  title: z.string().nullable(),
  mode: sessionModeSchema,
  provider: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  exit_code: z.number().int().nullable(),
  duration_seconds: z.number().int().nullable(),
  outcome_note: z.string(),
  transcript_available: z.boolean(),
  created_at: z.string(),
});

/** `GET /api/history`. Newest first. */
export const historyResponseSchema = z.object({
  entries: z.array(historyEntrySchema),
});

/** `GET /api/history/:id/transcript` as JSON. */
export const transcriptResponseSchema = z.object({
  transcript: z.string(),
});

/** `POST /api/sessions/:id/cleanup` when it is allowed. */
export const cleanupResponseSchema = z.object({
  history: historyEntrySchema,
});

export const sessionErrorSchema = z.object({
  error: z.string(),
  /** The sessions that take every place, or the folder: one has to stop first. */
  blockers: z.array(sessionSchema).optional(),
});

export type StartSessionRequest = z.infer<typeof startSessionRequestSchema>;
export type SessionDto = z.infer<typeof sessionSchema>;
export type ChatWorkDto = z.infer<typeof chatWorkSchema>;
export type SessionProviderDto = z.infer<typeof sessionProviderSchema>;
export type SessionsResponse = z.infer<typeof sessionsResponseSchema>;
export type SessionResponse = z.infer<typeof sessionResponseSchema>;
export type CleanupRequest = z.infer<typeof cleanupRequestSchema>;
export type HistoryEntryDto = z.infer<typeof historyEntrySchema>;
export type HistoryResponse = z.infer<typeof historyResponseSchema>;
export type TranscriptResponse = z.infer<typeof transcriptResponseSchema>;
export type CleanupResponse = z.infer<typeof cleanupResponseSchema>;
