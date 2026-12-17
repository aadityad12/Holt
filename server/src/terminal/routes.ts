import type { FastifyInstance } from "fastify";
import type { SessionConnections } from "../auth/sessions.js";
import type { TerminalHub } from "./hub.js";
import { serveViewer, type Heartbeat } from "./serve.js";

export { IDLE_TIMEOUT_MS, PING_INTERVAL_MS, TERMINAL_MAX_PAYLOAD } from "./serve.js";

export interface TerminalServices {
  hub: TerminalHub;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: Heartbeat;
  /** Called once per viewer when initial hello + replay bytes have flushed to the socket. */
  onReconnectReplay?: (durationSeconds: number) => void;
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
  scope.get<{ Params: { sessionId: string } }>(
    "/terminal/:sessionId",
    { websocket: true, config: { auditRefusals: true } },
    (socket, request) => {
      const connectedAtNs = process.hrtime.bigint();
      serveViewer(socket, request, {
        connections: deps.connections,
        heartbeat: deps.heartbeat,
        open: ({ session, sink, peer, cancelled }) =>
          deps.hub.open({
            sessionId: request.params.sessionId,
            sink,
            deviceLabel: session.device_label,
            peer,
            cancelled,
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
          }),
      });
    },
  );
}
