import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuditFn } from "../audit.js";
import { LOCAL_BROWSER_ORIGIN } from "../config.js";
import type { Db } from "../db.js";
import type { IdentityCheck, IdentityRefusal, IdentityVerdict } from "../identity/identity.js";
import { localBrowserRequests } from "../identity/loopback.js";
import { sanitizeUrlPath } from "../safe-url.js";
import { isStaticAssetPath } from "../web-static.js";
import {
  findSession,
  sessionSecretFromCookies,
  type SessionRow,
  type SessionScope,
} from "./sessions.js";

/**
 * The request rules every route but /healthz runs first (docs/operations.md,
 * "Sign-in"), in this order:
 *
 *   1. Identity: the caller is the owner's login on another tailnet device,
 *      or the owner UID already admitted by the local HTTPS listener.
 *   2. Origin: every request that is not GET (HEAD included), and every
 *      WebSocket upgrade (any request with an `Upgrade` header), must carry an
 *      `Origin` that exactly matches the listener's origin. Otherwise 403.
 *      This runs before the session lookup, so a refusal cannot update last_seen_at.
 *   3. Session: a live `__Host-holt_session` cookie. Otherwise 401. Pairing
 *      routes (/pair, /pair.js, /api/pair) and the four fixed install PNGs
 *      skip this step. Device identity and origin checks still apply.
 *   3b. Scope: the session's scope must be one the route lists in
 *      `config: { scopes }`. A route that lists none accepts `full` alone, so
 *      a `usage:push` session (a laptop that uploads usage counts, #36) is
 *      refused with 403 on every route, WebSocket and unknown path, including
 *      routes added later, except the one that opts in (POST /api/usage/ingest).
 *   4. JSON: a request that is not GET or HEAD to a route under /api/ must say
 *      `Content-Type: application/json`. Otherwise 415.
 *
 * The tailnet listener gets the peer IP from `X-Forwarded-For`. The local
 * listener ignores forwarding headers, requires its exact Host and checks
 * any Origin even on GET. Both use Origin and Cookie for browser sign-in.
 *
 * Refusals of steps 1 and 2 are audited. Those of steps 3 and 4 are audited
 * only for routes with `config: { auditRefusals: true }`.
 */

/** Which rules a route needs. Set as `config: { access }` on the route; the default is "signed_in". */
export type RouteAccess = "public" | "pairing" | "signed_in";

declare module "fastify" {
  interface FastifyContextConfig {
    access?: RouteAccess;
    /** Also record the 401 and 415 refusals of this route. */
    auditRefusals?: boolean;
    /** The session scopes this route accepts. The default is `["full"]`. */
    scopes?: readonly SessionScope[];
    /** Accept `application/octet-stream` instead of `application/json` (file upload route only). */
    acceptBinaryUpload?: boolean;
  }
}

/** An onRequest hook that answers a request that may not continue and lets the rest through. */
export type SignInGate = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export interface RequestRules {
  /** For pairing routes: identity, Origin and JSON, no cookie. */
  pairing: SignInGate;
  /** For every other route except public ones: all four rules. */
  signedIn: SignInGate;
}

/** What the rules found out about a request that passed them. */
interface RequestState {
  peer: string;
  session?: SessionRow;
}

const states = new WeakMap<FastifyRequest, RequestState>();

/** The session of a request that passed the signed-in rules. Undefined otherwise. */
export function sessionOf(request: FastifyRequest): SessionRow | undefined {
  return states.get(request)?.session;
}

/** The forwarded peer address of a request that passed the identity rule, or "". */
export function peerOf(request: FastifyRequest): string {
  return states.get(request)?.peer ?? "";
}

/** The route's access level. Unknown routes (the 404 handler) need sign-in. */
export function routeAccess(request: FastifyRequest): RouteAccess {
  const access = (request.routeOptions.config as { access?: unknown } | undefined)?.access;
  return access === "public" || access === "pairing" ? access : "signed_in";
}

const FULL_ONLY: readonly SessionScope[] = ["full"];

/**
 * The session scopes the matched route accepts: its `config.scopes`, or only
 * `full` when it names none. Unknown routes (the 404 handler) accept `full` only.
 */
export function routeScopes(request: FastifyRequest): readonly SessionScope[] {
  const scopes = (request.routeOptions.config as { scopes?: unknown } | undefined)?.scopes;
  return Array.isArray(scopes) ? (scopes as SessionScope[]) : FULL_ONLY;
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/** True when the request asks for a protocol upgrade (a WebSocket). */
export function isUpgrade(request: FastifyRequest): boolean {
  return request.headers.upgrade !== undefined;
}

function isApiPath(path: string | undefined): boolean {
  if (path === undefined) {
    return false;
  }
  const lower = path.toLowerCase();
  return lower === "/api" || lower.startsWith("/api/");
}

function isWsPath(path: string | undefined): boolean {
  if (path === undefined) {
    return false;
  }
  const lower = path.toLowerCase();
  return lower === "/ws" || lower.startsWith("/ws/");
}

function isMetricsPath(path: string | undefined): boolean {
  if (path === undefined) {
    return false;
  }
  const lower = path.toLowerCase();
  return lower === "/metrics" || lower.startsWith("/metrics/");
}

function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function requestPathCandidates(request: FastifyRequest): (string | undefined)[] {
  const path = sanitizeUrlPath(request.url);
  const rawTarget = request.url.split(/[?#]/, 1)[0] ?? "";
  return [
    request.routeOptions.url,
    path,
    decodedPath(path).replace(/\/+/g, "/"),
    rawTarget.replace(/\/+/g, "/"),
    decodedPath(rawTarget).replace(/\/+/g, "/"),
  ];
}

function isApiRoute(request: FastifyRequest): boolean {
  return isApiPath(request.routeOptions.url);
}

/**
 * True for a request under /api: by the matched route pattern, or by the
 * request path as sent or percent-decoded, in any letter case.
 */
export function isApiRequest(request: FastifyRequest): boolean {
  const path = sanitizeUrlPath(request.url);
  return isApiRoute(request) || isApiPath(path) || isApiPath(decodedPath(path));
}

/**
 * True for /api/* or /ws/* requests, including repeated-slash variants like //api/status
 * or percent-encoded forms like /%2fapi/status.
 */
export function isApiOrWsRequest(request: FastifyRequest): boolean {
  if (isApiRequest(request)) {
    return true;
  }
  return requestPathCandidates(request).some(
    (candidate) => isApiPath(candidate) || isWsPath(candidate),
  );
}

/**
 * True for /metrics or /metrics/* requests, including repeated-slash variants
 * like //metrics, mixed case like /METRICS, or percent-encoded forms like /%6detrics.
 */
export function isMetricsRequest(request: FastifyRequest): boolean {
  return requestPathCandidates(request).some(isMetricsPath);
}

/** True when a request targets a static web asset rather than an HTML document route. */
export function isStaticAssetRequest(request: FastifyRequest): boolean {
  const path = sanitizeUrlPath(request.url);
  const rawTarget = request.url.split(/[?#]/, 1)[0] ?? "";
  return (
    isStaticAssetPath(rawTarget) ||
    isStaticAssetPath(path) ||
    (request.routeOptions.url !== undefined && isStaticAssetPath(request.routeOptions.url))
  );
}

function isNavigateFetchMode(header: string | string[] | undefined): boolean {
  if (header === undefined) {
    return false;
  }
  const values = Array.isArray(header) ? header : [header];
  return values.some((value) => value.trim().toLowerCase() === "navigate");
}

function acceptsHtml(header: string | string[] | undefined): boolean {
  if (header === undefined) {
    return false;
  }
  const values = Array.isArray(header) ? header : [header];
  return values.some((entry) =>
    entry.split(",").some((part) => {
      const [mediaType, ...params] = part.split(";");
      if (mediaType?.trim().toLowerCase() !== "text/html") {
        return false;
      }
      return !params.some((param) => /^q\s*=\s*0+(?:\.0+)?$/i.test(param.trim()));
    }),
  );
}

/**
 * True when request headers indicate a browser document navigation expecting HTML.
 * If `sec-fetch-mode` is present, it is authoritative (`=== "navigate"`);
 * otherwise falls back to `Accept: text/html`.
 */
export function isBrowserDocumentNavigation(request: FastifyRequest): boolean {
  const secFetchMode = request.headers["sec-fetch-mode"];
  if (secFetchMode !== undefined) {
    return isNavigateFetchMode(secFetchMode);
  }
  return acceptsHtml(request.headers.accept);
}

/** True when the Content-Type's media type is application/json (parameters such as charset allowed). */
export function isJsonContentType(header: string | undefined): boolean {
  return header?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** True when the Content-Type's media type is application/octet-stream (raw file upload). */
export function isOctetStreamContentType(header: string | undefined): boolean {
  return header?.split(";")[0]?.trim().toLowerCase() === "application/octet-stream";
}

/** Refuses every request with 401. The default gate when no rules are configured. */
export async function denyAll(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await reply.code(401).send({ error: "unauthorized" });
}

/** Rules that refuse everything, for an app built without sign-in dependencies. */
export const DENY_ALL_RULES: RequestRules = { pairing: denyAll, signedIn: denyAll };

/** Most refusal rows per key (check, reason, peer) per window. */
const REFUSAL_WINDOW_MS = 60 * 1000;
/** Most refusal rows in total per window. */
const REFUSAL_ROWS_PER_WINDOW = 20;
/** Most keys remembered; the oldest is forgotten first. */
const REFUSAL_KEYS_MAX = 256;

export interface RefusalAuditDetail {
  check: "identity" | "origin" | "session" | "scope" | "content_type";
  reason:
    | IdentityRefusal
    | "origin_mismatch"
    | "origin_missing"
    | "no_session"
    | "scope_denied"
    | "not_json";
  peer: string;
  method: string;
  route: string;
}

/**
 * Writes `request.refused` audit rows without letting a flood of refused
 * requests flood the audit table: at most one row per minute for each
 * (check, reason, peer), and at most REFUSAL_ROWS_PER_WINDOW rows per minute
 * in total. A row's `suppressed` counts the refusals left out before it.
 */
export class RefusalAudit {
  private readonly keys = new Map<string, { lastRow: number; suppressed: number }>();
  private windowStart = 0;
  private rowsInWindow = 0;
  private spilled = 0;

  constructor(
    private readonly audit: AuditFn,
    private readonly now: () => number = Date.now,
  ) {}

  record(detail: RefusalAuditDetail): void {
    const now = this.now();
    if (now - this.windowStart >= REFUSAL_WINDOW_MS || now < this.windowStart) {
      this.windowStart = now;
      this.rowsInWindow = 0;
    }
    const key = `${detail.check}\u0000${detail.reason}\u0000${detail.peer}`;
    let entry = this.keys.get(key);
    if (entry !== undefined && now - entry.lastRow < REFUSAL_WINDOW_MS && now >= entry.lastRow) {
      entry.suppressed += 1;
      return;
    }
    if (this.rowsInWindow >= REFUSAL_ROWS_PER_WINDOW) {
      if (entry === undefined) {
        this.spilled += 1;
      } else {
        entry.suppressed += 1;
      }
      return;
    }
    if (entry === undefined) {
      if (this.keys.size >= REFUSAL_KEYS_MAX) {
        const oldest = this.keys.entries().next();
        if (oldest.done !== true) {
          this.spilled += oldest.value[1].suppressed;
          this.keys.delete(oldest.value[0]);
        }
      }
      entry = { lastRow: now, suppressed: 0 };
      this.keys.set(key, entry);
    }
    const suppressed = entry.suppressed + this.spilled;
    entry.suppressed = 0;
    entry.lastRow = now;
    this.spilled = 0;
    this.rowsInWindow += 1;
    if (detail.method === "POST" && detail.route.endsWith("/sessions/:id/cleanup")) {
      this.audit({
        actor: "system",
        action: "cleanup.refused",
        result: "refused",
        peer: detail.peer,
        detail: {
          reason: detail.reason,
          status: detail.check === "session" ? 401 : detail.check === "content_type" ? 415 : 403,
        },
      });
    }
    this.audit({
      actor: "system",
      action: "request.refused",
      result: "refused",
      peer: detail.peer,
      detail: {
        check: detail.check,
        reason: detail.reason,
        method: detail.method,
        route: detail.route,
        suppressed,
      },
    });
  }
}

export interface RequestRulesOptions {
  db: Db;
  /** `public_origin` from the config. */
  publicOrigin: string;
  identity: IdentityCheck;
  refusals: RefusalAudit;
  now?: () => number;
  /**
   * When true (web app dist is configured), signed-out GET/HEAD browser document
   * navigations outside /api/*, /ws/*, and /metrics* redirect to /pair with 303 See Other.
   */
  redirectUnauthenticatedHtml?: boolean;
  localBrowserEnabled?: boolean;
}

/** The route pattern for the audit row: never the raw path, which the caller controls. */
function routeLabel(request: FastifyRequest): string {
  return request.routeOptions.url ?? "(no route)";
}

function isPageLoad(request: FastifyRequest): boolean {
  return (
    isSafeMethod(request.method) &&
    !isUpgrade(request) &&
    !isApiOrWsRequest(request) &&
    !isMetricsRequest(request) &&
    !isStaticAssetRequest(request) &&
    isBrowserDocumentNavigation(request)
  );
}

/** A refusal as a page. Every part is fixed text: nothing of the request or the config is in it. */
function refusalPage(title: string, heading: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<meta name="color-scheme" content="light dark"><title>${title}</title>` +
    '<main style="max-width:36rem;margin:4rem auto;padding:0 1.25rem;font:1rem/1.5 system-ui">' +
    `<h1>${heading}</h1>${body}</main></html>`
  );
}

function ownNodePage(localBrowserEnabled: boolean): string {
  const instructions = localBrowserEnabled
    ? `<p>Open <a href="${LOCAL_BROWSER_ORIGIN}/">${LOCAL_BROWSER_ORIGIN}</a> in your browser on this computer.</p>`
    : "<p>Use another device to open Holt, or turn on local browser access by setting " +
      "<code>[local_browser] enabled = true</code> in Holt’s configuration and following the setup instructions in the operations guide.</p>";
  return refusalPage(
    "Open Holt on this computer",
    "This is the computer Holt runs on",
    instructions,
  );
}

/**
 * The login itself is not named: whoever reads this page may be somebody else on the tailnet.
 * Only identity/ names the network's product (#33), so these pages say "tailnet".
 */
const WRONG_LOGIN_PAGE = refusalPage(
  "Another tailnet login",
  "This device uses another tailnet login",
  "<p>Holt opens only for the login of its owner, and this device is connected to the tailnet " +
    "with a different one.</p>" +
    "<p>If Holt is yours, open the app that connects this device to your tailnet, switch to the " +
    "account you set Holt up with, and load this page again.</p>" +
    "<p>The login Holt expects is <code>tailscale_login</code> under <code>[owner]</code> in " +
    "<code>/etc/holt/config.toml</code> on its server. If that one is wrong, correct it there and " +
    "restart Holt.</p>",
);

const ROUTING_NODE_PAGE = refusalPage(
  "Connected through a router",
  "This connection comes through a subnet router or exit node",
  "<p>Such a device passes on the traffic of other devices under its own address, so Holt cannot " +
    "tell who is asking, and refuses.</p>" +
    "<p>To open Holt, use a device that is on the tailnet itself and is not a router. If this " +
    "device is the router, stop offering its routes and its exit node, then load this page " +
    "again.</p>" +
    "<p>A device that has to stay a router is best tagged in your tailnet’s admin console, for " +
    "example with <code>tag:router</code>, so it never counts as yours. A tagged device cannot " +
    "open Holt either.</p>",
);

/** The page for a person whose browser was refused, where there is something they can do. */
function identityPage(reason: IdentityRefusal, localBrowserEnabled: boolean): string | undefined {
  switch (reason) {
    case "own_node":
      return ownNodePage(localBrowserEnabled);
    case "wrong_login":
      return WRONG_LOGIN_PAGE;
    case "routing_node":
      return ROUTING_NODE_PAGE;
    default:
      return undefined;
  }
}

/**
 * An onRequest hook for GET routes that serve private data: a same-origin GET
 * sends no Origin, and one that does send it must send ours. Without
 * `publicOrigin`, every `Origin` is foreign.
 */
export function refuseForeignOrigin(publicOrigin: string | undefined) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const { origin } = request.headers;
    const expected = localBrowserRequests.has(request.raw) ? LOCAL_BROWSER_ORIGIN : publicOrigin;
    if (origin !== undefined && origin !== expected) {
      return reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
    }
    return undefined;
  };
}

/** The request rules as two gates, one for pairing routes and one for the rest. */
export function createRequestRules(options: RequestRulesOptions): RequestRules {
  const now = options.now ?? Date.now;

  /** Steps 1 and 2. Returns false when it answered the request. */
  const identityAndOrigin = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> => {
    const local = localBrowserRequests.has(request.raw);
    const verdict: IdentityVerdict = local
      ? { ok: true, peer: request.raw.socket.remoteAddress ?? "" }
      : await options.identity.check(request.headers);
    const method = request.method;
    if (!verdict.ok) {
      request.log.info({ reason: verdict.reason }, "request refused: identity");
      options.refusals.record({
        check: "identity",
        reason: verdict.reason,
        peer: verdict.peer,
        method,
        route: routeLabel(request),
      });
      const page = isPageLoad(request)
        ? identityPage(verdict.reason, options.localBrowserEnabled === true)
        : undefined;
      if (page !== undefined) {
        await reply
          .code(403)
          .header("cache-control", "no-store")
          .type("text/html; charset=utf-8")
          .send(page);
      } else {
        await reply.code(403).send({ error: "forbidden" });
      }
      return false;
    }
    const origin = request.headers.origin;
    if (method !== "GET" || isUpgrade(request) || (local && origin !== undefined)) {
      const expected = local ? LOCAL_BROWSER_ORIGIN : options.publicOrigin;
      if (origin !== expected || (local && request.raw.headersDistinct.origin?.length !== 1)) {
        const reason = origin === undefined ? "origin_missing" : "origin_mismatch";
        request.log.info({ reason }, "request refused: origin");
        options.refusals.record({
          check: "origin",
          reason,
          peer: verdict.peer,
          method,
          route: routeLabel(request),
        });
        await reply.code(403).send({ error: "forbidden" });
        return false;
      }
    }
    states.set(request, { peer: verdict.peer });
    return true;
  };

  const recordRouteRefusal = (
    request: FastifyRequest,
    check: "session" | "content_type",
    reason: "no_session" | "not_json",
  ): void => {
    if (request.routeOptions.config?.auditRefusals === true) {
      options.refusals.record({
        check,
        reason,
        peer: peerOf(request),
        method: request.method,
        route: routeLabel(request),
      });
    }
  };

  /** Step 4. Returns false when it answered the request. */
  const jsonBody = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    const acceptBinary = request.routeOptions.config?.acceptBinaryUpload === true;
    const validType = acceptBinary
      ? isOctetStreamContentType(request.headers["content-type"])
      : isJsonContentType(request.headers["content-type"]);
    if (!isSafeMethod(request.method) && isApiRoute(request) && !validType) {
      recordRouteRefusal(request, "content_type", "not_json");
      await reply.code(415).send({ error: "unsupported_media_type" });
      return false;
    }
    return true;
  };

  return {
    pairing: async (request, reply) => {
      if (await identityAndOrigin(request, reply)) {
        await jsonBody(request, reply);
      }
    },
    signedIn: async (request, reply) => {
      if (!(await identityAndOrigin(request, reply))) {
        return;
      }
      const secret = sessionSecretFromCookies(request.headers.cookie);
      const session = secret === undefined ? undefined : findSession(options.db, secret, now());
      if (session === undefined) {
        if (options.redirectUnauthenticatedHtml === true && isPageLoad(request)) {
          const target = request.url;
          const safeNext =
            target.startsWith("/") &&
            !target.startsWith("//") &&
            !target.startsWith("/\\") &&
            !/[\r\n\0]/.test(target) &&
            target !== "/" &&
            target !== "/pair" &&
            !target.startsWith("/pair?")
              ? `/pair?next=${encodeURIComponent(target)}`
              : "/pair";
          await reply
            .code(303)
            .header("location", safeNext)
            .header("cache-control", "no-store")
            .send();
          return;
        }
        recordRouteRefusal(request, "session", "no_session");
        await reply.code(401).send({ error: "unauthorized" });
        return;
      }
      if (!routeScopes(request).includes(session.scope)) {
        request.log.info({ scope: session.scope }, "request refused: scope");
        options.refusals.record({
          check: "scope",
          reason: "scope_denied",
          peer: peerOf(request),
          method: request.method,
          route: routeLabel(request),
        });
        await reply.code(403).header("cache-control", "no-store").send({ error: "forbidden" });
        return;
      }
      const state = states.get(request);
      if (state !== undefined) {
        state.session = session;
      }
      await jsonBody(request, reply);
    },
  };
}
