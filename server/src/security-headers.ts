import type { ServerResponse } from "node:http";
import type { FastifyReply } from "fastify";

/**
 * Headers on every response (docs/operations.md, "Response headers").
 *
 * `style-src 'unsafe-inline'` is there for the terminal library, which sets
 * inline styles. It does not allow scripts. This policy is sent with every
 * response and no route can drop or replace it. A route may add a stricter
 * policy of its own (the /audit page allows no script at all and only its
 * own style, by hash): both are sent, and a browser enforces every policy it
 * receives, so the result is their intersection. A route that sets a looser
 * policy changes nothing.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; " +
  "worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; " +
  "object-src 'none'";

/** Two years. The host is a tailnet name with a real certificate, served only over HTTPS. */
export const STRICT_TRANSPORT_SECURITY = "max-age=63072000";

/** Headers set on every response, replacing whatever a route set. */
export const FIXED_HEADERS: Readonly<Record<string, string>> = {
  "strict-transport-security": STRICT_TRANSPORT_SECURITY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

/** The same headers as raw `Name: value` lines, for answers written straight to a socket. */
export function rawSecurityHeaderLines(): string {
  let text = `Content-Security-Policy: ${CONTENT_SECURITY_POLICY}\r\n`;
  for (const [name, value] of Object.entries(FIXED_HEADERS)) {
    text += `${name}: ${value}\r\n`;
  }
  return `${text}Cache-Control: no-store\r\n`;
}

/**
 * The Content-Security-Policy header lines to send: the baseline first, then
 * the policies a route set, each once. `current` is what the response holds.
 */
export function enforcedPolicies(current: unknown): string[] {
  const routeSet = (Array.isArray(current) ? current : [current]).filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
  return [...new Set([CONTENT_SECURITY_POLICY, ...routeSet])];
}

/**
 * Sets the response headers. `api` is true for a request under /api/, which
 * also gets `Cache-Control: no-store`. Safe to call more than once.
 */
export function applySecurityHeaders(reply: FastifyReply, api: boolean): void {
  const policies = enforcedPolicies(reply.getHeader("content-security-policy"));
  void reply.header("content-security-policy", policies.length === 1 ? policies[0] : policies);
  for (const [name, value] of Object.entries(FIXED_HEADERS)) {
    void reply.header(name, value);
  }
  if (api) {
    void reply.header("cache-control", "no-store");
  }
}

const CSP_HEADER = "content-security-policy";
const enforced = new WeakSet<ServerResponse>();

/** Removes `names` (lower case) from the headers a writeHead call passes; returns what it held of CSP. */
function takeHeaders(headers: unknown, names: ReadonlySet<string>): unknown[] {
  // Returns the values taken for the Content-Security-Policy header only.
  const taken: unknown[] = [];
  if (Array.isArray(headers)) {
    // Flat [name, value, name, value] or [[name, value], ...].
    const nested = headers.length > 0 && Array.isArray(headers[0]);
    const step = nested ? 1 : 2;
    for (let index = headers.length - step; index >= 0; index -= step) {
      const name = nested ? (headers[index] as unknown[])[0] : headers[index];
      if (typeof name === "string" && names.has(name.toLowerCase())) {
        const removed = headers.splice(index, step) as unknown[];
        if (name.toLowerCase() === CSP_HEADER) {
          taken.push(nested ? (removed[0] as unknown[])[1] : removed[1]);
        }
      }
    }
  } else if (typeof headers === "object" && headers !== null) {
    const bag = headers as Record<string, unknown>;
    for (const name of Object.keys(bag)) {
      if (names.has(name.toLowerCase())) {
        if (name.toLowerCase() === CSP_HEADER) {
          taken.push(bag[name]);
        }
        delete bag[name];
      }
    }
  }
  return taken;
}

/**
 * Makes the security headers survive to the moment the headers are written:
 * `writeHead` of `res` adds the baseline CSP (keeping every other policy the
 * response holds, a route's own included) and the fixed headers, whatever a
 * route-scoped `onSend` hook or a raw reply did to them. Fastify runs those
 * hooks after the application's, so only the final write can be trusted.
 * Safe to call more than once for a response.
 */
export function enforceSecurityHeadersAtWrite(res: ServerResponse, api: boolean): void {
  if (enforced.has(res)) {
    return;
  }
  enforced.add(res);
  const original = res.writeHead.bind(res) as (...args: unknown[]) => ServerResponse;
  const names = new Set([
    CSP_HEADER,
    ...Object.keys(FIXED_HEADERS),
    ...(api ? ["cache-control"] : []),
  ]);
  res.writeHead = ((...args: unknown[]): ServerResponse => {
    const held: unknown[] = [res.getHeader(CSP_HEADER)];
    for (const argument of args.slice(1)) {
      held.push(...takeHeaders(argument, names));
    }
    const policies = enforcedPolicies(
      held.flatMap((value) => (Array.isArray(value) ? value : [value])),
    );
    res.setHeader(CSP_HEADER, policies.length === 1 ? (policies[0] ?? "") : policies);
    for (const [name, value] of Object.entries(FIXED_HEADERS)) {
      res.setHeader(name, value);
    }
    if (api) {
      res.setHeader("cache-control", "no-store");
    }
    return original(...args);
  }) as ServerResponse["writeHead"];
}
