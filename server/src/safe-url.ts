/**
 * URL helpers for anything that is logged or answered. A request target or a
 * Referer can carry userinfo (`user:pass@`), a query string with a token or an
 * OAuth code, or a fragment. These helpers keep only the parts that are safe.
 */

/** Marks a target that could not be parsed. It never contains any of the input. */
export const UNPARSEABLE_URL = "[unparseable]";

/** Anything that starts with a scheme and "//" (absolute-form), or with "//" alone. */
const ABSOLUTE_OR_NETWORK_PATH = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\//;

/**
 * The path of a request target and nothing else: no scheme, userinfo, host,
 * port, query string or fragment.
 *
 * - `/a/b?x=1#f` gives `/a/b`.
 * - An absolute-form target (`http://user:pass@host/a?x=1`) and a
 *   network-path reference (`//user:pass@host/a`) give the parsed pathname.
 * - `*` (an `OPTIONS *` request) is kept.
 * - Anything else, such as a CONNECT authority, gives UNPARSEABLE_URL, because
 *   it is not a path and could hold userinfo.
 */
export function sanitizeUrlPath(target: unknown): string {
  if (typeof target !== "string") {
    return UNPARSEABLE_URL;
  }
  if (target === "*") {
    return "*";
  }
  if (target.startsWith("/") && !target.startsWith("//")) {
    // Origin-form. Cut it as text so the logged path is what the client sent.
    return target.split(/[?#]/, 1)[0] ?? "";
  }
  if (ABSOLUTE_OR_NETWORK_PATH.test(target)) {
    try {
      return new URL(target, "http://holt.invalid").pathname;
    } catch {
      return UNPARSEABLE_URL;
    }
  }
  return UNPARSEABLE_URL;
}

/**
 * A Referer reduced to `scheme://host[:port]/path`. Userinfo, query string and
 * fragment are dropped. Returns undefined when the value is not an absolute
 * http or https URL, so the caller leaves the header out.
 */
export function sanitizeReferer(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}
