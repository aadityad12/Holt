/**
 * The owner's signed-in devices: list them, sign one out, and make a pairing
 * code for another. Under /api, behind the request rules, which accept only a
 * `full` session here. Codes and links always name `public_origin`: another
 * device cannot reach the box's own browser address.
 */
import {
  createdPairingCodeSchema,
  createPairingCodeRequestSchema,
  devicesResponseSchema,
  pairingCodeStatusSchema,
  type CreatedPairingCodeDto,
  type DevicesResponseDto,
} from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { formatPairingCode } from "../auth/codes.js";
import {
  cancelPairingCode,
  createBrowserPairingCode,
  FULL_GRANT,
  getBrowserPairingCodeStatus,
  type BrowserCodeError,
  type PairingGrant,
} from "../auth/pairing.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import {
  listLiveSessions,
  revokeSessionTree,
  type SessionConnections,
  type SessionRow,
} from "../auth/sessions.js";
import type { Db } from "../db.js";
import { isAgentSocketRequest } from "../sessions/channel.js";

export interface DeviceRouteDependencies {
  db: Db;
  audit: AuditFn;
  /** `public_origin` from the config. */
  publicOrigin: string;
  /** `owner.tailscale_login` from the config: the login another device must use. */
  ownerLogin: string;
  /** The open WebSockets, so a device that is signed out loses them at once. */
  connections?: Pick<SessionConnections, "closeSession">;
  now?: () => number;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
}

const ID = /^[1-9][0-9]{0,14}$/;

const STATUS: Readonly<Record<BrowserCodeError, 400 | 403 | 429>> = {
  issuer_not_allowed: 403,
  only_direct_session_can_pair: 403,
  invalid_label: 400,
  rate_limited: 429,
};

export function registerDeviceRoutes(api: FastifyInstance, deps: DeviceRouteDependencies): void {
  const now = deps.now ?? Date.now;
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const ownerOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store");
    if (isAgentRequest(request) || sessionOf(request) === undefined) {
      return reply.code(403).send({ error: "forbidden" });
    }
    return undefined;
  };
  const read = { onRequest: [refuseForeignOrigin(deps.publicOrigin), ownerOnly] };
  const write = { ...read, bodyLimit: 1024, config: { auditRefusals: true } };
  /** The session `ownerOnly` found. */
  const signedIn = (request: FastifyRequest): SessionRow => {
    const session = sessionOf(request);
    if (session === undefined) {
      throw new Error("a device route ran without a session");
    }
    return session;
  };

  api.get("/devices", read, async (request): Promise<DevicesResponseDto> => {
    const current = signedIn(request);
    return devicesResponseSchema.parse({
      devices: listLiveSessions(deps.db, now()).map((row) => ({
        id: row.id,
        device_label: row.device_label,
        scope: row.scope,
        created_at: row.created_at,
        last_seen_at: row.last_seen_at,
        verified_at: row.verified_at,
        added_by: row.added_by,
        current: row.id === current.id,
      })),
      public_origin: deps.publicOrigin,
      tailscale_login: deps.ownerLogin,
      can_pair_browsers: current.added_by === null,
    });
  });

  api.post("/devices/pairing-codes", write, async (request, reply) => {
    const parsed = createPairingCodeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "bad_request" });
    }
    const { scope, label } = parsed.data;
    const grant: PairingGrant =
      scope === "usage:push" ? { scope, deviceLabel: label ?? "" } : FULL_GRANT;
    const made = createBrowserPairingCode(deps.db, deps.audit, signedIn(request), now(), grant, {
      peer: peerOf(request),
    });
    if (!made.ok) {
      return reply.code(STATUS[made.error]).send({ error: made.error });
    }
    const code = formatPairingCode(made.code);
    const url = `${deps.publicOrigin}/pair`;
    const body: CreatedPairingCodeDto = {
      id: made.id,
      code,
      url,
      qr_url: `${url}#code=${code}`,
      expires_at: made.expires_at,
      scope: made.scope,
    };
    return reply.code(201).send(createdPairingCodeSchema.parse(body));
  });

  api.get<{ Params: { id: string } }>(
    "/devices/pairing-codes/:id",
    read,
    async (request, reply) => {
      const { id } = request.params;
      const status = ID.test(id)
        ? getBrowserPairingCodeStatus(deps.db, Number(id), signedIn(request).id, now())
        : undefined;
      return status === undefined
        ? reply.code(404).send({ error: "not_found" })
        : pairingCodeStatusSchema.parse(status);
    },
  );

  api.delete<{ Params: { id: string } }>(
    "/devices/pairing-codes/:id",
    write,
    async (request, reply) => {
      const { id } = request.params;
      const cancelled =
        ID.test(id) &&
        cancelPairingCode(
          deps.db,
          deps.audit,
          Number(id),
          signedIn(request).id,
          peerOf(request),
          now(),
        );
      return cancelled ? { ok: true } : reply.code(404).send({ error: "not_found" });
    },
  );

  api.delete<{ Params: { id: string } }>("/devices/:id", write, async (request, reply) => {
    const id = ID.test(request.params.id) ? Number(request.params.id) : 0;
    const revokedIds = id === 0 ? [] : revokeSessionTree(deps.db, id, now());
    if (revokedIds.length === 0) {
      return reply.code(404).send({ error: "not_found" });
    }
    for (const revokedId of revokedIds) {
      deps.connections?.closeSession(revokedId);
    }
    // Like holt-admin revoke, the sign-out stands when this row cannot be written.
    deps.audit({
      actor: "owner",
      action: "session.revoke",
      result: "ok",
      peer: peerOf(request),
      target: `session:${id}`,
      detail: { session_id: id, count: revokedIds.length },
    });
    return { ok: true };
  });
}
