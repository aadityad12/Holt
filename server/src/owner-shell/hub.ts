/**
 * The one owner shell: a PTY attached to the owner's tmux session, shared by
 * every viewer, made for the first one and dropped with the last, so Holt holds
 * nothing of the owner's screen while nobody looks. The shell itself lives in
 * tmux and goes on. Nothing here reads or stores what it prints: the audit log
 * gets who opened and closed it, and nothing else.
 */
import {
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SHUTDOWN,
  TERMINAL_MAX_VIEWERS,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { OpenOutcome } from "../terminal/hub.js";
import type { PtyFactory } from "../terminal/pty.js";
import {
  SharedTerminal,
  type LeaveReason,
  type TerminalViewer,
  type ViewerSink,
} from "../terminal/shared-terminal.js";

export const OWNER_SHELL_TMUX_SESSION = "owner-shell";

const CLOSE_TOO_MANY = 4429;
const CLOSE_UNAVAILABLE = 1011;

export interface OwnerShellHubOptions {
  factory: PtyFactory;
  audit: AuditFn;
  /** The Linux user the shell runs as, for the audit rows. */
  unixUser: string;
  ringBytes: number;
  maxViewers?: number;
  logger?: { warn: (fields: object, message: string) => void };
}

export interface OwnerShellOpenRequest {
  sink: ViewerSink;
  deviceLabel: string;
  peer: string;
  /** What the viewer's checks were made for, for the audit row. */
  sessionId: string | null;
  repo: string | null;
  cancelled?: () => boolean;
}

interface ViewerRecord {
  deviceLabel: string;
  peer: string;
}

export class OwnerShellHub {
  private terminal: SharedTerminal | undefined;
  private readonly records = new WeakMap<TerminalViewer, ViewerRecord>();
  /** Viewers that hold a place: joined, or still on the way. */
  private places = 0;
  private opening = 0;
  private counter = 0;
  private closed = false;

  constructor(private readonly options: OwnerShellHubOptions) {}

  /** Viewers now, for tests. */
  get viewerCount(): number {
    return this.places;
  }

  async open(request: OwnerShellOpenRequest): Promise<OpenOutcome> {
    if (this.closed) {
      return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
    }
    // The place is taken before the first wait, so six at once cannot all pass.
    if (this.places >= (this.options.maxViewers ?? TERMINAL_MAX_VIEWERS)) {
      return { ok: false, code: CLOSE_TOO_MANY, reason: "too many viewers" };
    }
    this.places += 1;
    this.opening += 1;
    let joined = false;
    try {
      const terminal = (this.terminal ??= this.createTerminal());
      try {
        await terminal.start();
      } catch (error) {
        this.options.logger?.warn({ err: error }, "the owner shell could not be started");
        this.forget(terminal);
        return { ok: false, code: CLOSE_UNAVAILABLE, reason: "owner shell unavailable" };
      }
      if (this.closed) {
        return { ok: false, code: TERMINAL_CLOSE_SHUTDOWN, reason: "shutdown" };
      }
      if (request.cancelled?.()) {
        return { ok: false, code: CLOSE_UNAVAILABLE, reason: "cancelled" };
      }
      if (terminal.isEnded) {
        return { ok: false, code: TERMINAL_CLOSE_SESSION_ENDED, reason: "the shell ended" };
      }
      // No record, no shell.
      const recorded = this.options.audit({
        actor: `owner:${request.deviceLabel}`,
        peer: request.peer,
        action: "owner_shell.open",
        target: request.repo ?? this.options.unixUser,
        result: "ok",
        detail: {
          device_label: request.deviceLabel,
          unix_user: this.options.unixUser,
          ...(request.sessionId === null ? {} : { session_id: request.sessionId }),
          ...(request.repo === null ? {} : { repo: request.repo }),
        },
      });
      if (!recorded.ok) {
        return { ok: false, code: CLOSE_UNAVAILABLE, reason: "cannot be recorded" };
      }
      this.counter += 1;
      const viewer: TerminalViewer = {
        id: `owner-${this.counter}`,
        sink: request.sink,
        replaying: false,
        replayBytes: 0,
      };
      this.records.set(viewer, { deviceLabel: request.deviceLabel, peer: request.peer });
      joined = true;
      terminal.join(viewer);
      return {
        ok: true,
        viewer: {
          id: viewer.id,
          binary: (data) => {
            terminal.handleBinary(viewer.id, data);
          },
          message: (message) => {
            terminal.handle(viewer.id, message);
          },
          leave: (reason) => {
            terminal.leave(viewer.id, reason);
          },
          drop: (code, text, reason) => {
            terminal.drop(viewer, code, text, reason);
          },
        },
      };
    } finally {
      this.opening -= 1;
      // A viewer that joined gives its place back when it leaves.
      if (!joined) this.places -= 1;
      this.dropIfUnwatched();
    }
  }

  /** Closes every viewer and the PTY. The owner's tmux server is left alone. */
  closeAll(): void {
    this.closed = true;
    this.terminal?.dispose("shutdown");
    this.terminal = undefined;
  }

  private createTerminal(): SharedTerminal {
    const terminal: SharedTerminal = new SharedTerminal({
      name: OWNER_SHELL_TMUX_SESSION,
      factory: this.options.factory,
      ringBytes: this.options.ringBytes,
      // An attach that ends is final: the viewer asks to open again, which
      // checks again. Reconnecting by itself could loop on a server that is down.
      onLeave: (viewer, reason) => {
        this.left(viewer, reason);
      },
      onEnd: () => {
        this.forget(terminal);
      },
      ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
    });
    return terminal;
  }

  private forget(terminal: SharedTerminal): void {
    if (this.terminal === terminal) {
      this.terminal = undefined;
    }
  }

  private dropIfUnwatched(): void {
    if (this.opening === 0 && this.terminal?.viewerCount === 0) {
      const terminal = this.terminal;
      this.terminal = undefined;
      terminal.dispose("closed");
    }
  }

  private left(viewer: TerminalViewer, reason: LeaveReason): void {
    const record = this.records.get(viewer);
    if (record === undefined) {
      return;
    }
    this.records.delete(viewer);
    this.places -= 1;
    this.options.audit({
      actor: `owner:${record.deviceLabel}`,
      peer: record.peer,
      action: "owner_shell.close",
      target: this.options.unixUser,
      result: "ok",
      detail: {
        device_label: record.deviceLabel,
        unix_user: this.options.unixUser,
        reason,
      },
    });
    this.dropIfUnwatched();
  }
}
