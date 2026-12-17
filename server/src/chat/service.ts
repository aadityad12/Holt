/**
 * The chat of the agent sessions: one runner per session (process.ts), its
 * events stored (store.ts) after sanitize.ts has removed what must not be kept,
 * and sent to the viewers of `/ws/chat/:sessionId`. It knows nothing of what a
 * session is about, so any app's chat and a general-purpose chat use the same one.
 *
 * Holt writes to the runner and reads from it; the runner holds the agent CLI.
 * A message sent while the agent works on a turn waits in a queue and goes out
 * when the turn is over.
 */
import { createHash } from "node:crypto";
import {
  CHAT_MAX_QUEUED_MESSAGES,
  CHAT_MAX_USER_MESSAGE_BYTES,
  isSessionId,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SHUTDOWN,
  TERMINAL_CLOSE_TOO_SLOW,
  type ChatClientMessage,
  type ChatEvent,
  type ChatServerMessage,
  type SessionDto,
  type StoredChatEvent,
} from "@holt/shared";
import type { ApprovalAnswer, ApprovalService } from "../approvals/service.js";
import { mentionsGuardedAction } from "../approvals/guard-note.js";
import { toDto, type ApprovalRecord } from "../approvals/store.js";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { ChatBackend, ChatStartRequest } from "../sessions/chat-backend.js";
import type { TmuxSessionInfo } from "../sessions/runner.js";
import type { ViewerSink } from "../terminal/shared-terminal.js";
import { ViewerRegistry, type ViewerHost, type ViewerLease } from "../terminal/viewers.js";
import { redactText } from "../redact.js";
import type { ChatLauncher, ChatProcess } from "./process.js";
import { parseRunnerLine, sanitizeEvent, wasCut } from "./sanitize.js";
import { ChatStore } from "./store.js";

export const CHAT_MAX_VIEWERS = 5;
/** A viewer that has this much unsent is too slow to follow and is closed. */
const SLOW_VIEWER_BYTES = 4 * 1024 * 1024;
/** How long a runner that exited by itself stays known, so the session's check sees it. */
const DEAD_KEEP_MS = 60_000;
/** The most a replay frame holds of stored events: the newest ones that fit. */
export const CHAT_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_TOO_MANY = 4429;
const CLOSE_UNAVAILABLE = 1011;
const MAX_TOOL_NAME = 100;

export interface ChatServiceOptions {
  db: Db;
  launcher: ChatLauncher;
  audit: AuditFn;
  /** The session manager's `get`, `attachViewer` and `detachViewer`. */
  sessions: ViewerHost & { get(id: string): SessionDto | undefined };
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
  /** Tests only: fewer stored events than the real limit. */
  maxEvents?: number;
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
  queue: string[];
  sinks: Map<string, ViewerSink>;
}

/** What the agent does once it has been answered: the first of these shows it went on. */
const RESUME_EVENTS: ReadonlySet<ChatEvent["type"]> = new Set([
  "tool_use",
  "tool_result",
  "assistant_text",
  "assistant_thinking_summary",
  "result",
]);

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
    if (this.live.has(id)) {
      throw new Error("the chat is running already");
    }
    const proc = this.options.launcher.launch({
      id,
      dir: request.dir,
      config: {
        mode: request.mode,
        command: request.command,
        args: request.args,
        env: request.env,
      },
    });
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
      queue: [],
      sinks: new Map(),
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
    } catch (error) {
      this.live.delete(id);
      await proc.stop().catch(() => undefined);
      const tail = proc.stderrTail().trim().split("\n").filter(Boolean).at(-1);
      throw new Error(
        `the chat runner could not be started${tail === undefined ? "" : `: ${plain(tail, 200)}`}`,
        { cause: error },
      );
    }
    live.started = true;
  }

  async stop(id: string): Promise<void> {
    const live = this.live.get(id);
    if (live === undefined) {
      return;
    }
    live.stopping = true;
    live.queue.length = 0;
    await live.proc.stop();
    this.forget(live);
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
      type = parsed.event.type;
      this.record(live, parsed.event);
    } catch (error) {
      this.fault(live, "ingest", type, error);
    }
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
  private record(live: Live, raw: ChatEvent): void {
    let event = sanitizeEvent(raw);
    if (event.type === "permission_request" && this.options.approvals !== undefined) {
      const named = this.request(live, raw, event);
      if (named === undefined) return;
      event = named;
    }
    try {
      const stored = this.store.append(live.id, event);
      this.broadcast(live, { type: "event", event: stored });
    } catch (error) {
      // The event is lost to the history, but what it means still counts: a
      // `result` that is dropped would leave the chat waiting for ever.
      this.fault(live, "record", event.type, error);
    }
    // Only what the agent does after an answer shows it went on: not its next request.
    if (RESUME_EVENTS.has(event.type)) this.options.approvals?.noteAgentActivity(live.id);
    switch (event.type) {
      case "tool_use":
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
        live.working = event.state === "working" || event.state === "waiting";
        if (event.state === "idle" && !live.ready) {
          live.ready = true;
          this.drain(live);
        }
        if (event.state === "ended" || event.state === "error") {
          live.queue.length = 0;
        }
        this.broadcastStatus(live);
        break;
      }
      case "result":
        live.turns += 1;
        live.working = false;
        // The turn is over: a request still open belongs to it and can no longer be answered.
        this.options.approvals?.expireSession(live.id, "The turn ended");
        this.drain(live);
        break;
      default:
        break;
    }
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
    const opened = approvals.open({
      sessionId: live.id,
      requestId: event.id,
      source: "chat",
      tool: event.tool,
      summary: event.input_summary,
      display: truncated ? { ...display, truncated: true } : display,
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
    if (!opened.created) return undefined;
    return { ...event, approval_id: opened.approval.id };
  }

  /** Writes the owner's answer to the runner of a session. False when there is none alive. */
  respondPermission(approval: ApprovalRecord, answer: ApprovalAnswer): boolean {
    const live = this.live.get(approval.session_id);
    if (live === undefined || live.dead || live.stopping) return false;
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

  /** Sends the next waiting message when the agent is free. */
  private drain(live: Live): void {
    const next = live.queue[0];
    if (next === undefined || live.working || !live.ready || live.dead || live.stopping) {
      return;
    }
    live.queue.shift();
    this.dispatch(live, next);
  }

  private dispatch(live: Live, text: string): void {
    this.record(live, { type: "user_message", text });
    live.working = true;
    live.state = "working";
    live.proc.write({ type: "user_message", text });
    this.broadcastStatus(live);
  }

  private exited(live: Live, code: number | null): void {
    if (live.dead) return;
    live.dead = true;
    live.exitCode = code;
    live.queue.length = 0;
    // What the agent asked can no longer be answered.
    this.options.approvals?.expireSession(live.id, "The agent ended");
    if (!live.started) {
      return;
    }
    const clean = live.stopping || code === 0 || code === null;
    if (!clean) {
      this.record(live, { type: "error", message: `the chat runner exited with status ${code}` });
    }
    if (live.state !== "ended" && live.state !== "error") {
      this.record(live, { type: "status", state: clean ? "ended" : "error" });
    } else {
      this.broadcastStatus(live);
    }
    this.options.audit({
      actor: "system",
      action: "chat.end",
      target: live.id,
      result: clean ? "ok" : "error",
      detail: {
        session_id: live.id,
        status: live.stopping ? "stopped" : clean ? "exited" : "error",
        turns: live.turns,
      },
    });
    const timer = setTimeout(() => {
      this.forget(live);
    }, DEAD_KEEP_MS);
    timer.unref();
  }

  private forget(live: Live): void {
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

  private broadcastStatus(live: Live): void {
    this.broadcast(live, { type: "status", state: live.state, queued_count: live.queue.length });
  }

  private replay(sink: ViewerSink, sessionId: string, status: string, queued: number): void {
    const { events, truncated } = this.store.listTail(sessionId, CHAT_REPLAY_MAX_BYTES);
    const message: ChatServerMessage = {
      type: "replay",
      session_id: sessionId,
      events,
      ...(truncated ? { truncated } : {}),
      status,
      queued_count: queued,
      ...(this.options.approvals === undefined
        ? {}
        : { approvals: this.options.approvals.list(sessionId) }),
    };
    sink.sendText(JSON.stringify(message));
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
      if (attached.status === 409) return this.history(sink, sessionId);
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
      this.replay(sink, sessionId, live.state, live.queue.length);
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
      if (!live.dead) live.proc.write({ type: "cancel" });
      // "Stop" ends what the turn asked: the agent drops its requests, so none can be answered now.
      this.options.approvals?.expireSession(live.id, "The turn was stopped");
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
    const waiting = live.working || !live.ready || live.queue.length > 0;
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
      live.queue.push(message.text);
      this.broadcastStatus(live);
    } else {
      this.dispatch(live, message.text);
    }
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
