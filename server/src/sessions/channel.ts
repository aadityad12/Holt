/**
 * Which listener a request came in on. Only the web socket, with the sign-in
 * rules in front of it, is for the owner's browser. The agent socket (the
 * listener the agent sessions talk to, not served yet) marks the requests it
 * hands to the app, and a route that is for the owner alone refuses them.
 */
import type { IncomingMessage } from "node:http";
import type { FastifyRequest } from "fastify";

const agentRequests = new WeakSet<IncomingMessage>();

/** Called by the agent socket's listener for every request, before the app sees it. */
export function markAgentSocketRequest(raw: IncomingMessage): void {
  agentRequests.add(raw);
}

/** True for a request that arrived on the agent socket. Nothing in the request can say otherwise. */
export function isAgentSocketRequest(request: FastifyRequest): boolean {
  return agentRequests.has(request.raw);
}
