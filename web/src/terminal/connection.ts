import {
  TERMINAL_CLOSE_REFUSED,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SIGNED_OUT,
  terminalServerMessageSchema,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from "@holt/shared";

export type ConnectionStatus = "connected" | "reconnecting" | "disconnected";

/** Seconds to wait before the next try: 1, 2, 4, 8, then 10 for ever. */
export function reconnectDelaySeconds(attempt: number): number {
  return Math.min(10, 2 ** Math.max(0, attempt));
}

/** What the connection needs of a WebSocket, so a test can bring its own. */
export interface SocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export interface TimerApi {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface TerminalConnectionOptions {
  /** `/ws/terminal/<id>` or `/ws/owner-shell` on this origin. */
  url: string;
  socketFactory?: (url: string) => SocketLike;
  timers?: TimerApi;
  onStatus: (
    status: ConnectionStatus,
    detail?: { attempt: number; retryInSeconds?: number; closeCode?: number },
  ) => void;
  /** Terminal bytes, in order. */
  onBytes: (data: Uint8Array) => void;
  onMessage: (message: TerminalServerMessage) => void;
}

const OPEN = 1;
/** Close codes after which another try cannot work: the session or sign-in is gone, or a check refused. */
const FINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SIGNED_OUT,
  TERMINAL_CLOSE_REFUSED,
  4404,
]);

/** The path of an agent session's terminal. */
export function terminalPath(sessionId: string): string {
  return `/ws/terminal/${encodeURIComponent(sessionId)}`;
}

/** A path of this origin: `wss://` for an `https://` page, `ws://` otherwise. */
export function socketUrl(path: string, location: Pick<Location, "protocol" | "host">): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${path}`;
}

export function terminalUrl(
  sessionId: string,
  location: Pick<Location, "protocol" | "host">,
): string {
  return socketUrl(terminalPath(sessionId), location);
}

/**
 * One viewer's connection to the shared terminal. When it drops it tries
 * again after 1, 2, 4, 8 and then every 10 seconds, and says so
 * (`reconnecting`). A new connection gets the history again from the server,
 * so the owner of this object resets the screen on every `hello`.
 */
export class TerminalConnection {
  private socket: SocketLike | undefined;
  private attempt = 0;
  private retryTimer: unknown;
  private stopped = false;
  private readonly timers: TimerApi;

  constructor(private readonly options: TerminalConnectionOptions) {
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => {
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
  }

  connect(): void {
    this.stopped = false;
    this.open();
  }

  /** Ends the connection for good. */
  close(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const socket = this.socket;
    this.socket = undefined;
    if (socket !== undefined) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try {
        socket.close(1000, "closed");
      } catch {
        // Already closed.
      }
    }
  }

  get isOpen(): boolean {
    return this.socket?.readyState === OPEN;
  }

  sendMessage(message: TerminalClientMessage): void {
    if (this.isOpen) {
      this.socket?.send(JSON.stringify(message));
    }
  }

  /** Keyboard bytes, as a binary frame. Dropped while there is no connection. */
  sendBytes(data: Uint8Array): void {
    if (this.isOpen) {
      this.socket?.send(data);
    }
  }

  private open(): void {
    const socket = (this.options.socketFactory ?? defaultSocket)(this.options.url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.socket !== socket) {
        return;
      }
      this.receive(event.data);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = undefined;
      if (this.stopped || FINAL_CLOSE_CODES.has(event.code)) {
        this.stopped = true;
        this.options.onStatus("disconnected", { attempt: this.attempt, closeCode: event.code });
        return;
      }
      this.scheduleRetry();
    };
    socket.onerror = () => {
      // The close event follows and decides.
    };
  }

  private receive(data: unknown): void {
    if (typeof data === "string") {
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const parsed = terminalServerMessageSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }
      if (parsed.data.type === "hello") {
        // The server answered: the next drop starts the waits from the beginning.
        this.attempt = 0;
        this.options.onStatus("connected", { attempt: 0 });
      }
      this.options.onMessage(parsed.data);
      return;
    }
    if (
      data instanceof ArrayBuffer ||
      (typeof data === "object" &&
        data !== null &&
        Object.prototype.toString.call(data) === "[object ArrayBuffer]")
    ) {
      this.options.onBytes(new Uint8Array(data as ArrayBuffer));
    } else if (ArrayBuffer.isView(data)) {
      this.options.onBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }

  private scheduleRetry(): void {
    const seconds = reconnectDelaySeconds(this.attempt);
    this.attempt += 1;
    this.options.onStatus("reconnecting", { attempt: this.attempt, retryInSeconds: seconds });
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.stopped) {
        this.open();
      }
    }, seconds * 1000);
  }
}

function defaultSocket(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike;
}
