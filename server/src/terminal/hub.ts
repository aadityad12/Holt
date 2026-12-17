import {
  isSessionId,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SHUTDOWN,
  type SessionDto,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { PtyFactory } from "./pty.js";
import {
  SharedTerminal,
  type LeaveReason,
  type TerminalViewer,
  type ViewerSink,
} from "./shared-terminal.js";
import { ViewerRegistry, type ViewerHost, type ViewerLease } from "./viewers.js";

export interface TerminalHubOptions {
  factory: PtyFactory;
  /** The session manager's `attachViewer` and `detachViewer`. */
  sessions: ViewerHost & { get(id: string): SessionDto | undefined };
  /** `agentctl capture`: the pane's text, to seed the history after a restart. */
  capture: (name: string) => Promise<string>;
  audit: AuditFn;
  ringBytes: number;
  maxViewers: number;
  logger?: { warn: (fields: object, message: string) => void };
  /** How often terminals whose session ended are removed. Defaults to 5 seconds. */
  sweepMs?: number;
  /** Called once per terminal when the PTY emits its first non-empty output chunk. */
  onFirstOutput?: (sessionId: string) => void;
  /** Called when an output chunk arrives after an input chunk was written to the PTY. */
  onInputToEcho?: (durationSeconds: number) => void;
}

export interface OpenRequest {
  sessionId: string;
  sink: ViewerSink;
  /** Who is watching: the signed-in session's device label and the tailnet peer. */
  deviceLabel: string;
  peer: string;
  cancelled?: () => boolean;
  /** Called once when initial hello + replay bytes have flushed to the socket. */
  onReplayFlushed?: () => void;
}

export type OpenOutcome =
  | { ok: true; viewer: OpenViewer }
  /** The WebSocket close code and a short reason. */
  | { ok: false; code: number; reason: string };

export interface OpenViewer {
  readonly id: string;
  /** Keyboard bytes. */
  binary(data: Uint8Array): void;
  /** A parsed control message. */
  message(message: Parameters<SharedTerminal["handle"]>[1]): void;
  /** The viewer is gone, however it went. */
  leave(reason: LeaveReason): void;
  /** Ends the viewer with a code, and records why. */
  drop(code: number, text: string, reason: LeaveReason): void;
}

interface ViewerRecord {
  lease: ViewerLease;
  deviceLabel: string;
  peer: string;
  sessionId: string;
}

const CLOSE_NOT_FOUND = 4404;
const CLOSE_TOO_MANY = 4429;
const CLOSE_UNAVAILABLE = 1011;

/** Text that is safe to keep in a log or in the audit log. */
function plain(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, 100);
}

/**
 * The terminals of the agent sessions: one shared PTY per session, made when
 * the first viewer comes and kept while the session lives, so a viewer is
 * never one more tmux client. Nothing here reads or stores what the terminal
 * prints: the audit log gets who opened and closed it, and nothing else.
 */
export class TerminalHub {
  private readonly terminals = new Map<string, SharedTerminal>();
  private readonly records = new WeakMap<TerminalViewer, ViewerRecord>();
  private readonly registry: ViewerRegistry;
  private sweepTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: TerminalHubOptions) {
    this.registry = new ViewerRegistry(options.sessions, options.maxViewers);
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, options.sweepMs ?? 5000);
    this.sweepTimer.unref();
  }

  /** Viewers of a session now, for tests. */
  viewerCount(sessionId: string): number {
    return this.registry.count(sessionId);
  }

  /** Total open terminal viewers across all active terminals. */
  totalViewers(): number {
    let total = 0;
    for (const terminal of this.terminals.values()) {
      total += terminal.viewerCount;
    }
    return total;
  }

  /** The session ids that have a terminal, for tests. */
  terminalIds(): string[] {
    return [...this.terminals.keys()];
  }

  async open(request: OpenRequest): Promise<OpenOutcome> {
    if (this.closed) {
      return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
    }
    const { sessionId } = request;
    if (!isSessionId(sessionId)) {
      return { ok: false, code: CLOSE_NOT_FOUND, reason: "no such session" };
    }
    const before = this.options.sessions.get(sessionId);
    // A chat session has no tmux session to attach to: its socket is /ws/chat.
    if (before === undefined || before.kind === "chat") {
      return { ok: false, code: CLOSE_NOT_FOUND, reason: "no such session" };
    }
    // A session that already runs, with no PTY in this process, was found
    // running after a restart (or ran with nobody watching): its history is
    // only in tmux. One that waits for its first viewer is new.
    const rediscovered =
      (before.status === "running" || before.status === "waiting") &&
      !this.terminals.has(sessionId);

    const attached = await this.registry.attach(sessionId);
    if (!attached.ok) {
      return refusal(attached.status, attached.error);
    }
    const { lease } = attached;
    if (this.closed) {
      lease.release();
      return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
    }
    if (request.cancelled?.()) {
      lease.release();
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: "cancelled" };
    }

    let terminal = this.terminals.get(sessionId);
    if (terminal === undefined || terminal.isEnded) {
      terminal = this.createTerminal(sessionId, rediscovered);
      this.terminals.set(sessionId, terminal);
    }
    try {
      await terminal.start();
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the terminal could not be started");
      if (this.terminals.get(sessionId) === terminal) {
        this.terminals.delete(sessionId);
      }
      lease.release();
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: "terminal unavailable" };
    }
    if (this.closed) {
      lease.release();
      return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
    }
    if (request.cancelled?.()) {
      lease.release();
      return { ok: false, code: CLOSE_UNAVAILABLE, reason: "cancelled" };
    }
    if (terminal.isEnded) {
      lease.release();
      return { ok: false, code: TERMINAL_CLOSE_SESSION_ENDED, reason: "session ended" };
    }

    const viewer: TerminalViewer = {
      id: lease.id,
      sink: request.sink,
      replaying: false,
      replayBytes: 0,
      ...(request.onReplayFlushed === undefined
        ? {}
        : { onReplayFlushed: request.onReplayFlushed }),
    };
    this.records.set(viewer, {
      lease,
      deviceLabel: request.deviceLabel,
      peer: request.peer,
      sessionId,
    });
    this.options.audit({
      actor: `owner:${request.deviceLabel}`,
      peer: request.peer,
      action: "terminal.open",
      target: sessionId,
      result: "ok",
      detail: { session_id: sessionId, device_label: request.deviceLabel },
    });
    const shared = terminal;
    shared.join(viewer);
    return {
      ok: true,
      viewer: {
        id: viewer.id,
        binary: (data) => {
          shared.handleBinary(viewer.id, data);
        },
        message: (message) => {
          shared.handle(viewer.id, message);
        },
        leave: (reason) => {
          shared.leave(viewer.id, reason);
        },
        drop: (code, text, reason) => {
          shared.drop(viewer, code, text, reason);
        },
      },
    };
  }

  /** Ends every terminal and closes every viewer. */
  closeAll(): void {
    this.closed = true;
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const terminal of [...this.terminals.values()]) {
      terminal.dispose("shutdown");
    }
    this.terminals.clear();
  }

  /** Removes the terminals of sessions that ended. */
  sweep(): void {
    for (const [id, terminal] of [...this.terminals]) {
      const session = this.options.sessions.get(id);
      const over =
        session === undefined || session.status === "exited" || session.status === "ended";
      if (over) {
        terminal.dispose("session_ended");
      }
    }
  }

  private createTerminal(sessionId: string, rediscovered: boolean): SharedTerminal {
    const terminal: SharedTerminal = new SharedTerminal({
      name: sessionId,
      factory: this.options.factory,
      ringBytes: this.options.ringBytes,
      ...(rediscovered
        ? {
            seed: async () => seedBytes(await this.options.capture(sessionId)),
          }
        : {}),
      isSessionAlive: () => {
        const current = this.options.sessions.get(sessionId);
        return (
          current !== undefined && (current.status === "running" || current.status === "waiting")
        );
      },
      onLeave: (viewer, reason) => {
        this.left(viewer, reason);
      },
      onEnd: () => {
        if (this.terminals.get(sessionId) === terminal) {
          this.terminals.delete(sessionId);
        }
      },
      onFirstOutput: () => {
        this.options.onFirstOutput?.(sessionId);
      },
      ...(this.options.onInputToEcho === undefined
        ? {}
        : { onInputToEcho: this.options.onInputToEcho }),
      ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
    });
    return terminal;
  }

  private left(viewer: TerminalViewer, reason: LeaveReason): void {
    const record = this.records.get(viewer);
    if (record === undefined) {
      return;
    }
    this.records.delete(viewer);
    record.lease.release();
    this.options.audit({
      actor: `owner:${record.deviceLabel}`,
      peer: record.peer,
      action: "terminal.close",
      target: record.sessionId,
      result: "ok",
      detail: {
        session_id: record.sessionId,
        device_label: record.deviceLabel,
        reason: plain(reason),
      },
    });
  }
}

function refusal(status: number, error: string): OpenOutcome {
  if (status === 429) {
    return { ok: false, code: CLOSE_TOO_MANY, reason: "too many viewers" };
  }
  if (status === 404) {
    return { ok: false, code: CLOSE_NOT_FOUND, reason: "no such session" };
  }
  if (status === 409) {
    return { ok: false, code: TERMINAL_CLOSE_SESSION_ENDED, reason: plain(error) };
  }
  return { ok: false, code: CLOSE_UNAVAILABLE, reason: plain(error) };
}

/** The pane text as terminal bytes: lines end in CR LF, and the colors are reset after it. */
export function seedBytes(text: string): Uint8Array | undefined {
  const trimmed = text.replace(/(?:\r?\n)+$/, "");
  if (trimmed === "") {
    return undefined;
  }
  return Buffer.from(`${trimmed.replace(/\r?\n/g, "\r\n")}\u001b[0m\r\n`, "utf8");
}
