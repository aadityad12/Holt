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

const publicImages = new WeakSet<ServerResponse>();

/** Only a checked public image may stay in the browser cache. */
export function cachePublicImage(reply: FastifyReply): void {
  publicImages.add(reply.raw);
}

function apiCacheControl(res: ServerResponse, status: unknown): string {
  return status === 200 && publicImages.has(res) ? "private, max-age=86400" : "no-store";
}

/** Sets the response headers. Safe to call more than once. */
export function applySecurityHeaders(reply: FastifyReply, api: boolean): void {
  const policies = enforcedPolicies(reply.getHeader("content-security-policy"));
  void reply.header("content-security-policy", policies.length === 1 ? policies[0] : policies);
  for (const [name, value] of Object.entries(FIXED_HEADERS)) {
    void reply.header(name, value);
  }
  if (api) {
    void reply.header("cache-control", apiCacheControl(reply.raw, reply.statusCode));
  }
}

const CSP_HEADER = "content-security-policy";
const enforced = new WeakSet<ServerResponse>();

/**
 * Returns a shallow copy of a writeHead headers argument with `names` (lower
 * case) omitted, without mutating caller-owned objects or arrays, plus any CSP
 * values found inside it.
 */
function filterHeaders(
  headers: unknown,
  names: ReadonlySet<string>,
): { value: unknown; taken: unknown[] } {
  const taken: unknown[] = [];
  if (Array.isArray(headers)) {
    // Flat [name, value, name, value] or [[name, value], ...].
    const nested = headers.length > 0 && Array.isArray(headers[0]);
    const filtered: unknown[] = [];
    if (nested) {
      for (const pair of headers) {
        const entry = Array.isArray(pair) ? (pair as unknown[]) : [];
        const name = entry[0];
        if (typeof name === "string" && names.has(name.toLowerCase())) {
          if (name.toLowerCase() === CSP_HEADER) {
            taken.push(entry[1]);
          }
        } else {
          filtered.push(pair);
        }
      }
    } else {
      for (let index = 0; index < headers.length; index += 2) {
        const name = headers[index];
        if (typeof name === "string" && names.has(name.toLowerCase())) {
          if (name.toLowerCase() === CSP_HEADER) {
            taken.push(headers[index + 1]);
          }
        } else {
          filtered.push(name);
          if (index + 1 < headers.length) {
            filtered.push(headers[index + 1]);
          }
        }
      }
    }
    return { value: filtered, taken };
  }
  if (typeof headers === "object" && headers !== null) {
    const bag = headers as Record<string, unknown>;
    const filtered: Record<string, unknown> = {};
    for (const name of Object.keys(bag)) {
      if (names.has(name.toLowerCase())) {
        if (name.toLowerCase() === CSP_HEADER) {
          taken.push(bag[name]);
        }
      } else {
        filtered[name] = bag[name];
      }
    }
    return { value: filtered, taken };
  }
  return { value: headers, taken };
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
    const nextArgs: unknown[] = [args[0]];
    for (const argument of args.slice(1)) {
      const { value, taken } = filterHeaders(argument, names);
      nextArgs.push(value);
      held.push(...taken);
    }
    const policies = enforcedPolicies(
      held.flatMap((value) => (Array.isArray(value) ? value : [value])),
    );
    res.setHeader(CSP_HEADER, policies.length === 1 ? (policies[0] ?? "") : policies);
    for (const [name, value] of Object.entries(FIXED_HEADERS)) {
      res.setHeader(name, value);
    }
    if (api) {
      res.setHeader("cache-control", apiCacheControl(res, args[0]));
    }
    return original(...nextArgs);
  }) as ServerResponse["writeHead"];
}
