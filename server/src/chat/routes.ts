import {
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
  CHAT_MAX_FRAME_BYTES,
  CHAT_MAX_USER_MESSAGE_BYTES,
  chatClientMessageSchema,
  chatModelChoiceSchema,
  chatModelsResponseSchema,
  chatPermissionStateSchema,
  deleteAttachmentResponseSchema,
  sendChatMessageRequestSchema,
  sendChatMessageResponseSchema,
  setPermissionRequestSchema,
  TERMINAL_CLOSE_IDLE,
  TERMINAL_CLOSE_SIGNED_OUT,
  uploadAttachmentResponseSchema,
  type ChatModelsResponse,
  type ChatServerMessage,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import type { RawData, WebSocket } from "ws";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { SessionConnections } from "../auth/sessions.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { IDLE_TIMEOUT_MS, PING_INTERVAL_MS, type Heartbeat } from "../terminal/serve.js";
import type { ViewerSink } from "../terminal/shared-terminal.js";
import type { ProviderReadinessService } from "../providers/readiness.js";
import type { ChatService, ChatViewer } from "./service.js";

/** A viewer that does not read gets this long to take its close frame before the socket is cut. */
const CLOSE_GRACE_MS = 5000;
const MAX_BAD_MESSAGES = 20;

export interface ChatServices {
  service: ChatService;
  /** Live provider readiness for marking unavailable providers in `/api/chat/models`. */
  providerReadiness?: ProviderReadinessService;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: Heartbeat;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

const PREFS_BODY_LIMIT = 1024;
const MESSAGE_BODY_LIMIT = CHAT_MAX_USER_MESSAGE_BYTES * 6 + 4096;

/**
 * REST routes under `/api` for the chat model catalog, persisted default choice,
 * file attachments, and sending messages with attachments:
 *   GET    /api/chat/models
 *   PUT    /api/chat/preferences
 *   POST   /api/chat/attachments
 *   GET    /api/chat/attachments/:id
 *   DELETE /api/chat/attachments/:id
 *   POST   /api/sessions/:id/messages
 *   PUT    /api/sessions/:id/permission
 */
export function registerChatApi(
  api: FastifyInstance,
  deps: ChatServices & { publicOrigin?: string },
): void {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const onRequest = refuseForeignOrigin(deps.publicOrigin);

  const refuseAgentOrNonInteractive = (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    if (sessionOf(request) === undefined) {
      return reply
        .code(403)
        .header("cache-control", "no-store")
        .send({ error: "a signed-in browser is required" });
    }
    return undefined;
  };

  const refuseAgentRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };

  api.get("/chat/models", { onRequest }, async (_request, reply): Promise<ChatModelsResponse> => {
    reply.header("cache-control", "no-store");
    const registry = deps.service.models;
    const availability =
      deps.providerReadiness === undefined
        ? undefined
        : await deps.providerReadiness.availability();
    return chatModelsResponseSchema.parse({
      providers: registry?.providers(undefined, availability) ?? [],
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

  // Raw streaming upload plugin: only accepts `application/octet-stream` and never buffers
  // the 25 MB upload in memory.
  void api.register(async (uploads) => {
    uploads.addContentTypeParser("application/octet-stream", (_request, payload, done) => {
      done(null, payload);
    });

    uploads.post(
      "/chat/attachments",
      {
        bodyLimit: CHAT_ATTACHMENT_MAX_FILE_BYTES + 1024,
        config: { acceptBinaryUpload: true, auditRefusals: true },
        onRequest: (request, reply, done) => {
          if (refuseAgentOrNonInteractive(request, reply) === undefined) done();
        },
      },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const attachments = deps.service.attachments;
        if (attachments === undefined) {
          return reply.code(503).send({ error: "attachments are not available" });
        }
        const rawNameHeader = request.headers["x-attachment-name"];
        const rawName = Array.isArray(rawNameHeader) ? rawNameHeader[0] : rawNameHeader;
        const rawSessionHeader = request.headers["x-attachment-session"];
        const rawSession = Array.isArray(rawSessionHeader) ? rawSessionHeader[0] : rawSessionHeader;
        const lengthHeader = request.headers["content-length"];
        const parsedLength =
          typeof lengthHeader === "string" && /^\d+$/.test(lengthHeader)
            ? Number(lengthHeader)
            : undefined;
        const stream = request.body as Readable;
        const session = sessionOf(request);
        const outcome = await attachments.uploadStream({
          stream,
          rawName,
          contentLength: parsedLength,
          sessionId: rawSession !== undefined && rawSession !== "" ? rawSession : undefined,
          actor: session === undefined ? "owner" : `owner:${session.device_label}`,
          peer: peerOf(request),
        });
        if (!outcome.ok) {
          return reply.code(outcome.status).send({ error: outcome.error });
        }
        return reply
          .code(201)
          .send(uploadAttachmentResponseSchema.parse({ attachment: outcome.attachment }));
      },
    );
  });

  api.get<{ Params: { id: string } }>(
    "/chat/attachments/:id",
    { onRequest: [onRequest, refuseAgentRead] },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const attachments = deps.service.attachments;
      if (attachments === undefined) {
        return reply.code(503).send({ error: "attachments are not available" });
      }
      const download = await attachments.openDownload(request.params.id);
      if (download === undefined) {
        return reply.code(404).send({ error: "no such attachment" });
      }
      return (
        reply
          .header("content-type", download.attachment.media_type)
          .header("content-disposition", download.contentDisposition)
          .header("content-security-policy", "default-src 'none'; sandbox")
          .header("x-content-type-options", "nosniff")
          // No content-length: the agent owns a stored file, so its size may have changed.
          .send(download.stream)
      );
    },
  );

  api.delete<{ Params: { id: string } }>(
    "/chat/attachments/:id",
    {
      bodyLimit: PREFS_BODY_LIMIT,
      config: { auditRefusals: true },
      onRequest: (request, reply, done) => {
        if (refuseAgentOrNonInteractive(request, reply) === undefined) done();
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const attachments = deps.service.attachments;
      if (attachments === undefined) {
        return reply.code(503).send({ error: "attachments are not available" });
      }
      const session = sessionOf(request);
      const outcome = await attachments.deleteStaged(request.params.id, {
        actor: session === undefined ? "owner" : `owner:${session.device_label}`,
        peer: peerOf(request),
      });
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error });
      }
      return reply.code(200).send(deleteAttachmentResponseSchema.parse({ deleted: true }));
    },
  );

  api.post<{ Params: { id: string } }>(
    "/sessions/:id/messages",
    {
      bodyLimit: MESSAGE_BODY_LIMIT,
      config: { auditRefusals: true },
      onRequest: (request, reply, done) => {
        if (refuseAgentOrNonInteractive(request, reply) === undefined) done();
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const parsed = sendChatMessageRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid message request" });
      }
      const session = sessionOf(request);
      const outcome = await deps.service.sendMessageWithAttachments(
        request.params.id,
        parsed.data.text,
        parsed.data.attachment_ids,
        {
          actor: session === undefined ? "owner" : `owner:${session.device_label}`,
          peer: peerOf(request),
        },
      );
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error });
      }
      return reply
        .code(201)
        .send(sendChatMessageResponseSchema.parse({ ok: true, queued: outcome.queued }));
    },
  );

  // The only way to change a chat's permission level: never over its socket, by a hook or by
  // anything the agent can reach.
  api.put<{ Params: { id: string } }>(
    "/sessions/:id/permission",
    {
      bodyLimit: PREFS_BODY_LIMIT,
      config: { auditRefusals: true },
      onRequest: [onRequest, async (request, reply) => refuseAgentOrNonInteractive(request, reply)],
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const parsed = setPermissionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "permission must be read, edit or full" });
      }
      const outcome = deps.service.setPermission(request.params.id, parsed.data.permission, {
        actor: `owner:${sessionOf(request)?.device_label ?? "unknown"}`,
        peer: peerOf(request),
      });
      if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error });
      return chatPermissionStateSchema.parse(outcome.state);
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
