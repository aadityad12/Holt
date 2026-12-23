import {
  APPLIER_BODY_LIMIT,
  APPLIER_DOCUMENT_BYTES,
  APPLIER_PROFILE_FILE_BYTES,
  applierColumnCreateSchema,
  applierColumnOrderSchema,
  applierContextDocumentSchema,
  applierCreateSchema,
  applierFactsSchema,
  applierIdSchema,
  applierPrepareAllSchema,
  applierQuestionSchema,
  applierRunRequestSchema,
  applierStopSchema,
  applierUpdateSchema,
  applierVersionCreateSchema,
  chatModelChoiceSchema,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { peerOf, refuseForeignOrigin } from "../auth/rules.js";
import type { Applier } from "./applier.js";

const contextNameSchema = applierContextDocumentSchema.pick({ name: true });
const SMALL_BODY = 2048;
const TEXT_BODY = 32 * 1024;
const ERROR_STATUS = {
  not_found: 404,
  provider_unavailable: 400,
  invalid_date: 400,
  unknown_column: 400,
  busy: 409,
  empty_context: 409,
  context_invalid: 409,
  context_too_large: 409,
  no_documents: 409,
  sent_required: 409,
  sent_recorded: 409,
  posting_too_large: 413,
};
const refuse = (reply: FastifyReply, error: keyof typeof ERROR_STATUS) =>
  reply.code(ERROR_STATUS[error]).send({ error });
function postingTooLarge(body: unknown): boolean {
  const posting = (body as { posting?: unknown } | null)?.posting;
  return typeof posting === "string" && posting.length > APPLIER_DOCUMENT_BYTES;
}
const FILE_TYPES = { md: "text/markdown", tex: "application/x-tex" };

export function registerApplierApi(
  api: FastifyInstance,
  deps: {
    applier: Applier;
    publicOrigin?: string;
  },
): void {
  const { applier } = deps;
  void api.register(
    async (scope) => {
      scope.addHook("onRequest", refuseForeignOrigin(deps.publicOrigin));
      // Input, filenames and provider output can all hold personal data.
      scope.setErrorHandler((error, _request, reply) => {
        const code = (error as { statusCode?: unknown } | null)?.statusCode;
        const status = typeof code === "number" && code >= 400 && code < 500 ? code : 500;
        return reply
          .code(status)

          .send({
            error:
              status === 500 ? "applier_error" : status === 413 ? "body_too_large" : "invalid_body",
          });
      });

      scope.get("/", async () => applier.index());
      scope.get("/context", async () => applier.context());
      scope.put("/context", { bodyLimit: APPLIER_BODY_LIMIT }, async (request, reply) => {
        // Said on its own: a file is refused whole, never cut to fit.
        const text = (request.body as { text?: unknown } | null)?.text;
        if (typeof text === "string" && Buffer.byteLength(text) > APPLIER_PROFILE_FILE_BYTES) {
          return reply.code(413).send({ error: "document_too_large" });
        }
        const input = applierContextDocumentSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_document" });
        if (!applier.saveContext(input.data, peerOf(request))) {
          return reply.code(409).send({ error: "library_limit" });
        }
        return applier.context();
      });
      scope.delete("/context", { bodyLimit: 2048 }, async (request, reply) => {
        const input = contextNameSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_document" });
        if (!applier.removeContext(input.data.name, peerOf(request))) {
          return reply.code(404).send({ error: "not_found" });
        }
        return applier.context();
      });

      scope.put("/profile", { bodyLimit: TEXT_BODY }, async (request, reply) => {
        const input = applierFactsSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_profile" });
        applier.saveFacts(input.data, peerOf(request));
        return applier.context();
      });

      scope.put("/choice", { bodyLimit: SMALL_BODY }, async (request, reply) => {
        const input = chatModelChoiceSchema.safeParse(request.body);
        if (!input.success || !applier.saveChoice(input.data, peerOf(request))) {
          return refuse(reply, "provider_unavailable");
        }
        return applier.index();
      });
      scope.post("/columns", { bodyLimit: SMALL_BODY }, async (request, reply) => {
        const input = applierColumnCreateSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_column" });
        if (!applier.addColumn(input.data.label, peerOf(request))) {
          return reply.code(409).send({ error: "column_limit" });
        }
        return reply.code(201).send(applier.index());
      });
      scope.put("/columns", { bodyLimit: TEXT_BODY }, async (request, reply) => {
        const input = applierColumnOrderSchema.safeParse(request.body);
        if (!input.success || !applier.showColumns(input.data.shown, peerOf(request))) {
          return refuse(reply, "unknown_column");
        }
        return applier.index();
      });
      scope.delete<{ Params: { column: string } }>(
        "/columns/:column",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          if (!applier.removeColumn(request.params.column, peerOf(request))) {
            return refuse(reply, "not_found");
          }
          return applier.index();
        },
      );
      scope.post("/prepare", { bodyLimit: TEXT_BODY }, async (request, reply) => {
        const input = applierPrepareAllSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_run" });
        const { ids, choice } = input.data;
        const error = applier.prepareAll(ids, choice, peerOf(request));
        return error === undefined ? reply.code(202).send(applier.index()) : refuse(reply, error);
      });

      scope.post("/applications", { bodyLimit: APPLIER_BODY_LIMIT }, async (request, reply) => {
        if (postingTooLarge(request.body)) return refuse(reply, "posting_too_large");
        const input = applierCreateSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_application" });
        const created = applier.create(input.data, peerOf(request));
        if ("duplicate" in created) return reply.code(409).send({ error: "duplicate", ...created });
        return reply.code(201).send(applier.get(created.id));
      });

      type RoleRoute = { Params: { id: string } };
      const roleId = ({ id }: { id: string }) => applierIdSchema.safeParse(id).data ?? "";
      scope.get<RoleRoute>(
        "/applications/:id",
        async (request, reply) => applier.get(roleId(request.params)) ?? refuse(reply, "not_found"),
      );
      scope.patch<RoleRoute>(
        "/applications/:id",
        { bodyLimit: APPLIER_BODY_LIMIT },
        async (request, reply) => {
          const id = roleId(request.params);
          if (postingTooLarge(request.body)) return refuse(reply, "posting_too_large");
          const input = applierUpdateSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_application" });
          const error = applier.update(id, input.data, peerOf(request));
          return error === undefined ? applier.get(id) : refuse(reply, error);
        },
      );
      scope.post<RoleRoute>(
        "/applications/:id/runs",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          const id = roleId(request.params);
          const input = applierRunRequestSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_run" });
          const { choice, anyway } = input.data;
          const error = applier.prepare(id, choice, anyway, peerOf(request));
          return error === undefined ? reply.code(202).send(applier.get(id)) : refuse(reply, error);
        },
      );
      scope.post<RoleRoute>(
        "/applications/:id/stop",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          const id = roleId(request.params);
          const input = applierStopSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_run" });
          // A run that ended just before the tap is no error: the answer shows how it ended.
          applier.stop(id, input.data.kind, peerOf(request));
          return applier.get(id) ?? refuse(reply, "not_found");
        },
      );
      scope.post<RoleRoute>(
        "/applications/:id/messages",
        { bodyLimit: TEXT_BODY },
        async (request, reply) => {
          const id = roleId(request.params);
          const input = applierQuestionSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_question" });
          const error = applier.ask(id, input.data.choice, input.data.text, peerOf(request));
          return error === undefined ? reply.code(202).send(applier.get(id)) : refuse(reply, error);
        },
      );
      scope.post<RoleRoute>(
        "/applications/:id/versions",
        { bodyLimit: APPLIER_BODY_LIMIT },
        async (request, reply) => {
          const id = roleId(request.params);
          const input = applierVersionCreateSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_draft" });
          if (!applier.edit(id, input.data, peerOf(request))) return refuse(reply, "not_found");
          return reply.code(201).send(applier.get(id));
        },
      );
      scope.get<{ Params: { id: string; version: string; part: string; format: string } }>(
        "/applications/:id/versions/:version/:part/:format",
        async (request, reply) => {
          const { version, part, format } = request.params;
          const number = Number(version);
          if (
            !/^\d+$/.test(version) ||
            !Number.isSafeInteger(number) ||
            (part !== "resume" && part !== "cover_letter") ||
            (format !== "md" && format !== "tex" && format !== "pdf")
          ) {
            return refuse(reply, "not_found");
          }
          const source = applier.exportText(roleId(request.params), number, part);
          // The compiler gives a LaTeX version its PDF; the renderer below reads Markdown only.
          const formats = source?.format === "latex" ? ["tex"] : ["md", "pdf"];
          if (source === undefined || !formats.includes(format)) return refuse(reply, "not_found");
          reply.header(
            "content-disposition",
            `attachment; filename="${part}-v${number}.${format}"`,
          );
          if (format !== "pdf") {
            return reply.type(`${FILE_TYPES[format]}; charset=utf-8`).send(source.text);
          }
          const { renderApplierPdf } = await import("./pdf.js");
          return reply
            .type("application/pdf")
            .send(
              await renderApplierPdf(source.text, part === "resume" ? "Resume" : "Cover letter"),
            );
        },
      );
    },
    { prefix: "/applier" },
  );
}
