import { isValidScoutSlug } from "@holt/shared";
import type { FastifyInstance } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf } from "../auth/rules.js";
import type { RunsPoller } from "./runs.js";
import type { ScoutSync } from "./sync.js";

export type ScoutSyncService = Pick<
  ScoutSync,
  "start" | "stop" | "syncFromApi" | "summary" | "item" | "status"
>;
export type RunsService = Pick<RunsPoller, "start" | "stop" | "getSnapshot">;

export interface ScoutServices {
  sync: ScoutSyncService;
  runs: RunsService;
  /** `scout.data_repo`, the target of audit rows. */
  dataRepo: string;
}

export interface ScoutApiDependencies extends ScoutServices {
  audit: AuditFn;
}

/** The scout routes, under /api. The plugin's hooks require sign-in. */
export function registerScoutApi(api: FastifyInstance, deps: ScoutApiDependencies): void {
  api.get("/scout", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.sync.summary();
  });

  api.get<{ Params: { slug: string } }>("/scout/item/:slug", async (request, reply) => {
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
  });

  api.post("/sync", async (request, reply) => {
    reply.header("cache-control", "no-store");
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

  api.get("/runs", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return deps.runs.getSnapshot();
  });
}
