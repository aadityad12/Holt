import type { SessionDto } from "@holt/shared";
import type { PtyFactory, PtyHandle, PtySpawnOptions } from "../src/terminal/pty.js";
import type { ViewerSink } from "../src/terminal/shared-terminal.js";
import type { SessionOutcome } from "../src/sessions/manager.js";

/** A PTY with no process behind it: the test says what it prints. */
export class FakePty implements PtyHandle {
  private readonly dataListeners: ((data: Uint8Array) => void)[] = [];
  private readonly exitListeners: ((code: number | null) => void)[] = [];
  /** Every write, as bytes. */
  readonly written: Buffer[] = [];
  readonly resizes: [number, number][] = [];
  killed = false;

  onData(listener: (data: Uint8Array) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListeners.push(listener);
  }

  write(data: Uint8Array | string): void {
    this.written.push(typeof data === "string" ? Buffer.from(data) : Buffer.from(data));
  }

  resize(cols: number, rows: number): void {
    this.resizes.push([cols, rows]);
  }

  kill(): void {
    if (this.killed) {
      return;
    }
    this.killed = true;
    this.exit(null);
  }

  /** The process prints something. */
  print(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? Buffer.from(data) : data;
    for (const listener of this.dataListeners) {
      listener(bytes);
    }
  }

  /** The process ends. */
  exit(code: number | null): void {
    for (const listener of this.exitListeners.splice(0)) {
      listener(code);
    }
  }

  get input(): string {
    return Buffer.concat(this.written).toString("utf8");
  }
}

export class FakePtyFactory implements PtyFactory {
  readonly spawned: { options: PtySpawnOptions; pty: FakePty }[] = [];
  failWith: Error | undefined;

  spawn(options: PtySpawnOptions): Promise<PtyHandle> {
    if (this.failWith !== undefined) {
      return Promise.reject(this.failWith);
    }
    const pty = new FakePty();
    this.spawned.push({ options, pty });
    return Promise.resolve(pty);
  }

  /** The PTY of the latest spawn. */
  get last(): FakePty {
    const entry = this.spawned.at(-1);
    if (entry === undefined) {
      throw new Error("nothing was spawned");
    }
    return entry.pty;
  }
}

export type Frame =
  { kind: "text"; json: Record<string, unknown> } | { kind: "bytes"; data: Buffer };

/** A viewer's socket: records what is sent, in order. */
export class FakeSink implements ViewerSink {
  readonly frames: Frame[] = [];
  buffered = 0;
  closed: { code: number; reason: string } | undefined;

  sendText(text: string): void {
    this.frames.push({ kind: "text", json: JSON.parse(text) as Record<string, unknown> });
  }

  sendBinary(data: Uint8Array, flushed?: () => void): void {
    this.frames.push({ kind: "bytes", data: Buffer.from(data) });
    flushed?.();
  }

  bufferedAmount(): number {
    return this.buffered;
  }

  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
  }

  /** The frames as short words: `hello`, `reset`, or the bytes as text. */
  get script(): string[] {
    return this.frames.map((frame) => {
      if (frame.kind === "text") {
        return String(frame.json["type"]);
      }
      const text = frame.data.toString("utf8");
      return text === "\u001bc" ? "reset" : text;
    });
  }

  texts(type: string): Record<string, unknown>[] {
    return this.frames.flatMap((frame) =>
      frame.kind === "text" && frame.json["type"] === type ? [frame.json] : [],
    );
  }

  /** Everything printed to the viewer, after the reset. */
  get printed(): string {
    return this.frames
      .flatMap((frame) => (frame.kind === "bytes" ? [frame.data] : []))
      .map((data) => data.toString("utf8"))
      .join("")
      .replace("\u001bc", "");
  }
}

function dto(id: string, status: string): SessionDto {
  return { id, status, tmux_name: id, mode: "pair" } as unknown as SessionDto;
}

/** The part of the session manager the terminal uses, with no database. */
export class FakeViewerHost {
  readonly sessions = new Map<string, string>();
  readonly attached = new Map<string, Set<string>>();
  readonly attachCalls: [string, string][] = [];
  readonly detachCalls: [string, string][] = [];

  add(id: string, status = "running"): void {
    this.sessions.set(id, status);
  }

  get = (id: string): SessionDto | undefined => {
    const status = this.sessions.get(id);
    return status === undefined ? undefined : dto(id, status);
  };

  attachViewer = (id: string, viewer: string): Promise<SessionOutcome> => {
    this.attachCalls.push([id, viewer]);
    const status = this.sessions.get(id);
    if (status === undefined) {
      return Promise.resolve({ ok: false, status: 404, error: "no such session" });
    }
    if (status === "ended" || status === "exited") {
      return Promise.resolve({ ok: false, status: 409, error: "the session has ended" });
    }
    if (status === "pending_attach") {
      this.sessions.set(id, "running");
    }
    let set = this.attached.get(id);
    if (set === undefined) {
      set = new Set();
      this.attached.set(id, set);
    }
    set.add(viewer);
    return Promise.resolve({ ok: true, session: dto(id, this.sessions.get(id) ?? status) });
  };

  detachViewer = (id: string, viewer: string): void => {
    this.detachCalls.push([id, viewer]);
    this.attached.get(id)?.delete(viewer);
  };
}

export const SESSION = "holt-0a1b2c3d";
