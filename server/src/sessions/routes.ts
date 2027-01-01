import {
  CHAT_WORK_ID_RE,
  changeIdSchema,
  changesScopeSchema,
  cleanupRequestSchema,
  cleanupResponseSchema,
  continueSessionRequestSchema,
  historyResponseSchema,
  editPathSchema,
  isSessionId,
  MAX_EDIT_BYTES,
  saveFileRequestSchema,
  sessionResponseSchema,
  renameSessionRequestSchema,
  CHAT_MAX_USER_MESSAGE_BYTES,
  sessionsResponseSchema,
  startSessionRequestSchema,
  transcriptResponseSchema,
  type HistoryResponse,
  type RunningExperimentSummaryDto,
  type SessionResponse,
  type SessionsResponse,
  type TranscriptResponse,
} from "@holt/shared";
import { z } from "zod";
import type { createChangesInspector } from "../publish/inspect.js";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CloneGone, FileEditor } from "../workspaces/editor.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { isAgentSocketRequest } from "./channel.js";
import type { CleanupOutcome, SessionCleanup } from "./cleanup.js";
import type { HistoryStore } from "./history.js";
import type { SessionContext, SessionManager, SessionOutcome } from "./manager.js";

export interface SessionServices {
  manager: Pick<
    SessionManager,
    | "start"
    | "startGeneral"
    | "rename"
    | "stop"
    | "stopWork"
    | "continueChat"
    | "list"
    | "get"
    | "providers"
    | "maxSessions"
    | "refuse"
  >;
  cleanup: Pick<SessionCleanup, "run" | "refuseRequest">;
  history: Pick<HistoryStore, "list" | "transcript">;
  /** Whether the owner shell is enabled on this server. */
  ownerShellEnabled?: boolean;
  changes?: {
    folder: SessionManager["folder"];
    inspect: ReturnType<typeof createChangesInspector>;
    base?: (id: string) => Promise<string | null>;
  };
  /** The files of a session's clone, for the owner's editor. */
  files?: {
    folder: SessionManager["folder"];
    editor: FileEditor;
    /** Runs a save, so that the owner's own edit is not taken for the agent's. */
    ownerEdits: SessionManager["ownerEdits"];
  };
  evaluationTaskKinds?: readonly string[];
  runningExperiments?: () => RunningExperimentSummaryDto[];
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

export interface SessionApiDependencies extends SessionServices {
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

const START_BODY_LIMIT = CHAT_MAX_USER_MESSAGE_BYTES * 6 + 1024;
const STOP_BODY_LIMIT = 1024;
const CLEANUP_BODY_LIMIT = 1024;
/** JSON writes some characters as six. */
const SAVE_BODY_LIMIT = MAX_EDIT_BYTES * 6 + 8192;
const fileQuerySchema = z.strictObject({ path: editPathSchema });
const changesSelectionSchema = z.union([
  z.strictObject({ scope: changesScopeSchema }),
  z.strictObject({
    scope: changesScopeSchema,
    file: changeIdSchema,
    view: z.enum(["diff", "whole"]),
  }),
]);
const NOT_JSON = Symbol("not JSON");

/** Who is asking: the signed-in session and the peer, never anything the request says. */
function contextOf(request: FastifyRequest): SessionContext {
  const session = sessionOf(request);
  return {
    actor: session === undefined ? "owner" : `owner:${session.device_label}`,
    peer: peerOf(request),
  };
}

function answerCleanup(reply: FastifyReply, outcome: CleanupOutcome) {
  reply.header("cache-control", "no-store");
  if (!outcome.ok) {
    return reply.code(outcome.status).send({ error: outcome.error });
  }
  return reply.code(200).send(cleanupResponseSchema.parse({ history: outcome.history }));
}

function historyId(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,8}$/.test(value)) {
    return undefined;
  }
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

function answer(reply: FastifyReply, outcome: SessionOutcome, created = false) {
  reply.header("cache-control", "no-store");
  if (!outcome.ok) {
    return reply.code(outcome.status).send({
      error: outcome.error,
      ...(outcome.availability === undefined ? {} : { availability: outcome.availability }),
      ...(outcome.blockers === undefined ? {} : { blockers: outcome.blockers }),
    });
  }
  const body: SessionResponse = sessionResponseSchema.parse({ session: outcome.session });
  return reply.code(created ? 201 : 200).send(body);
}

/** The clone's files, read and saved by the owner. Never from the agent socket. */
function registerFiles(
  api: FastifyInstance,
  files: NonNullable<SessionServices["files"]>,
  hooks: ((request: FastifyRequest, reply: FastifyReply) => Promise<unknown>)[],
): void {
  const { editor } = files;
  /** Finds the clone of the session in the path and answers with what `work` finds in it. */
  const inClone = async <T extends object>(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    work: (dir: string, id: string) => Promise<T | CloneGone>,
  ) => {
    reply.header("cache-control", "no-store");
    const { id } = request.params;
    if (!isSessionId(id)) return reply.code(400).send({ error: "Bad session id." });
    const folder = files.folder(id);
    if (folder === undefined || folder.plain === true) {
      return reply.code(404).send({ error: "This session has no clone." });
    }
    try {
      const found = await work(folder.dir, id);
      return "state" in found && found.state === "clone_missing"
        ? reply.code(404).send({ error: "The clone is gone." })
        : found;
    } catch (error) {
      request.log.warn({ err: error }, "the files of a clone could not be reached");
      return reply.code(502).send({ error: "Holt could not reach the clone." });
    }
  };

  api.get<{ Params: { id: string } }>(
    "/sessions/:id/files",
    { onRequest: hooks },
    (request, reply) => inClone(request, reply, (dir) => editor.list(dir)),
  );

  api.get<{ Params: { id: string } }>(
    "/sessions/:id/file",
    { onRequest: hooks },
    (request, reply) => {
      const query = fileQuerySchema.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ error: "Bad file path." });
      return inClone(request, reply, (dir) => editor.read(dir, query.data.path));
    },
  );

  api.put<{ Params: { id: string } }>(
    "/sessions/:id/file",
    {
      bodyLimit: SAVE_BODY_LIMIT,
      onRequest: [
        ...hooks,
        async (request, reply) =>
          sessionOf(request) === undefined
            ? reply.code(403).send({ error: "Saving needs a signed-in browser." })
            : undefined,
      ],
      config: { auditRefusals: true },
    },
    (request, reply) => {
      const body = saveFileRequestSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: "Bad save request." });
      const { path, version, text } = body.data;
      return inClone(request, reply, (dir, id) =>
        files.ownerEdits(id, () => editor.save(dir, path, version, text)),
      );
    },
  );
}

/** The session routes, under /api. The plugin's hooks require sign-in. */
export function registerSessionApi(api: FastifyInstance, deps: SessionApiDependencies): void {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const onRequest = refuseForeignOrigin(deps.publicOrigin);

  api.get("/sessions", { onRequest }, async (_request, reply): Promise<SessionsResponse> => {
    reply.header("cache-control", "no-store");
    return sessionsResponseSchema.parse({
      sessions: deps.manager.list(),
      providers: deps.manager.providers(),
      max_sessions: deps.manager.maxSessions,
      ...(deps.evaluationTaskKinds === undefined
        ? {}
        : { evaluation_task_kinds: deps.evaluationTaskKinds }),
      ...(deps.runningExperiments === undefined
        ? {}
        : { running_experiments: deps.runningExperiments() }),
    });
  });

  api.get<{ Params: { id: string } }>(
    "/sessions/:id",
    { onRequest },
    async (request, reply): Promise<SessionResponse | undefined> => {
      reply.header("cache-control", "no-store");
      const { id } = request.params;
      if (!isSessionId(id)) {
        return reply.code(400).send({ error: "bad session id" });
      }
      const session = deps.manager.get(id);
      if (session === undefined) {
        return reply.code(404).send({ error: "no such session" });
      }
      return sessionResponseSchema.parse({
        session,
        ...(deps.ownerShellEnabled === undefined
          ? {}
          : { owner_shell_enabled: deps.ownerShellEnabled }),
        ...(deps.evaluationTaskKinds === undefined
          ? {}
          : { evaluation_task_kinds: deps.evaluationTaskKinds }),
      });
    },
  );

  /** The history and its transcripts are for the owner, never for what runs as `agent`. */
  const refuseAgentRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if (isAgentRequest(request)) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
  const historyHooks = [onRequest, refuseAgentRead];

  const changes = deps.changes;
  if (changes !== undefined) {
    api.get<{ Params: { id: string } }>(
      "/sessions/:id/changes",
      { onRequest: historyHooks },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const { id } = request.params;
        const query = changesSelectionSchema.safeParse(request.query);
        if (!isSessionId(id) || !query.success) {
          return reply.code(400).send({ error: "Bad changes request." });
        }
        const session = deps.manager.get(id);
        if (session === undefined) return reply.code(404).send({ error: "No such session." });
        const folder = changes.folder(id);
        if (folder === undefined || folder.plain === true) {
          return reply.code(404).send({ error: "This session has no clone." });
        }
        const { data } = query;
        try {
          const base = data.scope === "everything" ? await changes.base?.(id) : undefined;
          const result = await changes.inspect(
            folder.dir,
            data.scope,
            "file" in data ? { id: data.file, view: data.view } : undefined,
            base,
          );
          if (result.state === "clone_missing") {
            return reply.code(404).send({ error: "The clone is gone." });
          }
          if (result.state === "file_missing") {
            return reply
              .code(404)
              .send({ error: "This file is no longer changed. Refresh the list." });
          }
          if (result.state === "base_missing") {
            return reply.code(409).send({ error: "The base branch could not be found." });
          }
          return result;
        } catch (error) {
          request.log.warn({ err: error }, "could not read session changes");
          return reply.code(502).send({ error: "Unable to read changes from the clone." });
        }
      },
    );
  }

  if (deps.files !== undefined) registerFiles(api, deps.files, historyHooks);

  api.get(
    "/history",
    { onRequest: historyHooks },
    async (_request, reply): Promise<HistoryResponse> => {
      reply.header("cache-control", "no-store");
      return historyResponseSchema.parse({ entries: await deps.history.list() });
    },
  );

  api.get<{ Params: { id: string } }>(
    "/history/:id/transcript",
    { onRequest: historyHooks },
    async (request, reply): Promise<TranscriptResponse | undefined> => {
      reply.header("cache-control", "no-store");
      const id = historyId(request.params.id);
      if (id === undefined) {
        return reply.code(400).send({ error: "bad history id" });
      }
      const text = await deps.history.transcript(id);
      if (text === undefined) {
        return reply.code(404).send({ error: "no transcript" });
      }
      const accept = request.headers.accept ?? "";
      if (accept.includes("text/plain") && !accept.includes("application/json")) {
        return reply.type("text/plain; charset=utf-8").send(text);
      }
      return transcriptResponseSchema.parse({ transcript: text });
    },
  );

  // A plugin of its own: its JSON parser, which lets a bad body reach the
  // handler to be refused in the audit log, is not the one the other routes
  // use. It inherits the sign-in hooks of `api`.
  void api.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        const text = String(body);
        try {
          done(null, text === "" ? undefined : (JSON.parse(text) as unknown));
        } catch {
          done(null, NOT_JSON);
        }
      },
    );

    /**
     * Only a person in a browser may start a session or stop one: not the agent
     * socket, and not a request with no signed-in session behind it.
     */
    const refuseNonInteractive = (
      request: FastifyRequest,
      reply: FastifyReply,
      action: "started" | "stopped" | "renamed" | "continued",
    ) => {
      if (isAgentRequest(request)) {
        return answer(
          reply,
          deps.manager.refuse(
            403,
            `sessions cannot be ${action} from the agent socket`,
            contextOf(request),
          ),
        );
      }
      if (sessionOf(request) === undefined) {
        return answer(
          reply,
          deps.manager.refuse(403, "a session needs a signed-in browser", contextOf(request)),
        );
      }
      return undefined;
    };

    scope.post(
      "/sessions",
      {
        bodyLimit: START_BODY_LIMIT,
        onRequest: (request, reply, done) => {
          if (refuseNonInteractive(request, reply, "started") === undefined) done();
        },
        // A refused attempt is recorded, also before sign-in.
        config: { auditRefusals: true },
        errorHandler: (error: FastifyError, request, reply) => {
          if (error.statusCode === 413) {
            return answer(reply, deps.manager.refuse(413, "request too large", contextOf(request)));
          }
          if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
            deps.manager.refuse(400, "bad request", contextOf(request));
          }
          // The app's own handler answers everything else.
          throw error;
        },
      },
      async (request, reply) => {
        const context = contextOf(request);
        if (request.body === NOT_JSON) {
          return answer(reply, deps.manager.refuse(400, "bad JSON", context));
        }
        const general =
          typeof request.body === "object" &&
          request.body !== null &&
          "source" in request.body &&
          request.body.source === "general";
        if (
          !general &&
          (Number(request.headers["content-length"]) > 1024 ||
            Buffer.byteLength(JSON.stringify(request.body ?? null)) > 1024)
        ) {
          return answer(reply, deps.manager.refuse(413, "request too large", context));
        }
        const parsed = startSessionRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          const hasArm =
            typeof request.body === "object" &&
            request.body !== null &&
            !Array.isArray(request.body) &&
            "arm" in request.body;
          return answer(
            reply,
            deps.manager.refuse(
              400,
              hasArm ? "experiment arm is assigned by the server" : "invalid session start request",
              context,
            ),
          );
        }
        if (parsed.data.source === "general") {
          return answer(reply, await deps.manager.startGeneral(parsed.data, context), true);
        }
        return answer(reply, await deps.manager.start(parsed.data, context), true);
      },
    );

    scope.patch<{ Params: { id: string } }>(
      "/sessions/:id",
      { bodyLimit: 1024, onRequest },
      async (request, reply) => {
        const refused = refuseNonInteractive(request, reply, "renamed");
        if (refused !== undefined) return refused;
        const parsed = renameSessionRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return answer(reply, {
            ok: false,
            status: 400,
            error: "enter a title up to 120 characters",
          });
        }
        return answer(
          reply,
          deps.manager.rename(request.params.id, parsed.data.title, contextOf(request)),
        );
      },
    );

    scope.post<{ Params: { id: string } }>(
      "/sessions/:id/stop",
      {
        bodyLimit: STOP_BODY_LIMIT,
        onRequest: (request, reply, done) => {
          if (refuseNonInteractive(request, reply, "stopped") === undefined) done();
        },
        errorHandler: (error: FastifyError, request, reply) => {
          if (error.statusCode === 413)
            return answer(reply, deps.manager.refuse(413, "request too large", contextOf(request)));
          throw error;
        },
        config: { auditRefusals: true },
      },
      async (request, reply) => {
        const { id } = request.params;
        if (!isSessionId(id)) {
          return answer(reply, { ok: false, status: 400, error: "bad session id" });
        }
        return answer(reply, await deps.manager.stop(id, contextOf(request)));
      },
    );

    scope.post<{ Params: { id: string; workId: string } }>(
      "/sessions/:id/work/:workId/stop",
      {
        bodyLimit: STOP_BODY_LIMIT,
        onRequest: (request, reply, done) => {
          if (refuseNonInteractive(request, reply, "stopped") === undefined) done();
        },
        config: { auditRefusals: true },
      },
      async (request, reply) => {
        const { id, workId } = request.params;
        if (!isSessionId(id) || !CHAT_WORK_ID_RE.test(workId)) {
          return answer(reply, { ok: false, status: 400, error: "bad session or work id" });
        }
        const outcome = await deps.manager.stopWork(id, workId, contextOf(request));
        const session = outcome.ok ? deps.manager.get(id) : undefined;
        return answer(
          reply,
          !outcome.ok
            ? outcome
            : session === undefined
              ? { ok: false, status: 404, error: "no such session" }
              : { ok: true, session },
        );
      },
    );

    scope.post<{ Params: { id: string } }>(
      "/sessions/:id/continue",
      {
        bodyLimit: STOP_BODY_LIMIT,
        onRequest: (request, reply, done) => {
          if (refuseNonInteractive(request, reply, "continued") === undefined) done();
        },
        config: { auditRefusals: true },
      },
      async (request, reply) => {
        const { id } = request.params;
        if (!isSessionId(id)) {
          return answer(reply, { ok: false, status: 400, error: "bad session id" });
        }
        const parsed = continueSessionRequestSchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          return answer(reply, { ok: false, status: 400, error: "bad request body" });
        }
        return answer(
          reply,
          await deps.manager.continueChat(
            id,
            contextOf(request),
            parsed.data.go_on === true,
            parsed.data.choice,
          ),
        );
      },
    );

    scope.post<{ Params: { id: string } }>(
      "/sessions/:id/cleanup",
      {
        bodyLimit: CLEANUP_BODY_LIMIT,
        onRequest: (request, reply, done) => {
          const reason = isAgentRequest(request)
            ? "sessions cannot be cleaned up from the agent socket"
            : sessionOf(request) === undefined
              ? "a session needs a signed-in browser"
              : undefined;
          if (reason === undefined) done();
          else
            answerCleanup(
              reply,
              deps.cleanup.refuseRequest(request.params.id, contextOf(request), 403, reason),
            );
        },
        errorHandler: (error: FastifyError, request, reply) => {
          if (error.statusCode === 413) {
            return answerCleanup(
              reply,
              deps.cleanup.refuseRequest(
                request.params.id,
                contextOf(request),
                413,
                "request too large",
              ),
            );
          }
          if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
            deps.cleanup.refuseRequest(request.params.id, contextOf(request), 400, "bad request");
          }
          // The app's own handler answers everything else.
          throw error;
        },
        config: { auditRefusals: true },
      },
      async (request, reply) => {
        const { id } = request.params;
        if (!isSessionId(id)) {
          return answerCleanup(
            reply,
            deps.cleanup.refuseRequest(id, contextOf(request), 400, "bad session id"),
          );
        }
        if (request.body === NOT_JSON) {
          return answerCleanup(
            reply,
            deps.cleanup.refuseRequest(id, contextOf(request), 400, "bad JSON"),
          );
        }
        const parsed = cleanupRequestSchema.safeParse(
          request.body === undefined ? {} : request.body,
        );
        if (!parsed.success) {
          return answerCleanup(
            reply,
            deps.cleanup.refuseRequest(id, contextOf(request), 400, "bad request"),
          );
        }
        return answerCleanup(reply, await deps.cleanup.run(id, parsed.data, contextOf(request)));
      },
    );
  });
}
