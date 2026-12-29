import {
  availabilityResponseSchema,
  isValidScoutSlug,
  type AvailabilityResponse,
  type NightlyDispatchDto,
  type ScoutNotConnected,
} from "@holt/shared";
import type { FastifyInstance } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin } from "../auth/rules.js";
import { SCOUT_NOT_CONNECTED_ERROR } from "../config.js";
import type { FetchLike } from "../credentials.js";
import { LIST_MAX_AGE_MS, type AvailabilityService } from "./availability.js";
import { mergeScoutItem } from "./item-extras.js";
import { registerPullsApi } from "./pulls/routes.js";
import type { PullFollower } from "./pulls/service.js";
import type { RunsPoller } from "./runs.js";
import type { ScoutSync } from "./sync.js";

export type ScoutSyncService = Pick<
  ScoutSync,
  | "start"
  | "stop"
  | "loadCached"
  | "syncFromApi"
  | "syncAfterCurrent"
  | "summary"
  | "item"
  | "pullRequests"
  | "inFlightStatus"
  | "repoModes"
  | "status"
> &
  /** Absent in a test double, which never changes files under a reader. */
  Partial<
    Pick<
      ScoutSync,
      "withCopy" | "itemExtras" | "publicFor" | "disclosureFor" | "evaluationSnapshot"
    >
  >;
export type RunsService = Pick<
  RunsPoller,
  "start" | "stop" | "getSnapshot" | "onUpdate" | "pollNow" | "expectRuns"
>;

export interface ScoutActMeta {
  /** `snooze_days` from the vendored `act-dispatch.json` contract. */
  snoozeDays: number;
  /** The actions Holt may dispatch (`actions.enabled` ∩ contract). */
  enabledActions: readonly string[];
}

export interface ScoutServices {
  sync: ScoutSyncService;
  runs: RunsService;
  /** `scout.data_repo`, the target of audit rows. */
  dataRepo: string;
  /** Set when Holt runs without Scout. */
  notConnected?: ScoutNotConnected | undefined;
  /** Whether the issues of the picks are still free. Absent without Scout. */
  availability?: AvailabilityService;
  /** The pull requests that were sent. Absent without Scout. */
  pulls?: PullFollower;
  imageFetch?: FetchLike;
  /** `submit_url` from the config. */
  submitUrl?: string;
  /** Contract and config for the Picks screen. */
  act?: ScoutActMeta;
  /** Current or recent Holt-dispatched nightly run, if tracked. */
  nightlyDispatch?: () => NightlyDispatchDto | null;
}

export interface ScoutApiDependencies extends ScoutServices {
  audit: AuditFn;
  /** `public_origin` from the config. Without it, every `Origin` is foreign. */
  publicOrigin?: string;
}

/** The groups of the Picks page. */
const PICK_GROUPS = new Set(["ready", "pairing", "briefings", "snoozed"]);
const MAX_CHECKED = 100;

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
  const onRequest = refuseForeignOrigin(deps.publicOrigin);

  api.get("/scout", { onRequest }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const summary = deps.sync.summary();
    return {
      ...summary,
      ...(deps.submitUrl === undefined ? {} : { submit_url: deps.submitUrl }),
      ...(deps.act === undefined
        ? {}
        : { snooze_days: deps.act.snoozeDays, enabled_actions: [...deps.act.enabledActions] }),
      ...(deps.notConnected === undefined ? {} : { not_connected: deps.notConnected }),
    };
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
      const found = deps.sync.item(slug);
      if (found === undefined) {
        return reply.code(404).send({ error: "item not found" });
      }
      const extras = (await deps.sync.itemExtras?.(slug)) ?? {};
      const pub = deps.sync.publicFor?.(found.key);
      const item = mergeScoutItem(
        found,
        extras,
        pub === undefined ? undefined : { featured: pub.featured, summary: pub.summary },
      );
      return { item, sync: deps.sync.status() };
    },
  );

  api.get<{ Querystring: { slug?: unknown } }>(
    "/scout/availability",
    { onRequest },
    async (request, reply): Promise<AvailabilityResponse | undefined> => {
      reply.header("cache-control", "no-store");
      const { slug } = request.query;
      let keys: string[];
      if (slug === undefined) {
        const groups = deps.sync.summary().inbox.filter((group) => PICK_GROUPS.has(group.id));
        keys = [...new Set(groups.flatMap((group) => group.items.map((item) => item.key)))];
      } else {
        if (typeof slug !== "string" || !isValidScoutSlug(slug))
          return reply.code(400).send({ error: "invalid slug" });
        const found = deps.sync.item(slug);
        if (found === undefined) return reply.code(404).send({ error: "item not found" });
        keys = [found.key];
      }
      const items =
        deps.availability === undefined
          ? []
          : await deps.availability.check(
              keys.filter(Boolean).slice(0, MAX_CHECKED),
              LIST_MAX_AGE_MS,
            );
      return availabilityResponseSchema.parse({ items });
    },
  );

  registerPullsApi(api, {
    pulls: deps.pulls,
    imageFetch: deps.imageFetch,
    publicOrigin: deps.publicOrigin,
  });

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
      if (deps.notConnected !== undefined) {
        return reply.code(409).send({ error: SCOUT_NOT_CONNECTED_ERROR });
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
    const snapshot = deps.runs.getSnapshot();
    return deps.nightlyDispatch === undefined
      ? snapshot
      : { ...snapshot, nightly_dispatch: deps.nightlyDispatch() };
  });
}
