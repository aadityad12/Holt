import {
  APPLIER_BODY_LIMIT,
  applierContextDocumentSchema,
  applierCreateSchema,
  applierDraftSchema,
  applierIdSchema,
  applierRunRequestSchema,
  applierStatusUpdateSchema,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import { peerOf, refuseForeignOrigin } from "../auth/rules.js";
import type { Applier } from "./applier.js";

const contextNameSchema = applierContextDocumentSchema.pick({ name: true });
const RUN_ERROR_STATUS = {
  not_found: 404,
  provider_unavailable: 400,
  busy: 409,
  empty_context: 409,
  context_invalid: 409,
  context_too_large: 409,
};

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
          .send({ error: status === 500 ? "applier_error" : "invalid_body" });
      });

      scope.get("/", async () => applier.index());
      scope.get("/context", async () => applier.context());
      scope.put("/context", { bodyLimit: APPLIER_BODY_LIMIT }, async (request, reply) => {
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

      scope.post("/applications", { bodyLimit: APPLIER_BODY_LIMIT }, async (request, reply) => {
        const input = applierCreateSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: "invalid_application" });
        return reply.code(201).send(applier.create(input.data, peerOf(request)));
      });
      scope.get<{ Params: { id: string } }>("/applications/:id", async (request, reply) => {
        const id = applierIdSchema.safeParse(request.params.id);
        const application = id.success ? applier.get(id.data) : undefined;
        return application ?? reply.code(404).send({ error: "not_found" });
      });
      scope.patch<{ Params: { id: string } }>(
        "/applications/:id",
        { bodyLimit: 2048 },
        async (request, reply) => {
          const id = applierIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const input = applierStatusUpdateSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_status" });
          if (!applier.updateStatus(id.data, input.data.status, peerOf(request))) {
            return reply.code(404).send({ error: "not_found" });
          }
          return applier.get(id.data);
        },
      );
      scope.post<{ Params: { id: string } }>(
        "/applications/:id/runs",
        { bodyLimit: 2048 },
        async (request, reply) => {
          const id = applierIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const input = applierRunRequestSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_provider" });
          const result = applier.start(id.data, input.data.provider, peerOf(request));
          if ("error" in result) return reply.code(RUN_ERROR_STATUS[result.error]).send(result);
          return reply.code(202).send(result.run);
        },
      );
      scope.post<{ Params: { id: string } }>(
        "/applications/:id/versions",
        { bodyLimit: APPLIER_BODY_LIMIT },
        async (request, reply) => {
          const id = applierIdSchema.safeParse(request.params.id);
          if (!id.success) return reply.code(404).send({ error: "not_found" });
          const input = applierDraftSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_draft" });
          if (!applier.edit(id.data, input.data, peerOf(request))) {
            return reply.code(404).send({ error: "not_found" });
          }
          return reply.code(201).send(applier.get(id.data));
        },
      );
      scope.get<{ Params: { id: string; version: string; part: string; format: string } }>(
        "/applications/:id/versions/:version/:part/:format",
        async (request, reply) => {
          const { id, version, part, format } = request.params;
          const number = Number(version);
          if (
            !applierIdSchema.safeParse(id).success ||
            !/^\d+$/.test(version) ||
            !Number.isSafeInteger(number) ||
            (part !== "resume" && part !== "cover_letter") ||
            (format !== "md" && format !== "pdf")
          ) {
            return reply.code(404).send({ error: "not_found" });
          }
          const source = applier.exportText(id, number, part);
          if (source === undefined) return reply.code(404).send({ error: "not_found" });
          reply.header(
            "content-disposition",
            `attachment; filename="${part}-v${number}.${format}"`,
          );
          if (format === "md") return reply.type("text/markdown; charset=utf-8").send(source);
          const { renderApplierPdf } = await import("./pdf.js");
          return reply
            .type("application/pdf")
            .send(await renderApplierPdf(source, part === "resume" ? "Resume" : "Cover letter"));
        },
      );
    },
    { prefix: "/applier" },
  );
}
