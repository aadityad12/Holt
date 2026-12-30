import {
  chatPath,
  chatServerMessageSchema,
  TERMINAL_CLOSE_REFUSED,
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SIGNED_OUT,
  type ChatClientMessage,
  type ChatServerMessage,
} from "@holt/shared";
import {
  reconnectDelaySeconds,
  socketUrl,
  type ConnectionStatus,
  type SocketLike,
  type TimerApi,
} from "../terminal/connection.js";

export { chatPath, socketUrl };

/** Close codes after which another try cannot work: the session ended, the sign-in is gone, or a check refused. */
const FINAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  TERMINAL_CLOSE_SESSION_ENDED,
  TERMINAL_CLOSE_SIGNED_OUT,
  TERMINAL_CLOSE_REFUSED,
  4404,
  4429,
]);

export interface ChatConnectionOptions {
  /** `/ws/chat/<id>` on this origin, as `socketUrl` makes it. */
  url: string;
  socketFactory?: (url: string) => SocketLike;
  timers?: TimerApi;
  onStatus: (
    status: ConnectionStatus,
    detail: { attempt: number; retryInSeconds?: number; closeCode?: number },
  ) => void;
  onMessage: (message: ChatServerMessage) => void;
}

/**
 * One viewer's connection to a chat session. When it drops it tries again after
 * 1, 2, 4, 8 and then every 10 seconds. A new connection gets the whole history
 * again as one `replay`, so the owner of this object replaces what it shows then.
 */
export class ChatConnection {
  private socket: SocketLike | undefined;
  private attempt = 0;
  private retryTimer: unknown;
  private stopped = false;
  private readonly timers: TimerApi;

  constructor(private readonly options: ChatConnectionOptions) {
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => {
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
  }

  connect(): void {
    this.stopped = false;
    if (this.retryTimer !== undefined) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const existing = this.socket;
    this.socket = undefined;
    if (existing !== undefined) {
      existing.onopen = existing.onmessage = existing.onclose = existing.onerror = null;
      try {
        existing.close(1000, "reconnect");
      } catch {
        // Already closed.
      }
    }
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
    return this.socket?.readyState === 1;
  }

  /** False when there is no connection to send on. */
  send(message: ChatClientMessage): boolean {
    if (!this.isOpen) {
      return false;
    }
    this.socket?.send(JSON.stringify(message));
    return true;
  }

  private open(): void {
    const socket = (this.options.socketFactory ?? defaultSocket)(this.options.url);
    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.socket !== socket || typeof event.data !== "string") {
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(event.data);
      } catch {
        return;
      }
      const parsed = chatServerMessageSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }
      if (parsed.data.type === "replay") {
        // The server answered: the next drop starts the waits from the beginning.
        this.attempt = 0;
        this.options.onStatus("connected", { attempt: 0 });
      }
      this.options.onMessage(parsed.data);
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
