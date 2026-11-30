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
 * Two hooks use it. The /api plugin in http.ts adds it to its own routes, and
 * `denyApiPathUntilSignIn` below adds it for every request under /api/, so a
 * route registered anywhere else under that prefix is closed as well.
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

/**
 * Root-level onRequest hook: answers 401 to every request under the /api path
 * prefix until sign-in (#6) exists. It looks at the matched route pattern and at
 * the request path, both as sent and percent-decoded and in any letter case, so
 * the router cannot map a differently written path to an /api route.
 * #6 removes this hook and guards the /api plugin with the real check.
 */
export async function denyApiPathUntilSignIn(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const path = sanitizeUrlPath(request.url);
  if (isApiPath(request.routeOptions.url) || isApiPath(path) || isApiPath(decodedPath(path))) {
    await denyAllUntilSignIn(request, reply);
  }
}
