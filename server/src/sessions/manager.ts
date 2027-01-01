/**
 * Agent sessions: each runs in its own tmux session as the agent user, by the
 * rules of its project's mode.
 *
 *  - `draft` starts at once and may go on after the owner has gone.
 *  - `pair` waits for its first viewer, and is stopped when nobody has watched
 *    it for too long.
 *  - `own` is `pair` with a read-only agent, and is checked for changes in the
 *    clone while it runs.
 *
 * Holt never writes inside a clone and never gives the agent a secret of its
 * own: the agent gets five environment variables and the briefing folder,
 * nothing else. The fifth, HOLT_SESSION_TOKEN, is made for the session and is
 * good for posting that session's hook events on the agent socket and for
 * nothing more (events/tokens.ts). It ends with the session.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  ACTIVE_SESSION_STATUSES,
  DEFAULT_TASK_KINDS,
  CHAT_MAX_USER_MESSAGE_BYTES,
  SESSION_TITLE_LIMIT,
  isSessionId,
  sessionTitleSchema,
  type StartGeneralChatRequest,
  isLooser,
  isSafeIssueKey,
  limitPermission,
  pullKeyParts,
  reviewRefSchema,
  type ReviewRef,
  OWN_CHANGED_BANNER,
  resolveProjectMode,
  slugOfKey,
  type ChatEffort,
  type ChatPermission,
  type ChatWorkDto,
  type PauseReason,
  type PickAvailability,
  type SessionDto,
  type SessionExperimentDto,
  type SessionKind,
  type SessionMode,
  type SessionProviderDto,
  type SessionStatus,
  type WorkspaceStatus,
} from "@holt/shared";
import type { AuditFn, AuditResult } from "../audit.js";
import { sanitizeEvent, scrub } from "../chat/sanitize.js";
import { AttachmentBindingError, type ChatAttachmentService } from "../chat/attachments.js";
import { ChatStore } from "../chat/store.js";
import type { ChatModelRegistry } from "../chat/models.js";
import type { HoltConfig } from "../config.js";
import type { Db } from "../db.js";
import {
  armSlotForSequence,
  findRunningExperiment,
  getSessionExperiment,
  getSessionExperiments,
  insertExperimentAssignment,
  nextAssignmentSequence,
  recordExperimentSkip,
  releaseExperimentAssignment,
  type ExperimentArmRow,
  type ExperimentWithArms,
} from "../eval/experiments.js";
import { evaluationName } from "../eval/fields.js";
import { SessionTokens } from "../events/tokens.js";
import { redactText } from "../redact.js";
import { START_MAX_AGE_MS, type AvailabilityService } from "../scout/availability.js";
import type { SessionRegistry } from "../workspaces/active-work.js";
import { CHAT_SCRATCH_ROOT, type AgentctlRunner } from "../workspaces/agentctl.js";
import { copyIdOf } from "../projects/store.js";
import { canonicalItemKey } from "../dispatch/contract.js";
import { WorkspaceError, type FolderLock, type WorkspaceManager } from "../workspaces/manager.js";
import { DEFAULT_CONTRIB_DIR } from "../workspaces/repo.js";
import { BriefingError, type BriefingBundle, type BriefingExporter } from "./briefing.js";
import type { ChatBackend } from "./chat-backend.js";
import {
  buildArgv,
  chatInitialPrompt,
  chatKind,
  chatLaunch,
  chatModeProblem,
  CONTRIBUTE_SKILL_PATH,
  describeProvider,
  modeProblem,
  type Provider,
  type Providers,
} from "./providers.js";
import type { SessionRunner } from "./runner.js";
import {
  freshQuota,
  judgeUnattended,
  unattendedSettings,
  type QuotaLeft,
  type ReserveOf,
} from "./unattended.js";

/** What the chats left running (chat/work.ts). */
export interface SessionWork {
  /** What the owner sees: without what the turn that runs started, which the chat shows. */
  visible(id: string): ChatWorkDto[];
  /** All of it. */
  list(id: string): ChatWorkDto[];
  /** Whether `list` says what runs now. */
  current(): boolean;
  stop(
    id: string,
    workId: string,
  ): Promise<
    { ok: true; result: "stopped" | "gone" } | { ok: false; status: 404 | 502; error: string }
  >;
}

export type SessionErrorStatus = 400 | 403 | 404 | 409 | 413 | 429 | 500 | 502 | 503;

export type SessionOutcome =
  | { ok: true; session: SessionDto }
  | {
      ok: false;
      status: SessionErrorStatus;
      error: string;
      /** Set when only this stands in the way: the owner may start anyway. */
      availability?: PickAvailability;
      /** What takes every place, or the folder: one of these has to stop first. */
      blockers?: SessionDto[];
    };

/** What the owner is told of work that has gone on unwatched: numbers only. */
export interface UnattendedProgress {
  minutes: number;
  /** Tools the agent has used since the owner left. Holt cannot count those of a terminal. */
  steps: number | undefined;
  /** The least that is left in a window of its subscription, when that is known. */
  left_percent: number | undefined;
}

/** Who asked: from the session or the operating system, never from the request. */
export interface SessionContext {
  actor: string;
  peer?: string;
}

/** What a chat asks its helper to do, and on what (chat/helpers.ts). */
export interface HelperRequest {
  title: string;
  /** What the owner reads, and `prompt` what the helper is sent. */
  task: string;
  prompt: string;
  choice: { provider: string; model: string; effort: ChatEffort | null };
  /** It may do what its parent may. Read only without it. */
  canEdit: boolean;
}

interface SessionRow {
  id: string;
  key: string | null;
  slug: string | null;
  repo: string | null;
  title: string | null;
  pending_message: string | null;
  start_request_id: string | null;
  conversation_id: string | null;
  conversation_provider: string | null;
  mode: SessionMode;
  kind: SessionKind;
  provider: string;
  model: string | null;
  effort: ChatEffort | null;
  permission: ChatPermission;
  task_kind: string | null;
  initial_prompt_sent: number;
  tmux_name: string;
  status: SessionStatus;
  dir: string;
  briefing_dir: string | null;
  started_at: string;
  agent_started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  end_reason: string | null;
  started_by: string;
  unattended_since: string | null;
  /** 1 once the owner was told that it has run unwatched for long. */
  unattended_told: number;
  paused_reason: PauseReason | null;
  paused_at: string | null;
  /** 1 while a turn has not come to its end. */
  work_unfinished: number;
  own_changed: number;
  own_changed_at: string | null;
  initial_workspace_status: string | null;
  /** The project whose folder it works in; its name and repository are joined in. */
  project_id: string | null;
  project_name: string | null;
  project_repo: string | null;
  /** The chat whose agent started this one as its helper. */
  parent_id: string | null;
  /** The pull request it was begun to review, as JSON. */
  review: string | null;
  /** 1 once it was cleaned up or archived: its folder is no longer its own. */
  cleaned_up: number;
  /** 1 when another chat works in its folder. */
  folder_busy: 0 | 1;
}

/** What an `own` session compares the clone's state with. */
interface OwnBaseline {
  branch: string | null;
  dirty: boolean;
  unpushed_branches: string[];
  /** Absent in a baseline saved before the clone reported them. */
  head?: string | null;
  branch_heads?: Record<string, string>;
  porcelain_sha256?: string | null;
}

export interface SessionManagerOptions {
  db: Db;
  runner: SessionRunner;
  /** The runners of the chat sessions. Without it, a chat session is refused. */
  chat?: ChatBackend;
  /** Provider-neutral model catalog and preference store for chat sessions. */
  chatModels?: ChatModelRegistry;
  /** Staged and broker-stored file attachments for chat sessions. */
  attachments?: ChatAttachmentService;
  /** Configured evaluation task kinds for starting sessions. */
  taskKinds?: readonly string[];
  /** Chooses and prepares the folder, and sends the `pair` dispatch. */
  workspaces: Pick<
    WorkspaceManager,
    "startWork" | "chooseFolder" | "prepareFolder" | "discardCopy" | "hold" | "projects"
  >;
  /** Where the work on items is held. Released when the session ends. */
  registry: SessionRegistry;
  /** The state of a clone, for `own` sessions. */
  agentctl: Pick<AgentctlRunner, "workspaceStatus">;
  /** The synced scout item, by slug. */
  items: {
    item(slug: string): Record<string, unknown> | undefined;
    /** Every mode the data gives a repository; undefined until there is data. */
    repoModes(repo: string): readonly unknown[] | undefined;
  };
  /** The owner's GitHub name from the synced data; undefined or empty until it is known. */
  ownerLogin?: () => string | undefined;
  /** Whether a pick's issue is still free. Without it, work starts unchecked. */
  availability?: AvailabilityService;
  exporter: BriefingExporter;
  audit: AuditFn;
  config: HoltConfig["sessions"];
  providers: Providers;
  /** Private document runs (Applier drafts): they share the session limit, not the Work view. */
  documentRunCount?: () => number;
  /** Active Arena runs: they share the session limit, not the Work view. */
  arenaRunCount?: () => number;
  /**
   * Where the requests for approval of a session are kept. When a session ends, what it was
   * still asking can no longer be answered: they expire and every waiting hook is released.
   */
  approvals?: { expireSession(sessionId: string, note: string): void };
  /** Where the clones are; the agent finds it as `OSS_CONTRIB_DIR`. */
  contribDir?: string;
  now?: () => number;
  /** Tests only: the source of session ids, `holt-` and eight hex digits. */
  generateId?: () => string;
  /** Called when the last viewer of a running session has gone. */
  onUnattended?: (session: SessionDto) => void;
  /** Called once when a session has worked unwatched for as long as the owner's settings say. */
  onUnattendedLong?: (session: SessionDto, progress: UnattendedProgress) => void;
  /** How much of a subscription a session leaves, if not always the owner's number. */
  reserveFor?: (sessionId: string) => ReserveOf;
  /** Called when the work of a chat was paused. */
  onPaused?: (session: SessionDto, reason: PauseReason) => void;
  /** Called when a session genuinely exits (`status === "exited"`) with no viewer attached. */
  onFinished?: (session: SessionDto) => void;
  /** What the chats left running. A chat with such work never rests, nor one nobody can tell of. */
  work?: SessionWork;
  /** Called once per session start when the first byte of PTY output arrives. */
  onStartToFirstOutput?: (observation: {
    provider: string;
    mode: SessionMode;
    durationSeconds: number;
  }) => void;
  logger?: { warn: (fields: object, message: string) => void };
}

// `waiting` is set by the agent's hook events (events/service.ts).
const ACTIVE = "('pending_attach', 'starting', 'running', 'waiting')";
const SELECT_ROW =
  "SELECT s.*, p.name AS project_name, p.repo AS project_repo, " +
  "EXISTS (SELECT 1 FROM session_history h WHERE h.session_id = s.id) AS cleaned_up, " +
  "EXISTS (SELECT 1 FROM agent_sessions o WHERE o.dir = s.dir COLLATE NOCASE AND o.id != s.id " +
  `AND o.parent_id IS NULL AND o.status IN ${ACTIVE}) AS folder_busy ` +
  "FROM agent_sessions s LEFT JOIN projects p ON p.id = s.project_id";
const MODES: readonly SessionMode[] = ["draft", "pair", "own"];
const MAX_AUDIT_TEXT_CHARS = 140;
const MAX_LISTED_SESSIONS = 200;
const MAX_REASON_CHARS = 300;
/** A chat nobody watches, with nothing to do for this long, gives its memory back. */
export const CHAT_REST_MS = 10 * 60_000;
/**
 * A paused one sooner, as one whose place is needed, yet long enough for the broker to list what
 * it left running.
 */
export const PAUSED_REST_MS = 15_000;
/** Pending first-output timers older than this are dropped without recording into +Inf. */
export const PENDING_FIRST_OUTPUT_TTL_MS = 120_000;

/** The pull request a session was begun to review. */
function reviewOf(row: Pick<SessionRow, "review">): ReviewRef | undefined {
  return row.review === null ? undefined : reviewRefSchema.parse(JSON.parse(row.review));
}

function isOfRepo(pullKey: string, repo: string | null | undefined): boolean {
  return pullKeyParts(pullKey)?.repo.toLowerCase() === repo?.toLowerCase();
}

function shortText(text: string): string {
  return redactText(text)
    .slice(0, MAX_AUDIT_TEXT_CHARS)
    .replace(/[^\x20-\x7e]/g, "?");
}

function storedTitle(text: string): string {
  return (
    scrub(text).replaceAll("\0", "�").trim().slice(0, SESSION_TITLE_LIMIT).trim() || "New chat"
  );
}

function plainReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactText(message)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_REASON_CHARS);
}

function isSessionKind(value: unknown): value is SessionKind {
  return value === "terminal" || value === "chat";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why the item's own record of its mode cannot stand with the briefing's, or
 * undefined. The briefing's mode is what the agent reads, so it decides. The
 * `mode` field on the item is the one the scout stored when the item was first
 * suggested: it is stale by design and never consulted. The mode of the item's
 * current briefing, when the snapshot has one, must agree.
 */
function modeConflict(item: Record<string, unknown>, mode: SessionMode): string | undefined {
  const briefing = item["briefing"];
  if (!isRecord(briefing) || briefing["mode"] === undefined) {
    return undefined;
  }
  const seen = resolveProjectMode(briefing["mode"]);
  if (!seen.ok) {
    return `the scout data's mode for this item is not usable (${seen.reason}); sync and try again`;
  }
  if (seen.mode !== mode) {
    return `the scout data says this project is ${seen.mode} but its briefing says ${mode}; sync and try again`;
  }
  return undefined;
}

/** What `agentctl workspace-status` calls the folder of a session; undefined when it is no clone. */
export function statusTarget(row: {
  dir: string;
  repo: string | null;
  project_repo: string | null;
}): string | undefined {
  return copyIdOf(row.dir) ?? row.repo ?? row.project_repo ?? undefined;
}

function sortedHeads(heads: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(heads).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function baselineOf(status: WorkspaceStatus): OwnBaseline {
  return {
    branch: status.branch,
    dirty: status.dirty,
    unpushed_branches: [...status.unpushed_branches].sort(),
    ...(status.head === undefined ? {} : { head: status.head }),
    ...(status.branch_heads === undefined
      ? {}
      : { branch_heads: sortedHeads(status.branch_heads) }),
    ...(status.porcelain_sha256 === undefined ? {} : { porcelain_sha256: status.porcelain_sha256 }),
  };
}

function parseBaseline(text: string | null): OwnBaseline | undefined {
  if (text === null) {
    return undefined;
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (
      isRecord(value) &&
      (value["branch"] === null || typeof value["branch"] === "string") &&
      typeof value["dirty"] === "boolean" &&
      Array.isArray(value["unpushed_branches"])
    ) {
      const heads = value["branch_heads"];
      return {
        branch: value["branch"],
        dirty: value["dirty"],
        unpushed_branches: value["unpushed_branches"].map(String).sort(),
        ...(value["head"] === null || typeof value["head"] === "string"
          ? { head: value["head"] }
          : {}),
        ...(isRecord(heads) && Object.values(heads).every((oid) => typeof oid === "string")
          ? { branch_heads: sortedHeads(heads as Record<string, string>) }
          : {}),
        ...(value["porcelain_sha256"] === null || typeof value["porcelain_sha256"] === "string"
          ? { porcelain_sha256: value["porcelain_sha256"] }
          : {}),
      };
    }
  } catch {
    // Treated as no baseline.
  }
  return undefined;
}

export class SessionManager {
  private readonly contribDir: string;
  private readonly now: () => number;
  /** Viewers attached to each session, by session id. */
  private readonly viewers = new Map<string, Set<string>>();
  /** Items with a start still running, by their key. */
  private readonly starting = new Set<string>();
  /** Items being cleaned up, with how many clean ups hold each. */
  private readonly held = new Map<string, number>();
  /** Chats whose folder or files are still being made ready: no runner to look for yet. */
  private readonly preparing = new Map<string, Promise<unknown>>();
  /** Agent starts still running, so an attach and a stop wait for them. */
  private readonly launching = new Map<string, Promise<void>>();
  private readonly generalStarts = new Map<string, Promise<SessionOutcome>>();
  private readonly stopping = new Set<string>();
  /** When each `own` session was last checked, in milliseconds. */
  private readonly ownChecked = new Map<string, number>();
  /** Chats whose runner is being ended to free its memory; a viewer and a message wait for it. */
  private readonly resting = new Map<string, Promise<void>>();
  /** Accepted starts waiting for the first byte of PTY output. */
  private readonly pendingFirstOutput = new Map<
    string,
    { startedAtNs: bigint; startedAtMs: number; provider: string; mode: SessionMode }
  >();
  /** The hook tokens of the sessions. */
  private readonly tokens: SessionTokens;
  private ticking = false;
  private timer: NodeJS.Timeout | undefined;
  private lastAttachmentSweep = 0;

  constructor(private readonly options: SessionManagerOptions) {
    this.contribDir = options.contribDir ?? DEFAULT_CONTRIB_DIR;
    this.now = options.now ?? Date.now;
    this.tokens = new SessionTokens(options.db, this.now);
  }

  // --- queries -------------------------------------------------------------

  /** The sessions for the owner's lists. A helper is in them while it works. */
  list(): SessionDto[] {
    const rows = this.options.db
      .prepare(
        `${SELECT_ROW} WHERE s.parent_id IS NULL OR s.status IN ${ACTIVE} ORDER BY (s.status IN ${ACTIVE}) DESC, s.started_at DESC, s.id LIMIT ?`,
      )
      .all(MAX_LISTED_SESSIONS) as SessionRow[];
    const experiments = getSessionExperiments(
      this.options.db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => this.toDto(row, experiments.get(row.id) ?? null));
  }

  get(id: string): SessionDto | undefined {
    const row = this.row(id);
    return row === undefined
      ? undefined
      : this.toDto(row, getSessionExperiment(this.options.db, row.id));
  }

  /**
   * What Publish needs of a session: where its clone and its briefing are. These
   * are Holt's own records, never anything a request says.
   */
  publishInfo(id: string):
    | {
        id: string;
        key: string | null;
        repo: string | null;
        mode: SessionMode;
        dir: string;
        briefingDir: string | null;
        status: SessionStatus;
        review: ReviewRef | undefined;
      }
    | undefined {
    const row = this.row(id);
    return row === undefined
      ? undefined
      : {
          id: row.id,
          key: row.key,
          repo: row.repo,
          mode: row.mode,
          dir: row.dir,
          briefingDir: row.briefing_dir,
          status: row.status,
          review: reviewOf(row),
        };
  }

  /**
   * The folder of a session, for the owner shell: undefined for one that has no
   * project. A folder with no repository goes by its project's id.
   */
  folder(id: string): { repo: string; dir: string; plain?: true } | undefined {
    const row = this.row(id);
    if (row === undefined) return undefined;
    const repo = row.repo ?? row.project_repo;
    if (repo !== null) return { repo, dir: row.dir };
    return row.project_id === null
      ? undefined
      : { repo: row.project_id, dir: row.dir, plain: true };
  }

  providers(): SessionProviderDto[] {
    return [...this.options.providers.values()].map(describeProvider);
  }

  get maxSessions(): number {
    return this.options.config.max_sessions;
  }

  /** Sessions that hold a folder now, counting starts still running. */
  activeCount(): number {
    const row = this.options.db
      .prepare(`SELECT COUNT(*) AS n FROM agent_sessions WHERE status IN ${ACTIVE}`)
      .get() as { n: number };
    return row.n + this.starting.size;
  }

  /** Whether the shared limit is reached by sessions, private document runs, and Arena runs together. */
  atCapacity(): boolean {
    return (
      this.activeCount() +
        (this.options.documentRunCount?.() ?? 0) +
        (this.options.arenaRunCount?.() ?? 0) >=
      this.maxSessions
    );
  }

  /** True when at least one slot remains under the shared session limit. */
  hasCapacity(): boolean {
    return !this.atCapacity();
  }

  /**
   * When the folder `dir` or every place is taken, lets the chat there rest that has had nothing
   * to do for longest. It goes on with its next message. Nothing happens where that could lose
   * something: see docs/operations.md, "Unattended work".
   */
  private async makeRoom(dir?: string): Promise<void> {
    const { chat, work } = this.options;
    if (chat === undefined) return;
    const taken = (): SessionRow[] => {
      const inFolder = dir === undefined ? [] : this.activeIn(dir);
      return inFolder.length > 0 || !this.atCapacity() ? inFolder : this.activeIn();
    };
    // One that is on its way out leaves its place without another.
    const leaving = taken().flatMap((row) => this.resting.get(row.id) ?? []);
    if (leaving.length > 0) await Promise.all(leaving);
    const [longest] = taken()
      .filter(
        (row) =>
          row.kind === "chat" &&
          row.status === "running" &&
          row.parent_id === null &&
          row.paused_reason === null &&
          !this.stopping.has(row.id) &&
          this.viewerCount(row.id) === 0 &&
          this.activeHelpers(row.id).length === 0 &&
          work?.list(row.id).length === 0,
      )
      .flatMap((row) => {
        const quietFor = chat.quietFor(row.id);
        return quietFor === undefined ? [] : { row, quietFor };
      })
      .sort((a, b) => b.quietFor - a.quietFor);
    if (longest !== undefined) await this.rest(longest.row, chat, PAUSED_REST_MS);
  }

  /** The active sessions, or those of them in one folder. */
  private activeIn(dir?: string): SessionRow[] {
    const rows = this.activeRows(...ACTIVE_SESSION_STATUSES);
    return dir === undefined
      ? rows
      : rows.filter((row) => row.dir.toLowerCase() === dir.toLowerCase());
  }

  /** Refuses what finds no place, and says which sessions take them. */
  private refuseFull(
    context: SessionContext,
    detail?: Parameters<SessionManager["refuse"]>[3],
  ): SessionOutcome & { ok: false } {
    return {
      ...this.refuse(429, this.fullReason(), context, detail),
      blockers: this.activeIn().map((row) => this.toDto(row)),
    };
  }

  /** What takes the places, in numbers: private runs are no sessions and cannot be listed. */
  private fullReason(): string {
    const documents = this.options.documentRunCount?.() ?? 0;
    const arenaRuns = this.options.arenaRunCount?.() ?? 0;
    const extra: string[] = [];
    if (documents > 0)
      extra.push(`${documents} background document run${documents === 1 ? "" : "s"}`);
    if (arenaRuns > 0) extra.push(`${arenaRuns} Arena run${arenaRuns === 1 ? "" : "s"}`);
    const running =
      extra.length === 0 ? "" : ` (${this.activeCount()} in Work, ${extra.join(", ")})`;
    return `${this.maxSessions} sessions are active already${running}; stop one first`;
  }

  /** Number of viewers currently attached to `id`. */
  viewerCount(id: string): number {
    return this.viewers.get(id)?.size ?? 0;
  }

  /** Number of session starts currently awaiting their first PTY output byte. */
  get pendingFirstOutputCount(): number {
    return this.pendingFirstOutput.size;
  }

  private pruneStalePendingFirstOutput(nowMs = this.now()): void {
    const cutoff = nowMs - PENDING_FIRST_OUTPUT_TTL_MS;
    for (const [id, entry] of this.pendingFirstOutput) {
      if (entry.startedAtMs < cutoff) {
        this.pendingFirstOutput.delete(id);
      }
    }
  }

  /**
   * Records the first PTY output byte for `id`, once per session start.
   * Safe to call repeatedly or for sessions without a pending start timer.
   * Entries older than `PENDING_FIRST_OUTPUT_TTL_MS` are dropped without observing.
   */
  noteFirstOutput(id: string): void {
    const nowMs = this.now();
    const pending = this.pendingFirstOutput.get(id);
    this.pruneStalePendingFirstOutput(nowMs);
    if (pending === undefined || nowMs - pending.startedAtMs > PENDING_FIRST_OUTPUT_TTL_MS) {
      return;
    }
    this.pendingFirstOutput.delete(id);
    const durationSeconds = Math.max(
      0,
      Number(process.hrtime.bigint() - pending.startedAtNs) / 1e9,
    );
    this.options.onStartToFirstOutput?.({
      provider: pending.provider,
      mode: pending.mode,
      durationSeconds,
    });
  }

  // --- start ---------------------------------------------------------------

  async startGeneral(
    request: StartGeneralChatRequest,
    context: SessionContext,
  ): Promise<SessionOutcome> {
    return (
      this.generalStarts.get(request.request_id) ??
      this.continueStart(request.request_id, this.beginGeneral(request, context))
    );
  }

  private async beginGeneral(
    request: StartGeneralChatRequest,
    context: SessionContext,
  ): Promise<SessionOutcome> {
    const row = this.options.db
      .prepare(`${SELECT_ROW} WHERE s.start_request_id = ?`)
      .get(request.request_id) as SessionRow | undefined;
    if (row !== undefined && row.end_reason !== "start_failed") {
      return { ok: true, session: this.toDto(row) };
    }
    if (Buffer.byteLength(request.message) > CHAT_MAX_USER_MESSAGE_BYTES) {
      return this.refuse(413, "message is too large", context);
    }
    if (this.options.chat === undefined || this.options.chatModels === undefined) {
      return this.refuse(503, "chat sessions are not available", context);
    }
    const models = this.options.chatModels;
    const provider = this.options.providers.get(request.provider);
    if (provider === undefined) return this.refuse(400, "unknown provider", context);
    // A retry stays in the project it was first sent to.
    const projectId = row === undefined ? request.project_id : (row.project_id ?? undefined);
    const project =
      projectId === undefined ? undefined : this.options.workspaces.projects.get(projectId);
    if (projectId !== undefined && project === undefined) {
      return this.refuse(404, "no such project", context);
    }
    // So does one that reviews: its message is about that commit.
    const review = row === undefined ? request.review : reviewOf(row);
    if (review !== undefined && !isOfRepo(review.key, project?.repo)) {
      return this.refuse(400, "the pull request is not one of this project", context);
    }
    const rules = this.projectMode(project?.repo ?? null);
    if (!rules.ok) return this.refuse(rules.status, rules.error, context);
    const { mode } = rules;
    // A retry keeps the level of the start that failed, or a stricter one asked for now.
    const asked =
      request.permission ??
      row?.permission ??
      (review === undefined ? this.defaultPermission(project?.repo) : "read");
    const permission = limitPermission(
      row !== undefined && isLooser(asked, row.permission) ? row.permission : asked,
      { mode },
    );
    const problem = chatModeProblem(provider, mode);
    if (problem !== undefined) return this.refuse(400, problem, context, { mode });
    const resolved = models.resolveStartChoice(provider.name, request);
    if (!resolved.ok) return this.refuse(400, resolved.error, context);

    const attachmentIds = request.attachment_ids ?? [];
    if (attachmentIds.length > 0 && this.options.attachments === undefined) {
      return this.refuse(503, "attachments are not available", context);
    }
    const id = row?.id ?? this.newId();
    const useNotes = request.use_notes === false ? 0 : 1;
    if (row !== undefined && row.pending_message === null) {
      return { ok: true, session: this.toDto(row) };
    }
    // A folder without a repository holds one chat at a time.
    const folder = project?.repo === null ? project.dir : undefined;
    await this.makeRoom(folder);
    const db = this.options.db;
    let reserved: boolean;
    try {
      reserved = db
        .transaction(() => {
          // A folder in use is refused below: another place would not help.
          const inFolder = folder === undefined ? [] : this.activeIn(folder);
          if (this.atCapacity() && inFolder.length === 0) return false;
          if (row !== undefined) {
            const claimable = db
              .prepare(
                "SELECT 1 FROM agent_sessions " +
                  "WHERE id = ? AND end_reason = 'start_failed' AND pending_message IS NOT NULL " +
                  "AND NOT EXISTS (SELECT 1 FROM session_history WHERE session_id = ?)",
              )
              .get(id, id);
            if (claimable === undefined) return false;
          }
          models.saveLastChoice(resolved.choice);
          // Chosen and claimed by the row in one transaction, so no two chats share a folder.
          const dir =
            project === undefined
              ? `${CHAT_SCRATCH_ROOT}/${id}`
              : this.options.workspaces.chooseFolder(project, review !== undefined);
          if (row !== undefined) {
            return (
              db
                .prepare(
                  "UPDATE agent_sessions SET status = 'starting', ended_at = NULL, end_reason = NULL, " +
                    "provider = ?, model = ?, effort = ?, mode = ?, permission = ?, use_notes = ?, dir = ? " +
                    "WHERE id = ? AND end_reason = 'start_failed' AND pending_message IS NOT NULL " +
                    "AND NOT EXISTS (SELECT 1 FROM session_history WHERE session_id = ?)",
                )
                .run(
                  provider.name,
                  resolved.choice.model,
                  resolved.choice.effort,
                  mode,
                  permission,
                  useNotes,
                  dir,
                  id,
                  id,
                ).changes === 1
            );
          }
          const line = request.title ?? request.message.split(/[\r\n\u2028\u2029]/, 1)[0] ?? "";
          const at = new Date(this.now()).toISOString();
          db.prepare(
            "INSERT INTO agent_sessions (id, title, start_request_id, pending_message, mode, kind, " +
              "provider, model, effort, permission, use_notes, tmux_name, status, dir, started_at, started_by, project_id, review) " +
              "VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?)",
          ).run(
            id,
            storedTitle(line.replace(/^> /, "")),
            request.request_id,
            request.message,
            mode,
            provider.name,
            resolved.choice.model,
            resolved.choice.effort,
            permission,
            useNotes,
            id,
            dir,
            at,
            context.actor,
            project?.id ?? null,
            review === undefined ? null : JSON.stringify(review),
          );
          const attached =
            attachmentIds.length > 0
              ? this.options.attachments!.bindToNewSessionInTx(id, attachmentIds)
              : [];
          if (line.trim() === "" && attached[0] !== undefined) {
            db.prepare("UPDATE agent_sessions SET title = ? WHERE id = ?").run(
              storedTitle(attached[0].name),
              id,
            );
          }
          new ChatStore(db, this.now).append(
            id,
            sanitizeEvent({
              type: "user_message",
              text: request.message,
              ...(attached.length > 0 ? { attachments: attached } : {}),
            }),
          );
          return true;
        })
        .immediate();
    } catch (error) {
      if (error instanceof AttachmentBindingError || error instanceof WorkspaceError) {
        const refused = this.refuse(error.status, error.message, context);
        const blockers = this.activeIn(folder ?? "").map((active) => this.toDto(active));
        return blockers.length === 0 ? refused : { ...refused, blockers };
      }
      throw error;
    }
    if (!reserved) {
      return this.atCapacity()
        ? this.refuseFull(context)
        : this.refuse(409, "the chat cannot be restarted", context);
    }

    return this.startReservedGeneral(id, context);
  }

  // --- helpers ---------------------------------------------------------------

  /**
   * Claims a session for a helper of `parentId`: a chat in the same folder and mode that may
   * never do more than its parent. `runHelper` starts it.
   */
  addHelper(
    parentId: string,
    request: HelperRequest,
  ): { ok: true; id: string } | { ok: false; error: string } {
    const context: SessionContext = { actor: "system" };
    const { choice } = request;
    return this.options.db
      .transaction((): { ok: true; id: string } | { ok: false; error: string } => {
        const parent = this.row(parentId);
        if (
          parent === undefined ||
          parent.kind !== "chat" ||
          parent.parent_id !== null ||
          parent.status === "ended" ||
          parent.status === "exited" ||
          this.stopping.has(parentId)
        )
          return this.refuse(409, "this chat cannot have helpers now", context);
        const { mode } = parent;
        const detail = { mode, provider: choice.provider };
        const provider = this.options.providers.get(choice.provider);
        if (provider === undefined) return this.refuse(400, "unknown provider", context, detail);
        const problem = chatModeProblem(provider, mode);
        if (problem !== undefined) return this.refuse(400, problem, context, detail);
        if (request.canEdit && mode !== "draft")
          return this.refuse(409, "in this project a helper may only read", context, detail);
        if (request.canEdit && parent.permission === "read")
          return this.refuse(409, "this chat is Read only, so its helper is too", context, detail);
        if (mode !== "draft" && parent.project_id === null)
          return this.refuse(409, "this chat's project is not known", context, detail);
        if (this.atCapacity())
          return this.refuse(
            429,
            `${this.options.config.max_sessions} sessions are active already, which is the owner's limit (max_sessions)`,
            context,
            detail,
          );
        const id = this.newId();
        this.options.db
          .prepare(
            "INSERT INTO agent_sessions (id, title, start_request_id, pending_message, mode, kind, " +
              "provider, model, effort, permission, tmux_name, status, dir, started_at, started_by, " +
              "project_id, parent_id) " +
              "VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, 'starting', ?, ?, 'system', ?, ?)",
          )
          .run(
            id,
            storedTitle(request.title),
            randomUUID(),
            request.prompt,
            mode,
            provider.name,
            choice.model,
            choice.effort,
            request.canEdit ? parent.permission : "read",
            id,
            parent.dir,
            new Date(this.now()).toISOString(),
            parent.project_id,
            parentId,
          );
        new ChatStore(this.options.db, this.now).append(
          id,
          sanitizeEvent({ type: "user_message", text: request.task }),
        );
        return { ok: true, id };
      })
      .immediate();
  }

  /** Starts the agent of a helper. No viewer is waited for: its parent is what it works for. */
  async runHelper(id: string): Promise<SessionOutcome> {
    const context: SessionContext = { actor: "system" };
    const detail = { session_id: id, parent_id: this.row(id)?.parent_id ?? null };
    try {
      await this.launch(id);
    } catch (error) {
      this.finish(id, "ended", "start_failed", null);
      this.record("chat.start", context, "error", id, detail);
      return {
        ok: false,
        status: 502,
        error: `the agent could not be started: ${plainReason(error)}`,
      };
    }
    this.record("session.start", context, "ok", id, detail);
    this.record("chat.start", context, "ok", id, detail);
    return { ok: true, session: this.get(id)! };
  }

  private activeHelpers(parentId: string): string[] {
    const rows = this.options.db
      .prepare(`SELECT id FROM agent_sessions WHERE parent_id = ? AND status IN ${ACTIVE}`)
      .all(parentId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /**
   * The mode of a chat in a project: the strictest the scout data gives its
   * repository, so that such a chat is no way around `pair` or `own`.
   */
  private projectMode(
    repo: string | null,
  ): { ok: true; mode: SessionMode } | { ok: false; status: 409 | 503; error: string } {
    if (repo === null) return { ok: true, mode: "draft" };
    const raw = this.options.items.repoModes(repo);
    if (raw === undefined) {
      return {
        ok: false,
        status: 503,
        error:
          "The scout data has not been synced yet, so this project's rules are not known. Sync and try again.",
      };
    }
    let strictest = 0;
    for (const value of raw) {
      const seen = resolveProjectMode(value);
      if (!seen.ok) {
        return {
          ok: false,
          status: 409,
          error: `the scout data's mode for this project is not usable (${seen.reason})`,
        };
      }
      strictest = Math.max(strictest, MODES.indexOf(seen.mode));
    }
    return { ok: true, mode: MODES[strictest]! };
  }

  /**
   * The level a new chat starts at, before its mode limits it. A repository of somebody else
   * starts at Read only, and so does one whose owner cannot be told: only the owner's name in
   * the synced data counts. A pick is one the owner chose to work on, and starts at Full access.
   */
  private defaultPermission(repo: string | null | undefined): ChatPermission {
    if (repo === null || repo === undefined) return "full";
    const login = this.options.ownerLogin?.() ?? "";
    const owner = repo.slice(0, repo.indexOf("/"));
    return login !== "" && owner.toLowerCase() === login.toLowerCase() ? "full" : "read";
  }

  /** What a chat in a project may be given: its mode, null while unknown, and its first level. */
  chatRules(repo: string | null): {
    chat_mode: SessionMode | null;
    default_permission: ChatPermission;
  } {
    const rules = this.projectMode(repo);
    return {
      chat_mode: rules.ok ? rules.mode : null,
      // While the rules are not known, the strictest hold.
      default_permission: limitPermission(this.defaultPermission(repo), {
        mode: rules.ok ? rules.mode : "own",
      }),
    };
  }

  private startReservedGeneral(id: string, context: SessionContext): Promise<SessionOutcome> {
    const work = this.prepareAndLaunch(id, context).finally(() => {
      this.preparing.delete(id);
    });
    this.preparing.set(id, work);
    return work;
  }

  private async prepareAndLaunch(id: string, context: SessionContext): Promise<SessionOutcome> {
    try {
      const row = this.row(id)!;
      if (row.project_id !== null) await this.prepareProjectChat(row);
      // Store all opening attachments through the broker before launching the runner.
      await this.options.attachments?.storePendingForSession(id);
      if (row.mode === "draft") {
        await this.launch(id);
      } else {
        await this.awaitViewer(id);
      }
    } catch (error) {
      this.finish(id, "ended", "start_failed", null);
      const dir = this.row(id)?.dir;
      if (dir !== undefined) await this.options.workspaces.discardCopy(dir);
      this.record("chat.start", context, "error", id, { session_id: id });
      const refused = error instanceof WorkspaceError;
      return {
        ok: false,
        status: refused ? error.status : 502,
        error: refused ? error.message : `the agent could not be started: ${plainReason(error)}`,
      };
    }
    this.record("session.start", context, "ok", id, { session_id: id });
    this.record("chat.start", context, "ok", id, { session_id: id });
    return { ok: true, session: this.get(id)! };
  }

  /** The folder of a chat in a project, cloned if need be. */
  private async prepareProjectChat(row: SessionRow): Promise<void> {
    const project = this.options.workspaces.projects.get(row.project_id!);
    if (project === undefined) throw new WorkspaceError(409, "the project was removed");
    const review = reviewOf(row);
    const pull = review && {
      number: pullKeyParts(review.key)!.number,
      commit: review.head,
      base: review.base,
    };
    const { workspaces } = this.options;
    const dir = await workspaces.prepareFolder(project, row.dir, row.id, pull);
    // Stopped meanwhile: `launch` says so, and nothing is changed here.
    this.options.db
      .prepare("UPDATE agent_sessions SET dir = ? WHERE id = ? AND status = 'starting'")
      .run(dir, row.id);
  }

  /** `pair` and `own` run only while they are watched: the first viewer starts the agent. */
  private async awaitViewer(id: string): Promise<void> {
    const waiting = this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = 'pending_attach', started_at = ? " +
          "WHERE id = ? AND status = 'starting'",
      )
      .run(new Date(this.now()).toISOString(), id);
    if (waiting.changes !== 1) throw new Error("the session is no longer starting");
    if (this.viewerCount(id) > 0) await this.launch(id);
  }

  rename(id: string, title: string, context: SessionContext): SessionOutcome {
    const parsed = sessionTitleSchema.safeParse(title);
    if (!isSessionId(id) || !parsed.success) {
      return { ok: false, status: 400, error: "bad session id or title" };
    }
    const row = this.row(id);
    if (row === undefined) return { ok: false, status: 404, error: "no such session" };
    if (row.key !== null)
      return { ok: false, status: 409, error: "only general chats can be renamed" };
    const name = storedTitle(parsed.data);
    this.options.db.transaction(() => {
      this.options.db.prepare("UPDATE agent_sessions SET title = ? WHERE id = ?").run(name, id);
      this.options.db
        .prepare("UPDATE session_history SET title = ? WHERE session_id = ?")
        .run(name, id);
    })();
    this.record("session.rename", context, "ok", id, { session_id: id });
    return { ok: true, session: this.get(id)! };
  }

  /**
   * Starts a session for an item of the scout data. `draft` runs at once; `pair`
   * and `own` wait for a viewer (`attachViewer`).
   */
  async start(
    request: {
      key: unknown;
      provider: unknown;
      kind?: unknown;
      model?: unknown;
      effort?: unknown;
      task_kind?: unknown;
      skip_experiment?: unknown;
      start_anyway?: unknown;
      arm?: unknown;
    },
    context: SessionContext,
  ): Promise<SessionOutcome> {
    if ("arm" in request && request.arm !== undefined) {
      return this.refuse(400, "experiment arm is assigned by the server", context, {
        key: typeof request.key === "string" ? request.key : "",
      });
    }
    const { key, provider: providerName } = request;
    const kind = request.kind ?? "terminal";
    if (!isSafeIssueKey(key) || typeof providerName !== "string" || !isSessionKind(kind)) {
      return this.refuse(400, "bad key or provider", context, {
        key: typeof key === "string" ? key : "",
      });
    }
    if (request.skip_experiment !== undefined && typeof request.skip_experiment !== "boolean") {
      return this.refuse(400, "bad skip_experiment flag", context, { key });
    }
    const skipExperiment = request.skip_experiment === true;
    let taskKind: string | null = null;
    if (request.task_kind !== undefined) {
      const checkedKind = evaluationName.safeParse(request.task_kind);
      const allowedKinds = this.options.taskKinds ?? DEFAULT_TASK_KINDS;
      if (!checkedKind.success || !allowedKinds.includes(checkedKind.data)) {
        return this.refuse(400, "choose a configured task kind", context, { key });
      }
      taskKind = checkedKind.data;
    }
    const slug = slugOfKey(key);
    const item = slug === undefined ? undefined : this.options.items.item(slug);
    if (
      slug === undefined ||
      item === undefined ||
      String(item["key"]).toLowerCase() !== key.toLowerCase()
    ) {
      return this.refuse(404, "that item is not in the scout data", context, { key });
    }
    // First of all, before anything is cloned or sent: the briefing the agent
    // will read says what the project's mode is.
    let bundle: BriefingBundle;
    try {
      bundle = await this.options.exporter.read(slug);
    } catch (error) {
      if (error instanceof BriefingError) {
        return this.refuse(error.status, error.message, context, { key });
      }
      throw error;
    }
    const { mode } = bundle;
    const conflict = modeConflict(item, mode);
    if (conflict !== undefined) {
      return this.refuse(409, conflict, context, { key, mode });
    }
    const provider = this.options.providers.get(providerName);
    if (provider === undefined) {
      return this.refuse(400, "unknown provider", context, { key, mode });
    }
    const matchingExperiment: ExperimentWithArms | undefined =
      kind === "chat" && taskKind !== null
        ? findRunningExperiment(this.options.db, taskKind)
        : undefined;
    const useExperiment = matchingExperiment !== undefined && !skipExperiment;

    let armChoices:
      | ReadonlyMap<number, { provider: string; model: string; effort: ChatEffort | null }>
      | undefined;
    let chosenModel: string | null = null;
    let chosenEffort: ChatEffort | null = null;

    if (useExperiment) {
      if (this.options.chat === undefined || this.options.chatModels === undefined) {
        return this.refuse(503, "chat sessions are not available", context, { key, mode });
      }
      const resolvedArms = this.resolveExperimentArms(matchingExperiment, mode);
      if (!resolvedArms.ok) {
        return this.refuse(400, resolvedArms.error, context, {
          key,
          mode,
          provider: resolvedArms.provider,
        });
      }
      armChoices = resolvedArms.choices;
    } else {
      const problem =
        kind === "chat" ? chatModeProblem(provider, mode) : modeProblem(provider, mode);
      if (problem !== undefined) {
        return this.refuse(400, problem, context, { key, mode, provider: provider.name });
      }
      if (kind === "chat") {
        if (this.options.chat === undefined) {
          return this.refuse(503, "chat sessions are not available", context, { key, mode });
        }
        if (this.options.chatModels !== undefined) {
          const resolved = this.options.chatModels.resolveStartChoice(provider.name, {
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {}),
          });
          if (!resolved.ok) {
            return this.refuse(400, resolved.error, context, {
              key,
              mode,
              provider: provider.name,
            });
          }
          chosenModel = resolved.choice.model;
          chosenEffort = resolved.choice.effort;
          if (request.model !== undefined || request.effort !== undefined) {
            this.options.chatModels.saveLastChoice(resolved.choice);
          }
        }
      }
    }
    const repo = key.slice(0, key.indexOf("#"));
    const slot = canonicalItemKey(key);
    let detail = { key, mode, provider: provider.name };
    // Not for an item that has its session already: that start is refused.
    if (this.activeOn(key, slug) === undefined) await this.makeRoom();
    const active = this.activeOn(key, slug);
    if (active !== undefined || this.starting.has(slot)) {
      const held = active === undefined ? "it is starting" : active;
      return this.refuse(409, `${key} already has an active session: ${held}`, context, detail);
    }
    if (this.held.has(slot)) {
      return this.refuse(409, `${key} is being cleaned up; try again shortly`, context, detail);
    }
    if (this.atCapacity()) {
      return this.refuseFull(context, detail);
    }

    const startedAtNs = process.hrtime.bigint();
    const startedAtMs = this.now();
    const id = this.newId();
    this.starting.add(slot);
    let briefingDir: string;
    let effectiveProvider: string;
    let assignedExperiment: { experimentId: number; armId: number } | undefined;
    let at = "";
    try {
      // Asked now, whatever the list showed: before a clone, a token or the owner's time is spent.
      if (this.options.availability !== undefined && request.start_anyway !== true) {
        const [found] = await this.options.availability.check([key], START_MAX_AGE_MS);
        if (found !== undefined && found.state !== "free") {
          return { ...this.refuse(409, found.reason, context, detail), availability: found };
        }
      }
      // The briefing goes out before the clone is made or `pair` is sent to
      // GitHub, so a briefing that cannot be exported leaves nothing behind.
      try {
        briefingDir = (await this.options.exporter.write(bundle)).dir;
      } catch (error) {
        if (error instanceof BriefingError) {
          return this.refuse(error.status, error.message, context, detail);
        }
        throw error;
      }
      const status = item["status"];
      const started = await this.options.workspaces.startWork({
        key,
        repo,
        suggestionStatus: typeof status === "string" ? status : "",
        actor: context.actor,
        ...(context.peer === undefined ? {} : { peer: context.peer }),
        sessionId: id,
      });
      if (!started.ok) {
        await this.discardBriefing(slug);
        return this.refuse(started.status, started.error, context, detail);
      }
      at = new Date(this.now()).toISOString();
      try {
        // Assign the experiment slot and insert the session row in one immediate
        // transaction so two simultaneous starts never claim the same slot.
        const insertResult = this.options.db
          .transaction(() => {
            let finalProvider = provider.name;
            let finalModel = chosenModel;
            let finalEffort = chosenEffort;
            let assigned: { experimentId: number; armId: number } | undefined;
            if (useExperiment && matchingExperiment !== undefined && armChoices !== undefined) {
              const liveExp = findRunningExperiment(this.options.db, taskKind!);
              if (liveExp !== undefined && liveExp.id === matchingExperiment.id) {
                const sequence = nextAssignmentSequence(this.options.db, liveExp.id);
                const armSlot = armSlotForSequence(liveExp.seed, sequence);
                const arm = liveExp.arms[armSlot];
                const armChoice = armChoices.get(arm.id);
                if (armChoice === undefined) {
                  throw new Error("experiment arm choice missing");
                }
                finalProvider = armChoice.provider;
                finalModel = armChoice.model;
                finalEffort = armChoice.effort;
                insertExperimentAssignment(this.options.db, {
                  sessionId: id,
                  experimentId: liveExp.id,
                  armId: arm.id,
                  sequence,
                  provider: finalProvider,
                  model: finalModel,
                  effort: finalEffort,
                  assignedAt: at,
                });
                assigned = { experimentId: liveExp.id, armId: arm.id };
              } else {
                const fallbackProblem = chatModeProblem(provider, mode);
                if (fallbackProblem !== undefined) {
                  return { ok: false as const, error: fallbackProblem };
                }
                if (this.options.chatModels !== undefined) {
                  const fallback = this.options.chatModels.resolveStartChoice(provider.name, {
                    ...(request.model !== undefined ? { model: request.model } : {}),
                    ...(request.effort !== undefined ? { effort: request.effort } : {}),
                  });
                  if (!fallback.ok) {
                    return { ok: false as const, error: fallback.error };
                  }
                  finalModel = fallback.choice.model;
                  finalEffort = fallback.choice.effort;
                }
              }
            }
            this.options.db
              .prepare(
                "INSERT INTO agent_sessions (id, key, slug, repo, mode, provider, tmux_name, status, dir, " +
                  "briefing_dir, started_at, started_by, initial_workspace_status, kind, model, effort, permission, task_kind, project_id) " +
                  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " +
                  "(SELECT id FROM projects WHERE repo = ?))",
              )
              .run(
                id,
                key,
                slug,
                repo,
                mode,
                finalProvider,
                id,
                mode === "draft" ? "starting" : "pending_attach",
                started.workspace.dir,
                briefingDir,
                at,
                context.actor,
                // Taken as the agent starts (launchNow), from the clone itself.
                null,
                kind,
                finalModel,
                finalEffort,
                limitPermission("full", { mode }),
                taskKind,
                repo,
              );
            return { ok: true as const, finalProvider, assigned };
          })
          .immediate();
        if (!insertResult.ok) {
          await this.undoStart(key, id, slug, started.workspace.dir);
          return this.refuse(400, insertResult.error, context, detail);
        }
        effectiveProvider = insertResult.finalProvider;
        assignedExperiment = insertResult.assigned;
        detail = { key, mode, provider: effectiveProvider };
      } catch (error) {
        await this.undoStart(key, id, slug, started.workspace.dir);
        if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
          return this.refuse(
            409,
            `another session is active in the folder of ${repo}`,
            context,
            detail,
          );
        }
        throw error;
      }
    } finally {
      this.starting.delete(slot);
    }

    this.pendingFirstOutput.set(id, {
      startedAtNs,
      startedAtMs,
      provider: effectiveProvider,
      mode,
    });
    let keepPending = false;
    try {
      if (mode === "draft") {
        try {
          await this.launch(id);
        } catch (error) {
          const reason = `the agent could not be started: ${plainReason(error)}`;
          this.finish(id, "ended", "start_failed", null);
          // As the other ways a start ends without a session: nothing of it stays.
          await this.undoStart(key, id, slug, this.row(id)!.dir);
          return this.refuse(502, reason, context, detail);
        }
      }
      if (this.stopping.has(id) || this.row(id)?.status === "ended") {
        releaseExperimentAssignment(this.options.db, id);
        return this.refuse(409, "the session stopped while starting", context, detail);
      }
      this.record("session.start", context, "ok", id, { ...detail, session_id: id });
      if (kind === "chat") {
        this.record("chat.start", context, "ok", id, { ...detail, session_id: id });
      }
      if (assignedExperiment !== undefined) {
        this.record("experiment.assign", context, "ok", id, {
          experiment_id: assignedExperiment.experimentId,
          arm_id: assignedExperiment.armId,
          session_id: id,
        });
      } else if (matchingExperiment !== undefined && skipExperiment) {
        recordExperimentSkip(this.options.db, matchingExperiment.id, id, at);
        this.record("experiment.skipped", context, "ok", id, {
          experiment_id: matchingExperiment.id,
          session_id: id,
        });
      }
      keepPending = true;
      return { ok: true, session: this.get(id)! };
    } finally {
      if (!keepPending) {
        this.pendingFirstOutput.delete(id);
      }
    }
  }

  private resolveExperimentArms(
    experiment: ExperimentWithArms,
    mode: SessionMode,
  ):
    | {
        ok: true;
        choices: ReadonlyMap<
          number,
          { provider: string; model: string; effort: ChatEffort | null }
        >;
      }
    | { ok: false; error: string; provider: string } {
    const chatModels = this.options.chatModels!;
    const catalog = new Map(chatModels.providers().map((entry) => [entry.provider, entry]));
    const choices = new Map<
      number,
      { provider: string; model: string; effort: ChatEffort | null }
    >();
    for (const arm of experiment.arms as readonly ExperimentArmRow[]) {
      const armProvider = this.options.providers.get(arm.provider);
      if (armProvider === undefined) {
        return {
          ok: false,
          error: `experiment provider ${arm.provider} is not configured`,
          provider: arm.provider,
        };
      }
      const modeErr = chatModeProblem(armProvider, mode);
      if (modeErr !== undefined) {
        return { ok: false, error: modeErr, provider: arm.provider };
      }
      const described = catalog.get(arm.provider);
      if (described === undefined) {
        return { ok: false, error: "provider is not available for chat", provider: arm.provider };
      }
      const model = arm.model ?? described.default_model;
      const known = chatModels.findModel(arm.provider, model);
      const effort =
        described.default_effort !== null &&
        (known === undefined || known.supported_efforts.includes(described.default_effort))
          ? described.default_effort
          : null;
      const checked = chatModels.validateChoice({ provider: arm.provider, model, effort });
      if (!checked.ok) {
        return { ok: false, error: checked.error, provider: arm.provider };
      }
      choices.set(arm.id, checked.choice);
    }
    return { ok: true, choices };
  }

  /** The active session on an item, if there is one. */
  private activeOn(key: string, slug: string): string | undefined {
    const row = this.options.db
      .prepare(
        "SELECT id FROM agent_sessions WHERE (lower(key) = lower(?) OR lower(slug) = lower(?)) " +
          `AND status IN ${ACTIVE}`,
      )
      .get(key, slug) as { id: string } | undefined;
    return row?.id;
  }

  /** Takes back what a start on an item had claimed and made. */
  private async undoStart(key: string, id: string, slug: string, dir: string): Promise<void> {
    this.options.registry.release(key, id);
    await this.options.workspaces.discardCopy(dir);
    await this.discardBriefing(slug);
  }

  /** Removes the exported briefing of a start that did not go on. Best effort. */
  private async discardBriefing(slug: string): Promise<void> {
    try {
      await this.options.exporter.discard(slug);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "an exported briefing could not be removed");
    }
  }

  /** The agent's process, in its tmux session. Throws when it cannot be started. */
  private launch(id: string, goOn = false): Promise<void> {
    if (this.stopping.has(id)) {
      return Promise.reject(new Error("the session is stopping"));
    }
    const running = this.launching.get(id);
    if (running !== undefined) {
      return running;
    }
    const work = this.launchNow(id, goOn).finally(() => {
      this.launching.delete(id);
    });
    this.launching.set(id, work);
    return work;
  }

  private async launchNow(id: string, goOn: boolean): Promise<void> {
    const row = this.row(id);
    if (row === undefined) {
      throw new Error("no such session");
    }
    if (row.status === "pending_attach") {
      const changed = this.options.db
        .prepare(
          "UPDATE agent_sessions SET status = 'starting' WHERE id = ? AND status = 'pending_attach'",
        )
        .run(id);
      if (changed.changes !== 1) throw new Error("the session is no longer pending");
    } else if (row.status !== "starting") {
      throw new Error("the session is no longer starting");
    }
    const provider = this.options.providers.get(row.provider);
    if (provider === undefined) {
      throw new Error(`provider ${row.provider} is no longer configured`);
    }
    const problem =
      row.kind === "chat" ? chatModeProblem(provider, row.mode) : modeProblem(provider, row.mode);
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const chat = row.kind === "chat" ? this.chatBackend() : undefined;
    const launch = chat === undefined ? undefined : chatLaunch(provider);
    if (launch !== undefined && !launch.ok) {
      throw new Error(launch.problem);
    }
    const argv =
      chat === undefined && row.key !== null ? buildArgv(provider, row.mode, row.key) : [];
    if (row.mode === "own") {
      // What the clone looks like as the agent starts is what changes are measured
      // from: without it, nothing could be told, so the agent does not start.
      let current: WorkspaceStatus;
      try {
        const target = statusTarget(row);
        if (target === undefined) throw new Error("the session has no clone");
        current = await this.options.agentctl.workspaceStatus(target);
      } catch (error) {
        throw new Error(`the clone could not be checked: ${plainReason(error)}`, { cause: error });
      }
      // A stop that came while the clone was read ends the session itself.
      if (this.stopping.has(id)) {
        throw new Error("the session is stopping");
      }
      this.options.db
        .prepare("UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ?")
        .run(JSON.stringify(baselineOf(current)), id);
    }
    // Made as the agent starts, and only stored as a hash. It reaches the agent
    // in the variable file of `agentctl start` (0600, read by agent-exec), never
    // as an argument, so `ps` and /proc/<pid>/cmdline do not show it.
    const token = this.tokens.issue(id);
    // Nothing else: no Holt secret, and nothing of Holt's own environment.
    const env = { HOLT_SESSION_ID: id, HOLT_SESSION_TOKEN: token };
    const pick =
      row.key === null || row.briefing_dir === null
        ? undefined
        : {
            key: row.key,
            briefingDir: row.briefing_dir,
          };
    try {
      if (chat !== undefined && launch?.ok === true) {
        const opening = (from: Provider, key: string): string | undefined => {
          const prompt = chatInitialPrompt(from, key);
          const note = this.options.availability?.note(key);
          return prompt === undefined || note === undefined ? prompt : `${prompt}\n\n${note}`;
        };
        const initialPrompt =
          row.initial_prompt_sent === 0 && pick !== undefined
            ? opening(provider, pick.key)
            : undefined;
        await chat.start({
          id,
          dir: row.dir,
          mode: row.mode,
          provider: row.provider,
          command: launch.command,
          args: launch.args,
          env: pick === undefined ? env : { ...env, ...this.pickEnv(pick.briefingDir) },
          ...(row.model !== null ? { model: row.model } : {}),
          ...(row.effort !== null ? { effort: row.effort } : {}),
          // Read again: the owner may have changed it while the clone was looked at.
          permission: limitPermission(this.row(id)?.permission ?? "read", row),
          ...(row.initial_prompt_sent === 1 ? { continued: true } : {}),
          ...(goOn ? { goOn: true } : {}),
          ...(row.conversation_id !== null && row.conversation_provider === row.provider
            ? { conversation: row.conversation_id }
            : {}),
          ...(pick === undefined
            ? {
                general: true,
                // A private folder is the chat's own or, for a helper, its parent's.
                ...(row.dir.startsWith(`${CHAT_SCRATCH_ROOT}/`) ? {} : { project: true }),
                ...(row.pending_message === null
                  ? {}
                  : {
                      initialPrompt: row.pending_message,
                      ...(this.options.attachments
                        ? {
                            initialAttachments: this.options.attachments.listOpeningAttachments(id),
                          }
                        : {}),
                    }),
              }
            : {
                ...(initialPrompt === undefined
                  ? {}
                  : { initialPrompt, initialPromptLabel: `Started on ${pick.key}` }),
                openingFor: (name: string) => {
                  const other = this.options.providers.get(name);
                  return other === undefined ? undefined : opening(other, pick.key);
                },
                about: (cli) =>
                  [
                    `It is about ${pick.key}.`,
                    `The pick's briefing is in ${pick.briefingDir}.`,
                    ...(cli === "codex" || cli === "gemini"
                      ? [
                          `The rules of this work are in ${CONTRIBUTE_SKILL_PATH}; read it if you have not.`,
                        ]
                      : []),
                  ].join(" "),
              }),
        });
      } else {
        if (pick === undefined) throw new Error("a terminal session needs a pick");
        await this.options.runner.start({
          id,
          dir: row.dir,
          provider: row.provider,
          argv,
          env: { ...env, ...this.pickEnv(pick.briefingDir) },
        });
      }
    } catch (error) {
      this.tokens.revoke(id);
      // A call that timed out (or died) may have left tmux with the session
      // already made, and nothing of Holt's would know of it. Best effort.
      await this.stopAgent(row).catch(() => undefined);
      throw error;
    }
    const at = new Date(this.now()).toISOString();
    const transitioned = this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = CASE WHEN status = 'starting' THEN 'running' ELSE status END, " +
          "agent_started_at = ? WHERE id = ? AND status IN ('starting', 'running', 'waiting')",
      )
      .run(at, id);
    if (transitioned.changes !== 1) {
      this.tokens.revoke(id);
      await this.stopAgent(row);
      throw new Error("the session stopped while starting");
    }
    this.ownChecked.set(id, this.now());
    // A viewer that detached while the agent started has left nobody to wake the clock.
    this.markUnattended(id);
  }

  private pickEnv(briefingDir: string) {
    return { OSS_CONTRIB_DIR: this.contribDir, OSS_BRIEFING_DIR: briefingDir, OSS_HOLT_MODE: "1" };
  }

  // --- viewers -------------------------------------------------------------

  /**
   * A viewer (a terminal in the browser) has attached. The first viewer of a
   * `pair` or `own` session starts its agent. Returns once the agent runs.
   * `viewer` names the connection, so the same one is not counted twice.
   */
  async attachViewer(id: string, viewer: string): Promise<SessionOutcome> {
    const row = this.row(id);
    if (row === undefined) {
      return { ok: false, status: 404, error: "no such session" };
    }
    if (row.status === "exited" || row.status === "ended") {
      return { ok: false, status: 409, error: "the session has ended" };
    }
    if (this.stopping.has(id)) {
      await this.resting.get(id);
      return { ok: false, status: 409, error: "the session is being stopped" };
    }
    let set = this.viewers.get(id);
    if (set === undefined) {
      set = new Set();
      this.viewers.set(id, set);
    }
    set.add(viewer);
    if (row.unattended_since !== null) {
      this.options.db
        .prepare(
          "UPDATE agent_sessions SET unattended_since = NULL, unattended_told = 0 WHERE id = ?",
        )
        .run(id);
    }
    if (row.kind === "chat") this.options.chat?.keepWorking(id);
    // Its folder may still be on its way: there is nothing to watch before that.
    const preparing = this.preparing.get(id);
    if (preparing !== undefined) await preparing;
    if (this.row(id)?.status === "pending_attach" || this.launching.has(id)) {
      try {
        await this.launch(id);
      } catch (error) {
        set.delete(viewer);
        if (this.stopping.has(id)) {
          // A stop began first and ends the session itself.
          return { ok: false, status: 409, error: "the session is being stopped" };
        }
        const finished = this.finish(id, "ended", "start_failed", null);
        if (finished !== undefined)
          this.record("session.exit", { actor: "system" }, "error", id, {
            key: row.key,
            session_id: id,
            reason: shortText(`the agent could not be started: ${plainReason(error)}`),
          });
        return {
          ok: false,
          status: 502,
          error: `the agent could not be started: ${plainReason(error)}`,
        };
      }
    }
    const current = this.row(id);
    if (current === undefined || current.status === "exited" || current.status === "ended") {
      return { ok: false, status: 409, error: "the session has ended" };
    }
    return { ok: true, session: this.toDto(current) };
  }

  /** A viewer has gone. When it was the last one of a running session, that is unattended. */
  detachViewer(id: string, viewer: string): void {
    const set = this.viewers.get(id);
    if (set === undefined || !set.delete(viewer)) {
      return;
    }
    if (set.size > 0) {
      return;
    }
    this.viewers.delete(id);
    this.markUnattended(id);
  }

  private markUnattended(id: string): void {
    const row = this.row(id);
    if (
      row === undefined ||
      row.unattended_since !== null ||
      !["starting", "running", "waiting"].includes(row.status) ||
      (this.viewers.get(id)?.size ?? 0) > 0
    ) {
      return;
    }
    this.options.db
      .prepare("UPDATE agent_sessions SET unattended_since = ?, unattended_told = 0 WHERE id = ?")
      .run(new Date(this.now()).toISOString(), id);
    try {
      this.options.onUnattended?.(this.get(id)!);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the unattended hook failed");
    }
  }

  /**
   * Refuses new sessions on an item and in a folder until `release` is called,
   * for a clean up that changes them. `starting` says one is on its way already.
   */
  hold(work: { key: string; dir: string }): FolderLock {
    const slot = canonicalItemKey(work.key);
    const folder = this.options.workspaces.hold(work.dir);
    this.held.set(slot, (this.held.get(slot) ?? 0) + 1);
    let released = false;
    return {
      starting: folder.starting || this.starting.has(slot),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        folder.release();
        const left = (this.held.get(slot) ?? 1) - 1;
        if (left > 0) {
          this.held.set(slot, left);
        } else {
          this.held.delete(slot);
        }
      },
    };
  }

  // --- stop ----------------------------------------------------------------

  /** Why an ended chat cannot be continued, or undefined. */
  private continueProblem(row: SessionRow): string | undefined {
    if (row.kind !== "chat") return "only a chat can be continued";
    if (row.parent_id !== null) return "a helper has one task; ask the chat that started it";
    if (row.status !== "ended" && row.status !== "exited") return "the chat is running already";
    if (row.cleaned_up === 1) return "this chat was cleaned up; start a new one";
    // Nothing is left of a start that failed at once. One that a viewer began kept its folder.
    if (row.end_reason === "start_failed" && row.initial_prompt_sent === 0 && row.mode === "draft")
      return "this chat never started; start a new one";
    return undefined;
  }

  /**
   * Continues a chat that is paused or has ended, whatever ended it: left alone, stopped, or lost
   * with a restart of Holt. The same session goes on in the same folder. Only the owner's own
   * message or Continue leads here. `goOn`: the agent finishes the turn that was cut short.
   */
  async continueChat(
    id: string,
    context: SessionContext,
    goOn = false,
    choice?: { provider: string; model: string; effort?: ChatEffort | null | undefined },
  ): Promise<SessionOutcome> {
    // On its way out to free its memory: it is continued once that is done.
    const resting = this.resting.get(id);
    if (resting !== undefined) await resting;
    const ended = this.row(id);
    if (ended !== undefined && this.continueProblem(ended) === undefined)
      await this.makeRoom(ended.dir);
    // Read after the wait: another tap may have continued it.
    const row = this.row(id);
    if (row === undefined) return { ok: false, status: 404, error: "no such session" };
    const detail = {
      ...(row.key === null ? {} : { key: row.key }),
      mode: row.mode,
      provider: choice?.provider ?? row.provider,
    };
    if (row.kind === "chat" && !["ended", "exited"].includes(row.status)) {
      // Two devices, or a second tap: the first one does the work.
      await this.launching.get(id)?.catch(() => undefined);
      const now = this.row(id)!;
      if (now.status === "ended" || now.status === "exited")
        return { ok: false, status: 502, error: "the agent could not be started" };
      if (now.paused_reason !== null && !this.stopping.has(id)) {
        // The time nobody watched counts from here again.
        this.options.db
          .prepare("UPDATE agent_sessions SET unattended_since = NULL WHERE id = ?")
          .run(id);
        this.chatBackend().resume(id, goOn && now.work_unfinished === 1);
        this.markUnattended(id);
        this.record("session.continue", context, "ok", id, { ...detail, session_id: id });
      }
      return { ok: true, session: this.get(id)! };
    }
    const problem = this.continueProblem(row);
    if (problem !== undefined) return this.refuse(409, problem, context, detail);
    if (this.stopping.has(id))
      return this.refuse(409, "the session is being stopped", context, detail);
    if (row.key !== null) {
      const slot = canonicalItemKey(row.key);
      const other = this.activeOn(row.key, row.slug ?? "");
      if (other !== undefined || this.starting.has(slot))
        return this.refuse(409, `${row.key} has another active session`, context, detail);
      if (this.held.has(slot))
        return this.refuse(409, `${row.key} is being cleaned up`, context, detail);
    }
    let nextChoice: { provider: string; model: string; effort: ChatEffort | null } | undefined;
    if (choice !== undefined) {
      const models = this.options.chatModels;
      if (models === undefined) {
        return this.refuse(409, "model switching is not available on this server", context, detail);
      }
      const checked = models.validateChoice({
        provider: choice.provider,
        model: choice.model,
        effort: choice.effort ?? null,
      });
      if (!checked.ok) return this.refuse(400, checked.error, context, detail);
      const launchCheck = models.launch(checked.choice.provider, row.mode);
      if (!launchCheck.ok) return this.refuse(400, launchCheck.problem, context, detail);
      nextChoice = checked.choice;
    }
    if (this.atCapacity()) {
      return this.refuseFull(context, detail);
    }
    const busy = () => ({
      ...this.refuse(409, "another chat is open in this folder; stop it first", context, detail),
      blockers: this.activeIn(row.dir).map((other) => this.toDto(other)),
    });
    if (row.key !== null && row.repo !== null) {
      const work = { id, key: row.key, repo: row.repo, dir: row.dir };
      if (!this.options.registry.register(work)) return busy();
    }
    try {
      if (nextChoice !== undefined) {
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET status = 'starting', ended_at = NULL, end_reason = NULL, " +
              "exit_code = NULL, unattended_since = NULL, paused_reason = NULL, paused_at = NULL, " +
              "provider = ?, model = ?, effort = ? " +
              "WHERE id = ? AND status IN ('ended', 'exited')",
          )
          .run(nextChoice.provider, nextChoice.model, nextChoice.effort, id);
      } else {
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET status = 'starting', ended_at = NULL, end_reason = NULL, " +
              "exit_code = NULL, unattended_since = NULL, paused_reason = NULL, paused_at = NULL " +
              "WHERE id = ? AND status IN ('ended', 'exited')",
          )
          .run(id);
      }
    } catch (error) {
      if (row.key !== null) this.options.registry.release(row.key, id);
      if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") return busy();
      throw error;
    }
    try {
      await this.launch(id, goOn && row.work_unfinished === 1);
    } catch (error) {
      const reason = `the agent could not be started: ${plainReason(error)}`;
      // Restore previous provider/model/effort on launch failure so the owner can try again cleanly.
      if (nextChoice !== undefined) {
        this.options.db
          .prepare("UPDATE agent_sessions SET provider = ?, model = ?, effort = ? WHERE id = ?")
          .run(row.provider, row.model, row.effort, id);
      }
      // As it ended before, so it can be tried again.
      this.finish(id, "ended", row.end_reason ?? "stopped", null);
      this.keepPause(id, row.paused_reason, row.paused_at);
      return this.refuse(502, reason, context, detail);
    }
    this.record("session.continue", context, "ok", id, { ...detail, session_id: id });
    return { ok: true, session: this.get(id)! };
  }

  /** Stops a session. Stopping one that has ended changes nothing. */
  async stop(id: string, context: SessionContext, reason = "stopped"): Promise<SessionOutcome> {
    const resting = this.resting.get(id);
    if (resting !== undefined) await resting;
    const first = this.row(id);
    if (first === undefined) {
      return { ok: false, status: 404, error: "no such session" };
    }
    if (first.status === "exited" || first.status === "ended") {
      if (first.paused_reason !== null) {
        this.giveUpWork(id);
        this.options.db
          .prepare("UPDATE agent_sessions SET end_reason = ? WHERE id = ?")
          .run(reason, id);
        this.record("session.stop", context, "ok", id, { key: first.key, session_id: id, reason });
      }
      return { ok: true, session: this.get(id)! };
    }
    if (this.stopping.has(id)) {
      return { ok: false, status: 409, error: "the session is already being stopped" };
    }
    // Before any wait: from here no attach or tick starts the agent.
    this.stopping.add(id);
    try {
      // An agent still being started would otherwise outlive the stop.
      await this.launching.get(id)?.catch(() => undefined);
      // They work in its folder, and nobody waits for them any longer.
      await Promise.all(this.activeHelpers(id).map((helper) => this.stop(helper, context, reason)));
      const row = this.row(id);
      if (row === undefined || row.status === "exited" || row.status === "ended") {
        return { ok: true, session: this.get(id)! };
      }
      // Stopping a chat ends what it left running too; the owner was told so before.
      if (row.kind === "chat") {
        for (const item of this.options.work?.list(id) ?? []) {
          const ended = await this.stopWork(id, item.id, context);
          if (!ended.ok)
            return {
              ok: false,
              status: 502,
              error: "what the chat left running could not be stopped",
            };
        }
      }
      // Nothing was ever started: there is no tmux session to stop.
      if (row.status !== "pending_attach") {
        try {
          await this.stopAgent(row);
        } catch (error) {
          const text = plainReason(error);
          this.record("session.stop", context, "error", id, {
            key: row.key,
            session_id: id,
            reason: shortText(text),
          });
          return { ok: false, status: 502, error: text };
        }
        // The last look at the clone, so a short session cannot go unseen.
        if (row.mode === "own") {
          await this.checkOwn(row);
        }
      }
      const done = this.finish(id, "ended", reason, null);
      this.giveUpWork(id);
      if (done !== undefined) {
        this.record("session.stop", context, "ok", id, {
          key: row.key,
          session_id: id,
          reason,
        });
      }
      return { ok: true, session: this.get(id)! };
    } finally {
      this.stopping.delete(id);
    }
  }

  /**
   * Ends one thing a chat left running, through the chat broker, which checks again that it is
   * still that process and still that chat's. Only the signed-in owner gets here (routes.ts).
   */
  async stopWork(
    id: string,
    workId: string,
    context: SessionContext,
  ): Promise<{ ok: true } | { ok: false; status: 404 | 502; error: string }> {
    const row = this.row(id);
    const outcome =
      row?.kind !== "chat" || this.options.work === undefined
        ? ({ ok: false, status: 404, error: "no such chat" } as const)
        : await this.options.work.stop(id, workId);
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "chat.work_stop",
      target: id,
      result: outcome.ok ? "ok" : outcome.status === 404 ? "refused" : "error",
      detail: {
        session_id: id,
        work_id: workId,
        ...(outcome.ok ? { result: outcome.result } : { status: outcome.status }),
      },
    });
    return outcome.ok ? { ok: true } : outcome;
  }

  // --- background ----------------------------------------------------------

  /** Starts the periodic checks. Safe to call again. */
  startBackground(): void {
    if (this.timer !== undefined) {
      return;
    }
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.options.logger?.warn({ err: error }, "a session check failed");
      });
    }, this.options.config.poll_interval_ms);
    this.timer.unref();
  }

  stopBackground(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * One round of checks: sessions nobody attached to, sessions nobody watches, the state
   * of each running session, and the clone of each `own` session. Overlapping calls do nothing.
   */
  async tick(): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      this.pruneStalePendingFirstOutput();
      this.expirePending();
      await this.superviseUnattended();
      await this.pollStatuses();
      await this.checkOwnClones();
      if (
        this.options.attachments !== undefined &&
        this.now() - this.lastAttachmentSweep >= 900_000
      ) {
        this.lastAttachmentSweep = this.now();
        await this.options.attachments.sweepExpiredStaged().catch((error: unknown) => {
          this.options.logger?.warn({ err: error }, "expired staged uploads were not removed");
        });
      }
    } finally {
      this.ticking = false;
    }
  }

  private activeRows(...statuses: SessionStatus[]): SessionRow[] {
    const marks = statuses.map(() => "?").join(", ");
    return this.options.db
      .prepare(`${SELECT_ROW} WHERE s.status IN (${marks}) ORDER BY s.started_at, s.id`)
      .all(...statuses) as SessionRow[];
  }

  /** A `pair` or `own` session nobody attached to is ended, with no agent ever started. */
  private expirePending(): void {
    const limit = this.options.config.pending_attach_timeout_seconds * 1000;
    for (const row of this.activeRows("pending_attach")) {
      if (this.launching.has(row.id) || this.now() - Date.parse(row.started_at) < limit) {
        continue;
      }
      if (this.finish(row.id, "ended", "attach_timeout", null) !== undefined) {
        this.record("session.stop", { actor: "system" }, "ok", row.id, {
          key: row.key,
          session_id: row.id,
          reason: "attach_timeout",
        });
      }
    }
  }

  /**
   * What the owner's two numbers say of each session nobody watches (docs/operations.md,
   * "Unattended work"), and a rest for each chat that has nothing to do.
   */
  private async superviseUnattended(): Promise<void> {
    const settings = unattendedSettings(this.options.db);
    for (const listed of this.activeRows("running", "waiting")) {
      // Read again: the awaits below let a viewer attach or leave since the list was taken.
      const row = this.row(listed.id);
      if (
        row === undefined ||
        !["running", "waiting"].includes(row.status) ||
        this.stopping.has(row.id) ||
        this.launching.has(row.id) ||
        row.unattended_since === null ||
        this.viewerCount(row.id) > 0
      ) {
        continue;
      }
      const unattendedMs = this.now() - Date.parse(row.unattended_since);
      const chat = row.kind === "chat" ? this.options.chat : undefined;
      const working = chat === undefined ? row.status === "running" : chat.working(row.id);
      const left = (this.options.work?.list(row.id).length ?? 0) > 0;
      if (!working && !left) {
        const quietMs = row.paused_reason === null ? CHAT_REST_MS : PAUSED_REST_MS;
        if (chat !== undefined && unattendedMs >= quietMs) await this.rest(row, chat, quietMs);
        continue;
      }
      if (row.paused_reason !== null) continue;
      const quota = this.quotaOf(row.provider);
      const verdict = judgeUnattended(
        { unattendedMs, quota },
        settings,
        this.options.reserveFor?.(row.id),
      );
      if (verdict === "go_on") continue;
      // Holt cannot pause a terminal, nor a command that was left running: the owner is told.
      if (chat !== undefined && working && verdict !== "tell")
        chat.pause(row.id, verdict === "pause_quota" ? "quota" : "time");
      else if (unattendedMs >= settings.alert_hours * 3_600_000)
        this.tellUnattended(row, unattendedMs, quota);
    }
  }

  private quotaOf(name: string): QuotaLeft[] {
    const provider = this.options.providers.get(name);
    const kind = provider === undefined ? undefined : chatKind(provider);
    return kind === undefined ? [] : freshQuota(this.options.db, kind, this.now());
  }

  /** Tells the owner, once for each time they left, that the work still goes on. */
  private tellUnattended(row: SessionRow, unattendedMs: number, quota: QuotaLeft[]): void {
    const told = this.options.db
      .prepare("UPDATE agent_sessions SET unattended_told = 1 WHERE id = ? AND unattended_told = 0")
      .run(row.id);
    if (told.changes !== 1) return;
    const { steps } = this.options.db
      .prepare(
        "SELECT COUNT(*) AS steps FROM chat_events " +
          "WHERE session_id = ? AND type = 'tool_use' AND ts >= ?",
      )
      .get(row.id, row.unattended_since) as { steps: number };
    try {
      this.options.onUnattendedLong?.(this.toDto(row), {
        minutes: Math.floor(unattendedMs / 60_000),
        steps: row.kind === "chat" ? steps : undefined,
        left_percent:
          quota.length === 0 ? undefined : Math.min(...quota.map((one) => one.left_percent)),
      });
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the unattended hook failed");
    }
  }

  /** Ends the runner of a chat with nothing to do. The next message starts it again. */
  private async rest(row: SessionRow, chat: ChatBackend, quietMs: number): Promise<void> {
    // A command the chat left running would end with it, so it must be known that there is none.
    if (this.options.work?.current() !== true) return;
    // From here to the line that marks it, nothing else runs: no viewer and no message can come
    // between the look and the end.
    const ending = chat.rest(row.id, quietMs);
    if (ending === undefined) return;
    this.stopping.add(row.id);
    const reason = row.paused_reason === null ? "idle" : "paused";
    const done = ending
      .then(async () => {
        if (row.mode === "own") await this.checkOwn(row);
        if (this.finish(row.id, "ended", reason, null) !== undefined)
          this.record("session.stop", { actor: "system" }, "ok", row.id, {
            key: row.key,
            session_id: row.id,
            reason,
          });
      })
      .catch((error: unknown) => {
        // Still active: the next round sees what became of its runner.
        this.options.logger?.warn({ err: error }, "a chat with nothing to do could not be ended");
      })
      .finally(() => {
        this.stopping.delete(row.id);
        this.resting.delete(row.id);
      });
    this.resting.set(row.id, done);
    await done;
  }

  // --- pauses ----------------------------------------------------------------

  /** The work of a chat was paused, or goes on again (`null`). */
  setPaused(id: string, reason: PauseReason | null): void {
    this.keepPause(id, reason, reason === null ? null : new Date(this.now()).toISOString());
    const session = reason === null ? undefined : this.get(id);
    // A helper is ended instead, and its parent is told why.
    if (session === undefined || reason === null || session.parent_id != null) return;
    this.record("session.pause", { actor: "system" }, "ok", id, {
      key: session.key,
      session_id: id,
      reason,
    });
    try {
      this.options.onPaused?.(session, reason);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the paused hook failed");
    }
  }

  private keepPause(id: string, reason: PauseReason | null, at: string | null): void {
    this.options.db
      .prepare("UPDATE agent_sessions SET paused_reason = ?, paused_at = ? WHERE id = ?")
      .run(reason, at, id);
  }

  /** The owner stopped it: nothing of the paused work waits any longer. */
  private giveUpWork(id: string): void {
    this.options.db.transaction(() => {
      this.keepPause(id, null, null);
      this.options.db.prepare("UPDATE agent_sessions SET work_unfinished = 0 WHERE id = ?").run(id);
      this.options.db.prepare("DELETE FROM chat_queue WHERE session_id = ?").run(id);
    })();
  }

  private async pollStatuses(): Promise<void> {
    const candidates = this.activeRows("starting", "running", "waiting").filter(
      (row) =>
        !this.launching.has(row.id) && !this.preparing.has(row.id) && !this.stopping.has(row.id),
    );
    const terminalCount = candidates.filter((row) => row.kind !== "chat").length;
    let listedTerminals:
      Map<string, { state: "running" | "dead" | "missing"; exit_code: number | null }> | undefined;
    if (terminalCount > 1) {
      try {
        listedTerminals = new Map(
          (await this.options.runner.list()).map((info) => [info.name, info]),
        );
      } catch {
        // Fall back to per-session status checks so a single runner failure stays isolated.
      }
    }
    for (const row of candidates) {
      if (this.launching.has(row.id) || this.preparing.has(row.id) || this.stopping.has(row.id)) {
        continue;
      }
      try {
        const info =
          row.kind !== "chat" && listedTerminals !== undefined
            ? (listedTerminals.get(row.id) ?? { state: "missing" as const, exit_code: null })
            : await this.agentStatus(row);
        // A stop (or a launch) that began during the await owns the session now,
        // and what tmux said may be from before it.
        if (this.stopping.has(row.id) || this.launching.has(row.id)) continue;
        if (row.mode === "own" && info.state !== "running") {
          await this.checkOwn(row);
          if (this.stopping.has(row.id) || this.launching.has(row.id)) continue;
        }
        this.observe(row, info);
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a session's state could not be read");
      }
    }
  }

  /** Records what tmux says about a session: it runs, or it has exited, or it is gone. */
  private observe(
    row: SessionRow,
    info: { state: "running" | "dead" | "missing"; exit_code: number | null },
  ): void {
    if (info.state === "running") {
      if (row.status === "starting") {
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET status = 'running' WHERE id = ? AND status = 'starting'",
          )
          .run(row.id);
      }
      return;
    }
    const exited = info.state === "dead";
    const hadViewers = this.viewerCount(row.id) > 0;
    const done = this.finish(
      row.id,
      exited ? "exited" : "ended",
      exited ? "exited" : "lost",
      exited ? info.exit_code : null,
    );
    if (done !== undefined) {
      this.record("session.exit", { actor: "system" }, "ok", row.id, {
        key: row.key,
        session_id: row.id,
        ...(exited && info.exit_code !== null ? { exit_code: info.exit_code } : {}),
        reason: exited ? "exited" : "lost",
      });
      if (exited && !hadViewers && row.parent_id === null) {
        try {
          this.options.onFinished?.(this.toDto(done));
        } catch (error) {
          this.options.logger?.warn({ err: error }, "the finished hook failed");
        }
      }
    }
  }

  private async checkOwnClones(): Promise<void> {
    const interval = this.options.config.own_check_interval_ms;
    for (const row of this.activeRows("running", "waiting")) {
      if (row.mode !== "own" || row.own_changed === 1 || this.stopping.has(row.id)) {
        continue;
      }
      const last = this.ownChecked.get(row.id);
      if (last !== undefined && this.now() - last < interval) {
        continue;
      }
      this.ownChecked.set(row.id, this.now());
      await this.inOwnTurn(row.id, () => this.checkOwn(this.row(row.id) ?? row));
    }
  }

  /** What looks at or changes the clone of an `own` session, one after the other. */
  private readonly ownTurns = new Map<string, Promise<unknown>>();

  private async inOwnTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.ownTurns.get(id) ?? Promise.resolve()).then(work);
    const settled = turn.catch(() => undefined);
    this.ownTurns.set(id, settled);
    try {
      return await turn;
    } finally {
      if (this.ownTurns.get(id) === settled) this.ownTurns.delete(id);
    }
  }

  /**
   * Runs the owner's own edit of a session's clone. In an `own` session the agent must not change
   * the code, so what it changed is looked for first, and the owner's edit then becomes the state
   * later checks compare with.
   */
  async ownerEdits<T>(id: string, edit: () => Promise<T>): Promise<T> {
    if (this.row(id)?.mode !== "own") return edit();
    return this.inOwnTurn(id, async () => {
      const row = this.row(id);
      const target = row === undefined ? undefined : statusTarget(row);
      if (row === undefined || target === undefined || row.own_changed === 1) return edit();
      await this.checkOwn(row);
      const result = await edit();
      const after = baselineOf(await this.options.agentctl.workspaceStatus(target));
      this.options.db
        .prepare(
          "UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ? AND own_changed = 0",
        )
        .run(JSON.stringify(after), id);
      return result;
    });
  }

  private async checkOwn(row: SessionRow): Promise<void> {
    const target = statusTarget(row);
    if (target === undefined) return;
    let current: WorkspaceStatus;
    try {
      current = await this.options.agentctl.workspaceStatus(target);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the state of an own clone could not be read");
      return;
    }
    const now = baselineOf(current);
    const before = parseBaseline(row.initial_workspace_status);
    if (before === undefined) {
      this.options.db
        .prepare("UPDATE agent_sessions SET initial_workspace_status = ? WHERE id = ?")
        .run(JSON.stringify(now), row.id);
      return;
    }
    const sameHeads =
      now.branch_heads === undefined ||
      before.branch_heads === undefined ||
      JSON.stringify(now.branch_heads) === JSON.stringify(before.branch_heads);
    const dirty = now.dirty !== before.dirty;
    const branchChanged = now.branch !== before.branch;
    const unpushedChanged =
      now.unpushed_branches.join("\n") !== before.unpushed_branches.join("\n");
    // What the three above cannot see: an edit on a tree that was dirty, another
    // commit on a branch that was unpushed, an amend, a reset.
    const headChanged =
      (now.head !== undefined && before.head !== undefined && now.head !== before.head) ||
      !sameHeads;
    const treeChanged =
      now.porcelain_sha256 !== undefined &&
      before.porcelain_sha256 !== undefined &&
      now.porcelain_sha256 !== before.porcelain_sha256;
    if (!dirty && !branchChanged && !unpushedChanged && !headChanged && !treeChanged) {
      return;
    }
    const at = new Date(this.now()).toISOString();
    const result = this.options.db
      .prepare(
        "UPDATE agent_sessions SET own_changed = 1, own_changed_at = ? WHERE id = ? AND own_changed = 0",
      )
      .run(at, row.id);
    if (result.changes === 1) {
      this.record("session.own_changed", { actor: "system" }, "ok", row.id, {
        key: row.key,
        session_id: row.id,
        dirty: now.dirty,
        branch_changed: branchChanged,
        unpushed_changed: unpushedChanged,
        head_changed: headChanged,
        tree_changed: treeChanged,
      });
    }
  }

  // --- restart -------------------------------------------------------------

  /**
   * After a restart: matches the sessions the database says are active with the
   * tmux sessions that exist. Running ones stay tracked. Nobody is attached
   * after a restart, so a running `pair` or `own` session counts as unattended
   * from now. Throws when the tmux sessions cannot be listed.
   */
  async recover(): Promise<void> {
    // Staging folders of an export an earlier run did not finish.
    await this.options.exporter.cleanup().catch((error: unknown) => {
      this.options.logger?.warn({ err: error }, "stale briefing staging folders were not removed");
    });
    this.options.attachments?.releaseInterrupted();
    await this.options.attachments?.sweepExpiredStaged().catch((error: unknown) => {
      this.options.logger?.warn({ err: error }, "expired staged uploads were not removed");
    });
    const live = new Map((await this.options.runner.list()).map((info) => [info.name, info]));
    const known = new Set<string>();
    for (const row of this.activeRows("pending_attach", "starting", "running", "waiting")) {
      known.add(row.id);
      if (row.parent_id !== null) {
        // The call its parent waited in went with the Holt before this one.
        if (this.finish(row.id, "ended", "lost", null) !== undefined)
          this.record("session.exit", { actor: "system" }, "ok", row.id, {
            session_id: row.id,
            reason: "lost",
          });
        continue;
      }
      if (row.status === "pending_attach") {
        // The wait for a viewer goes on from its first start (see expirePending).
        this.keepReserved(row);
        continue;
      }
      if (this.launching.has(row.id) || this.stopping.has(row.id)) continue;
      if (row.key === null && row.pending_message !== null) {
        this.options.db
          .prepare("UPDATE agent_sessions SET status = 'starting' WHERE id = ?")
          .run(row.id);
        const work = this.startReservedGeneral(row.id, { actor: "system" });
        // Its folder may have to be cloned first, which must not hold up Holt's own start.
        if (row.project_id === null) await work;
        else void this.continueStart(row.start_request_id!, work);
        continue;
      }
      // A chat's runner is a child of the process that has gone: it is not in tmux.
      const info = row.kind === "chat" ? this.options.chat?.status(row.id) : live.get(row.id);
      if (row.mode === "own" && (info === undefined || info.state !== "running"))
        await this.checkOwn(row);
      if (row.kind === "chat" && info?.state !== "running") {
        this.endedByRestart(row);
        continue;
      }
      this.observe(row, info ?? { state: "missing", exit_code: null });
      const after = this.row(row.id);
      if (after !== undefined && (after.status === "running" || after.status === "waiting")) {
        this.keepReserved(after);
        this.markUnattended(row.id);
      }
    }
    for (const name of live.keys()) {
      if (!known.has(name)) {
        this.options.logger?.warn({ session: name }, "a tmux session is not one Holt knows");
      }
    }
  }

  /**
   * The runner of a chat ended with the Holt before this one. A chat that had nothing to do
   * rests; one that was at work is paused, and nothing runs until the owner says so.
   */
  private endedByRestart(row: SessionRow): void {
    const waiting =
      this.options.db.prepare("SELECT 1 FROM chat_queue WHERE session_id = ?").get(row.id) !==
      undefined;
    const cut =
      row.work_unfinished === 1 || waiting || (row.key !== null && row.initial_prompt_sent === 0);
    const reason = row.paused_reason !== null ? "paused" : cut ? "lost" : "idle";
    if (this.finish(row.id, "ended", reason, null) === undefined) return;
    this.record("session.exit", { actor: "system" }, "ok", row.id, {
      key: row.key,
      session_id: row.id,
      reason,
    });
    if (reason === "lost") this.setPaused(row.id, "restart");
  }

  /** A start that goes on by itself; the same request sent again waits for it. */
  private continueStart(requestId: string, work: Promise<SessionOutcome>): Promise<SessionOutcome> {
    const tracked = work.finally(() => {
      this.generalStarts.delete(requestId);
    });
    this.generalStarts.set(requestId, tracked);
    return tracked;
  }

  /** Holds the folder of a session again, in case the registry lost it. */
  private keepReserved(row: SessionRow): void {
    if (row.key === null || row.repo === null) return;
    const work = { id: row.id, key: row.key, repo: row.repo, dir: row.dir };
    if (this.options.registry.findById(row.id) === undefined) {
      this.options.registry.register(work);
    }
  }

  // --- refusals and records ------------------------------------------------

  /** Refuses a request and records `session.refused`. The reason is safe to show. */
  refuse(
    status: SessionErrorStatus,
    reason: string,
    context: SessionContext,
    detail: { key?: string; mode?: string; provider?: string } = {},
  ): SessionOutcome & { ok: false } {
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "session.refused",
      target: shortText(detail.key ?? ""),
      result: status >= 500 ? "error" : "refused",
      detail: {
        ...(detail.key === undefined ? {} : { key: shortText(detail.key) }),
        reason: shortText(reason),
        status,
        ...(detail.mode === undefined ? {} : { mode: detail.mode }),
        ...(detail.provider === undefined ? {} : { provider: shortText(detail.provider) }),
      },
    });
    return { ok: false, status, error: reason };
  }

  private record(
    action:
      | "session.start"
      | "session.rename"
      | "session.continue"
      | "session.pause"
      | "session.stop"
      | "session.exit"
      | "session.own_changed"
      | "chat.start"
      | "experiment.assign"
      | "experiment.skipped",
    context: SessionContext,
    result: AuditResult,
    id: string,
    detail: Readonly<Record<string, unknown>>,
  ): void {
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action,
      target: id,
      result,
      detail,
    });
  }

  // --- the agent of a session, in tmux or as a chat runner -------------------

  private chatBackend(): ChatBackend {
    if (this.options.chat === undefined) {
      throw new Error("chat sessions are not available");
    }
    return this.options.chat;
  }

  private stopAgent(row: Pick<SessionRow, "id" | "kind">): Promise<void> {
    return row.kind === "chat" ? this.chatBackend().stop(row.id) : this.options.runner.stop(row.id);
  }

  private async agentStatus(row: Pick<SessionRow, "id" | "kind">) {
    return row.kind === "chat"
      ? this.chatBackend().status(row.id)
      : await this.options.runner.status(row.id);
  }

  // --- rows ----------------------------------------------------------------

  private row(id: string): SessionRow | undefined {
    return this.options.db.prepare(`${SELECT_ROW} WHERE s.id = ?`).get(id) as
      SessionRow | undefined;
  }

  private newId(): string {
    const generate = this.options.generateId ?? (() => `holt-${randomBytes(4).toString("hex")}`);
    for (;;) {
      const id = generate();
      if (this.row(id) === undefined) {
        return id;
      }
    }
  }

  /**
   * Ends a session that was active, once: its folder is free again and nobody
   * is attached. Undefined when it had ended already.
   */
  private finish(
    id: string,
    status: "exited" | "ended",
    reason: string,
    exitCode: number | null,
  ): SessionRow | undefined {
    const ended = this.options.db
      .prepare(
        "UPDATE agent_sessions SET status = ?, ended_at = ?, end_reason = ?, exit_code = ?, " +
          `unattended_since = NULL, unattended_told = 0 WHERE id = ? AND status IN ${ACTIVE}`,
      )
      .run(status, new Date(this.now()).toISOString(), reason, exitCode, id);
    if (ended.changes !== 1) {
      return undefined;
    }
    const row = this.row(id)!;
    if (reason === "start_failed") {
      releaseExperimentAssignment(this.options.db, id);
    }
    if (row.key !== null) this.options.registry.release(row.key, row.id);
    // The agent's hook token stops working with its session.
    this.tokens.revoke(id);
    // What it was still asking can no longer be answered, and its waiting hook is let go.
    try {
      this.options.approvals?.expireSession(id, "The session ended");
    } catch (error) {
      this.options.logger?.warn(
        { err: error, session_id: id },
        "the requests for approval of an ended session could not be closed",
      );
    }
    this.viewers.delete(id);
    this.ownChecked.delete(id);
    this.pendingFirstOutput.delete(id);
    this.pruneStalePendingFirstOutput();
    return row;
  }

  private toDto(row: SessionRow, experiment: SessionExperimentDto | null = null): SessionDto {
    const changed = row.own_changed === 1;
    return {
      id: row.id,
      key: row.key,
      slug: row.slug,
      repo: row.repo,
      title: row.title,
      project:
        row.project_id === null
          ? null
          : { id: row.project_id, name: row.project_name!, repo: row.project_repo },
      parent_id: row.parent_id,
      separate_copy: copyIdOf(row.dir) !== undefined,
      review: reviewOf(row) ?? null,
      mode: row.mode,
      kind: row.kind,
      provider: row.provider,
      model: row.model ?? null,
      effort: row.effort ?? null,
      ...(row.kind === "chat" ? { permission: limitPermission(row.permission, row) } : {}),
      task_kind: row.task_kind ?? null,
      experiment,
      tmux_name: row.tmux_name,
      status: row.status,
      ...(row.kind === "chat" ? { agent_state: this.options.chat?.agentState(row.id) } : {}),
      started_at: row.started_at,
      agent_started_at: row.agent_started_at,
      ended_at: row.ended_at,
      exit_code: row.exit_code,
      end_reason: row.end_reason,
      ...(row.kind === "chat" ? { can_continue: this.continueProblem(row) === undefined } : {}),
      ...(row.folder_busy === 1 && this.continueProblem(row) === undefined
        ? { folder_busy: true }
        : {}),
      ...(row.kind === "chat" && this.options.work !== undefined
        ? { work: this.options.work.visible(row.id) }
        : {}),
      paused:
        row.paused_reason === null || row.paused_at === null
          ? null
          : { reason: row.paused_reason, at: row.paused_at },
      started_by: row.started_by,
      unattended_since: row.unattended_since,
      own_changed: changed,
      own_changed_at: row.own_changed_at,
      own_banner: changed ? OWN_CHANGED_BANNER : null,
      viewers: this.viewers.get(row.id)?.size ?? 0,
    };
  }
}
