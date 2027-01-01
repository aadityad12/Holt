import { saveContextRequestSchema } from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { listNotes, saveNote } from "./notes.js";

export interface NotesApiDependencies {
  db: Db;
  audit: AuditFn;
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

/**
 * The owner's notes, under /api. Only the owner in a signed-in browser reads and writes them: an
 * agent that could would leave instructions for every later chat.
 */
export function registerNotesApi(api: FastifyInstance, deps: NotesApiDependencies): void {
  const { db, audit } = deps;
  const ownerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    if (isAgentSocketRequest(request) || sessionOf(request) === undefined)
      return reply.code(403).send({ error: "notes need a signed-in browser" });
    return undefined;
  };
  const read = { onRequest: [refuseForeignOrigin(deps.publicOrigin), ownerOnly] };

  api.get("/context", read, () => ({ notes: listNotes(db) }));

  api.put(
    "/context",
    { ...read, bodyLimit: 32 * 1024, config: { auditRefusals: true } },
    async (request, reply) => {
      const parsed = saveContextRequestSchema.safeParse(request.body);
      const saved = parsed.success
        ? saveNote(db, parsed.data, Date.now())
        : { ok: false as const, status: 400, error: "bad request" };
      // Which note and how long it is, never what it says.
      audit({
        actor: `owner:${sessionOf(request)!.device_label}`,
        peer: peerOf(request),
        action: "context.save",
        ...(parsed.success ? { target: parsed.data.scope } : {}),
        result: saved.ok ? "ok" : "refused",
        detail: {
          ...(parsed.success
            ? { scope: parsed.data.scope, bytes: Buffer.byteLength(parsed.data.text) }
            : {}),
          ...(saved.ok ? {} : { status: saved.status }),
        },
      });
      if (saved.ok) return { note: saved.note };
      return reply
        .code(saved.status)
        .send({ error: saved.error, ...("note" in saved ? { note: saved.note } : {}) });
    },
  );
}
