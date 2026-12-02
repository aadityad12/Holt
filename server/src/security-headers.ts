import type { FastifyReply } from "fastify";

/**
 * Headers on every response (docs/operations.md, "Response headers").
 *
 * `style-src 'unsafe-inline'` is there for the terminal library, which sets
 * inline styles. It does not allow scripts. A route may send a stricter policy
 * of its own instead (the /audit page allows no script at all and only its own
 * style, by hash); a test checks that every such policy is at least as strict
 * as this one.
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
 * Sets the response headers. `api` is true for a request under /api/, which
 * also gets `Cache-Control: no-store`.
 */
export function applySecurityHeaders(reply: FastifyReply, api: boolean): void {
  if (!reply.hasHeader("content-security-policy")) {
    void reply.header("content-security-policy", CONTENT_SECURITY_POLICY);
  }
  for (const [name, value] of Object.entries(FIXED_HEADERS)) {
    void reply.header(name, value);
  }
  if (api) {
    void reply.header("cache-control", "no-store");
  }
}
