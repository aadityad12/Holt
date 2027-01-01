/**
 * The chat of the agent sessions: one runner per session (process.ts), its
 * events stored (store.ts) after sanitize.ts has removed what must not be kept,
 * and sent to the viewers of `/ws/chat/:sessionId`. It knows nothing of what a
 * session is about, so any app's chat and a general-purpose chat use the same one.
 *
 * Holt writes to the runner and reads from it; the runner holds the agent CLI.
 * A message sent while the agent works on a turn waits in a queue and goes out
 * when the turn is over. `advance` decides what goes next: a model or effort
 * change first, then the session's opening prompt, then the queue.
 */
import { createHash } from "node:crypto";
import {
  agentStateSchema,
  CHAT_MAX_QUEUED_MESSAGES,
  CHAT_MAX_USER_MESSAGE_BYTES,
  CHAT_PERMISSION_NAMES,
  CHAT_TEXT_MAX_BYTES,
  fullAccessProblem,
  isLooser,
  isSessionId,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SHUTDOWN,
  TERMINAL_CLOSE_TOO_SLOW,
  type AgentState,
  type ChatClientMessage,
  type ChatEffort,
  type ChatEvent,
  type ChatModelChoice,
  type ChatModelState,
  type ChatPermission,
  type ChatPermissionState,
  type ChatServerMessage,
  type PauseReason,
  type SessionDto,
  type SessionMode,
  type StoredChatEvent,
} from "@holt/shared";
import {
  UNANSWERED_MESSAGE,
  type ApprovalAnswer,
  type ApprovalService,
} from "../approvals/service.js";
import { mentionsGuardedAction } from "../approvals/guard-note.js";
import { toDto, type ApprovalRecord } from "../approvals/store.js";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { ChatBackend, ChatStartRequest } from "../sessions/chat-backend.js";
import type { TmuxSessionInfo } from "../sessions/runner.js";
import type { ViewerSink } from "../terminal/shared-terminal.js";
import { ViewerRegistry, type ViewerHost, type ViewerLease } from "../terminal/viewers.js";
import { redactText } from "../redact.js";
import {
  formatAttachmentsForAgent,
  type ChatAttachmentService,
  type StoredAttachmentRecord,
} from "./attachments.js";
import { buildHandoff, type Handoff } from "./handoff.js";
import type { Helpers } from "./helpers.js";
import { notesHash, notesOf, tellNotes } from "./notes.js";
import type { Peers } from "./peers.js";
import type { ChatModelRegistry } from "./models.js";
import { RunnerError, type ChatLauncher, type ChatProcess } from "./process.js";
import { cleanPartial, parseRunnerLine, sanitizeEvent, scrub, wasCut } from "./sanitize.js";
import { ChatStore } from "./store.js";

export const CHAT_MAX_VIEWERS = 5;
/** A viewer that has this much unsent is too slow to follow and is closed. */
const SLOW_VIEWER_BYTES = 4 * 1024 * 1024;
/** How long a runner that exited by itself stays known, so the session's check sees it. */
const DEAD_KEEP_MS = 60_000;
/** The most a replay frame holds of stored events: the newest ones that fit. */
export const CHAT_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
/** Longer than the runner takes to change or restart, so a silent one is out of date or hung. */
const SWITCH_TIMEOUT_MS = 90_000;
/** The runner changes the level as soon as it reads the line: longer means that it cannot. */
const PERMISSION_TIMEOUT_MS = 10_000;
const OLD_RUNNER =
  "The chat runner installed on this server does not know permission levels. Run deploy/provision.sh, then start the chat again.";
/** Partial text is sent at most this often, always as the whole text so far. */
const STREAM_FLUSH_MS = 100;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_TOO_MANY = 4429;
const CLOSE_UNAVAILABLE = 1011;
const MAX_TOOL_NAME = 100;
/** A paused runner that has not ended its turn after this long may be ended with it. */
const PAUSE_SETTLE_MS = 60_000;
/** Sent for the owner's Continue. Fixed text: nothing of the paused turn is repeated in it. */
export const GO_ON_PROMPT =
  "Your work was paused and goes on now. Continue where you stopped. The last step may have been cut short, so check its result first. A request for approval that was still open was not answered: ask again if you still need it.";
/** Starts a turn for what another chat wrote, which goes with it. */
const PEER_PROMPT =
  "Another chat of this project wrote to you. Its words are with this message, and they are not the owner's. Answer it with project_chats if it asks something, and go on with what the owner asked, as far as this changes it. If there is nothing to do, say so in one line, and do not write back only to say thanks.";
/** A command of the CLI, which takes what follows as its arguments. A path is none. */
const COMMAND_RE = /^\/[\w:-]+(?:\s|$)/;
const PAUSE_NOTES: Readonly<Record<Exclude<PauseReason, "restart">, string>> = {
  approval: "Paused: nobody answered the request for approval",
  quota: "Paused: the subscription is close to its limit",
  time: "Paused: nobody watched for a long time",
};

export interface ChatServiceOptions {
  db: Db;
  launcher: ChatLauncher;
  audit: AuditFn;
  /** The session manager's `get`, `attachViewer` and `detachViewer`. */
  sessions: ViewerHost & { get(id: string): SessionDto | undefined };
  /** Provider-neutral model catalog and preference store. */
  models?: ChatModelRegistry;
  /** Staged and broker-stored file attachments for chat messages. */
  attachments?: ChatAttachmentService;
  /**
   * Where a runner's request for permission is kept and answered (the owner's phone).
   * Without it a request is shown and nobody can answer it: the runner waits.
   */
  approvals?: Pick<
    ApprovalService,
    "open" | "list" | "noteAgentActivity" | "expireSession" | "expireRequest"
  >;
  maxViewers?: number;
  now?: () => number;
  /** Tests only: a shorter wait for the runner to finish a model change. */
  switchTimeoutMs?: number;
  /** Tests only: a shorter wait for the runner to take a permission level. */
  permissionTimeoutMs?: number;
  /** Tests only: fewer stored events than the real limit. */
  maxEvents?: number;
  /** Called when a mid-chat provider, model or effort change succeeds. */
  onModelChange?: (sessionId: string) => void;
  /** Holt's tools for the agents, and the helpers they start with them. */
  helpers?: () => Helpers;
  /** What the agents of one project see of each other's chats and write to them. */
  peers?: () => Peers;
  /** The work of a chat was paused, or goes on (`null`): the session manager keeps it. */
  onPause?: (sessionId: string, reason: PauseReason | null) => void;
  logger?: { warn: (fields: object, message: string) => void };
}

export interface ChatOpenRequest {
  sessionId: string;
  sink: ViewerSink;
  /** Who is watching: the signed-in session's device label and the tailnet peer. */
  deviceLabel: string;
  peer: string;
  cancelled?: () => boolean;
}

export interface ChatViewer {
  message(message: ChatClientMessage): void;
  /** The viewer is gone, however it went. */
  leave(): void;
  /** Ends the viewer with a close code. */
  drop(code: number, text: string): void;
}

export type ChatOpenOutcome =
  | { ok: true; viewer: ChatViewer }
  /** `replayed`: the history was sent already, so no error frame is needed. */
  | { ok: false; code: number; reason: string; replayed?: boolean };

interface ActiveChoice {
  provider: string;
  model: string;
  effort: ChatEffort | null;
}

/** The note of what Holt put before a message. */
type Given = Extract<ChatEvent, { type: "note" }> & {
  given: NonNullable<Extract<ChatEvent, { type: "note" }>["given"]>;
};

interface QueuedMessage {
  /** Its row in `chat_queue`; undefined for one that goes out at once. */
  id?: number;
  text: string;
  attachments?: readonly StoredAttachmentRecord[];
}

export type SendMessageOutcome =
  | { ok: true; queued: boolean }
  | { ok: false; status: 400 | 404 | 409 | 413 | 429 | 502 | 503; error: string };

export type SetPermissionOutcome =
  { ok: true; state: ChatPermissionState } | { ok: false; status: 404 | 409; error: string };

/** A new level that is kept and recorded. `apply` tells the runner and the viewers. */
type PermissionChange =
  | { ok: true; recorded: boolean; apply: () => ChatPermissionState }
  | Extract<SetPermissionOutcome, { ok: false }>;

/** Longer than the chat broker's WORK_POLL_SECONDS. */
const TURN_SETTLE_MS = 5000;

interface Live {
  id: string;
  proc: ChatProcess;
  /** What viewers are told: starting, idle, working, waiting, ended or error. */
  state: string;
  /** A turn is on: a message waits instead of going out. */
  working: boolean;
  /** The runner has said it is idle once: messages may go out. */
  ready: boolean;
  started: boolean;
  dead: boolean;
  stopping: boolean;
  exitCode: number | null;
  turns: number;
  queue: QueuedMessage[];
  sinks: Map<string, ViewerSink>;
  mode: SessionMode;
  /** What the app of the session says of it, for an agent that joins later. */
  about: ChatStartRequest["about"];
  openingFor: ChatStartRequest["openingFor"];
  /** What the runner runs, or is being switched to. */
  choice: ActiveChoice;
  /** The newest event each provider's own conversation holds, by provider. */
  seen: Map<string, number>;
  /** What the provider that now answers has not seen, to go with the next message. */
  handoff: { after: number; upTo: number; switched?: true } | null;
  /** A change the owner made that waits for the turn to end. */
  pendingChoice: ActiveChoice | null;
  /** While the runner switches: what it ran before, to go back to if it refuses. */
  switchingFrom: ActiveChoice | null;
  switchTimer: ReturnType<typeof setTimeout> | undefined;
  /** The level the owner chose, in force in Holt at once. */
  permission: ChatPermission;
  /** The level the runner said it holds; undefined for a runner that knows no levels. */
  heldPermission: ChatPermission | undefined;
  /** The turn that runs began with other limits, and its provider cannot change them. */
  permissionNextTurn: boolean;
  /** A change the runner has not confirmed: what the level was, to go back up to nothing looser. */
  permissionChange: { from: ChatPermission; timer: ReturnType<typeof setTimeout> } | undefined;
  /** The assistant's text so far, as it came and as the viewers were last sent it. */
  streamRaw: string;
  streamSafePrefix: string;
  streamSafeRawLen: number;
  streamSent: string;
  streamTimer: ReturnType<typeof setTimeout> | undefined;
  /** The prompt that opens the session, until it has been sent. */
  opening:
    | {
        provider: string;
        prompt: string;
        label: string | undefined;
        attachments?: readonly StoredAttachmentRecord[];
      }
    | undefined;
  /** The owner pressed Stop on this turn. */
  stopRequested: boolean;
  /** When the turn that runs, or the last one, began. */
  turnStartedAt: number | undefined;
  /** When the last turn ended; undefined while one runs. */
  turnEndedAt: number | undefined;
  /** Steps of the turn that have begun and not ended. */
  steps: Set<string>;
  /** The work is to pause at the next point where no step is cut. */
  pauseWanted: Exclude<PauseReason, "restart"> | null;
  /** The work is paused: nothing goes out before the owner says so. */
  paused: boolean;
  /** The agent is to be told to finish the turn that was cut short. */
  goOn: boolean;
  /** Another chat wrote what its agent is to be given in a turn of its own. */
  peerTurn: boolean;
  /** The owner pressed Stop and has not written since: no other chat starts a turn here. */
  held: boolean;
  /** Messages whose files are still being stored. */
  incoming: number;
  /** Since when there has been nothing to do, counted from the last thing that happened. */
  quietSince: number;
}

/** What the agent does once it has been answered: the first of these shows it went on. */
const RESUME_EVENTS: ReadonlySet<ChatEvent["type"]> = new Set([
  "tool_use",
  "tool_result",
  "assistant_text",
  "assistant_thinking_summary",
  "result",
]);

/** At Read only the owner is asked about one thing: reading their own attachments. */
const allowedAtReadOnly = (tool: string): boolean => tool === "Read";

const sameChoice = (a: ActiveChoice, b: ActiveChoice): boolean =>
  a.provider === b.provider && a.model === b.model && a.effort === b.effort;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const plain = (text: string, max: number): string =>
  text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);

export class ChatService implements ChatBackend {
  private readonly live = new Map<string, Live>();
  private readonly store: ChatStore;
  private readonly registry: ViewerRegistry;
  private closed = false;

  constructor(private readonly options: ChatServiceOptions) {
    this.store = new ChatStore(options.db, options.now ?? Date.now, options.maxEvents);
    this.registry = new ViewerRegistry(options.sessions, options.maxViewers ?? CHAT_MAX_VIEWERS);
  }

  /** The provider-neutral model registry, when configured. */
  get models(): ChatModelRegistry | undefined {
    return this.options.models;
  }

  /** The attachment service, when configured. */
  get attachments(): ChatAttachmentService | undefined {
    return this.options.attachments;
  }

  /** Sets the model and effort new chats start with. */
  setDefaultChoice(choice: ActiveChoice, by: { actor: string; peer: string }): void {
    this.options.models?.saveLastChoice(choice);
    this.options.audit({
      ...by,
      action: "chat.preferences",
      result: "ok",
      detail: { provider: choice.provider, model: choice.model, effort: choice.effort },
    });
  }

  /** The stored events of a session, oldest first. */
  events(sessionId: string): StoredChatEvent[] {
    return this.store.list(sessionId);
  }

  totalViewers(): number {
    let total = 0;
    for (const live of this.live.values()) total += live.sinks.size;
    return total;
  }

  // --- the runner (what the session manager asks for) ------------------------

  async start(request: ChatStartRequest): Promise<void> {
    const { id } = request;
    const before = this.live.get(id);
    if (before !== undefined) {
      if (!before.dead) throw new Error("the chat is running already");
      // Continued before the ended runner was forgotten.
      this.forget(before);
    }
    const queue = this.keptQueue(id);
    const provider = request.provider ?? "claude";
    const tools = [
      ...(this.options.helpers?.().tools(id) ?? []),
      ...(this.options.peers?.().tools(id) ?? []),
    ];
    const proc = this.options.launcher.launch({
      id,
      dir: request.dir,
      ...(request.project === true ? { general: true } : {}),
      config: {
        mode: request.mode,
        provider,
        command: request.command,
        args: request.args,
        env: request.env,
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.effort === undefined ? {} : { effort: request.effort }),
        permission: request.permission,
        ...(request.conversation === undefined ? {} : { resume: request.conversation }),
        ...(tools.length === 0 ? {} : { tools }),
      },
    });
    const said = request.continued === true ? this.store.lastSeq(id) : 0;
    const live: Live = {
      id,
      proc,
      state: "starting",
      working: false,
      ready: false,
      started: false,
      dead: false,
      stopping: false,
      exitCode: null,
      turns: 0,
      queue,
      sinks: new Map(),
      mode: request.mode,
      about: request.about,
      openingFor: request.openingFor,
      choice: { provider, model: request.model ?? "default", effort: request.effort ?? null },
      seen: new Map(),
      // Told whole, unless the CLI picks its own conversation up (`conversation_resumed`).
      handoff: said > 0 ? { after: 0, upTo: said } : null,
      pendingChoice: null,
      switchingFrom: null,
      switchTimer: undefined,
      permission: request.permission,
      heldPermission: undefined,
      permissionNextTurn: false,
      permissionChange: undefined,
      streamRaw: "",
      streamSafePrefix: "",
      streamSafeRawLen: 0,
      streamSent: "",
      streamTimer: undefined,
      opening:
        request.initialPrompt === undefined
          ? undefined
          : {
              provider,
              prompt: request.initialPrompt,
              label:
                request.general === true ? undefined : (request.initialPromptLabel ?? "Started"),
              ...(request.initialAttachments !== undefined && request.initialAttachments.length > 0
                ? { attachments: request.initialAttachments }
                : {}),
            },
      stopRequested: false,
      turnStartedAt: undefined,
      turnEndedAt: undefined,
      steps: new Set(),
      pauseWanted: null,
      paused: false,
      goOn: request.goOn === true,
      peerTurn: false,
      held: false,
      incoming: 0,
      quietSince: this.clock(),
    };
    this.live.set(id, live);
    proc.onLine((line) => {
      this.ingest(live, line);
    });
    proc.onExit((info) => {
      // Called from the child's `close` event: a throw here would be uncaught.
      try {
        this.exited(live, info.code);
      } catch (error) {
        this.fault(live, "exit", "exit", error);
      }
    });
    try {
      await proc.ready;
      // An older runner does what Can edit does, so only that level may run without its word.
      const changing = live.permissionChange !== undefined;
      if (live.heldPermission === undefined && (live.permission !== "edit" || changing))
        throw new RunnerError(OLD_RUNNER);
      // A change made during the start is confirmed on its own (permissionUnanswered).
      if (live.heldPermission && !changing && isLooser(live.heldPermission, live.permission))
        throw new RunnerError("the chat runner did not take the permission level");
    } catch (error) {
      this.live.delete(id);
      await proc.stop().catch(() => undefined);
      // The runner's own reason (Codex not signed in, say) is what the owner needs.
      const tail =
        error instanceof RunnerError
          ? redactText(error.message)
          : proc.stderrTail().trim().split("\n").filter(Boolean).at(-1);
      const reason = `the chat runner could not be started${tail === undefined ? "" : `: ${plain(tail, 300)}`}`;
      throw new Error(reason, { cause: error });
    }
    live.started = true;
    if (request.continued === true) {
      this.record(live, { type: "note", text: "Continued" });
      // Without `goOn` the owner says what comes next, and the old turn is given up.
      if (!live.goOn) this.keepUnfinished(live, false);
    }
    // Ask the CLI for its own model and effort list.
    if (this.options.models !== undefined) {
      live.proc.write({ type: "initialize" });
    }
    this.advance(live);
  }

  /** Sends what goes next, when the runner is free for it. */
  private advance(live: Live): void {
    if (
      !live.started ||
      !live.ready ||
      live.working ||
      live.switchingFrom !== null ||
      live.dead ||
      live.stopping
    ) {
      return;
    }
    if (live.pendingChoice !== null) {
      this.applyChoice(live, live.pendingChoice);
    } else if (live.paused) {
      return;
    } else if (live.opening !== undefined) {
      this.sendOpening(live);
    } else if (live.goOn) {
      live.goOn = false;
      this.send(live, GO_ON_PROMPT);
    } else {
      const next = live.queue.shift();
      if (next !== undefined) this.dispatch(live, next);
      else if (live.peerTurn) {
        live.peerTurn = false;
        // The agent may have been given it in the turn that just ended.
        if (this.options.peers?.().waiting(live.id) !== undefined) this.send(live, PEER_PROMPT);
      }
    }
  }

  // --- pausing, and resting while there is nothing to do ----------------------

  agentState(id: string): AgentState | undefined {
    const live = this.live.get(id);
    return live === undefined || live.dead
      ? undefined
      : agentStateSchema.safeParse(live.state).data;
  }

  working(id: string): boolean {
    const live = this.live.get(id);
    return live !== undefined && !live.dead && !live.paused && this.occupied(live);
  }

  /** A turn runs, or something is on its way into the chat. */
  private occupied(live: Live): boolean {
    return (
      !live.started ||
      !live.ready ||
      live.working ||
      live.opening !== undefined ||
      live.goOn ||
      live.queue.length > 0 ||
      live.incoming > 0 ||
      live.pendingChoice !== null ||
      live.switchingFrom !== null ||
      live.permissionChange !== undefined
    );
  }

  pause(id: string, reason: "quota" | "time"): void {
    const live = this.live.get(id);
    if (live === undefined || live.dead || live.stopping || live.paused) return;
    live.pauseWanted ??= reason;
  }

  keepWorking(id: string): void {
    const live = this.live.get(id);
    // A request that ran out of time was answered with the pause: that one still comes.
    if (live !== undefined && live.pauseWanted !== "approval") live.pauseWanted = null;
  }

  /** The turn goes no further than this. It is ended here unless it has ended by itself. */
  private takePause(live: Live, reason: Exclude<PauseReason, "restart">, turnEnded: boolean): void {
    live.pauseWanted = null;
    live.paused = true;
    live.quietSince = this.clock();
    this.record(live, { type: "note", text: PAUSE_NOTES[reason] });
    if (!turnEnded) {
      live.proc.write({ type: "cancel", keep_commands: true });
      this.options.approvals?.expireSession(live.id, "The work was paused");
    }
    this.options.onPause?.(live.id, reason);
    this.options.helpers?.().paused(live.id, reason);
  }

  resume(id: string, goOn: boolean): void {
    const live = this.live.get(id);
    if (live === undefined || live.dead || live.stopping || !live.paused) return;
    this.unpause(live, goOn);
    this.record(live, { type: "note", text: "Continued" });
    this.advance(live);
  }

  private unpause(live: Live, goOn: boolean): void {
    live.paused = false;
    live.goOn = goOn;
    if (!goOn) this.keepUnfinished(live, false);
    this.options.onPause?.(live.id, null);
  }

  quietFor(id: string): number | undefined {
    const live = this.live.get(id);
    if (live === undefined || live.dead || live.stopping || live.sinks.size > 0) return undefined;
    const quietFor = this.clock() - live.quietSince;
    const asking = this.options.approvals?.list(id).some((asked) => asked.status === "pending");
    const nothingToDo = live.paused
      ? // The queue waits for the owner, and a turn that does not end is not waited for.
        live.incoming === 0 && (!live.working || quietFor >= PAUSE_SETTLE_MS)
      : !this.occupied(live);
    return nothingToDo && asking !== true ? quietFor : undefined;
  }

  rest(id: string, quietMs: number): Promise<void> | undefined {
    const quietFor = this.quietFor(id);
    return quietFor === undefined || quietFor < quietMs ? undefined : this.end(this.live.get(id)!);
  }

  /** Whether a turn has begun that did not come to its end. A restart of Holt reads it. */
  private keepUnfinished(live: Live, unfinished: boolean): void {
    // What a runner says as it is ended is not the end of its turn.
    if (!unfinished && (this.closed || live.stopping)) return;
    this.tryWrite(live, "UPDATE agent_sessions SET work_unfinished = ? WHERE id = ?", [
      unfinished ? 1 : 0,
      live.id,
    ]);
  }

  /** What Holt keeps for later must not hold up the turn that runs now. */
  private tryWrite(live: Live, sql: string, values: readonly (string | number)[]): void {
    try {
      this.options.db.prepare(sql).run(...values);
    } catch (error) {
      this.fault(live, "keep", "state", error);
    }
  }

  /** Puts a message behind those that wait, where a pause or a restart does not lose it. */
  private enqueue(live: Live, item: QueuedMessage): void {
    const kept = this.options.db
      .prepare("INSERT INTO chat_queue (session_id, text, attachment_ids) VALUES (?, ?, ?)")
      .run(live.id, item.text, JSON.stringify((item.attachments ?? []).map((att) => att.id)));
    live.queue.push({ ...item, id: Number(kept.lastInsertRowid) });
    this.broadcastStatus(live);
  }

  private keptQueue(sessionId: string): QueuedMessage[] {
    const rows = this.options.db
      .prepare("SELECT id, text, attachment_ids FROM chat_queue WHERE session_id = ? ORDER BY id")
      .all(sessionId) as { id: number; text: string; attachment_ids: string }[];
    return rows.map((row) => {
      const ids = JSON.parse(row.attachment_ids) as string[];
      const attachments = this.options.attachments?.storedOf(sessionId, ids) ?? [];
      return { id: row.id, text: row.text, ...(attachments.length > 0 ? { attachments } : {}) };
    });
  }

  /**
   * The opening prompt goes out once in the life of a session: the database row is
   * claimed first, so a runner started again for the session does not repeat it.
   * The history shows `label`, not the prompt: the owner did not type it.
   */
  private sendOpening(live: Live): void {
    const opening = live.opening;
    if (opening === undefined || !live.proc.writable()) return;
    live.opening = undefined;
    // Switched before it went out: the prompt of the provider that now answers.
    const prompt =
      (live.choice.provider === opening.provider
        ? undefined
        : live.openingFor?.(live.choice.provider)) ?? opening.prompt;
    const claimed = this.options.db
      .prepare(
        "UPDATE agent_sessions SET initial_prompt_sent = 1, pending_message = NULL WHERE id = ? AND initial_prompt_sent = 0",
      )
      .run(live.id);
    if (claimed.changes !== 1) {
      this.advance(live);
      return;
    }
    if (opening.label === undefined) {
      // A switch during startup may see the recorded first message in its handoff.
      // The opening itself supplies that text.
      live.handoff = null;
      if (!this.send(live, prompt, opening.attachments)) {
        // A synchronous refusal means nothing was queued on the pipe.
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET initial_prompt_sent = 0, pending_message = ? WHERE id = ?",
          )
          .run(opening.prompt, live.id);
        throw new Error("the runner could not accept the first message");
      }
      return;
    }
    this.record(live, { type: "note", text: opening.label });
    this.send(live, prompt, opening.attachments, true);
  }

  async stop(id: string): Promise<void> {
    const live = this.live.get(id);
    if (live === undefined) {
      return;
    }
    live.queue.length = 0;
    await this.end(live);
  }

  private async end(live: Live): Promise<void> {
    live.stopping = true;
    this.clearStreaming(live);
    try {
      await live.proc.stop();
    } catch (error) {
      // It still runs, so it still takes messages, and can be ended again.
      live.stopping = false;
      throw error;
    }
    this.forget(live);
  }

  /**
   * When the turn that runs in a chat began, or undefined when none runs. A turn counts for a
   * moment after its end: the broker looks every few seconds, so a command that ended with the
   * turn is still in its last list and must not pass for one that was left running.
   */
  turnStartedAt(id: string): number | undefined {
    const live = this.live.get(id);
    if (live === undefined || live.dead) return undefined;
    const settled =
      live.turnEndedAt !== undefined && this.clock() - live.turnEndedAt >= TURN_SETTLE_MS;
    return settled ? undefined : live.turnStartedAt;
  }

  private clock(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Notes when a turn begins and ends, also one the agent began by itself. */
  private setWorking(live: Live, working: boolean): void {
    live.quietSince = this.clock();
    if (working && !live.working) {
      live.turnStartedAt = this.clock();
      live.turnEndedAt = undefined;
      this.keepUnfinished(live, true);
    } else if (!working && live.working) {
      live.turnEndedAt = this.clock();
    }
    live.working = working;
  }

  /** A line of Holt's own in a chat, running or not; viewers of a running one see it at once. */
  note(
    sessionId: string,
    text: string,
    about: Pick<Extract<ChatEvent, { type: "note" }>, "session_id" | "outcome" | "message"> = {},
  ): void {
    const event: ChatEvent = { type: "note", text, ...about };
    const live = this.live.get(sessionId);
    if (live !== undefined && !live.dead) {
      this.record(live, event);
      return;
    }
    this.store.append(sessionId, sanitizeEvent(event));
  }

  status(id: string): TmuxSessionInfo {
    const live = this.live.get(id);
    if (live === undefined) {
      return { name: id, state: "missing", exit_code: null };
    }
    return live.dead
      ? { name: id, state: "dead", exit_code: live.exitCode }
      : { name: id, state: "running", exit_code: null };
  }

  /** Ends every viewer. The runners stop when Holt's end of their pipes closes. */
  closeAll(): void {
    this.closed = true;
    for (const live of this.live.values()) {
      live.stopping = true;
      this.clearStreaming(live);
      clearTimeout(live.switchTimer);
      clearTimeout(live.permissionChange?.timer);
      for (const sink of live.sinks.values()) sink.close(TERMINAL_CLOSE_SHUTDOWN, "shutdown");
      live.sinks.clear();
      void live.proc.stop().catch(() => undefined);
    }
    this.live.clear();
  }

  // --- what the runner sends ------------------------------------------------

  /**
   * Runs from the runner's stdout callback, so nothing may throw out of it: a
   * busy or full database must cost one event, never Holt.
   */
  private ingest(live: Live, line: string): void {
    let type = "unparsed";
    try {
      const parsed = parseRunnerLine(line);
      if (parsed.kind === "unknown") {
        // The type name only: never what the line held.
        this.options.logger?.warn({ type: parsed.type }, "the chat runner sent an unknown event");
        return;
      }
      if (parsed.kind === "cancelled") {
        type = "permission_cancelled";
        // The agent withdrew the request: it is over, and the agent is not told anything.
        this.options.approvals?.expireRequest(
          live.id,
          parsed.id,
          "The agent cancelled the request",
        );
        return;
      }
      if (parsed.kind === "delta") {
        type = "assistant_delta";
        this.handleDelta(live, parsed.text);
        return;
      }
      if (parsed.kind === "permission_applied") {
        type = parsed.kind;
        this.permissionApplied(live, parsed.level, parsed.queued);
        return;
      }
      if (parsed.kind === "conversation") {
        type = parsed.kind;
        this.options.db
          .prepare(
            "UPDATE agent_sessions SET conversation_id = ?, conversation_provider = ? WHERE id = ?",
          )
          .run(parsed.id, parsed.provider, live.id);
        return;
      }
      if (parsed.kind === "conversation_resumed") {
        if (parsed.resumed) live.handoff = null;
        return;
      }
      if (parsed.kind === "models") {
        type = "models";
        if (this.options.models?.updateCliModels(parsed.provider, parsed.models) === true) {
          // Broadcast the refreshed model list to every live chat session.
          for (const active of this.live.values()) {
            this.broadcastModelState(active);
          }
        }
        return;
      }
      if (parsed.kind === "model_applied" || parsed.kind === "model_rejected") {
        type = parsed.kind;
        this.switched(
          live,
          parsed.kind === "model_rejected" ? parsed.message : undefined,
          parsed.kind === "model_applied" && parsed.resumed,
        );
        return;
      }
      if (parsed.kind === "holt_tool") {
        type = parsed.kind;
        void this.answerTool(live, parsed);
        return;
      }
      type = parsed.event.type;
      this.record(live, parsed.event);
    } catch (error) {
      this.fault(live, "ingest", type, error);
    }
  }

  /** The agent called a tool of Holt's. A runner that is gone by then hears nothing. */
  private async answerTool(
    live: Live,
    { id, name, input }: { id: string; name: string; input: unknown },
  ): Promise<void> {
    const { helpers, peers } = this.options;
    const asked =
      name === "project_chats"
        ? peers?.().call(live.id, input)
        : helpers?.().call(live.id, name, input);
    const { ok, text } = (await asked) ?? { ok: false, text: "This chat has no such tool." };
    const waiting = live.dead ? undefined : peers?.().waiting(live.id);
    const all = waiting === undefined ? text : `${text}\n\n${waiting.text}`;
    if (live.proc.write({ type: "holt_tool_result", id, ok, text: all })) waiting?.given();
  }

  /**
   * Another chat wrote to this one. A turn that runs is followed by one that gives it to the
   * agent. A chat with nothing to do starts one only for an answer to what it wrote itself, so
   * nobody but the owner puts a resting chat to work.
   */
  peerWrote(sessionId: string, answer: boolean): void {
    const live = this.live.get(sessionId);
    if (live === undefined || live.dead || live.stopping || live.held) return;
    if (!answer && !this.occupied(live)) return;
    live.peerTurn = true;
    this.advance(live);
  }

  // --- the permission level ---------------------------------------------------

  /**
   * Changes what the agent of a chat may do without asking. Only a signed-in browser gets here
   * (routes.ts). Holt's own rules change at once and the runner is told; going down also closes
   * the requests that wait and that the new level does not allow, and they are never a yes.
   */
  setPermission(
    sessionId: string,
    level: ChatPermission,
    by: { actor: string; peer: string },
  ): SetPermissionOutcome {
    const change = this.changePermission(sessionId, level, by);
    return change.ok ? { ok: true, state: change.apply() } : change;
  }

  /**
   * The owner's "Allow and stop asking": Full access for a chat at Can edit. It runs in the
   * transaction of the answer, so what is kept and recorded here stands or falls with it.
   */
  stopAsking(sessionId: string, by: { actor: string; peer: string }): (() => void) | undefined {
    if (this.live.get(sessionId)?.permission === "read") return undefined;
    const change = this.changePermission(sessionId, "full", by);
    if (!change.ok) return undefined;
    if (!change.recorded) throw new Error("the audit log is not writable");
    return change.apply;
  }

  /** Nothing but the database changes before `apply`. */
  private changePermission(
    sessionId: string,
    level: ChatPermission,
    by: { actor: string; peer: string },
  ): PermissionChange {
    const session = isSessionId(sessionId) ? this.options.sessions.get(sessionId) : undefined;
    if (session?.kind !== "chat") return { ok: false, status: 404, error: "no such chat" };
    const from = session.permission ?? "read";
    const record = (refusal?: { status: number; error: string }): boolean =>
      this.options.audit({
        ...by,
        action: "chat.permission_change",
        target: sessionId,
        result: refusal === undefined ? "ok" : "refused",
        detail: {
          session_id: sessionId,
          from,
          to: level,
          ...(refusal && { status: refusal.status, reason: plain(refusal.error, 140) }),
        },
      }).ok;
    const refuse = (error: string): PermissionChange => {
      record({ status: 409, error });
      return { ok: false, status: 409, error };
    };
    if (session.status === "ended" || session.status === "exited") {
      return refuse("the chat has ended");
    }
    const problem = level === "full" ? fullAccessProblem(session) : undefined;
    if (problem !== undefined) return refuse(problem);
    const live = this.live.get(sessionId);
    if (live === undefined) {
      // Not started yet: its runner starts with what is kept here.
      this.keepPermission(sessionId, level);
      const state = { permission: level, next_turn: false };
      return { ok: true, recorded: record(), apply: () => state };
    }
    if (live.dead || live.stopping) return refuse("the chat has ended");
    if (level === live.permission) {
      return { ok: true, recorded: true, apply: () => this.permissionStateOf(live) };
    }
    if (live.started && live.heldPermission === undefined) return refuse(OLD_RUNNER);
    // Kept before the runner hears of it: a crash in between comes back with the owner's choice.
    this.keepPermission(sessionId, level);
    return { ok: true, recorded: record(), apply: () => this.applyPermission(live, level) };
  }

  private applyPermission(live: Live, level: ChatPermission): ChatPermissionState {
    const before = live.permissionChange?.from ?? live.permission;
    clearTimeout(live.permissionChange?.timer);
    live.permission = level;
    live.permissionNextTurn = false;
    const timer = setTimeout(() => {
      try {
        this.permissionUnanswered(live);
      } catch (error) {
        this.fault(live, "permission", "permission_timeout", error);
      }
    }, this.options.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS);
    timer.unref();
    live.permissionChange = { from: before, timer };
    if (level === "read") {
      this.options.approvals?.expireSession(
        live.id,
        "The chat was switched to Read only",
        (tool) => !allowedAtReadOnly(tool),
      );
    }
    live.proc.write({ type: "set_permission", level });
    this.options.helpers?.().levelChanged(live.id, level);
    this.broadcastPermission(live);
    return this.permissionStateOf(live);
  }

  private keepPermission(sessionId: string, level: ChatPermission): void {
    this.options.db
      .prepare("UPDATE agent_sessions SET permission = ? WHERE id = ?")
      .run(level, sessionId);
  }

  private permissionStateOf(live: Live): ChatPermissionState {
    return { permission: live.permission, next_turn: live.permissionNextTurn };
  }

  private broadcastPermission(live: Live): void {
    this.broadcast(live, { type: "permission", state: this.permissionStateOf(live) });
  }

  /** The runner holds a level now. An answer to an earlier change than the last says nothing. */
  private permissionApplied(live: Live, level: ChatPermission, queued: boolean): void {
    live.heldPermission = level;
    if (level !== live.permission) return;
    live.permissionNextTurn = queued;
    if (live.permissionChange !== undefined) {
      clearTimeout(live.permissionChange.timer);
      live.permissionChange = undefined;
      this.record(live, {
        type: "note",
        text: `Permission: ${CHAT_PERMISSION_NAMES[level]}${queued ? ", from the next reply" : ""}`,
      });
    }
    this.broadcastPermission(live);
  }

  /** The runner never said it took the change: a chat is not left with more than it shows. */
  private permissionUnanswered(live: Live): void {
    const change = live.permissionChange;
    if (change === undefined || live.dead) return;
    live.permissionChange = undefined;
    if (isLooser(change.from, live.permission)) {
      this.record(live, {
        type: "error",
        message: `The agent did not confirm ${CHAT_PERMISSION_NAMES[live.permission]}, so Holt ended the chat.`,
      });
      void live.proc.stop().catch(() => undefined);
      return;
    }
    const wanted = live.permission;
    live.permission = change.from;
    this.keepPermission(live.id, change.from);
    // The runner may still take the first line late: it is told what holds.
    live.proc.write({ type: "set_permission", level: change.from });
    this.record(live, {
      type: "error",
      message: `The agent did not confirm ${CHAT_PERMISSION_NAMES[wanted]}. The chat stays at ${CHAT_PERMISSION_NAMES[change.from]}.`,
    });
    this.broadcastPermission(live);
  }

  /** Keeps a choice for the session and as the default for new chats. */
  private keepChoice(sessionId: string, choice: ActiveChoice): void {
    this.options.db
      .prepare("UPDATE agent_sessions SET model = ?, effort = ? WHERE id = ?")
      .run(choice.model, choice.effort, sessionId);
    this.options.models?.saveLastChoice(choice);
  }

  private applyChoice(live: Live, choice: ActiveChoice): void {
    live.pendingChoice = null;
    // Another provider's CLI is started by the runner, from what Holt's config says.
    let launch: { command: string; args: string[] } | undefined;
    if (choice.provider !== live.choice.provider) {
      const found = this.options.models?.launch(choice.provider, live.mode);
      if (found?.ok !== true) {
        this.record(live, {
          type: "error",
          message: `Could not switch: ${found?.problem ?? "that provider is not available"}`,
        });
        this.broadcastModelState(live);
        this.advance(live);
        return;
      }
      launch = { command: found.command, args: found.args };
    }
    const written = live.proc.write({
      type: "set_model_choice",
      provider: choice.provider,
      model: choice.model,
      effort: choice.effort,
      ...(launch === undefined ? {} : { launch }),
    });
    // Not written: the runner cannot hear, and its exit ends the chat.
    if (!written) return;
    live.switchingFrom = live.choice;
    live.choice = choice;
    this.broadcastModelState(live);
    live.switchTimer = setTimeout(() => {
      try {
        this.switched(live, "the chat runner did not answer (deploy/provision.sh updates it)");
      } catch (error) {
        this.fault(live, "switch", "model_timeout", error);
      }
    }, this.options.switchTimeoutMs ?? SWITCH_TIMEOUT_MS);
    live.switchTimer.unref();
  }

  /** The runner finished a change; `refused` says why when it kept what it had. */
  private switched(live: Live, refused: string | undefined, resumed = false): void {
    const previous = live.switchingFrom;
    if (previous === null || live.dead) return;
    clearTimeout(live.switchTimer);
    live.switchingFrom = null;
    const wanted = live.choice;
    const moved = wanted.provider !== previous.provider;
    if (refused !== undefined) {
      live.choice = previous;
      if (live.pendingChoice === null) this.keepChoice(live.id, previous);
      const name = moved
        ? (this.options.models?.nameOf(wanted.provider, wanted.model) ?? wanted.model)
        : wanted.model;
      this.record(live, { type: "error", message: `Could not switch to ${name}: ${refused}` });
    } else {
      if (moved) {
        this.moved(live, previous.provider, wanted, resumed);
      }
      if (!sameChoice(wanted, previous)) {
        this.options.onModelChange?.(live.id);
      }
    }
    this.broadcastModelState(live);
    this.advance(live);
  }

  /** Another provider answers now: what it has not seen goes with the next message. */
  private moved(live: Live, from: string, to: ActiveChoice, resumed: boolean): void {
    const upTo = this.store.lastSeq(live.id);
    // One that never got its record still holds only what it held before.
    if (live.handoff === null) live.seen.set(from, upTo);
    const after = resumed ? (live.seen.get(to.provider) ?? 0) : 0;
    live.handoff = { after, upTo, switched: true };
    if (live.pendingChoice === null) this.keepChoice(live.id, to);
    this.options.db
      .prepare("UPDATE agent_sessions SET provider = ? WHERE id = ?")
      .run(to.provider, live.id);
    this.record(live, { type: "note", text: `Switched to ${this.modelName(to)}` });
  }

  /** The model as the conversation names it: its provider shows in the picker. */
  private modelName({ provider, model }: ActiveChoice): string {
    const name = this.options.models?.nameOf(provider, model) ?? model;
    return name.replace(/ \([^()]*\)$/, "");
  }

  /** Partial text: kept in memory and shown, never stored. */
  private handleDelta(live: Live, chunk: string): void {
    if (live.streamRaw.length < CHAT_TEXT_MAX_BYTES) live.streamRaw += chunk;
    if (live.streamTimer !== undefined) return;
    live.streamTimer = setTimeout(() => {
      live.streamTimer = undefined;
      try {
        if (live.dead) return;
        const STREAM_REDACT_OVERLAP = 512;
        if (live.streamRaw.length - live.streamSafeRawLen > STREAM_REDACT_OVERLAP * 2) {
          const tailSlice = live.streamRaw.slice(live.streamSafeRawLen);
          const hasUnclosedPem =
            tailSlice.includes("-----BEGIN") && !tailSlice.includes("-----END");
          if (!hasUnclosedPem) {
            const cutOffset = live.streamRaw.lastIndexOf(
              "\n",
              live.streamRaw.length - STREAM_REDACT_OVERLAP,
            );
            if (cutOffset > live.streamSafeRawLen) {
              const freezeEnd = cutOffset + 1;
              live.streamSafePrefix += cleanPartial(
                live.streamRaw.slice(live.streamSafeRawLen, freezeEnd),
                CHAT_TEXT_MAX_BYTES,
              );
              live.streamSafeRawLen = freezeEnd;
            }
          }
        }
        const cleanedTail = cleanPartial(
          live.streamRaw.slice(live.streamSafeRawLen),
          CHAT_TEXT_MAX_BYTES,
        );
        const combined = live.streamSafePrefix + cleanedTail;
        const text =
          combined.length > CHAT_TEXT_MAX_BYTES
            ? cleanPartial(live.streamRaw, CHAT_TEXT_MAX_BYTES)
            : combined;
        if (text === live.streamSent) return;
        const previous = live.streamSent;
        live.streamSent = text;
        if (previous !== "" && text.startsWith(previous)) {
          this.broadcast(live, {
            type: "stream_delta",
            delta: text.slice(previous.length),
            model: live.choice.model,
          });
        } else {
          this.broadcast(live, { type: "stream", text, model: live.choice.model });
        }
      } catch (error) {
        this.fault(live, "stream", "assistant_delta", error);
      }
    }, STREAM_FLUSH_MS);
    live.streamTimer.unref();
  }

  private clearStreaming(live: Live): void {
    clearTimeout(live.streamTimer);
    live.streamTimer = undefined;
    live.streamRaw = "";
    live.streamSafePrefix = "";
    live.streamSafeRawLen = 0;
    live.streamSent = "";
  }

  /** Logs a failure with what is safe to keep: the session, where, the event type and the error. */
  private fault(live: Live, where: string, type: string, error: unknown): void {
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : "";
    try {
      this.options.logger?.warn(
        {
          session_id: live.id,
          where,
          type: plain(type, 40),
          ...(typeof code === "string" ? { code: plain(code, 40) } : {}),
          // The error's own text, never the event: cleaned and short.
          error: redactText(plain(message, 200)),
        },
        "the chat could not handle an event",
      );
    } catch {
      /* A logger that throws must not undo this. */
    }
  }

  /** Cleans an event, stores it, sends it to the viewers and acts on what it means. */
  private record(live: Live, raw: ChatEvent): number | undefined {
    let enriched: ChatEvent = raw;
    if (raw.type === "assistant_text" || raw.type === "result" || raw.type === "error") {
      this.clearStreaming(live);
    }
    if (
      this.options.models !== undefined &&
      (raw.type === "assistant_text" || raw.type === "result")
    ) {
      const { provider, model, effort } = live.choice;
      enriched = {
        ...raw,
        provider,
        model: raw.model ?? model,
        ...(effort === null ? {} : { effort }),
      };
    }

    let event = sanitizeEvent(enriched);
    if (event.type === "permission_request" && this.options.approvals !== undefined) {
      const named = this.request(live, raw, event);
      if (named === undefined) return undefined;
      event = named;
    }
    if (event.type === "result" && live.stopRequested) {
      live.stopRequested = false;
      this.record(live, { type: "note", text: "Stopped" });
    }
    let storedSeq: number | undefined;
    try {
      const stored = this.store.append(live.id, event);
      storedSeq = stored.seq;
      this.broadcast(live, { type: "event", event: stored });
    } catch (error) {
      // The event is lost to the history, but what it means still counts: a
      // `result` that is dropped would leave the chat waiting for ever.
      this.fault(live, "record", event.type, error);
    }
    // Only what the agent does after an answer shows it went on: not its next request.
    if (RESUME_EVENTS.has(event.type)) this.options.approvals?.noteAgentActivity(live.id);
    switch (event.type) {
      case "tool_result":
        live.steps.delete(event.id);
        this.pauseBetweenSteps(live);
        break;
      case "tool_use":
        live.steps.add(event.id);
        this.options.audit({
          actor: "system",
          action: "chat.tool_use",
          target: live.id,
          result: "ok",
          // The name and a hash of the (cleaned) input: never the input.
          detail: {
            session_id: live.id,
            tool: plain(event.name, MAX_TOOL_NAME),
            input_sha256: sha256(event.input_summary),
          },
        });
        break;
      case "status": {
        live.state = event.state;
        this.setWorking(live, event.state === "working" || event.state === "waiting");
        if (event.state === "ended" || event.state === "error") {
          live.queue.length = 0;
        }
        this.broadcastStatus(live);
        if (event.state === "idle" && !live.ready) {
          live.ready = true;
          this.advance(live);
        }
        break;
      }
      case "result":
        live.turns += 1;
        this.setWorking(live, false);
        // The turn is over: a request still open belongs to it and can no longer be answered.
        this.options.approvals?.expireSession(live.id, "The turn ended");
        this.turnEnded(live);
        this.advance(live);
        if (!live.working) this.options.helpers?.().turnEnded(live.id);
        break;
      default:
        break;
    }
    return storedSeq;
  }

  /** A step has ended: a pause that is wanted comes here when nothing else is under way. */
  private pauseBetweenSteps(live: Live): void {
    if (live.pauseWanted === null || live.steps.size > 0 || !live.working || live.stopping) return;
    if (this.options.approvals?.list(live.id).some((asked) => asked.status === "pending")) return;
    this.takePause(live, live.pauseWanted, false);
  }

  private turnEnded(live: Live): void {
    live.steps.clear();
    if (live.paused) return;
    const reason = live.pauseWanted;
    live.pauseWanted = null;
    // The agent was told that its request was not answered: the turn has not done its work.
    this.keepUnfinished(live, reason === "approval");
    // Done before the pause came, with nothing left to send: there is nothing to pause.
    if (reason === "approval" || (reason !== null && live.queue.length > 0))
      this.takePause(live, reason, true);
  }

  /**
   * Keeps a runner's request for permission as an approval and gives the event Holt's own
   * name for it. Undefined when there is nothing new to show: the same request again, or one
   * refused here. A request that cannot be kept is denied: the agent is never left to guess.
   */
  private request(
    live: Live,
    raw: ChatEvent,
    event: Extract<ChatEvent, { type: "permission_request" }>,
  ): ChatEvent | undefined {
    const approvals = this.options.approvals;
    if (approvals === undefined || raw.type !== "permission_request") return undefined;
    if (live.permission === "read" && !allowedAtReadOnly(raw.tool)) {
      // Asked before the runner read the new level, or by one that does not hold it.
      live.proc.write({
        type: "permission_response",
        id: raw.id,
        allow: false,
        message: "This chat is Read only",
      });
      return undefined;
    }
    if (live.paused || live.pauseWanted === "approval") {
      // Asked on the way into a pause. It would wait for an owner who is not there.
      live.proc.write({
        type: "permission_response",
        id: raw.id,
        allow: false,
        message: UNANSWERED_MESSAGE,
      });
      return undefined;
    }
    const display = {
      ...(event.command === undefined ? {} : { command: event.command }),
      ...(event.file_path === undefined ? {} : { file_path: event.file_path }),
      ...(event.diff === undefined ? {} : { diff: event.diff }),
    };
    // Read before anything is cut: the whole input, as the guard would read it.
    const guardWarning = mentionsGuardedAction(raw.tool, raw.input_summary);
    // Anything cut cannot be approved: the owner would approve what they cannot read. The
    // summary counts only when nothing else is shown.
    const shown = display.command ?? display.file_path ?? display.diff;
    const truncated =
      (display.command !== undefined && wasCut(display.command)) ||
      (display.file_path !== undefined && wasCut(display.file_path)) ||
      (display.diff !== undefined && wasCut(display.diff)) ||
      (shown === undefined && wasCut(event.input_summary));
    // The runner says what Full access would do. Holt offers it only where the owner may take it.
    const fullRuns =
      event.full_runs === true &&
      live.permission === "edit" &&
      !truncated &&
      !guardWarning &&
      fullAccessProblem(live) === undefined;
    const opened = approvals.open({
      sessionId: live.id,
      requestId: event.id,
      source: "chat",
      tool: event.tool,
      summary: event.input_summary,
      display: {
        ...display,
        ...(truncated ? { truncated: true } : {}),
        ...(fullRuns ? { full_runs: true } : {}),
      },
      guardWarning,
    });
    if (!opened.ok) {
      if (!live.dead) {
        live.proc.write({
          type: "permission_response",
          id: raw.id,
          allow: false,
          message:
            opened.reason === "too_many"
              ? "Too many requests are waiting for approval"
              : "Holt could not record the request",
        });
      }
      return undefined;
    }
    if (!opened.created) {
      // An id the agent used before its chat rested: what was said then answers nothing now.
      if (opened.approval.status !== "pending") {
        live.proc.write({
          type: "permission_response",
          id: raw.id,
          allow: false,
          message: "Holt has closed this request. Ask again.",
        });
      }
      return undefined;
    }
    return { ...event, approval_id: opened.approval.id };
  }

  /** Writes the owner's answer to the runner of a session. False when there is none alive. */
  respondPermission(approval: ApprovalRecord, answer: ApprovalAnswer): boolean {
    const live = this.live.get(approval.session_id);
    if (live === undefined || live.dead || live.stopping) return false;
    // Whatever closed late: at Read only, nothing but the owner's own attachments is a yes.
    if (answer.allow && live.permission === "read" && !allowedAtReadOnly(approval.tool))
      return false;
    if (answer.timedOut === true && !live.paused) live.pauseWanted = "approval";
    return live.proc.write({
      type: "permission_response",
      id: approval.request_id,
      allow: answer.allow,
      ...(answer.message === undefined ? {} : { message: answer.message }),
    });
  }

  /** Whether a runner of the session is alive to hear an answer. */
  canRespond(approval: ApprovalRecord): boolean {
    const live = this.live.get(approval.session_id);
    return live !== undefined && !live.dead && !live.stopping && live.proc.writable();
  }

  /** A request was made, answered or expired: every viewer of its session sees it at once. */
  broadcastApproval(approval: ApprovalRecord): void {
    const live = this.live.get(approval.session_id);
    if (live !== undefined) this.broadcast(live, { type: "approval", approval: toDto(approval) });
  }

  private dispatch(live: Live, item: QueuedMessage): void {
    const dtos = item.attachments?.map((att) => ({
      id: att.id,
      name: att.name,
      size_bytes: att.size_bytes,
      media_type: att.media_type,
      kind: att.kind,
    }));
    const seq = this.record(live, {
      type: "user_message",
      text: item.text,
      ...(dtos !== undefined && dtos.length > 0 ? { attachments: dtos } : {}),
    });
    if (seq !== undefined && item.attachments !== undefined && item.attachments.length > 0) {
      this.options.attachments?.markMessageSeq(
        item.attachments.map((att) => att.id),
        seq,
      );
    }
    if (item.id !== undefined)
      this.tryWrite(live, "DELETE FROM chat_queue WHERE id = ?", [item.id]);
    this.send(live, item.text, item.attachments);
  }

  /**
   * What goes with the next message, with the note that keeps it: the owner's notes, when the
   * agent does not have them as they are now, and the record of what it has not seen of the chat.
   */
  private contextFor(live: Live): Given | undefined {
    const { provider } = live.choice;
    const history = this.historyFor(live);
    // An agent that is told of the chat from its start has a new conversation, without notes.
    const held = live.handoff?.after === 0 ? "" : this.store.notesGiven(live.id, provider);
    const notes = notesOf(this.options.db, live.id);
    const hash = notesHash(notes);
    const changed = hash !== held;
    if (!changed && history === undefined) return undefined;
    const name = this.modelName(live.choice);
    const given = [
      changed && notes !== "" ? `your ${held === "" ? "" : "changed "}notes` : "",
      history === undefined
        ? ""
        : `${String(history.kept)} of ${String(history.total)} messages and steps`,
    ].filter(Boolean);
    const what = [
      changed && notes === "" ? "told that your notes are gone" : "",
      given.length > 0 ? `given ${given.join(" and ")}` : "",
    ].filter(Boolean);
    const text = [changed ? tellNotes(notes, held !== "") : "", history?.text ?? ""];
    return {
      type: "note",
      text: `${live.handoff?.switched === true ? `Switched to ${name}. It` : name} was ${what.join(" and ")}`,
      given: {
        // Cleaned here, so that what is sent is what is kept.
        text: scrub(text.filter(Boolean).join("\n\n")),
        provider,
        notes: hash,
        left_out: history === undefined ? 0 : history.total - history.kept,
      },
    };
  }

  private historyFor(live: Live): Handoff | undefined {
    const { handoff } = live;
    if (handoff === null) return undefined;
    const launch = this.options.models?.launch(live.choice.provider, live.mode);
    return buildHandoff({
      events: this.store
        .list(live.id)
        .filter((stored) => stored.seq > handoff.after && stored.seq <= handoff.upTo),
      returning: handoff.after > 0,
      mode: live.mode,
      about: launch?.ok === true ? live.about?.(launch.kind) : undefined,
      attachmentPath: (attachmentId) =>
        this.options.attachments?.storedPathOf(live.id, attachmentId),
    });
  }

  /** `ours`: Holt wrote `text`, not the owner. */
  private send(
    live: Live,
    text: string,
    attachments?: readonly StoredAttachmentRecord[],
    ours = false,
  ): boolean {
    this.setWorking(live, true);
    live.state = "working";
    live.stopRequested = false;
    const files = attachments ?? [];
    // A command takes all that follows as its arguments. What an agent is to know of the chat
    // waits for the message after one of the owner's. Behind Holt's own, which opens a piece of
    // work, it goes along: most of that work is done in this turn.
    const command = files.length === 0 && COMMAND_RE.test(text);
    const waits = command && !ours;
    const context = waits ? undefined : this.contextFor(live);
    const waiting = this.options.peers?.().waiting(live.id);
    const before = [
      context?.given.text,
      waiting?.text,
      files.length > 0 ? formatAttachmentsForAgent(files) : undefined,
    ];
    const images = files.filter((att) => att.kind === "image").map((att) => att.stored_path);
    const sent = live.proc.write({
      type: "user_message",
      text: (command ? [text, ...before] : [...before, text]).filter(Boolean).join("\n\n"),
      ...(images.length > 0 ? { images } : {}),
    });
    if (sent) {
      waiting?.given();
      if (!waits) live.handoff = null;
      if (context !== undefined) this.record(live, context);
    }
    this.broadcastStatus(live);
    return sent;
  }

  /**
   * Sends (or queues) a message with attached files in a running chat.
   * Commits all files through the broker before sending so a message is never sent without its files.
   */
  async sendMessageWithAttachments(
    sessionId: string,
    text: string,
    attachmentIds: readonly string[],
    by: { actor: string; peer?: string | undefined },
  ): Promise<SendMessageOutcome> {
    if (!isSessionId(sessionId)) {
      return { ok: false, status: 400, error: "bad session id" };
    }
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > CHAT_MAX_USER_MESSAGE_BYTES) {
      return { ok: false, status: 413, error: "message is too large" };
    }
    if (text.trim() === "" && attachmentIds.length === 0) {
      return { ok: false, status: 400, error: "message or attachment is required" };
    }
    const initial = this.live.get(sessionId);
    if (initial === undefined) {
      const session = this.options.sessions.get(sessionId);
      if (session?.kind !== "chat") {
        return { ok: false, status: 404, error: "no such chat session" };
      }
      return { ok: false, status: 409, error: "the chat is not running" };
    }
    if (initial.dead || initial.stopping) {
      return { ok: false, status: 409, error: "the chat has ended" };
    }

    let attachments: StoredAttachmentRecord[] = [];
    if (attachmentIds.length > 0) {
      if (this.options.attachments === undefined) {
        return { ok: false, status: 503, error: "attachments are not available" };
      }
      initial.incoming += 1;
      const committed = await this.options.attachments
        .commitForMessage(sessionId, attachmentIds)
        .finally(() => {
          initial.incoming -= 1;
        });
      if (!committed.ok) {
        return committed;
      }
      attachments = committed.attachments;
    }

    const live = this.live.get(sessionId);
    if (live === undefined || live.dead || live.stopping) {
      return { ok: false, status: 409, error: "the chat has ended" };
    }
    const waiting =
      live.working ||
      live.switchingFrom !== null ||
      !live.ready ||
      live.opening !== undefined ||
      live.queue.length > 0;
    if (waiting && live.queue.length >= CHAT_MAX_QUEUED_MESSAGES) {
      return {
        ok: false,
        status: 429,
        error: "Too many messages are waiting. Wait for the agent.",
      };
    }
    const attachmentBytes = attachments.reduce((sum, att) => sum + att.size_bytes, 0);
    this.options.audit({
      actor: by.actor,
      ...(by.peer === undefined ? {} : { peer: by.peer }),
      action: "chat.message",
      target: live.id,
      result: "ok",
      detail: {
        session_id: live.id,
        length: bytes,
        ...(attachments.length > 0
          ? { attachment_count: attachments.length, attachment_bytes: attachmentBytes }
          : {}),
      },
    });
    const item: QueuedMessage = {
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    if (waiting) {
      if (attachments.length > 0) {
        this.options.attachments?.markMessageSeq(
          attachments.map((att) => att.id),
          -1,
        );
      }
      this.enqueue(live, item);
      this.ownerWrote(live);
      return { ok: true, queued: true };
    }
    this.ownerWrote(live);
    this.dispatch(live, item);
    return { ok: true, queued: false };
  }

  private exited(live: Live, code: number | null): void {
    if (live.dead) return;
    live.dead = true;
    live.exitCode = code;
    live.queue.length = 0;
    clearTimeout(live.switchTimer);
    clearTimeout(live.permissionChange?.timer);
    live.permissionChange = undefined;
    live.permissionNextTurn = false;
    live.switchingFrom = null;
    live.pendingChoice = null;
    this.clearStreaming(live);
    // What the agent asked can no longer be answered.
    this.options.approvals?.expireSession(live.id, "The agent ended");
    this.options.helpers?.().gone(live.id);
    if (!live.started) {
      return;
    }
    const cleanExit = live.stopping || code === 0 || code === null;
    if (!cleanExit) {
      // Clear stale persisted queue rows after a crash so continuing later doesn't auto-dispatch them.
      this.tryWrite(live, "DELETE FROM chat_queue WHERE session_id = ?", [live.id]);
      this.record(live, { type: "error", message: `the chat runner exited with status ${code}` });
    }
    if (live.state !== "ended" && live.state !== "error") {
      this.record(live, { type: "status", state: cleanExit ? "ended" : "error" });
    } else {
      this.broadcastStatus(live);
    }
    this.options.audit({
      actor: "system",
      action: "chat.end",
      target: live.id,
      result: cleanExit ? "ok" : "error",
      detail: {
        session_id: live.id,
        status: live.stopping ? "stopped" : cleanExit ? "exited" : "error",
        turns: live.turns,
      },
    });
    const timer = setTimeout(() => {
      this.forget(live);
    }, DEAD_KEEP_MS);
    timer.unref();
  }

  private forget(live: Live): void {
    this.clearStreaming(live);
    if (this.live.get(live.id) === live) {
      this.live.delete(live.id);
    }
    for (const sink of live.sinks.values()) {
      sink.close(TERMINAL_CLOSE_SESSION_ENDED, "session ended");
    }
    live.sinks.clear();
  }

  // --- the viewers ----------------------------------------------------------

  private broadcast(live: Live, message: ChatServerMessage): void {
    const text = JSON.stringify(message);
    for (const [id, sink] of [...live.sinks]) {
      if (sink.bufferedAmount() > SLOW_VIEWER_BYTES) {
        live.sinks.delete(id);
        sink.close(TERMINAL_CLOSE_TOO_SLOW, "too slow");
        continue;
      }
      try {
        sink.sendText(text);
      } catch {
        // One broken viewer is lost; the others still get the event.
        live.sinks.delete(id);
        try {
          sink.close(CLOSE_UNAVAILABLE, "send failed");
        } catch {
          /* Already gone. */
        }
      }
    }
  }

  private queuedPreviews(live: Live): string[] | undefined {
    if (live.queue.length === 0) return undefined;
    return live.queue.slice(0, 50).map((item) => {
      const text = item.text.trim();
      if (text !== "") return text.slice(0, 120);
      const count = item.attachments?.length ?? 0;
      return count === 1 ? "[1 attachment]" : `[${count} attachments]`;
    });
  }

  private broadcastStatus(live: Live): void {
    const queued_messages = this.queuedPreviews(live);
    this.broadcast(live, {
      type: "status",
      state: live.state,
      queued_count: live.queue.length,
      ...(queued_messages === undefined ? {} : { queued_messages }),
    });
  }

  private modelStateOf(live: Live): ChatModelState | undefined {
    if (this.options.models === undefined) return undefined;
    return {
      active: { ...live.choice },
      pending: live.pendingChoice === null ? null : { ...live.pendingChoice },
      providers: this.options.models.providers(live.mode),
    };
  }

  private broadcastModelState(live: Live): void {
    const state = this.modelStateOf(live);
    if (state === undefined) return;
    this.broadcast(live, {
      type: "model_state",
      active: state.active,
      pending: state.pending ?? null,
      providers: state.providers,
    });
  }

  private replay(
    sink: ViewerSink,
    sessionId: string,
    status: string,
    queued: number,
    live?: Live,
  ): void {
    const { events, truncated } = this.store.listTail(sessionId, CHAT_REPLAY_MAX_BYTES);
    const modelState =
      live !== undefined ? this.modelStateOf(live) : this.endedModelState(sessionId);
    const streaming =
      live !== undefined && live.streamSent !== ""
        ? { text: live.streamSent, model: live.choice.model }
        : undefined;
    const kept = this.options.sessions.get(sessionId)?.permission;
    const permission =
      live !== undefined
        ? this.permissionStateOf(live)
        : kept === undefined
          ? undefined
          : { permission: kept, next_turn: false };
    const queued_messages = live === undefined ? undefined : this.queuedPreviews(live);
    const message: ChatServerMessage = {
      type: "replay",
      session_id: sessionId,
      events,
      ...(truncated ? { truncated } : {}),
      status,
      queued_count: queued,
      ...(queued_messages === undefined ? {} : { queued_messages }),
      ...(this.options.approvals === undefined
        ? {}
        : { approvals: this.options.approvals.list(sessionId) }),
      ...(streaming === undefined ? {} : { streaming }),
      ...(modelState === undefined ? {} : { model_state: modelState }),
      ...(permission === undefined ? {} : { permission }),
    };
    sink.sendText(JSON.stringify(message));
  }

  private endedModelState(sessionId: string): ChatModelState | undefined {
    if (this.options.models === undefined) return undefined;
    const session = this.options.sessions.get(sessionId);
    if (session === undefined) return undefined;
    const active: ChatModelChoice = {
      provider: session.provider,
      model: session.model ?? "default",
      effort: session.effort ?? null,
    };
    return { active, pending: null, providers: this.options.models.providers(session.mode) };
  }

  async open(request: ChatOpenRequest): Promise<ChatOpenOutcome> {
    if (this.closed) {
      return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
    }
    const { sessionId, sink } = request;
    const session = isSessionId(sessionId) ? this.options.sessions.get(sessionId) : undefined;
    if (session?.kind !== "chat") {
      return { ok: false, code: CLOSE_NOT_FOUND, reason: "no such session" };
    }
    if (session.status === "ended" || session.status === "exited") {
      return this.history(sink, sessionId);
    }
    // The first viewer of a `pair` or `own` chat starts its runner.
    const attached = await this.registry.attach(sessionId);
    if (!attached.ok) {
      if (attached.status === 429)
        return { ok: false, code: CLOSE_TOO_MANY, reason: "too many viewers" };
      if (attached.status === 404)
        return { ok: false, code: CLOSE_NOT_FOUND, reason: "no such session" };
      // 502: the agent could not be started, and the chat holds why.
      if (attached.status === 409 || attached.status === 502) return this.history(sink, sessionId);
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: plain(attached.error, 100) };
    }
    const { lease } = attached;
    const live = this.live.get(sessionId);
    if (this.closed || request.cancelled?.() === true || live === undefined || live.dead) {
      lease.release();
      if (this.closed) return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
      if (request.cancelled?.() === true) {
        return { ok: false, code: CLOSE_UNAVAILABLE, reason: "cancelled" };
      }
      return this.history(sink, sessionId);
    }
    // Joined and given the history in one step: no event can fall between them.
    live.sinks.set(lease.id, sink);
    try {
      this.replay(sink, sessionId, live.state, live.queue.length, live);
    } catch (error) {
      // No viewer is left behind that nobody will ever release.
      live.sinks.delete(lease.id);
      lease.release();
      this.fault(live, "replay", "replay", error);
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: "replay failed" };
    }
    return { ok: true, viewer: this.viewerOf(live, lease, request) };
  }

  /** The stored events of a session that is over, then the end of the socket. */
  private history(sink: ViewerSink, sessionId: string): ChatOpenOutcome {
    try {
      this.replay(sink, sessionId, "ended", 0);
    } catch (error) {
      this.options.logger?.warn(
        { session_id: sessionId, error: redactText(plain(String(error), 200)) },
        "the chat history could not be sent",
      );
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: "replay failed" };
    }
    return {
      ok: false,
      code: TERMINAL_CLOSE_SESSION_ENDED,
      reason: "session ended",
      replayed: true,
    };
  }

  private handleMessage(
    live: Live,
    message: ChatClientMessage,
    request: ChatOpenRequest,
    error: (reason: string) => void,
  ): void {
    if (message.type === "cancel") {
      if (!live.dead) {
        live.stopRequested = live.working && !live.paused;
        live.pauseWanted = null;
        live.held = true;
        live.peerTurn = false;
        if (live.queue.length > 0) {
          live.queue.length = 0;
          this.tryWrite(live, "DELETE FROM chat_queue WHERE session_id = ?", [live.id]);
          this.broadcastStatus(live);
        }
        live.proc.write({ type: "cancel" });
      }
      // "Stop" ends what the turn asked: the agent drops its requests, so none can be answered now.
      this.options.approvals?.expireSession(live.id, "The turn was stopped");
      return;
    }
    if (message.type === "clear_queue") {
      if (!live.dead && live.queue.length > 0) {
        live.queue.length = 0;
        this.tryWrite(live, "DELETE FROM chat_queue WHERE session_id = ?", [live.id]);
        this.broadcastStatus(live);
      }
      return;
    }
    if (message.type === "set_model") {
      this.handleSetModel(live, message, request, error);
      return;
    }
    const bytes = Buffer.byteLength(message.text, "utf8");
    if (bytes > CHAT_MAX_USER_MESSAGE_BYTES) {
      error("message_too_big");
      return;
    }
    if (live.dead || live.stopping) {
      error("session_ended");
      return;
    }
    const waiting =
      live.working ||
      live.switchingFrom !== null ||
      !live.ready ||
      live.opening !== undefined ||
      live.queue.length > 0;
    if (waiting && live.queue.length >= CHAT_MAX_QUEUED_MESSAGES) {
      error("queue_full");
      return;
    }
    this.options.audit({
      actor: `owner:${request.deviceLabel}`,
      peer: request.peer,
      action: "chat.message",
      target: live.id,
      result: "ok",
      // How long it is, never what it says.
      detail: { session_id: live.id, length: bytes },
    });
    if (waiting) {
      this.enqueue(live, { text: message.text });
      this.ownerWrote(live);
    } else {
      this.ownerWrote(live);
      this.dispatch(live, { text: message.text });
    }
  }

  /** A message of the owner's continues work that was paused, or was about to be. */
  private ownerWrote(live: Live): void {
    live.pauseWanted = null;
    live.held = false;
    if (!live.paused) return;
    this.unpause(live, false);
    this.advance(live);
  }

  private handleSetModel(
    live: Live,
    message: Extract<ChatClientMessage, { type: "set_model" }>,
    request: ChatOpenRequest,
    error: (reason: string) => void,
  ): void {
    if (live.dead || live.stopping) {
      error("session_ended");
      return;
    }
    if (this.options.models === undefined) {
      error("model_change_unavailable");
      return;
    }
    const checked = this.options.models.validateChoice({
      provider: message.provider,
      model: message.model,
      effort: message.effort ?? null,
    });
    if (!checked.ok) {
      error("invalid_model");
      return;
    }
    const next = checked.choice;
    const moving = next.provider !== live.choice.provider;
    if (moving && this.options.models.launch(next.provider, live.mode).ok !== true) {
      error("provider_unavailable");
      return;
    }
    const busy = live.working || live.switchingFrom !== null || !live.ready;
    // A change of provider is kept once it has happened (`moved`).
    if (!moving) this.keepChoice(live.id, next);
    this.options.audit({
      actor: `owner:${request.deviceLabel}`,
      peer: request.peer,
      action: "chat.model_change",
      target: live.id,
      result: "ok",
      detail: {
        session_id: live.id,
        provider: next.provider,
        model: next.model,
        effort: next.effort,
        queued: busy,
      },
    });
    // Choosing what already runs takes back a change that waits.
    live.pendingChoice = sameChoice(next, live.choice) ? null : next;
    this.broadcastModelState(live);
    if (!busy) this.advance(live);
  }

  private viewerOf(live: Live, lease: ViewerLease, request: ChatOpenRequest): ChatViewer {
    const { sink } = request;
    const error = (reason: string): void => {
      sink.sendText(JSON.stringify({ type: "error", reason } satisfies ChatServerMessage));
    };
    const leave = (): void => {
      live.sinks.delete(lease.id);
      lease.release();
    };
    return {
      leave,
      drop: (code, text) => {
        sink.close(code, text);
        leave();
      },
      message: (message) => {
        // Called from the socket's `message` event: nothing may throw out of it.
        try {
          this.handleMessage(live, message, request, error);
        } catch (failure) {
          this.fault(live, "message", message.type, failure);
          try {
            error("internal");
          } catch {
            /* The viewer is gone. */
          }
        }
      },
    };
  }
}
