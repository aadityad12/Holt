import {
  CHAT_MAX_FRAME_BYTES,
  chatClientMessageSchema,
  chatModelChoiceSchema,
  chatModelsResponseSchema,
  TERMINAL_CLOSE_IDLE,
  TERMINAL_CLOSE_SIGNED_OUT,
  type ChatModelsResponse,
  type ChatServerMessage,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import type { RawData, WebSocket } from "ws";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { SessionConnections } from "../auth/sessions.js";
import { IDLE_TIMEOUT_MS, PING_INTERVAL_MS, type Heartbeat } from "../terminal/serve.js";
import type { ViewerSink } from "../terminal/shared-terminal.js";
import type { ChatService, ChatViewer } from "./service.js";

/** A viewer that does not read gets this long to take its close frame before the socket is cut. */
const CLOSE_GRACE_MS = 5000;
const MAX_BAD_MESSAGES = 20;

export interface ChatServices {
  service: ChatService;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: Heartbeat;
}

const PREFS_BODY_LIMIT = 1024;

/**
 * REST routes under `/api` for the chat model catalog and persisted default choice:
 *   GET /api/chat/models
 *   PUT /api/chat/preferences
 */
export function registerChatApi(
  api: FastifyInstance,
  deps: ChatServices & { publicOrigin?: string },
): void {
  const onRequest = refuseForeignOrigin(deps.publicOrigin);

  api.get("/chat/models", { onRequest }, async (_request, reply): Promise<ChatModelsResponse> => {
    reply.header("cache-control", "no-store");
    const registry = deps.service.models;
    return chatModelsResponseSchema.parse({
      providers: registry?.providers() ?? [],
      last_choice: registry?.lastChoice() ?? null,
    });
  });

  api.put(
    "/chat/preferences",
    { bodyLimit: PREFS_BODY_LIMIT, onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const registry = deps.service.models;
      if (registry === undefined) {
        return reply.code(503).send({ error: "chat models are not available" });
      }
      const parsed = chatModelChoiceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "bad request: provider, model and effort only" });
      }
      const checked = registry.validateChoice(parsed.data);
      if (!checked.ok) {
        return reply.code(400).send({ error: checked.error });
      }
      deps.service.setDefaultChoice(checked.choice, {
        actor: `owner:${sessionOf(request)?.device_label ?? "unknown"}`,
        peer: peerOf(request),
      });
      return chatModelsResponseSchema.parse({
        providers: registry.providers(),
        last_choice: registry.lastChoice(),
      });
    },
  );
}

function sinkOf(socket: WebSocket): ViewerSink {
  return {
    sendText(text) {
      if (socket.readyState === socket.OPEN) {
        socket.send(text);
      }
    },
    sendBinary() {
      // The chat has no binary frames.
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

function send(socket: WebSocket, message: ChatServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

/**
 * `GET /ws/chat/:sessionId`. Behind the same request rules as every other route
 * (identity, Origin, session cookie), which run before the upgrade: 401 without a
 * cookie, 403 for a wrong Origin or a stranger. Nothing is read from the query
 * string (a `token=` in it does nothing). The connection closes when its sign-in
 * is revoked.
 */
export function registerChatRoute(
  scope: FastifyInstance,
  deps: ChatServices & { connections: SessionConnections },
): void {
  scope.get<{ Params: { sessionId: string } }>(
    "/chat/:sessionId",
    { websocket: true, config: { auditRefusals: true } },
    (socket, request) => {
      const pingMs = deps.heartbeat?.pingMs ?? PING_INTERVAL_MS;
      const idleMs = deps.heartbeat?.idleMs ?? IDLE_TIMEOUT_MS;
      const session = sessionOf(request);
      if (session === undefined) {
        socket.close(1008, "not signed in");
        return;
      }
      const sink = sinkOf(socket);
      let viewer: ChatViewer | undefined;
      let closed = false;
      let ending = false;
      let lastSeen = Date.now();
      let bad = 0;

      const end = (code: number, text: string): void => {
        ending = true;
        if (viewer !== undefined) viewer.drop(code, text);
        else sink.close(code, text);
      };
      const untrack = deps.connections.track(session.id, {
        close: () => {
          end(TERMINAL_CLOSE_SIGNED_OUT, "signed out");
        },
      });
      const timer = setInterval(() => {
        if (Date.now() - lastSeen >= idleMs) {
          end(TERMINAL_CLOSE_IDLE, "idle");
        } else if (socket.readyState === socket.OPEN) {
          socket.ping();
        }
      }, pingMs);
      timer.unref();

      socket.on("pong", () => {
        lastSeen = Date.now();
      });
      socket.on("message", (data: RawData, isBinary: boolean) => {
        lastSeen = Date.now();
        // Nothing is accepted before the history went out.
        if (viewer === undefined) return;
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : data;
        if (bytes.length > CHAT_MAX_FRAME_BYTES) {
          end(1009, "frame too big");
          return;
        }
        let parsed: ReturnType<typeof chatClientMessageSchema.safeParse>;
        try {
          parsed = isBinary
            ? chatClientMessageSchema.safeParse(undefined)
            : chatClientMessageSchema.safeParse(JSON.parse(bytes.toString("utf8")));
        } catch {
          parsed = chatClientMessageSchema.safeParse(undefined);
        }
        if (!parsed.success) {
          bad += 1;
          send(socket, { type: "error", reason: "bad_message" });
          if (bad >= MAX_BAD_MESSAGES) end(1008, "bad messages");
          return;
        }
        viewer.message(parsed.data);
      });
      const finish = (): void => {
        if (closed) return;
        closed = true;
        ending = true;
        clearInterval(timer);
        untrack();
        viewer?.leave();
      };
      socket.on("close", finish);
      socket.on("error", () => {
        socket.terminate();
      });

      void (async () => {
        try {
          const outcome = await deps.service.open({
            sessionId: request.params.sessionId,
            sink,
            deviceLabel: session.device_label,
            peer: peerOf(request),
            cancelled: () => ending,
          });
          if (ending) {
            if (outcome.ok) outcome.viewer.leave();
            return;
          }
          if (!outcome.ok) {
            if (outcome.replayed !== true) send(socket, { type: "error", reason: outcome.reason });
            sink.close(outcome.code, outcome.reason);
            return;
          }
          viewer = outcome.viewer;
        } catch (error) {
          request.log.warn({ err: error }, "the chat could not be opened");
          sink.close(1011, "chat unavailable");
        }
      })();
    },
  );
}
