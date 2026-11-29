import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Placeholder for sign-in (#6). Every route under /api is registered behind
 * this hook, and it rejects every request.
 *
 * Why: /api/status reports the version, uptime and database state, and later
 * the sync and token info. Sign-in does not exist yet, and the web socket is
 * reachable by anything that can connect to it, so the safe default is that no
 * request is authenticated. #6 replaces this hook with the real check (owner
 * Tailscale login plus pairing cookie). Until then a route added under /api
 * by mistake stays closed instead of open.
 */
export async function denyAllUntilSignIn(
  _request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  await reply.code(401).send({ error: "unauthorized" });
}
