/**
 * `GET /api/owner-shell` and `GET /ws/owner-shell`. Both are behind the same
 * request rules as every other route (identity, Origin, session cookie), refuse
 * the agent socket, and run the same checks. Nothing is read from the query but
 * `sessionId` and `repo`; a `token=` in it does nothing.
 */
import { ownerShellResponseSchema, TERMINAL_CLOSE_REFUSED } from "@holt/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { peerOf, refuseForeignOrigin, sessionOf } from "../auth/rules.js";
import type { SessionConnections, SessionRow } from "../auth/sessions.js";
import { isAgentSocketRequest } from "../sessions/channel.js";
import { serveViewer, type Heartbeat } from "../terminal/serve.js";
import type { OwnerShellCheck, OwnerShellChecks, OwnerShellTarget } from "./checks.js";
import type { OwnerShellHub } from "./hub.js";

/** Most refusal rows for one device and reason in this long. */
const REFUSAL_ROW_WINDOW_MS = 60_000;

export interface OwnerShellServices {
  checks: OwnerShellChecks;
  hub: OwnerShellHub;
  audit: AuditFn;
  /** True for a request that arrived on the internal agent socket. Defaults to the real check. */
  isAgentRequest?: (request: FastifyRequest) => boolean;
  /** Tests only: shorter intervals than the real ones. */
  heartbeat?: Heartbeat;
}

type Refused = Extract<OwnerShellCheck, { ok: false }>;

function targetOf(request: FastifyRequest): OwnerShellTarget {
  const query = request.query as Record<string, unknown>;
  return {
    ...(query["sessionId"] === undefined ? {} : { sessionId: query["sessionId"] }),
    ...(query["repo"] === undefined ? {} : { repo: query["repo"] }),
  };
}

/** The refusals and checks the two routes share. */
export function createOwnerShellGate(deps: OwnerShellServices) {
  const isAgentRequest = deps.isAgentRequest ?? isAgentSocketRequest;
  const lastRow = new Map<string, number>();

  /** Records a refusal, at most one row a minute for each device and reason. */
  const record = (request: FastifyRequest, refused: Refused): void => {
    // A shell that is off has nothing to say in the log.
    if (refused.refusal.code === "disabled") return;
    const device = sessionOf(request)?.device_label ?? "";
    const key = `${device}\u0000${refused.refusal.code}`;
    const now = Date.now();
    if (now - (lastRow.get(key) ?? 0) < REFUSAL_ROW_WINDOW_MS) return;
    if (lastRow.size >= 256) lastRow.clear();
    lastRow.set(key, now);
    deps.audit({
      actor: device === "" ? "owner" : `owner:${device}`,
      peer: peerOf(request),
      action: "owner_shell.refused",
      target: refused.repo ?? "",
      result: "refused",
      detail: {
        device_label: device,
        unix_user: deps.checks.unixUser,
        reason: refused.refusal.code,
        status: refused.status,
        ...(refused.repo === null ? {} : { repo: refused.repo }),
      },
    });
  };

  const check = async (
    request: FastifyRequest,
    session: SessionRow | undefined,
    options?: { fresh?: boolean },
  ): Promise<OwnerShellCheck> => {
    const forbidden = (error: string): Refused => ({
      ok: false,
      status: 403,
      refusal: { code: "forbidden", error },
      repo: null,
    });
    const outcome = isAgentRequest(request)
      ? forbidden("the owner shell cannot be opened from the agent socket")
      : session === undefined
        ? forbidden("the owner shell needs a signed-in browser")
        : await deps.checks.check(session.verified_at, targetOf(request), options);
    if (!outcome.ok) record(request, outcome);
    return outcome;
  };

  const refuse = (reply: FastifyReply, refused: Refused) =>
    reply.code(refused.status).header("cache-control", "no-store").send(refused.refusal);

  return { check, refuse };
}

export type OwnerShellGate = ReturnType<typeof createOwnerShellGate>;

/** `GET /api/owner-shell`, under /api. The plugin's hooks require sign-in. */
export function registerOwnerShellApi(
  api: FastifyInstance,
  deps: { gate: OwnerShellGate; publicOrigin?: string },
): void {
  api.get(
    "/owner-shell",
    { onRequest: refuseForeignOrigin(deps.publicOrigin), config: { auditRefusals: true } },
    async (request, reply) => {
      const outcome = await deps.gate.check(request, sessionOf(request));
      if (!outcome.ok) {
        return deps.gate.refuse(reply, outcome);
      }
      reply.header("cache-control", "no-store");
      return ownerShellResponseSchema.parse(outcome.body);
    },
  );
}

/** `GET /ws/owner-shell`, under /ws. */
export function registerOwnerShellRoute(
  scope: FastifyInstance,
  deps: OwnerShellServices & {
    gate: OwnerShellGate;
    connections: SessionConnections;
    publicOrigin?: string;
  },
): void {
  scope.get(
    "/owner-shell",
    {
      websocket: true,
      onRequest: refuseForeignOrigin(deps.publicOrigin),
      config: { auditRefusals: true },
      // Before the upgrade, so a refusal is an HTTP status.
      preValidation: async (request, reply) => {
        const outcome = await deps.gate.check(request, sessionOf(request));
        if (!outcome.ok) {
          return deps.gate.refuse(reply, outcome);
        }
        return undefined;
      },
    },
    (socket, request) => {
      serveViewer(socket, request, {
        connections: deps.connections,
        heartbeat: deps.heartbeat,
        // An open shell does not outlive the age a new one is allowed.
        expired: (session) => deps.checks.stale(session.verified_at),
        open: async ({ session, sink, peer, cancelled }) => {
          // Again, now that the socket is open: re-check if the clone changed since preflight.
          const outcome = await deps.gate.check(request, session, { fresh: true });
          if (!outcome.ok) {
            return { ok: false, code: TERMINAL_CLOSE_REFUSED, reason: outcome.refusal.code };
          }
          return deps.hub.open({
            sink,
            peer,
            cancelled,
            deviceLabel: session.device_label,
            sessionId: outcome.sessionId,
            repo: outcome.repo,
          });
        },
      });
    },
  );
}
