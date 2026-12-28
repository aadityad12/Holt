import {
  clampTerminalSize,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SHUTDOWN,
  TERMINAL_CLOSE_TOO_SLOW,
  TERMINAL_MAX_INPUT_BYTES,
  TERMINAL_MIN_COLS,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from "@holt/shared";
import type { PtyFactory, PtyHandle } from "./pty.js";
import { TerminalRing } from "./ring.js";

/** A viewer's socket, as the terminal sees it. The route wraps a WebSocket in it. */
export interface ViewerSink {
  sendText(text: string): void;
  /** `flushed` runs when the frame has left for the network. */
  sendBinary(data: Uint8Array, flushed?: () => void): void;
  /** Bytes queued for the viewer and not yet sent. */
  bufferedAmount(): number;
  close(code: number, reason: string): void;
}

export interface TerminalViewer {
  /** Unique among the viewers of the session. */
  readonly id: string;
  readonly sink: ViewerSink;
  /** True while the replay of the history is still on its way. */
  replaying: boolean;
  replayBytes: number;
  /** Called once when initial hello + replay bytes have flushed to the socket. */
  onReplayFlushed?: (() => void) | undefined;
}

/** Why a viewer left. Recorded in the audit log, so a short word. */
export type LeaveReason =
  "closed" | "slow" | "too_big" | "idle" | "detached" | "session_ended" | "shutdown" | "signed_out";

export const SLOW_VIEWER_BYTES = 1024 * 1024;
/** The history goes out in frames of this size. */
export const REPLAY_FRAME_BYTES = 64 * 1024;
/** The pause between making the terminal narrower and back again, so the program sees two sizes. */
export const NUDGE_RESTORE_MS = 60;
/** The terminal starts at this size, until the controller sends its own. */
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** Full reset: clears the screen, the modes and the scrollback of the viewer's terminal. */
export const RESET_SEQUENCE = "\u001bc";

export interface SharedTerminalOptions {
  name: string;
  factory: PtyFactory;
  ringBytes: number;
  /** The text to put in the history before the PTY starts (`agentctl capture`). */
  seed?: () => Promise<Uint8Array | undefined>;
  /** Returns true when the backing session is still alive after a PTY detach. */
  isSessionAlive?: () => boolean;
  /** Called for every viewer that goes, whoever ended it. */
  onLeave: (viewer: TerminalViewer, reason: LeaveReason) => void;
  /** Called once when the PTY has ended or the terminal was disposed. */
  onEnd: () => void;
  /** Called once when the PTY produces its first non-empty output chunk. */
  onFirstOutput?: () => void;
  /** Called when an output chunk arrives after an input chunk was written to the PTY. */
  onInputToEcho?: (durationSeconds: number) => void;
  logger?: { warn: (fields: object, message: string) => void };
}

/**
 * One PTY per session, shared by every viewer. The history is kept in a ring of
 * bytes; a viewer that joins gets `hello`, a reset, the history and then the
 * live bytes, all queued in one go so nothing can come between them. The
 * controller (one viewer at a time) sets the size.
 */
export class SharedTerminal {
  readonly ring: TerminalRing;
  cols = DEFAULT_COLS;
  rows = DEFAULT_ROWS;
  private controller: string | undefined;
  private readonly viewers = new Map<string, TerminalViewer>();
  private pty: PtyHandle | undefined;
  private starting: Promise<void> | undefined;
  private nudgeTimer: NodeJS.Timeout | undefined;
  private ended = false;
  private sawFirstOutput = false;
  private pendingInputAtNs: bigint | undefined;

  constructor(private readonly options: SharedTerminalOptions) {
    this.ring = new TerminalRing(options.ringBytes);
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  get controllerId(): string | undefined {
    return this.controller;
  }

  get hasPty(): boolean {
    return this.pty !== undefined;
  }

  /** Starts the PTY when it is not running yet. Concurrent calls share one start. */
  start(): Promise<void> {
    this.starting ??= this.startPty();
    return this.starting;
  }

  private async startPty(): Promise<void> {
    if (this.options.seed !== undefined && this.ring.seq === 0) {
      try {
        const seed = await this.options.seed();
        if (seed !== undefined && seed.length > 0) {
          this.ring.append(seed);
        }
      } catch (error) {
        this.options.logger?.warn({ err: error }, "the terminal history could not be captured");
      }
    }
    if (this.ended) return;
    const pty = await this.options.factory.spawn({
      name: this.options.name,
      cols: this.cols,
      rows: this.rows,
    });
    if (this.ended) {
      pty.kill();
      return;
    }
    this.pty = pty;
    pty.onData((data) => {
      this.output(data);
    });
    pty.onExit(() => {
      if (this.pty === pty) {
        this.pty = undefined;
      }
      if (this.options.isSessionAlive?.()) {
        // The attach client detached while the tmux session still runs; close
        // with a retryable code so viewers reconnect and spawn a fresh attach.
        this.end("detached", 1012);
      } else {
        this.end("session_ended", TERMINAL_CLOSE_SESSION_ENDED);
      }
    });
  }

  /** Adds a viewer and sends it the start of the stream. Call after `start()` has resolved. */
  join(viewer: TerminalViewer): void {
    if (this.ended) {
      viewer.sink.close(TERMINAL_CLOSE_SESSION_ENDED, "session ended");
      this.options.onLeave(viewer, "session_ended");
      return;
    }
    this.controller ??= viewer.id;
    this.viewers.set(viewer.id, viewer);
    const slices = this.ring.slices();
    const totalBytes = this.ring.size;
    this.send(viewer, {
      type: "hello",
      cols: this.cols,
      rows: this.rows,
      controller: this.controller === viewer.id,
      seq: this.ring.seq,
      wrapped: this.ring.wrapped,
    });
    viewer.replayBytes = totalBytes;
    viewer.replaying = totalBytes > 0;
    const onReplayDone = (): void => {
      viewer.replaying = false;
      viewer.onReplayFlushed?.();
    };
    viewer.sink.sendBinary(
      Buffer.from(RESET_SEQUENCE),
      totalBytes === 0 ? onReplayDone : undefined,
    );
    let sent = 0;
    for (const slice of slices) {
      for (let offset = 0; offset < slice.length; offset += REPLAY_FRAME_BYTES) {
        const frame = slice.subarray(offset, offset + REPLAY_FRAME_BYTES);
        sent += frame.length;
        const last = sent >= totalBytes;
        viewer.sink.sendBinary(frame, last ? onReplayDone : undefined);
      }
    }
    // The history was cut: a full-screen program has to draw itself again.
    if (this.ring.wrapped) {
      this.nudge();
    }
  }

  /** Removes a viewer. Fine when it is gone already. */
  leave(id: string, reason: LeaveReason): void {
    const viewer = this.viewers.get(id);
    if (viewer === undefined) {
      return;
    }
    this.viewers.delete(id);
    if (this.controller === id) {
      // Nobody takes over by themselves: the next viewer to claim it, or to join, does.
      this.controller = undefined;
    }
    this.options.onLeave(viewer, reason);
  }

  /** A control message of a viewer (already parsed and valid). */
  handle(id: string, message: TerminalClientMessage): void {
    const viewer = this.viewers.get(id);
    if (viewer === undefined) {
      return;
    }
    switch (message.type) {
      case "input": {
        if (Buffer.byteLength(message.data, "utf8") > TERMINAL_MAX_INPUT_BYTES) {
          this.drop(viewer, 1009, "frame too big", "too_big");
          return;
        }
        this.writePty(message.data);
        return;
      }
      case "resize": {
        if (this.controller !== id) {
          return;
        }
        this.resize(message.cols, message.rows, id);
        return;
      }
      case "claim_control": {
        this.claim(viewer);
        return;
      }
      case "redraw": {
        this.nudge();
        return;
      }
      case "ping": {
        this.send(viewer, { type: "pong" });
        return;
      }
      case "pong": {
        return;
      }
    }
  }

  /** Keyboard bytes of a viewer, as a binary frame. */
  handleBinary(id: string, data: Uint8Array): void {
    const viewer = this.viewers.get(id);
    if (viewer === undefined) {
      return;
    }
    if (data.length > TERMINAL_MAX_INPUT_BYTES) {
      this.drop(viewer, 1009, "frame too big", "too_big");
      return;
    }
    this.writePty(data);
  }

  private writePty(data: string | Uint8Array): void {
    const pty = this.pty;
    if (pty === undefined || this.ended) {
      return;
    }
    if (data.length > 0 && this.pendingInputAtNs === undefined) {
      this.pendingInputAtNs = process.hrtime.bigint();
    }
    pty.write(data);
  }

  /** Ends the terminal: the PTY is killed and every viewer is closed. Does not touch tmux. */
  dispose(reason: LeaveReason = "shutdown"): void {
    this.end(
      reason,
      reason === "shutdown" ? TERMINAL_CLOSE_SHUTDOWN : TERMINAL_CLOSE_SESSION_ENDED,
    );
  }

  /** Closes a viewer with a code and forgets it. */
  drop(viewer: TerminalViewer, code: number, text: string, reason: LeaveReason): void {
    this.leave(viewer.id, reason);
    try {
      viewer.sink.close(code, text);
    } catch {
      // The socket is gone already.
    }
  }

  private claim(viewer: TerminalViewer): void {
    if (this.controller === viewer.id) {
      this.send(viewer, { type: "controller", controller: true });
      return;
    }
    const previous = this.controller === undefined ? undefined : this.viewers.get(this.controller);
    this.controller = viewer.id;
    if (previous !== undefined) {
      this.send(previous, { type: "controller", controller: false });
    }
    this.send(viewer, { type: "controller", controller: true });
  }

  private resize(cols: number, rows: number, from: string): void {
    const size = clampTerminalSize(cols, rows);
    if (size.cols === this.cols && size.rows === this.rows) {
      return;
    }
    this.cols = size.cols;
    this.rows = size.rows;
    this.pty?.resize(size.cols, size.rows);
    for (const other of [...this.viewers.values()]) {
      if (other.id !== from) {
        this.send(other, { type: "size", cols: size.cols, rows: size.rows });
      }
    }
  }

  /**
   * Makes the program redraw: one column narrower, then back. The program gets
   * two window changes with a pause between them, so it cannot see only the end.
   */
  private nudge(): void {
    const pty = this.pty;
    if (pty === undefined || this.nudgeTimer !== undefined) {
      return;
    }
    const narrower = this.cols > TERMINAL_MIN_COLS ? this.cols - 1 : this.cols + 1;
    pty.resize(narrower, this.rows);
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = undefined;
      this.pty?.resize(this.cols, this.rows);
    }, NUDGE_RESTORE_MS);
    this.nudgeTimer.unref();
  }

  private output(data: Uint8Array): void {
    if (this.ended) {
      return;
    }
    if (data.length > 0) {
      const nowNs = process.hrtime.bigint();
      if (!this.sawFirstOutput) {
        this.sawFirstOutput = true;
        this.options.onFirstOutput?.();
      }
      if (this.pendingInputAtNs !== undefined) {
        const durationSeconds = Math.max(0, Number(nowNs - this.pendingInputAtNs) / 1e9);
        this.pendingInputAtNs = undefined;
        this.options.onInputToEcho?.(durationSeconds);
      }
    }
    this.ring.append(data);
    for (const viewer of [...this.viewers.values()]) {
      viewer.sink.sendBinary(data);
      const allowed = SLOW_VIEWER_BYTES + (viewer.replaying ? viewer.replayBytes : 0);
      if (viewer.sink.bufferedAmount() > allowed) {
        // One slow viewer is cut off; the others got the bytes already.
        this.drop(viewer, TERMINAL_CLOSE_TOO_SLOW, "too slow", "slow");
      }
    }
  }

  private send(viewer: TerminalViewer, message: TerminalServerMessage): void {
    viewer.sink.sendText(JSON.stringify(message));
  }

  private end(reason: LeaveReason, code: number): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.pendingInputAtNs = undefined;
    if (this.nudgeTimer !== undefined) {
      clearTimeout(this.nudgeTimer);
      this.nudgeTimer = undefined;
    }
    const pty = this.pty;
    this.pty = undefined;
    for (const viewer of [...this.viewers.values()]) {
      try {
        this.send(viewer, { type: "status", state: "closed", reason });
      } catch {
        // Closing follows.
      }
      const closeReason =
        reason === "shutdown"
          ? "server stopping"
          : reason === "detached"
            ? "detached"
            : "session ended";
      this.drop(viewer, code, closeReason, reason);
    }
    try {
      pty?.kill();
    } catch {
      // Already gone.
    }
    this.options.onEnd();
  }
}
