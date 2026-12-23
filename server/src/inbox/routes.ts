import {
  INBOX_BODY_LIMIT,
  inboxCreateSchema,
  inboxEntryStatusSchema,
  inboxIdSchema,
  inboxUpdateSchema,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import { peerOf, refuseForeignOrigin } from "../auth/rules.js";
import type { InboxService, RetrySummaryError } from "./service.js";

const RETRY_ERROR_STATUS: Record<RetrySummaryError, number> = {
  not_found: 404,
  in_progress: 409,
  provider_unavailable: 409,
  busy: 409,
};

export function registerInboxApi(
  api: FastifyInstance,
  deps: {
    inbox: InboxService;
    publicOrigin?: string;
  },
): void {
  const { inbox } = deps;
  void api.register(
    async (scope) => {
      scope.addHook("onRequest", refuseForeignOrigin(deps.publicOrigin));
      // Captured text can hold private notes; never echo request text in errors.
      scope.setErrorHandler((error, _request, reply) => {
        const code = (error as { statusCode?: unknown } | null)?.statusCode;
        const status = typeof code === "number" && code >= 400 && code < 500 ? code : 500;
        return reply.code(status).send({ error: status === 500 ? "inbox_error" : "invalid_body" });
      });

      scope.get<{ Querystring: { status?: string } }>("/", async (request, reply) => {
        const rawStatus = request.query?.status;
        if (rawStatus !== undefined && rawStatus !== "") {
          const parsed = inboxEntryStatusSchema.safeParse(rawStatus);
          if (!parsed.success) {
            return reply.code(400).send({ error: "invalid_status" });
          }
          return inbox.list(parsed.data);
        }
        return inbox.list();
      });

      scope.post("/", { bodyLimit: INBOX_BODY_LIMIT }, async (request, reply) => {
        const parsed = inboxCreateSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: "invalid_item" });
        }
        const created = inbox.create(parsed.data, peerOf(request));
        if (!created.ok) {
          return reply.code(400).send({ error: created.error });
        }
        return reply.code(201).send({ item: created.item, counts: created.counts });
      });

      scope.get<{ Params: { id: string } }>("/:id", async (request, reply) => {
        const id = inboxIdSchema.safeParse(request.params.id);
        const item = id.success ? inbox.get(id.data) : undefined;
        return item === undefined ? reply.code(404).send({ error: "not_found" }) : { item };
      });

      scope.patch<{ Params: { id: string } }>(
        "/:id",
        { bodyLimit: INBOX_BODY_LIMIT },
        async (request, reply) => {
          const id = inboxIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const parsed = inboxUpdateSchema.safeParse(request.body);
          if (!parsed.success) return reply.code(400).send({ error: "invalid_update" });
          const updated = inbox.update(id.data, parsed.data, peerOf(request));
          if (updated === undefined) return reply.code(404).send({ error: "not_found" });
          return updated;
        },
      );

      scope.delete<{ Params: { id: string } }>(
        "/:id",
        { bodyLimit: 2048 },
        async (request, reply) => {
          const id = inboxIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const removed = inbox.remove(id.data, peerOf(request));
          if (removed === undefined) return reply.code(404).send({ error: "not_found" });
          return removed;
        },
      );

      scope.post<{ Params: { id: string } }>(
        "/:id/summarize",
        { bodyLimit: 2048 },
        async (request, reply) => {
          const id = inboxIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const outcome = inbox.retrySummary(id.data, peerOf(request));
          if (!outcome.ok) {
            return reply.code(RETRY_ERROR_STATUS[outcome.error]).send({ error: outcome.error });
          }
          return reply.code(202).send({ item: outcome.item });
        },
      );
    },
    { prefix: "/inbox" },
  );
}
