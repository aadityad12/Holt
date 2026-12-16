import {
  TERMINAL_CLOSE_IDLE,
  TERMINAL_CLOSE_SIGNED_OUT,
  TERMINAL_MAX_INPUT_BYTES,
  terminalClientMessageSchema,
  type TerminalServerMessage,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import type { RawData, WebSocket } from "ws";
import { peerOf, sessionOf } from "../auth/rules.js";
import type { SessionConnections } from "../auth/sessions.js";
import type { OpenViewer, TerminalHub } from "./hub.js";
import type { ViewerSink } from "./shared-terminal.js";

/** The server pings every viewer this often. */
export const PING_INTERVAL_MS = 20_000;
/** A viewer that sent nothing (not even an answer to a ping) for this long is closed. */
export const IDLE_TIMEOUT_MS = 60_000;
/** A viewer that does not read gets this long to take its close frame before the socket is cut. */
const CLOSE_GRACE_MS = 5000;
const MAX_BAD_MESSAGES = 20;

export interface TerminalServices {
  hub: TerminalHub;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: { pingMs: number; idleMs: number };
  /** Called once per viewer when initial hello + replay bytes have flushed to the socket. */
  onReconnectReplay?: (durationSeconds: number) => void;
}

/** The largest frame the WebSocket server reads. Longer ones close the connection (1009). */
export const TERMINAL_MAX_PAYLOAD = TERMINAL_MAX_INPUT_BYTES;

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

/**
 * `GET /ws/terminal/:sessionId`. The route is behind the same request rules as
 * every other (identity, Origin, session cookie), which run before the
 * upgrade: 401 without a cookie, 403 for a wrong Origin or a stranger. Nothing
 * is read from the query string (a `token=` in it does nothing).
 */
export function registerTerminalRoute(
  scope: FastifyInstance,
  deps: TerminalServices & { connections: SessionConnections },
): void {
  const pingMs = deps.heartbeat?.pingMs ?? PING_INTERVAL_MS;
  const idleMs = deps.heartbeat?.idleMs ?? IDLE_TIMEOUT_MS;
  scope.get<{ Params: { sessionId: string } }>(
    "/terminal/:sessionId",
    { websocket: true, config: { auditRefusals: true } },
    (socket, request) => {
      const connectedAtNs = process.hrtime.bigint();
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

      const untrack = deps.connections.track(session.id, {
        close: () => {
          closingReason ??= "signed_out";
          if (viewer !== undefined) {
            viewer.drop(TERMINAL_CLOSE_SIGNED_OUT, "signed out", "signed_out");
          } else {
            sink.close(TERMINAL_CLOSE_SIGNED_OUT, "signed out");
          }
        },
      });
      const timer = setInterval(() => {
        if (Date.now() - lastSeen >= idleMs) {
          closingReason ??= "idle";
          if (viewer !== undefined) {
            viewer.drop(TERMINAL_CLOSE_IDLE, "idle", "idle");
          } else {
            sink.close(TERMINAL_CLOSE_IDLE, "idle");
          }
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
          const outcome = await deps.hub.open({
            sessionId: request.params.sessionId,
            sink,
            deviceLabel: session.device_label,
            peer: peerOf(request),
            cancelled: () => closingReason !== undefined,
            ...(deps.onReconnectReplay === undefined
              ? {}
              : {
                  onReplayFlushed: () => {
                    const durationSeconds = Math.max(
                      0,
                      Number(process.hrtime.bigint() - connectedAtNs) / 1e9,
                    );
                    deps.onReconnectReplay?.(durationSeconds);
                  },
                }),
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
    },
  );
}
