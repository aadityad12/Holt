import type { FastifyReply, FastifyRequest } from "fastify";
import { sanitizeUrlPath } from "../safe-url.js";

/**
 * Placeholder for sign-in (#6): rejects every request with 401.
 *
 * Why: /api/status reports the version, uptime and database state, and later
 * the sync and token info. Sign-in does not exist yet, and the web socket is
 * reachable by anything that can connect to it, so the safe default is that no
 * request is authenticated. #6 replaces this with the real check (owner
 * Tailscale login plus pairing cookie).
 *
 * The root path guard and the API and page plugins share this gate. The
 * root guard also covers API routes registered outside the API plugin.
 */
export async function denyAllUntilSignIn(
  _request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  await reply.code(401).send({ error: "unauthorized" });
}

function isApiPath(path: string | undefined): boolean {
  if (path === undefined) {
    return false;
  }
  const lower = path.toLowerCase();
  return lower === "/api" || lower.startsWith("/api/");
}

function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** An onRequest hook that answers (401) a request that is not signed in and lets the rest through. */
export type SignInGate = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Root-level onRequest hook: runs `gate` for every request under the /api path
 * prefix. It looks at the matched route pattern and at the request path, both
 * as sent and percent-decoded and in any letter case, so the router cannot map
 * a differently written path to an /api route around the gate.
 */
export function guardApiPaths(gate: SignInGate): SignInGate {
  return async (request, reply) => {
    const path = sanitizeUrlPath(request.url);
    if (isApiPath(request.routeOptions.url) || isApiPath(path) || isApiPath(decodedPath(path))) {
      await gate(request, reply);
    }
  };
}
