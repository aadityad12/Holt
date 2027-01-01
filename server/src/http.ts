import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Applier } from "./applier/applier.js";
import { registerApplierApi } from "./applier/routes.js";
import { registerArenaApi, type ArenaServices } from "./arena/routes.js";
import { registerInboxApi } from "./inbox/routes.js";
import type { InboxService } from "./inbox/service.js";
import { CHAT_MAX_FRAME_BYTES } from "@holt/shared";
import type { Logger } from "pino";
import type { AuditFn } from "./audit.js";
import { registerAuditApi, registerAuditPage } from "./audit-routes.js";
import { registerChatApi, registerChatRoute, type ChatServices } from "./chat/routes.js";
import { registerPairApi, registerPairPage } from "./auth/pair-routes.js";
import { PairingLimiter } from "./auth/pairing.js";
import {
  createRequestRules,
  DENY_ALL_RULES,
  isApiRequest,
  isMetricsRequest,
  RefusalAudit,
  routeAccess,
  type RequestRules,
  type SignInGate,
} from "./auth/rules.js";
import { SessionConnections } from "./auth/sessions.js";
import type { HoltConfig } from "./config.js";
import { UNCHECKED_CREDENTIALS, type CredentialSummary } from "./credentials.js";
import type { Db } from "./db.js";
import { registerDeviceRoutes } from "./devices/routes.js";
import { registerApprovalApi, type ApprovalServices } from "./approvals/routes.js";
import {
  registerActionApi,
  registerRunAgainApi,
  type ActionServices,
  type RunAgainServices,
} from "./dispatch/routes.js";
import type { IdentityCheck } from "./identity/identity.js";
import {
  countActiveSessionRows,
  createHoltMetrics,
  isoTimestampToUnixSeconds,
} from "./holt-metrics.js";
import { knownErrorCode } from "./logger.js";
import { registerMetricsRoute, type MetricsServices } from "./metrics/routes.js";
import {
  createOwnerShellGate,
  registerOwnerShellApi,
  registerOwnerShellRoute,
  type OwnerShellServices,
} from "./owner-shell/routes.js";
import { registerProjectApi, type ProjectServices } from "./projects/routes.js";
import type { ProviderReadinessService } from "./providers/readiness.js";
import { registerProviderRoutes } from "./providers/routes.js";
import { registerPublishApi, type PublishServices } from "./publish/routes.js";
import { sanitizeUrlPath } from "./safe-url.js";
import { registerEvaluationApi, type EvaluationServices } from "./eval/routes.js";
import { registerScoutApi, type ScoutServices } from "./scout/routes.js";
import { registerSetupRoutes, type SetupRouteDependencies } from "./setup/routes.js";
import {
  applySecurityHeaders,
  enforceSecurityHeadersAtWrite,
  rawSecurityHeaderLines,
} from "./security-headers.js";
import { registerSessionApi, type SessionServices } from "./sessions/routes.js";
import {
  registerTerminalRoute,
  TERMINAL_MAX_PAYLOAD,
  type TerminalServices,
} from "./terminal/routes.js";
import { collectStatus } from "./status.js";
import { registerUsageApi, type UsageServices } from "./usage/routes.js";
import { createWebStaticHandler } from "./web-static.js";
import { registerWorkspaceApi, type WorkspaceServices } from "./workspaces/routes.js";

/** What sign-in needs. See auth/rules.ts and docs/operations.md, "Sign-in". */
export interface SignInDependencies {
  /** `public_origin` from the config: the only accepted `Origin`. */
  publicOrigin: string;
  /** Decides whether the caller is the owner (identity/identity.ts). */
  identity: IdentityCheck;
  /** Pairing and refused requests are recorded through it. */
  audit: AuditFn;
  localBrowserEnabled?: boolean;
  /** The clock, in milliseconds. Defaults to Date.now. */
  now?: () => number;
}

export interface AppDependencies {
  db: Db;
  logger: Logger;
  /** When the server started, as Date.now() milliseconds. */
  startedAtMs?: number;
  /**
   * The request rules: identity, Origin and the session cookie. Without it,
   * every route but /healthz answers 401, so an app built without sign-in is
   * closed, not open.
   */
  signIn?: SignInDependencies;
  /**
   * Replaces the rules for signed-in routes (everything but /healthz and the
   * pairing routes). Tests pass a gate that lets requests through to reach
   * the routes.
   */
  signInGate?: SignInGate;
  /** The registry of open WebSockets per session. Defaults to a new one for `db`. */
  connections?: SessionConnections;
  /**
   * The credential summary for /api/status. Defaults to "not loaded", so a
   * test app does not call GitHub. The running server passes a cached check.
   */
  credentialStatus?: () => Promise<CredentialSummary>;
  /** Built web/dist directory to serve static assets and SPA fallback from. */
  webDistDir?: string;
  /** The scout data copy and the runs poller. Without it, their routes are not registered. */
  scout?: ScoutServices;
  applier?: Applier;
  /** The `act.yml` dispatcher and its pending actions. Without them, no action routes. */
  actions?: ActionServices;
  /** The project clones. Without them, no workspace route. */
  workspaces?: WorkspaceServices;
  projects?: ProjectServices;
  /** The agent sessions. Without them, no session route. */
  sessions?: SessionServices;
  /** The `nightly.yml` run-again dispatcher and its store. Without it, no /api/run-again route. */
  runAgain?: RunAgainServices;
  /** Answers to an agent's requests for approval. Without it, no /api/approvals route. */
  approvals?: ApprovalServices;
  /** The terminals of the agent sessions. Without them, no /ws/terminal route. */
  terminal?: TerminalServices;
  /** The chat of the agent sessions. Without it, no /ws/chat route. */
  chat?: ChatServices;
  /** Prometheus metrics registry and route options. */
  metrics?: MetricsServices;
  /** The owner shell. Without it, no owner-shell route; when turned off, its routes answer 404. */
  ownerShell?: OwnerShellServices;
  /** Publish. Without it, no /api/publish route. */
  publish?: PublishServices;
  /** Usage & cost meter. Without it, no /api/usage route. */
  usage?: UsageServices;
  /** Arena match engine. Without it, no /api/arena route. */
  arena?: ArenaServices;
  evaluations?: EvaluationServices;
  /** Owner Inbox. Without it, no /api/inbox route. */
  inbox?: InboxService;
  /** Provider readiness checks. Without it, no /api/providers routes. */
  providerReadiness?: ProviderReadinessService;
  /** Devices and first-run setup routes. Without it, no /api/devices or /api/setup routes. */
  onboarding?: Omit<SetupRouteDependencies, "db" | "now" | "config"> & { config: HoltConfig };
}

/** The registry of open WebSockets of the sessions of each app, for WebSocket routes. */
const appConnections = new WeakMap<object, SessionConnections>();

/** The open-WebSocket registry of `app`. A WebSocket route tracks every connection in it. */
export function sessionConnectionsOf(app: HoltApp): SessionConnections {
  const connections = appConnections.get(app);
  if (connections === undefined) {
    throw new Error("not an app built by buildApp");
  }
  return connections;
}

/** The routes each app registered, in order, for tests that audit the route table. */
const registeredRoutes = new WeakMap<object, { method: string; url: string }[]>();

/** Every method and URL registered on `app`, HEAD routes Fastify adds included. */
export function listRoutes(app: HoltApp): readonly { method: string; url: string }[] {
  return registeredRoutes.get(app) ?? [];
}

const CLIENT_ERROR_BODY = '{"error":"bad_request"}';

/**
 * Answers a request that Node's HTTP parser rejected (garbage bytes, bad
 * framing, a header that is too large) and drops the connection.
 *
 * Fastify's default handler logs the whole parser error. That error carries
 * `rawPacket`, the raw bytes the client sent, which may hold credentials. This
 * handler logs only the parser error identifier (reason) and the status it answered with.
 */
export function rejectClientError(log: Logger, error: NodeJS.ErrnoException, socket: Duplex): void {
  // A reset connection is already gone; there is nothing to answer.
  if (error.code === "ECONNRESET" || socket.destroyed) {
    return;
  }
  let status = 400;
  if (error.code === "ERR_HTTP_REQUEST_TIMEOUT") {
    status = 408;
  } else if (error.code === "HPE_HEADER_OVERFLOW") {
    status = 431;
  }
  const reason = knownErrorCode(error.code) ?? "other";
  // The key is not called `code`: the logger redacts that name.
  log.trace({ clientError: { reason, status } }, "client error");
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Bad Request"}\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${CLIENT_ERROR_BODY.length}\r\n` +
        rawSecurityHeaderLines() +
        `Connection: close\r\n\r\n${CLIENT_ERROR_BODY}`,
    );
  }
  socket.destroy();
}

export type HoltApp = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>;

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const MIN_API_COMPRESS_BYTES = 1024;

function isCompressibleApiType(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const ct = raw.toLowerCase();
  return (
    ct.startsWith("application/json") ||
    ct.startsWith("text/plain") ||
    ct.startsWith("text/csv") ||
    ct.startsWith("text/markdown") ||
    ct.startsWith("text/html") ||
    ct.startsWith("application/javascript") ||
    ct.startsWith("text/javascript")
  );
}

function preferredApiEncoding(header: string | string[] | undefined): "br" | "gzip" | null {
  if (header === undefined) return null;
  const raw = (Array.isArray(header) ? header.join(",") : header).toLowerCase();
  if (/\bbr\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|$))/.test(raw)) return "br";
  if (/\bgzip\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|$))/.test(raw)) return "gzip";
  return null;
}

function compressResponsePayload(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): unknown {
  if (
    request.method === "HEAD" ||
    reply.statusCode < 200 ||
    reply.statusCode >= 300 ||
    reply.getHeader("content-encoding") !== undefined
  ) {
    return payload;
  }
  const enc = preferredApiEncoding(request.headers["accept-encoding"]);
  if (enc === null || !isCompressibleApiType(reply.getHeader("content-type"))) {
    return payload;
  }
  const raw =
    typeof payload === "string" ? Buffer.from(payload) : Buffer.isBuffer(payload) ? payload : null;
  if (raw === null || raw.length < MIN_API_COMPRESS_BYTES) {
    return payload;
  }
  return (
    enc === "br"
      ? brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
      : gzipAsync(raw, { level: 6 })
  ).then((compressed) => {
    if (compressed.length >= raw.length) {
      return payload;
    }
    void reply.header("content-encoding", enc);
    void reply.header("vary", "Accept-Encoding");
    void reply.header("content-length", String(compressed.length));
    return compressed;
  });
}

/** The audit function of an app without sign-in, where no pairing can succeed anyway. */
const refuseAudit: AuditFn = () => ({ ok: false });

export function buildApp(deps: AppDependencies): HoltApp {
  const startedAtMs = deps.startedAtMs ?? Date.now();
  const credentialStatus = deps.credentialStatus ?? (async () => UNCHECKED_CREDENTIALS);
  const now = deps.signIn?.now ?? Date.now;
  const connections =
    deps.connections ??
    new SessionConnections(deps.db, now, undefined, (error) => {
      deps.logger.error({ err: error }, "closed every WebSocket: the sessions could not be read");
    });
  const limiter = new PairingLimiter(now);
  const signIn = deps.signIn;
  const webStatic =
    deps.webDistDir !== undefined ? createWebStaticHandler(deps.webDistDir) : undefined;
  const hasWebApp = webStatic !== undefined;
  const defaultMetrics =
    deps.metrics === undefined
      ? createHoltMetrics({
          db: deps.db,
          wsViewers: () =>
            (deps.terminal?.hub.totalViewers() ?? 0) + (deps.chat?.service.totalViewers() ?? 0),
          sessionsRunning: () => countActiveSessionRows(deps.db),
          lastSyncTimestampSeconds: () =>
            isoTimestampToUnixSeconds(deps.scout?.sync.status().last_ok_at),
        })
      : undefined;
  const metricsServices: MetricsServices = deps.metrics ?? { registry: defaultMetrics!.registry };

  const rules: RequestRules =
    signIn === undefined
      ? DENY_ALL_RULES
      : createRequestRules({
          db: deps.db,
          publicOrigin: signIn.publicOrigin,
          identity: signIn.identity,
          refusals: new RefusalAudit(signIn.audit, now),
          now,
          redirectUnauthenticatedHtml: hasWebApp,
          localBrowserEnabled: signIn.localBrowserEnabled === true,
        });
  const signedIn = deps.signInGate ?? rules.signedIn;
  // The rules run once per request, from the root hook below, however many
  // plugin hooks also call this. The route's own `access` picks which rules.
  const checked = new WeakSet<FastifyRequest>();
  const signInGate: SignInGate = async (request, reply) => {
    if (checked.has(request)) {
      return;
    }
    checked.add(request);
    const access = routeAccess(request);
    if (access === "public") {
      return;
    }
    await (access === "pairing" ? rules.pairing : signedIn)(request, reply);
  };

  const app = Fastify({
    loggerInstance: deps.logger,
    // Every request gets a fresh id. A client-supplied id is never trusted.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // A scout slug (owner__repo__number) can be longer than the default of 100.
    routerOptions: { maxParamLength: 256 },
    clientErrorHandler: (error, socket) => {
      rejectClientError(deps.logger, error, socket);
    },
    // Fastify's own answer to a URL it cannot decode (`/a%ZZ`) echoes the
    // request target, query string included. Send a fixed body instead.
    frameworkErrors: (error, request, reply) => {
      request.log.info(
        {
          method: request.method,
          path: sanitizeUrlPath(request.raw.url),
          reason: knownErrorCode((error as { code?: unknown }).code) ?? "other",
        },
        "bad request",
      );
      const plain: FastifyReply = reply;
      applySecurityHeaders(plain, true);
      return plain.code(400).type("application/json; charset=utf-8").send(CLIENT_ERROR_BODY);
    },
  });

  // A route's own log serializers would replace the ones that redact, and the
  // logger refuses them with a TypeError when the first request arrives. Fail
  // when the route is registered instead.
  const routes: { method: string; url: string }[] = [];
  registeredRoutes.set(app, routes);
  appConnections.set(app, connections);
  app.addHook("onRoute", (route) => {
    if (route.logSerializers !== undefined) {
      throw new Error(
        `route ${route.method.toString()} ${route.url}: logSerializers is not allowed`,
      );
    }
    for (const method of Array.isArray(route.method) ? route.method : [route.method]) {
      routes.push({ method, url: route.url });
    }
  });

  // Every response carries the security headers (security-headers.ts). They
  // are set before anything can answer, and again just before sending, so a
  // route cannot drop them. The baseline CSP is always sent; a route's own CSP
  // is sent next to it, never in its place.
  app.addHook("onRequest", async (request, reply) => {
    const noStore = isApiRequest(request) || isMetricsRequest(request);
    applySecurityHeaders(reply, noStore);
    // Route-scoped onSend hooks run after the one below, and a raw reply skips
    // it, so the headers are also enforced where they are written.
    enforceSecurityHeadersAtWrite(reply.raw, noStore);
  });
  app.addHook("onSend", async (request, reply, payload) => {
    applySecurityHeaders(reply, isApiRequest(request) || isMetricsRequest(request));
    return compressResponsePayload(request, reply, payload);
  });

  // The request rules run before every route, whichever plugin or file
  // registered it, and before the 404 handler: only /healthz (access
  // "public") skips them, and the pairing routes skip only the cookie. A
  // route added at the root as app.get("/api/x") is closed too.
  app.addHook("onRequest", signInGate);

  // Revoked sessions lose their WebSockets; at shutdown every one is closed.
  app.addHook("onClose", async () => {
    connections.closeAll();
  });

  // Fastify's default 404 handler puts the raw URL, query string included, in
  // its log line and its response body. Log the path only and send a fixed body.
  app.setNotFoundHandler((request, reply) => {
    if (webStatic !== undefined) {
      const handled = webStatic.serveNotFoundFallback(request, reply);
      if (handled !== undefined) {
        return handled;
      }
    }
    request.log.info(
      { method: request.method, path: sanitizeUrlPath(request.url) },
      "route not found",
    );
    return reply.code(404).send({ error: "not_found" });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, "request failed");
    const status =
      typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500;
    // Never send error text or stack traces back to the client.
    return reply.code(status).send({ error: status >= 500 ? "internal_error" : "bad_request" });
  });

  // Liveness only: the body is exactly {"ok":true}. No version, no paths.
  app.get(
    "/healthz",
    {
      config: { access: "public" },
      schema: {
        response: {
          200: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      },
    },
    async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { ok: true };
    },
  );

  const ownerShell = deps.ownerShell;
  const ownerShellGate = ownerShell === undefined ? undefined : createOwnerShellGate(ownerShell);

  // Routes go in these plugins, behind the gate a second time. A hook belongs
  // to the routes of its plugin, so it runs however the request path is
  // spelled. (The root hook has already run the rules once; it is not run twice.)
  const pairing = { db: deps.db, audit: signIn?.audit ?? refuseAudit, limiter, now };
  void app.register(
    async (api) => {
      api.addHook("onRequest", signInGate);
      api.get("/status", async () => ({
        ...collectStatus(deps.db, startedAtMs, Date.now(), await credentialStatus()),
        apps: deps.applier === undefined ? [] : ["applier"],
        owner_shell_enabled: deps.ownerShell?.checks.enabled ?? false,
        ...(deps.inbox === undefined ? {} : { inbox_unhandled: deps.inbox.unhandledCount() }),
      }));
      registerAuditApi(api, deps.db);
      registerPairApi(api, pairing);
      if (deps.onboarding !== undefined && signIn !== undefined) {
        registerDeviceRoutes(api, {
          db: deps.db,
          audit: signIn.audit,
          publicOrigin: signIn.publicOrigin,
          ownerLogin: deps.onboarding.config.owner.tailscale_login,
          connections,
          now,
        });
        registerSetupRoutes(api, { ...deps.onboarding, db: deps.db, now });
      }
      if (deps.providerReadiness !== undefined) {
        registerProviderRoutes(api, {
          readiness: deps.providerReadiness,
          audit: signIn?.audit ?? refuseAudit,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.scout !== undefined) {
        registerScoutApi(api, {
          ...deps.scout,
          audit: signIn?.audit ?? refuseAudit,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.applier !== undefined) {
        registerApplierApi(api, {
          applier: deps.applier,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.actions !== undefined) {
        registerActionApi(api, {
          ...deps.actions,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.workspaces !== undefined) {
        registerWorkspaceApi(api, {
          ...deps.workspaces,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.projects !== undefined) {
        registerProjectApi(api, {
          ...deps.projects,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.sessions !== undefined) {
        registerSessionApi(api, {
          ...deps.sessions,
          ownerShellEnabled: deps.ownerShell?.checks.enabled ?? false,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.chat !== undefined) {
        registerChatApi(api, {
          ...deps.chat,
          ...(deps.providerReadiness === undefined
            ? {}
            : { providerReadiness: deps.providerReadiness }),
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.approvals !== undefined) {
        registerApprovalApi(api, {
          ...deps.approvals,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.runAgain !== undefined) {
        registerRunAgainApi(api, deps.runAgain);
      }
      if (ownerShellGate !== undefined) {
        registerOwnerShellApi(api, {
          gate: ownerShellGate,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.publish !== undefined) {
        registerPublishApi(api, {
          ...deps.publish,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.evaluations !== undefined) {
        registerEvaluationApi(api, {
          ...deps.evaluations,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.usage !== undefined) {
        registerUsageApi(api, {
          ...deps.usage,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.arena !== undefined) {
        registerArenaApi(api, {
          ...deps.arena,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
      if (deps.inbox !== undefined) {
        registerInboxApi(api, {
          inbox: deps.inbox,
          ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
        });
      }
    },
    { prefix: "/api" },
  );
  if (deps.terminal !== undefined || ownerShell !== undefined || deps.chat !== undefined) {
    const terminal = deps.terminal;
    const chat = deps.chat;
    const closeTerminals = (): void => {
      terminal?.hub.closeAll();
      ownerShell?.hub.closeAll();
      chat?.service.closeAll();
    };
    // Registered before the routes that use it. The request rules run on the
    // upgrade request as on any other, before the socket is accepted.
    // A refused upgrade (401, 403, 404) leaves its socket half open: Node
    // detached the HTTP parser, so the client's FIN closes nothing. The
    // WebSocket plugin destroys it only for requests that got past every
    // earlier hook, which refused ones did not.
    app.addHook("onResponse", (request, _reply, done) => {
      if (request.raw.headers.upgrade !== undefined) {
        request.raw.socket.destroy();
      }
      done();
    });
    void app.register(
      async (sockets) => {
        await sockets.register(websocket, {
          // Each route enforces its own, smaller limit on what it reads; this is the largest.
          options: {
            maxPayload: Math.max(
              TERMINAL_MAX_PAYLOAD,
              chat === undefined ? 0 : CHAT_MAX_FRAME_BYTES,
            ),
            perMessageDeflate: false,
          },
          preClose: function (done) {
            closeTerminals();
            for (const client of this.websocketServer.clients) client.close();
            this.websocketServer.close(done);
          },
        });
        sockets.addHook("onRequest", signInGate);
        if (terminal !== undefined) {
          registerTerminalRoute(sockets, {
            ...terminal,
            ...(terminal.onReconnectReplay === undefined && defaultMetrics !== undefined
              ? {
                  onReconnectReplay: (seconds) => {
                    defaultMetrics.recordReconnectReplay(seconds);
                  },
                }
              : {}),
            connections,
          });
        }
        if (chat !== undefined) {
          registerChatRoute(sockets, { ...chat, connections });
        }
        if (ownerShell !== undefined && ownerShellGate !== undefined) {
          registerOwnerShellRoute(sockets, {
            ...ownerShell,
            gate: ownerShellGate,
            connections,
            ...(signIn !== undefined ? { publicOrigin: signIn.publicOrigin } : {}),
          });
        }
      },
      { prefix: "/ws" },
    );
    app.addHook("onClose", async () => {
      closeTerminals();
    });
  }
  void app.register(async (pages) => {
    pages.addHook("onRequest", signInGate);
    registerAuditPage(pages, deps.db);
    registerPairPage(pages, { redirectTo: hasWebApp ? "/" : "/audit" });
    registerMetricsRoute(pages, {
      ...metricsServices,
      ...(signIn === undefined ? {} : { publicOrigin: signIn.publicOrigin }),
    });
    if (webStatic !== undefined) {
      // Home-screen installers may fetch the pairing page's icons without browser cookies.
      for (const [path, serveIcon] of webStatic.installIcons) {
        pages.get(path, { config: { access: "pairing" } }, serveIcon);
      }
      pages.get("/", async (request, reply) => {
        return webStatic.serveIndex(request, reply) ?? reply.code(404).send({ error: "not_found" });
      });
    }
  });

  return app;
}
