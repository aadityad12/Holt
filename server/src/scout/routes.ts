import { isValidScoutSlug } from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf } from "../auth/rules.js";
import type { RunsPoller } from "./runs.js";
import type { ScoutSync } from "./sync.js";

export type ScoutSyncService = Pick<
  ScoutSync,
  "start" | "stop" | "loadCached" | "syncFromApi" | "summary" | "item" | "status"
>;
export type RunsService = Pick<RunsPoller, "start" | "stop" | "getSnapshot">;

export interface ScoutServices {
  sync: ScoutSyncService;
  runs: RunsService;
  /** `scout.data_repo`, the target of audit rows. */
  dataRepo: string;
  /** `submit_url` from the config. */
  submitUrl?: string;
}

export interface ScoutApiDependencies extends ScoutServices {
  audit: AuditFn;
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

/** `POST /api/sync` takes nothing, so a larger body is refused unread. */
const SYNC_BODY_LIMIT = 1024;

const NOT_JSON = Symbol("not JSON");

/** No body, or `{}`. */
function isEmptyBody(body: unknown): boolean {
  if (body === undefined) {
    return true;
  }
  return (
    typeof body === "object" &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).length === 0
  );
}

/** The scout routes, under /api. The plugin's hooks require sign-in. */
export function registerScoutApi(api: FastifyInstance, deps: ScoutApiDependencies): void {
  // A same-origin GET sends no Origin. One that does send it must send ours.
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    const { origin } = request.headers;
    if (origin !== undefined && origin !== deps.publicOrigin) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };

  api.get("/scout", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const summary = deps.sync.summary();
    return deps.submitUrl === undefined ? summary : { ...summary, submit_url: deps.submitUrl };
  });

  api.get<{ Params: { slug: string } }>(
    "/scout/item/:slug",
    { onRequest },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { slug } = request.params;
      if (!isValidScoutSlug(slug)) {
        return reply.code(400).send({ error: "invalid slug" });
      }
      const item = deps.sync.item(slug);
      if (item === undefined) {
        return reply.code(404).send({ error: "item not found" });
      }
      return { item, sync: deps.sync.status() };
    },
  );

  // A plugin of its own: its JSON parser, which allows no body at all, is not
  // the one the other routes use. It inherits the sign-in hooks of `api`.
  void api.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_request, body, done) => {
        const text = String(body);
        if (text === "") {
          done(null, undefined);
          return;
        }
        try {
          done(null, JSON.parse(text) as unknown);
        } catch {
          done(null, NOT_JSON);
        }
      },
    );

    scope.post("/sync", { bodyLimit: SYNC_BODY_LIMIT }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!isEmptyBody(request.body)) {
        return reply.code(400).send({ error: "invalid_body" });
      }
      const outcome = await deps.sync.syncFromApi();
      const { sync } = outcome;
      const ok = sync.last_error === null;
      deps.audit({
        actor: "owner",
        peer: peerOf(request),
        action: "scout.sync",
        target: deps.dataRepo,
        result: outcome.limited ? "refused" : ok ? "ok" : "error",
        detail: {
          commit: sync.commit,
          schema: sync.schema,
          ...(outcome.limited
            ? { error: "rate limited" }
            : sync.last_error === null
              ? {}
              : { error: sync.last_error.slice(0, 300) }),
        },
      });
      if (outcome.limited) {
        return reply.code(429).header("retry-after", String(outcome.retryAfterSeconds)).send({
          error: "sync was run moments ago",
          retry_after_seconds: outcome.retryAfterSeconds,
          sync,
        });
      }
      return { ok, sync };
    });
  });

  api.get("/runs", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.runs.getSnapshot();
  });
}
