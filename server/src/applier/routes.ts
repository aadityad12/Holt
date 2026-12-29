import {
  APPLIER_BODY_LIMIT,
  APPLIER_DOCUMENT_BYTES,
  APPLIER_LATEX_BYTES,
  APPLIER_PROFILE_FILE_BYTES,
  applierColumnCreateSchema,
  applierColumnOrderSchema,
  applierContextDocumentSchema,
  applierCreateSchema,
  applierEditSchema,
  applierFactsSchema,
  applierIdSchema,
  applierLinesRequestSchema,
  applierLinkSchema,
  applierPartSchema,
  applierPrepareAllSchema,
  applierQuestionSchema,
  applierRunRequestSchema,
  applierStopSchema,
  applierTemplateSaveSchema,
  applierUpdateSchema,
  chatModelChoiceSchema,
  type ApplierPart,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { peerOf, refuseForeignOrigin } from "../auth/rules.js";
import type { Applier } from "./applier.js";

const FILE_NAMES = { resume: "resume", cover_letter: "cover-letter" };

function fileSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function downloadBaseName(
  role: { company: string; role: string } | undefined,
  part: ApplierPart,
  version: number,
): string {
  const prefix = [fileSlug(role?.company ?? ""), fileSlug(role?.role ?? "")]
    .filter(Boolean)
    .join("-");
  return `${prefix === "" ? "" : `${prefix}-`}${FILE_NAMES[part]}-v${String(version)}`;
}
const contextNameSchema = applierContextDocumentSchema.pick({ name: true });
const SMALL_BODY = 2048;
const TEXT_BODY = 32 * 1024;
/** One LaTeX document, with room for the escapes of JSON. */
const LATEX_BODY = 2 * APPLIER_LATEX_BYTES + 1024;
const ERROR_STATUS = {
  not_found: 404,
  provider_unavailable: 400,
  invalid_date: 400,
  unknown_column: 400,
  busy: 409,
  empty_context: 409,
  context_invalid: 409,
  context_too_large: 409,
  template_broken: 409,
  needs_posting: 409,
  links_busy: 409,
  suggestion_answered: 409,
  lines_changed: 409,
  edit_refused: 409,
  invalid_selection: 400,
  no_lines: 404,
  no_documents: 409,
  sent_required: 409,
  sent_recorded: 409,
  posting_too_large: 413,
  draft_too_large: 413,
  template_too_large: 413,
};
const nothingSchema = z.strictObject({});
const refuse = (reply: FastifyReply, error: keyof typeof ERROR_STATUS) =>
  reply.code(ERROR_STATUS[error]).send({ error });
function postingTooLarge(body: unknown): boolean {
  const posting = (body as { posting?: unknown } | null)?.posting;
  return typeof posting === "string" && posting.length > APPLIER_DOCUMENT_BYTES;
}

function sourceTooLarge(body: unknown, limit: number): boolean {
  const source = (body as { source?: unknown } | null)?.source;
  return typeof source === "string" && Buffer.byteLength(source) > limit;
}

const TEXT_TYPES = { md: "text/markdown", tex: "application/x-tex", txt: "text/plain" };

/** Always a download: Holt's own page draws a PDF itself and never opens one as a page. */
function sendFile(
  reply: FastifyReply,
  name: string,
  format: keyof typeof TEXT_TYPES | "pdf",
  body: string | Buffer,
): FastifyReply {
  return reply
    .header("content-disposition", `attachment; filename="${name}.${format}"`)
    .header("x-content-type-options", "nosniff")
    .header("cache-control", "no-store")
    .type(format === "pdf" ? "application/pdf" : `${TEXT_TYPES[format]}; charset=utf-8`)
    .send(body);
}

/** Ends with the request, so that nobody's compile goes on after they have left. */
function whileOpen(reply: FastifyReply): AbortSignal {
  const left = new AbortController();
  reply.raw.once("close", () => left.abort());
  return left.signal;
}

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
        return reply.code(status).send({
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

      type TemplateRoute = { Params: { part: string; format: string } };
      const partOf = ({ part }: { part: string }) => applierPartSchema.safeParse(part).data;
      scope.put<TemplateRoute>(
        "/templates/:part",
        { bodyLimit: LATEX_BODY },
        async (request, reply) => {
          const part = partOf(request.params);
          if (part === undefined) return refuse(reply, "not_found");
          if (sourceTooLarge(request.body, APPLIER_DOCUMENT_BYTES)) {
            return refuse(reply, "template_too_large");
          }
          const input = applierTemplateSaveSchema.safeParse(request.body);
          if (!input.success) return reply.code(400).send({ error: "invalid_template" });
          const problem = await applier.saveTemplate(
            part,
            input.data,
            peerOf(request),
            whileOpen(reply),
          );
          return problem === undefined
            ? applier.context()
            : reply.code(400).send({ error: "invalid_template", problems: [problem] });
        },
      );
      scope.delete<TemplateRoute>(
        "/templates/:part",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          const part = partOf(request.params);
          if (part === undefined) return refuse(reply, "not_found");
          const error = applier.removeTemplate(part, peerOf(request));
          return error === undefined ? applier.context() : refuse(reply, error);
        },
      );
      scope.get<TemplateRoute>("/templates/:part/:format", async (request, reply) => {
        const { format } = request.params;
        const part = partOf(request.params);
        if (part === undefined || (format !== "tex" && format !== "pdf")) {
          return refuse(reply, "not_found");
        }
        const body =
          format === "pdf"
            ? await applier.templatePdf(part)
            : applier.context().templates[part].source;
        if (body === undefined) return refuse(reply, "not_found");
        return sendFile(reply, `${FILE_NAMES[part]}-template`, format, body);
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

      scope.post("/links", { bodyLimit: 2 * SMALL_BODY }, async (request, reply) => {
        const input = applierLinkSchema.safeParse(request.body);
        if (!input.success || input.data.link === null) {
          return reply.code(400).send({ error: "invalid_application" });
        }
        const { link } = input.data;
        const added = await applier.addLink({ ...input.data, link }, peerOf(request));
        if (added === "links_busy") return refuse(reply, added);
        if ("duplicate" in added) return reply.code(409).send({ error: "duplicate", ...added });
        return reply.code(201).send(added);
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
          const { choice, text, selection } = input.data;
          const error = applier.ask(id, choice, text, peerOf(request), selection);
          return error === undefined ? reply.code(202).send(applier.get(id)) : refuse(reply, error);
        },
      );
      type SuggestionRoute = { Params: { id: string; message: string } };
      const messageId = ({ message }: { message: string }) =>
        /^\d{1,15}$/.test(message) ? Number(message) : 0;
      scope.post<SuggestionRoute>(
        "/applications/:id/suggestions/:message/accept",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          // Not even the owner's page can hand over other text to accept.
          if (!nothingSchema.safeParse(request.body).success) {
            return reply.code(400).send({ error: "invalid_body" });
          }
          const result = await applier.accept(
            roleId(request.params),
            messageId(request.params),
            peerOf(request),
            whileOpen(reply),
          );
          return typeof result === "string" ? refuse(reply, result) : result;
        },
      );
      scope.post<SuggestionRoute>(
        "/applications/:id/suggestions/:message/reject",
        { bodyLimit: SMALL_BODY },
        async (request, reply) => {
          if (!nothingSchema.safeParse(request.body).success) {
            return reply.code(400).send({ error: "invalid_body" });
          }
          const id = roleId(request.params);
          const error = applier.reject(id, messageId(request.params), peerOf(request));
          return error === undefined ? applier.get(id) : refuse(reply, error);
        },
      );
      // Both take the owner's text of one document: to keep it, or to make its PDF as well.
      const edited = (request: { body: unknown }, reply: FastifyReply) => {
        if (sourceTooLarge(request.body, APPLIER_LATEX_BYTES)) {
          void refuse(reply, "draft_too_large");
          return undefined;
        }
        const input = applierEditSchema.safeParse(request.body);
        if (!input.success) void reply.code(400).send({ error: "invalid_draft" });
        return input.data;
      };
      scope.post<RoleRoute>(
        "/applications/:id/versions",
        { bodyLimit: LATEX_BODY },
        async (request, reply) => {
          const id = roleId(request.params);
          const input = edited(request, reply);
          if (input === undefined) return reply;
          if (!applier.edit(id, input, peerOf(request))) return refuse(reply, "not_found");
          return reply.code(201).send(applier.get(id));
        },
      );
      scope.post<RoleRoute>(
        "/applications/:id/compile",
        { bodyLimit: LATEX_BODY },
        async (request, reply) => {
          const input = edited(request, reply);
          if (input === undefined) return reply;
          const id = roleId(request.params);
          const result = await applier.compile(id, input, peerOf(request), whileOpen(reply));
          return result ?? refuse(reply, "not_found");
        },
      );
      type DocumentRoute = { Params: { id: string; version: string; part: string } };
      // Changes nothing. It is a POST so that the highlighted words are in no address.
      scope.post<DocumentRoute>(
        "/applications/:id/versions/:version/:part/lines",
        { bodyLimit: TEXT_BODY },
        async (request, reply) => {
          const number = Number(request.params.version);
          const part = partOf(request.params);
          if (!Number.isSafeInteger(number) || part === undefined) {
            return refuse(reply, "not_found");
          }
          const place = applierLinesRequestSchema.safeParse(request.body);
          if (!place.success) return refuse(reply, "invalid_selection");
          const lines = applier.lines(roleId(request.params), number, part, place.data);
          if (lines === undefined) return refuse(reply, "not_found");
          return lines === "no_lines" ? refuse(reply, lines) : lines;
        },
      );
      scope.delete<{ Params: { id: string } }>("/applications/:id", async (request, reply) => {
        if (!applier.remove(roleId(request.params), peerOf(request))) {
          return refuse(reply, "not_found");
        }
        return { ok: true };
      });
      scope.get<{ Params: { id: string; version: string; part: string; format: string } }>(
        "/applications/:id/versions/:version/:part/:format",
        async (request, reply) => {
          const { version, format } = request.params;
          const id = roleId(request.params);
          const number = Number(version);
          const part = partOf(request.params);
          if (!/^\d+$/.test(version) || !Number.isSafeInteger(number) || part === undefined) {
            return refuse(reply, "not_found");
          }
          const document = applier.document(id, number, part);
          const appSummary = applier.get(id);
          const baseName = downloadBaseName(appSummary, part, number);
          const send = (
            kind: keyof typeof TEXT_TYPES | "pdf",
            body: string | Buffer | undefined,
          ) =>
            body === undefined ? refuse(reply, "not_found") : sendFile(reply, baseName, kind, body);
          if (format === "txt") return send("txt", applier.words(id, number, part));
          if (document?.format === "latex") {
            if (format === "tex") return send("tex", document.text);
            if (format === "pdf") return send("pdf", applier.pdf(id, number, part));
          }
          if (document?.format === "markdown") {
            if (format === "md") return send("md", document.text);
            if (format === "pdf") {
              const { renderApplierPdf } = await import("./pdf.js");
              const title = part === "resume" ? "Resume" : "Cover letter";
              return send("pdf", await renderApplierPdf(document.text, title));
            }
          }
          return refuse(reply, "not_found");
        },
      );
    },
    { prefix: "/applier" },
  );
}
