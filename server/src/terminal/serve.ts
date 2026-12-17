/**
 * One viewer's WebSocket, whatever terminal it looks at: the protocol's
 * framing and limits, the heartbeat, and closing the socket when the sign-in
 * behind it ends.
 */
import {
  TERMINAL_CLOSE_IDLE,
  TERMINAL_CLOSE_SIGNED_OUT,
  TERMINAL_MAX_INPUT_BYTES,
  terminalClientMessageSchema,
  type TerminalServerMessage,
} from "@holt/shared";
import type { FastifyRequest } from "fastify";
import type { RawData, WebSocket } from "ws";
import { peerOf, sessionOf } from "../auth/rules.js";
import type { SessionConnections, SessionRow } from "../auth/sessions.js";
import type { OpenOutcome, OpenViewer } from "./hub.js";
import type { ViewerSink } from "./shared-terminal.js";

/** The server pings every viewer this often. */
export const PING_INTERVAL_MS = 20_000;
/** A viewer that sent nothing (not even an answer to a ping) for this long is closed. */
export const IDLE_TIMEOUT_MS = 60_000;
/** A viewer that does not read gets this long to take its close frame before the socket is cut. */
const CLOSE_GRACE_MS = 5000;
const MAX_BAD_MESSAGES = 20;

/** The largest frame the WebSocket server reads. Longer ones close the connection (1009). */
export const TERMINAL_MAX_PAYLOAD = TERMINAL_MAX_INPUT_BYTES;

export interface Heartbeat {
  pingMs: number;
  idleMs: number;
}

/** What opening a terminal is told about the viewer. */
export interface ViewerRequest {
  session: SessionRow;
  sink: ViewerSink;
  peer: string;
  /** True once the socket is closing: nothing more should be opened for it. */
  cancelled: () => boolean;
}

export interface ServeViewerOptions {
  connections: SessionConnections;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: Heartbeat | undefined;
  open: (viewer: ViewerRequest) => Promise<OpenOutcome>;
  /** True once the sign-in may no longer watch, though it has not ended. Asked at every ping. */
  expired?: (session: SessionRow) => boolean;
}

function sinkOf(socket: WebSocket): ViewerSink {
  return {
    sendText(text) {
      if (socket.readyState === socket.OPEN) {
        socket.send(text);
      }
    },
    sendBinary(data, flushed) {
      if (socket.readyState === socket.OPEN) {
        socket.send(
          data,
          { binary: true },
          flushed === undefined
            ? undefined
            : (err) => {
                if (err == null) {
                  flushed();
                }
              },
        );
      }
    },
    bufferedAmount: () => socket.bufferedAmount,
    close(code, reason) {
      if (socket.readyState === socket.CLOSED) {
        return;
      }
      try {
        socket.close(code, reason);
      } catch {
        socket.terminate();
        return;
      }
      // A viewer that does not read would hold the socket open: cut it later.
      const timer = setTimeout(() => {
        socket.terminate();
      }, CLOSE_GRACE_MS);
      timer.unref();
      socket.once("close", () => {
        clearTimeout(timer);
      });
    },
  };
}

function send(socket: WebSocket, message: TerminalServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

/** Ties an accepted WebSocket of a signed-in request to the terminal `open` gives it. */
export function serveViewer(
  socket: WebSocket,
  request: FastifyRequest,
  options: ServeViewerOptions,
): void {
  const pingMs = options.heartbeat?.pingMs ?? PING_INTERVAL_MS;
  const idleMs = options.heartbeat?.idleMs ?? IDLE_TIMEOUT_MS;
  const session = sessionOf(request);
  if (session === undefined) {
    // The rules put the session there; without it nothing may go on.
    socket.close(1008, "not signed in");
    return;
  }
  let viewer: OpenViewer | undefined;
  let closed = false;
  let closingReason: "closed" | "signed_out" | "idle" | undefined;
  let lastSeen = Date.now();
  const sink = sinkOf(socket);

  const end = (reason: "signed_out" | "idle", code: number, text: string): void => {
    closingReason ??= reason;
    if (viewer !== undefined) {
      viewer.drop(code, text, reason);
    } else {
      sink.close(code, text);
    }
  };
  const untrack = options.connections.track(session.id, {
    close: () => {
      end("signed_out", TERMINAL_CLOSE_SIGNED_OUT, "signed out");
    },
  });
  const timer = setInterval(() => {
    if (Date.now() - lastSeen >= idleMs) {
      end("idle", TERMINAL_CLOSE_IDLE, "idle");
      return;
    }
    if (options.expired?.(session) === true) {
      end("signed_out", TERMINAL_CLOSE_SIGNED_OUT, "sign-in too old");
      return;
    }
    if (socket.readyState === socket.OPEN) {
      socket.ping();
    }
  }, pingMs);
  timer.unref();

  socket.on("pong", () => {
    lastSeen = Date.now();
  });
  let bad = 0;
  socket.on("message", (data: RawData, isBinary: boolean) => {
    lastSeen = Date.now();
    // Nothing is accepted before the hello went out.
    if (viewer === undefined) {
      return;
    }
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : data;
    if (bytes.length > TERMINAL_MAX_INPUT_BYTES) {
      viewer.drop(1009, "frame too big", "too_big");
      return;
    }
    if (isBinary) {
      viewer.binary(bytes);
      return;
    }
    let parsed: ReturnType<typeof terminalClientMessageSchema.safeParse>;
    try {
      parsed = terminalClientMessageSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    } catch {
      parsed = terminalClientMessageSchema.safeParse(undefined);
    }
    if (!parsed.success) {
      bad += 1;
      send(socket, { type: "error", reason: "bad_message" });
      if (bad >= MAX_BAD_MESSAGES) {
        viewer.drop(1008, "bad messages", "closed");
      }
      return;
    }
    viewer.message(parsed.data);
  });
  const finish = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    closingReason ??= "closed";
    clearInterval(timer);
    untrack();
    viewer?.leave("closed");
  };
  socket.on("close", finish);
  socket.on("error", () => {
    // The close event follows.
    socket.terminate();
  });

  void (async () => {
    try {
      const outcome = await options.open({
        session,
        sink,
        peer: peerOf(request),
        cancelled: () => closingReason !== undefined,
      });
      if (closingReason !== undefined) {
        if (outcome.ok) outcome.viewer.leave(closingReason);
        return;
      }
      if (!outcome.ok) {
        send(socket, { type: "error", reason: outcome.reason });
        sink.close(outcome.code, outcome.reason);
        return;
      }
      viewer = outcome.viewer;
    } catch (error) {
      request.log.warn({ err: error }, "the terminal could not be opened");
      sink.close(1011, "terminal unavailable");
    }
  })();
}
