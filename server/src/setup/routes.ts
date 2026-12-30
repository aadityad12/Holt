/**
 * The setup guide: what the owner has done so far, read from the database and
 * the config each time, and the two things the guide itself remembers.
 */
import { existsSync } from "node:fs";
import { setupStatusSchema, updateSetupRequestSchema, type SetupStatusDto } from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LATEX_SOCKET } from "../applier/latex/compiler.js";
import { refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import { listLiveSessions } from "../auth/sessions.js";
import { scoutSource, type HoltConfig } from "../config.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";

export interface SetupRouteDependencies {
  db: Db;
  config: Pick<HoltConfig, "public_origin" | "ntfy" | "scout">;
  /** Whether a notification would be sent. Defaults to a topic being set, which misses a lost token. */
  ntfyEnabled?: () => boolean;
  /** Whether documents can be compiled. Defaults to the compiler's socket being there. */
  latexEnabled?: () => boolean;
  now?: () => number;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

interface SetupRow {
  dismissed_at: string | null;
  first_task_session_id: string | null;
}

export function registerSetupRoutes(api: FastifyInstance, deps: SetupRouteDependencies): void {
  const { db, config } = deps;
  const now = deps.now ?? Date.now;
  const latexEnabled = deps.latexEnabled ?? (() => existsSync(LATEX_SOCKET));
  const ntfyEnabled = deps.ntfyEnabled ?? (() => config.ntfy.topic !== "");
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const ownerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    if (isAgentRequest(request) || sessionOf(request) === undefined) {
      return reply.code(403).send({ error: "forbidden" });
    }
    return undefined;
  };
  const onRequest = [refuseForeignOrigin(config.public_origin), ownerOnly];

  const status = (): SetupStatusDto => {
    const row = db
      .prepare("SELECT dismissed_at, first_task_session_id FROM setup_state WHERE id = 1")
      .get() as SetupRow | undefined;
    const browsers = listLiveSessions(db, now()).filter((session) => session.scope === "full");
    // A turn that failed, such as for an expired sign-in, ends with a `result` event as well:
    // only a chat in which the agent also said something has worked.
    const answered = db
      .prepare(
        "SELECT EXISTS (SELECT 1 FROM agent_sessions AS s WHERE s.kind = 'chat' " +
          "AND EXISTS (SELECT 1 FROM chat_events AS e " +
          "WHERE e.session_id = s.id AND e.type = 'result') " +
          "AND EXISTS (SELECT 1 FROM chat_events AS a " +
          "WHERE a.session_id = s.id AND a.type = 'assistant_text'))",
      )
      .pluck()
      .get();
    return setupStatusSchema.parse({
      dismissed: row !== undefined && row.dismissed_at !== null,
      has_paired_second_device: browsers.length >= 2,
      has_completed_chat: answered === 1,
      first_task_session_id: row?.first_task_session_id ?? null,
      optional: {
        ntfy_configured: ntfyEnabled(),
        latex_enabled: latexEnabled(),
        scout_connected: scoutSource(config.scout) !== undefined,
      },
      public_origin: config.public_origin,
    });
  };

  api.get("/setup", { onRequest }, async () => status());

  api.put(
    "/setup",
    { onRequest, bodyLimit: 1024, config: { auditRefusals: true } },
    async (request, reply) => {
      const parsed = updateSetupRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "bad_request" });
      }
      const { dismissed, first_task_session_id: firstTask } = parsed.data;
      db.transaction(() => {
        db.prepare("INSERT INTO setup_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING").run();
        if (dismissed !== undefined) {
          db.prepare("UPDATE setup_state SET dismissed_at = ? WHERE id = 1").run(
            dismissed ? new Date(now()).toISOString() : null,
          );
        }
        if (firstTask !== undefined) {
          db.prepare("UPDATE setup_state SET first_task_session_id = ? WHERE id = 1").run(
            firstTask,
          );
        }
      }).immediate();
      return status();
    },
  );
}
