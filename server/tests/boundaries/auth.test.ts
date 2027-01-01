/**
 * Boundary: only the owner's browser on the owner's tailnet uses Holt
 * (docs/threat-model.md §3 and §4, every "web" cell).
 *
 * The route checks do not keep a list of what to test: they ask the running
 * app for every route it registered. A new route is covered at once, and one
 * that skips the Origin or cookie rule fails here by name. The list below is
 * only there so that a route cannot appear or disappear unnoticed.
 */
import { statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { revokeSession, SESSION_COOKIE } from "../../src/auth/sessions.js";
import {
  BOX_PEER,
  ORIGIN,
  overSocket,
  PHONE,
  SAME_NODE,
  startFullApp,
  STRANGER,
  TAGGED,
  UNKNOWN_PEER,
  UPGRADE_HEADERS,
  type FullApp,
} from "./full-app.js";
import { PROVIDER } from "./providers.js";
import { OWNER_LOGIN, whoisBody } from "../fake-localapi.js";

const EVIL = "https://evil.example";

/** Every route of the server with all features on. HEAD twins of GET routes are not listed. */
const ROUTES = [
  "GET /",
  "DELETE /api/applier/columns/:column",
  "DELETE /api/applier/context",
  "DELETE /api/applier/templates/:part",
  "DELETE /api/chat/attachments/:id",
  "DELETE /api/devices/:id",
  "DELETE /api/devices/pairing-codes/:id",
  "GET /api/applier",
  "GET /api/applier/applications/:id",
  "GET /api/applier/applications/:id/versions/:version/:part/:format",
  "GET /api/applier/context",
  "GET /api/applier/templates/:part/:format",
  "GET /api/arena/matches",
  "GET /api/arena/matches/:id",
  "GET /api/arena/recipes",
  "GET /api/arena/recipes/:id",
  "GET /api/arena/results",
  "GET /api/arena/runs/:id/evidence",
  "GET /api/arena/tasks",
  "GET /api/arena/tasks/:id",
  "GET /api/audit",
  "GET /api/chat/attachments/:id",
  "GET /api/chat/models",
  "GET /api/devices",
  "GET /api/devices/pairing-codes/:id",
  "GET /api/evaluations",
  "GET /api/evaluations.csv",
  "GET /api/evaluations/experiments",
  "GET /api/evaluations/report.md",
  "GET /api/history",
  "GET /api/history/:id/transcript",
  "GET /api/inbox",
  "GET /api/inbox/:id",
  "GET /api/owner-shell",
  "GET /api/pending",
  "GET /api/projects",
  "GET /api/projects/:id/copies",
  "GET /api/providers",
  "GET /api/publish/preview",
  "GET /api/runs",
  "GET /api/scout",
  "GET /api/scout/availability",
  "GET /api/scout/avatars/:id",
  "GET /api/scout/images",
  "GET /api/scout/issues/:owner/:repo/:number",
  "GET /api/scout/item/:slug",
  "GET /api/scout/pulls",
  "GET /api/scout/pulls/:owner/:repo/:number",
  "GET /api/sessions",
  "GET /api/sessions/:id",
  "GET /api/sessions/:id/approvals",
  "GET /api/sessions/:id/changes",
  "GET /api/sessions/:id/file",
  "GET /api/sessions/:id/files",
  "GET /api/setup",
  "GET /api/status",
  "GET /api/usage",
  "GET /api/usage.csv",
  "GET /api/usage/by-key",
  "GET /api/usage/devices",
  "GET /api/usage/limits",
  "GET /api/usage/quota",
  "GET /api/usage/session/:id",
  "GET /api/workspaces",
  "GET /audit",
  "GET /healthz",
  "GET /metrics",
  "GET /pair",
  "GET /pair.js",
  "GET /ws/chat/:sessionId",
  "GET /ws/owner-shell",
  "GET /ws/terminal/:sessionId",
  "DELETE /api/applier/applications/:id",
  "PATCH /api/applier/applications/:id",
  "POST /api/applier/applications",
  "POST /api/applier/applications/:id/compile",
  "POST /api/applier/applications/:id/messages",
  "POST /api/applier/applications/:id/runs",
  "POST /api/applier/applications/:id/stop",
  "POST /api/applier/applications/:id/suggestions/:message/accept",
  "POST /api/applier/applications/:id/suggestions/:message/reject",
  "POST /api/applier/applications/:id/versions",
  "POST /api/applier/applications/:id/versions/:version/:part/lines",
  "POST /api/applier/columns",
  "POST /api/applier/links",
  "POST /api/applier/prepare",
  "PUT /api/applier/choice",
  "PUT /api/applier/columns",
  "PUT /api/applier/context",
  "PUT /api/applier/profile",
  "PUT /api/applier/templates/:part",
  "PUT /api/arena/recipes/:id",
  "POST /api/actions",
  "POST /api/actions/check-text",
  "POST /api/approvals/:id",
  "POST /api/arena/estimate",
  "POST /api/arena/matches",
  "POST /api/arena/matches/:id/cancel",
  "POST /api/arena/recipes",
  "POST /api/arena/waiting",
  "POST /api/arena/tasks",
  "DELETE /api/arena/matches/:id",
  "DELETE /api/arena/tasks/:id",
  "DELETE /api/arena/waiting/:id",
  "POST /api/chat/attachments",
  "POST /api/devices/pairing-codes",
  "POST /api/evaluations/experiments",
  "POST /api/evaluations/experiments/:id/stop",
  "POST /api/evaluations/rebuild",
  "DELETE /api/inbox/:id",
  "PATCH /api/inbox/:id",
  "POST /api/inbox",
  "POST /api/inbox/:id/summarize",
  "POST /api/pair",
  "POST /api/publish",
  "POST /api/publish/check-text",
  "POST /api/run-again",
  "PATCH /api/projects/:id",
  "POST /api/projects",
  "POST /api/projects/:id/copies/:copy/delete",
  "POST /api/projects/:id/remove",
  "POST /api/providers/:name/check",
  "PATCH /api/sessions/:id",
  "POST /api/sessions",
  "POST /api/sessions/:id/cleanup",
  "POST /api/sessions/:id/messages",
  "POST /api/sessions/:id/continue",
  "POST /api/sessions/:id/stop",
  "POST /api/sessions/:id/work/:workId/stop",
  "POST /api/scout/pulls",
  "POST /api/scout/pulls/chats",
  "POST /api/scout/pulls/check",
  "POST /api/scout/pulls/settle",
  "POST /api/scout/pulls/unfollow",
  "POST /api/sync",
  "POST /api/usage/ingest",
  "POST /api/usage/limits/snapshots",
  "PUT /api/chat/preferences",
  "PUT /api/sessions/:id/file",
  "PUT /api/sessions/:id/permission",
  "PUT /api/setup",
  "PUT /api/usage/limits/alerts",
  "PUT /api/usage/limits/plan",
  "PUT /api/usage/limits/unattended",
  "PUT /api/usage/quota",
  "PUT /api/usage/quota/apps",
];

/**
 * The routes that answer without a session cookie: liveness, and the three
 * that make the cookie. All but /healthz still need the identity and, for a
 * POST, the Origin.
 */
const NO_COOKIE_NEEDED = new Set(["/healthz", "/pair", "/pair.js", "/api/pair"]);

const PARAMS: Record<string, string> = {
  ":sessionId": "holt-0a1b2c3d",
  ":id": "holt-0a1b2c3d",
  ":workId": "41-410",
  ":message": "1",
  ":copy": "copy-0a1b2c3d",
  ":column": "source",
  ":slug": "o__r__7",
  ":version": "1",
  ":part": "resume",
  ":format": "pdf",
  ":owner": "octo",
  ":repo": "widgets",
  ":number": "12",
  ":name": "claude",
};

function concrete(url: string): string {
  return url.replace(/:\w+/g, (name) => {
    const value = PARAMS[name];
    if (value === undefined) {
      throw new Error(`no test value for the route parameter ${name} in ${url}`);
    }
    return value;
  });
}

const isRead = (method: string): boolean => method === "GET" || method === "HEAD";
const isSocket = (url: string): boolean => url.startsWith("/ws/");

type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

async function call(
  app: FullApp,
  method: string,
  url: string,
  headers: Record<string, string | undefined> = {},
  cookie?: string,
): Promise<number> {
  const response = await app.inject(
    {
      method: method as Method,
      url: concrete(url),
      headers: {
        ...(isRead(method) ? {} : { "content-type": "application/json" }),
        ...headers,
      } as Record<string, string>,
      ...(isRead(method) ? {} : { payload: "{}" }),
    },
    cookie,
  );
  return response.statusCode;
}

describe("the route table", () => {
  it("is what these tests expect, with mutating, protected and WebSocket routes", async () => {
    const app = await startFullApp();
    const found = app.routes
      .filter((route) => route.method !== "HEAD")
      .map((route) => `${route.method} ${route.url}`);
    expect(found.length).toBeGreaterThan(0);
    expect([...found].sort()).toEqual([...ROUTES].sort());
  });
});

describe("the Origin rule", () => {
  it("refuses every mutating route a foreign or missing Origin, even with a session", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const mutating = app.routes.filter((route) => !isRead(route.method));
    expect(mutating.length).toBeGreaterThan(0);
    const uncovered: string[] = [];
    const foreign = [
      EVIL,
      `${ORIGIN}.evil.example`,
      ORIGIN.replace("https://", "http://"),
      "null",
      "",
    ];
    for (const { method, url } of mutating) {
      for (const origin of foreign) {
        const status = await call(app, method, url, { origin }, cookie);
        if (status !== 403) {
          uncovered.push(`${method} ${url} answered ${status} to Origin "${origin}"`);
        }
      }
      // No Origin header at all, which is not the same as an empty one.
      const status = await call(app, method, url, { origin: undefined }, cookie);
      if (status !== 403) {
        uncovered.push(`${method} ${url} answered ${status} to no Origin`);
      }
    }
    expect(uncovered).toEqual([]);
    // The three Publish routes among them read no clone and ran no ownerctl.
    expect(app.publishRuns).toEqual({ inspected: [], owner: [] });
    const reasons = new Set(
      app
        .audit()
        .filter((row) => row.action === "request.refused")
        .map((row) => (JSON.parse(row.detail ?? "{}") as { reason: string }).reason),
    );
    expect(reasons).toContain("origin_missing");
    expect(reasons).toContain("origin_mismatch");
  });

  it("covers methods no route has, the fallback included", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const urls = [...new Set(app.routes.map((route) => route.url)), "/api/nothing", "/nothing"];
    const uncovered: string[] = [];
    for (const url of urls) {
      for (const method of ["PUT", "PATCH", "DELETE", "POST"]) {
        const status = await call(app, method, url, { origin: EVIL }, cookie);
        if (status !== 403) {
          uncovered.push(`${method} ${url} answered ${status}`);
        }
      }
    }
    expect(uncovered).toEqual([]);
  });

  it("keeps a private GET from a foreign page", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    // Every GET that serves private data and asks `refuseForeignOrigin`.
    const privateGets = [
      "/api/arena/matches",
      "/api/arena/matches/:id",
      "/api/arena/recipes",
      "/api/arena/recipes/:id",
      "/api/arena/results",
      "/api/arena/runs/:id/evidence",
      "/api/arena/tasks",
      "/api/arena/tasks/:id",
      "/api/chat/attachments/:id",
      "/api/chat/models",
      "/api/evaluations",
      "/api/evaluations.csv",
      "/api/scout",
      "/api/scout/availability",
      "/api/scout/avatars/:id",
      "/api/scout/images",
      "/api/scout/issues/:owner/:repo/:number",
      "/api/scout/item/:slug",
      "/api/scout/pulls",
      "/api/scout/pulls/:owner/:repo/:number",
      "/api/sessions",
      "/api/sessions/:id",
      "/api/sessions/:id/approvals",
      "/api/sessions/:id/changes",
      "/api/sessions/:id/file",
      "/api/sessions/:id/files",
      "/api/history",
      "/api/history/:id/transcript",
      "/api/pending",
      "/api/projects",
      "/api/projects/:id/copies",
      "/api/publish/preview",
      "/api/runs",
      "/api/usage",
      "/api/usage.csv",
      "/api/usage/by-key",
      "/api/usage/devices",
      "/api/usage/limits",
      "/api/usage/session/:id",
      "/api/workspaces",
      "/api/owner-shell",
      "/metrics",
    ];
    const registered = new Set(app.routes.map((route) => `${route.method} ${route.url}`));
    for (const url of privateGets) {
      expect(registered.has(`GET ${url}`), `${url} is not a route`).toBe(true);
      for (const origin of [
        EVIL,
        `${ORIGIN}.evil.example`,
        ORIGIN.replace("https://", "http://"),
      ]) {
        expect(await call(app, "GET", url, { origin }, cookie), `${url} from ${origin}`).toBe(403);
      }
    }
  });
});

describe("the session cookie", () => {
  it("is needed by every route that is not public, WebSockets included", async () => {
    const app = await startFullApp();
    const uncovered: string[] = [];
    for (const { method, url } of app.routes) {
      if (NO_COOKIE_NEEDED.has(url)) {
        continue;
      }
      const status = await call(app, method, url);
      if (status !== 401) {
        uncovered.push(`${method} ${url} answered ${status}`);
      }
    }
    expect(uncovered).toEqual([]);
    expect(app.github).not.toHaveBeenCalled();
    expect(app.runner.starts).toEqual([]);
    expect(app.publishRuns).toEqual({ inspected: [], owner: [] });
  });

  it("is needed for unknown paths and static files, and a browser is sent to pair", async () => {
    const app = await startFullApp();
    for (const url of ["/api/auth/status", "/assets/app.js", "/nothing"]) {
      expect(await call(app, "GET", url), url).toBe(401);
    }
    const navigation = await app.inject({ url: "/", headers: { accept: "text/html" } });
    expect(navigation.statusCode).toBe(303);
    expect(navigation.headers["location"]).toBe("/pair");
    const { cookie } = await app.pair();
    const signedInNav = await app.inject(
      {
        url: "/",
        headers: {
          origin: undefined,
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-site": "cross-site",
        },
      },
      cookie,
    );
    expect(signedInNav.statusCode).toBe(200);
    expect(signedInNav.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(signedInNav.body).toContain("<title>Holt</title>");
    const health = await app.server.app.inject({ url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });
  });

  it("must be one Holt made, sent once", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    expect(await call(app, "GET", "/api/status", {}, cookie)).toBe(200);
    const forged = `${SESSION_COOKIE}=${"A".repeat(cookie.length - SESSION_COOKIE.length - 1)}`;
    for (const bad of [forged, `${cookie}; ${cookie}`, `${SESSION_COOKIE}=`]) {
      expect(await call(app, "GET", "/api/status", {}, bad), bad).toBe(401);
    }
  });
});

describe("a usage:push session", () => {
  const INGEST = "POST /api/usage/ingest";
  const EMPTY_BATCH = JSON.stringify({ records: [], limits: [] });

  it("is refused on every route but the ingest route, unknown paths included", async () => {
    const app = await startFullApp();
    const { cookie, response } = await app.pushPair("laptop");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ paired: true, scope: "usage:push" });
    const accepted: string[] = [];
    const urls = [
      ...app.routes.map((route) => ({ method: route.method, url: route.url })),
      ...["/api/nothing", "/nothing", "/assets/app.js", "/ws/nothing"].map((url) => ({
        method: "GET",
        url,
      })),
    ];
    for (const { method, url } of urls) {
      // The pairing routes and /healthz read no cookie at all.
      if (NO_COOKIE_NEEDED.has(url) || `${method} ${url}` === INGEST) {
        continue;
      }
      const status = await call(app, method, url, {}, cookie);
      if (status !== 403) {
        accepted.push(`${method} ${url} answered ${status}`);
      }
    }
    expect(accepted).toEqual([]);
    expect(app.github).not.toHaveBeenCalled();
    expect(app.runner.starts).toEqual([]);
    expect(app.publishRuns).toEqual({ inspected: [], owner: [] });
    const reasons = app
      .audit()
      .filter((row) => row.action === "request.refused")
      .map((row) => (JSON.parse(row.detail ?? "{}") as { reason: string }).reason);
    expect(reasons).toContain("scope_denied");
  });

  it("is refused on every WebSocket", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pushPair();
    const sockets = app.routes.filter((route) => route.method === "GET" && isSocket(route.url));
    expect(sockets.length).toBeGreaterThan(0);
    for (const { url } of sockets) {
      const answer = await overSocket(app.webSocket, "GET", concrete(url), {
        ...UPGRADE_HEADERS,
        "x-forwarded-for": PHONE,
        origin: ORIGIN,
        cookie,
      });
      expect(answer.status, url).toBe(403);
    }
  });

  it("may push, a full session may not, and a revoked one is signed out", async () => {
    const app = await startFullApp();
    const push = await app.pushPair("laptop");
    const owner = await app.pair();
    const ingest = (cookie: string, headers: Record<string, string | undefined> = {}) =>
      app.inject(
        {
          method: "POST",
          url: "/api/usage/ingest",
          headers: { "content-type": "application/json", ...headers },
          payload: EMPTY_BATCH,
        },
        cookie,
      );
    const ok = await ingest(push.cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ inserted: 0, updated: 0, duplicate: 0, rejected: 0 });
    expect((await ingest(owner.cookie)).statusCode).toBe(403);
    expect((await ingest(push.cookie, { origin: EVIL })).statusCode).toBe(403);
    expect((await ingest(push.cookie, { origin: undefined })).statusCode).toBe(403);
    expect((await ingest(push.cookie, { "x-forwarded-for": STRANGER })).statusCode).toBe(403);
    expect((await ingest(push.cookie, { "content-type": "text/plain" })).statusCode).toBe(415);
    const id = app.server.db
      .prepare("SELECT id FROM sessions WHERE scope = 'usage:push'")
      .pluck()
      .get() as number;
    expect(revokeSession(app.server.db, id, Date.now())).toBe(true);
    expect((await ingest(push.cookie)).statusCode).toBe(401);
    // The owner's phone is unaffected and sees the device.
    const devices = await app.inject({ url: "/api/usage/devices" }, owner.cookie);
    expect(devices.statusCode).toBe(200);
    expect(devices.json()).toMatchObject({
      devices: [{ label: "laptop", paired: false, pushes: 1 }],
    });
  });

  it("is never made by the default pairing flow", async () => {
    const app = await startFullApp();
    await app.pair();
    expect(app.server.db.prepare("SELECT scope FROM sessions").pluck().all()).toEqual(["full"]);
  });
});

describe("WebSocket upgrades", () => {
  const upgrade = (app: FullApp, url: string, headers: Record<string, string>) =>
    overSocket(app.webSocket, "GET", url, {
      ...UPGRADE_HEADERS,
      "x-forwarded-for": PHONE,
      ...headers,
    });

  it("need the cookie and the Origin, and take no token from the address", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const token = cookie.slice(cookie.indexOf("=") + 1);
    const sockets = app.routes.filter((route) => route.method === "GET" && isSocket(route.url));
    expect(sockets.map((route) => route.url).sort()).toEqual([
      "/ws/chat/:sessionId",
      "/ws/owner-shell",
      "/ws/terminal/:sessionId",
    ]);
    for (const { url } of sockets) {
      const path = concrete(url);
      const cases: [string, string, Record<string, string>, number][] = [
        ["no cookie", path, { origin: ORIGIN }, 401],
        ["?token= alone", `${path}?token=${token}`, { origin: ORIGIN }, 401],
        ["?session= alone", `${path}?session=${token}`, { origin: ORIGIN }, 401],
        ["a foreign Origin", path, { origin: EVIL, cookie }, 403],
        ["no Origin", path, { cookie }, 403],
        ["the owner", path, { origin: ORIGIN, cookie }, 101],
      ];
      for (const [name, address, headers, status] of cases) {
        expect((await upgrade(app, address, headers)).status, `${url}: ${name}`).toBe(status);
      }
    }
  });
});

describe("tailnet identity", () => {
  /** Peers that are not the owner on another device, with the reason Holt records. */
  const REFUSED: [string, string, string][] = [
    ["another login", STRANGER, "wrong_login"],
    ["a tagged node", TAGGED, "no_user"],
    ["the box's own address", BOX_PEER, "own_node"],
    ["the box's own node", SAME_NODE, "own_node"],
    ["a peer tailscaled does not know", UNKNOWN_PEER, "unknown_peer"],
  ];

  it("refuses everyone else on every route but /healthz, cookie or not", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const accepted: string[] = [];
    for (const [name, peer] of REFUSED) {
      for (const { method, url } of app.routes) {
        if (url === "/healthz") {
          continue;
        }
        const status = await call(app, method, url, { "x-forwarded-for": peer }, cookie);
        if (status !== 403) {
          accepted.push(`${method} ${url} answered ${status} to ${name}`);
        }
      }
    }
    expect(accepted).toEqual([]);
    const reasons = app
      .audit()
      .filter((row) => row.action === "request.refused")
      .map((row) => (JSON.parse(row.detail ?? "{}") as { reason: string }).reason);
    expect(new Set(reasons)).toEqual(new Set(REFUSED.map(([, , reason]) => reason)));
  });

  it("refuses a missing, forged or incomplete identity", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    const nodes = app.localApi.options.nodes!;
    nodes["100.64.0.6:0"] = whoisBody(OWNER_LOGIN, { node: { StableID: null } });
    nodes["100.64.0.7:0"] = whoisBody(OWNER_LOGIN, {
      stableId: "nROUTER",
      primaryRoutes: ["192.168.1.0/24"],
    });
    for (const peer of ["", "100.64.0.6", "100.64.0.7", `${PHONE}, ${STRANGER}`, "192.168.1.20"]) {
      const status = await call(app, "GET", "/api/status", { "x-forwarded-for": peer }, cookie);
      expect(status, peer).toBe(403);
    }
    const direct = await app.server.app.inject({ url: "/api/status", headers: { cookie } });
    expect(direct.statusCode).toBe(403);
    expect(await call(app, "GET", "/api/status", {}, cookie)).toBe(200);
  });

  it("lets nobody in when tailscaled cannot be asked", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    await app.localApi.close();
    const status = await call(app, "GET", "/api/status", { "x-forwarded-for": STRANGER }, cookie);
    expect(status).toBe(403);
    expect(
      app
        .audit()
        .map((row) => row.detail)
        .join(),
    ).toContain("lookup_failed");
  });
});

describe("pairing", () => {
  const redeem = (app: FullApp, code: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: "/api/pair",
      headers: { "content-type": "application/json", ...headers },
      payload: JSON.stringify({ code, device_label: "phone" }),
    });

  it("takes a code once, then locks out after repeated wrong codes", async () => {
    const app = await startFullApp();
    const code = app.pairingCode();
    // Neither a stranger nor a foreign page can use the code up.
    expect((await redeem(app, code, { "x-forwarded-for": STRANGER })).statusCode).toBe(403);
    expect((await redeem(app, code, { origin: EVIL })).statusCode).toBe(403);

    const first = await redeem(app, code);
    expect(first.statusCode).toBe(200);
    expect(first.headers["set-cookie"]).toMatch(
      /^__Host-holt_session=[^;]+;.*HttpOnly; Secure; SameSite=Lax$/,
    );
    const cookie = String(first.headers["set-cookie"]).split(";")[0] ?? "";

    const again = await redeem(app, code);
    expect(again.statusCode).toBe(401);
    expect(again.json()).toEqual({ error: "pairing_failed" });
    expect(again.headers["set-cookie"]).toBeUndefined();

    // The reuse was the first failure; the fifth locks pairing.
    for (let failure = 2; failure <= 5; failure += 1) {
      expect((await redeem(app, "AAAA-AAAA-AAAA")).statusCode, `failure ${failure}`).toBe(401);
    }
    for (const attempt of ["AAAA-AAAA-AAAA", app.pairingCode()]) {
      const locked = await redeem(app, attempt);
      expect(locked.statusCode).toBe(429);
      expect(locked.headers["retry-after"]).toBeDefined();
    }
    // The lockout is on pairing only.
    expect(await call(app, "GET", "/api/status", {}, cookie)).toBe(200);
  });
});

describe("the agent socket", () => {
  const EVENT_PATH = "/internal/agent-event";

  const event = (
    app: FullApp,
    sessionId: string,
    token: string | undefined,
    path = EVENT_PATH,
    method = "POST",
  ) =>
    overSocket(
      app.agentSocket,
      method,
      path,
      {
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      method === "POST" ? JSON.stringify({ event: "Activity", session_id: sessionId }) : undefined,
    );

  it("serves the agent event and the permission request, and nothing else", async () => {
    const app = await startFullApp();
    const { cookie } = await app.pair();
    expect(app.server.agentApp.printRoutes({ commonPrefix: false })).toBe(
      "├── /internal/agent-event (POST)\n└── /internal/permission-request (POST)\n",
    );
    const leaked: string[] = [];
    for (const { method, url } of app.routes) {
      const answer = await overSocket(app.agentSocket, method, concrete(url), {
        cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        ...(isSocket(url) ? UPGRADE_HEADERS : {}),
      });
      if (answer.status !== 404) {
        leaked.push(`${method} ${url} answered ${answer.status}`);
      }
    }
    expect(leaked).toEqual([]);
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect((await event(app, "holt-0a1b2c3d", undefined, EVENT_PATH, method)).status).toBe(404);
    }
    // The web socket does not take agent events either.
    const onWeb = await overSocket(app.webSocket, "POST", EVENT_PATH, {
      origin: ORIGIN,
      "x-forwarded-for": PHONE,
      "content-type": "application/json",
    });
    expect([401, 404]).toContain(onWeb.status);
    expect(statSync(app.webSocket).mode & 0o777).toBe(0o600);
    expect(statSync(app.agentSocket).mode & 0o777).toBe(0o660);
  });

  it("takes only the token of the session the event is for", async () => {
    const app = await startFullApp({
      items: {
        o__r__1: { key: "o/r#1", slug: "o__r__1", status: "ready" },
        o__s__2: { key: "o/s#2", slug: "o__s__2", status: "ready" },
      },
    });
    const { cookie } = await app.pair();
    const ids: string[] = [];
    for (const key of ["o/r#1", "o/s#2"]) {
      const started = await app.inject(
        {
          method: "POST",
          url: "/api/sessions",
          headers: { "content-type": "application/json" },
          payload: JSON.stringify({ key, provider: PROVIDER }),
        },
        cookie,
      );
      expect(started.statusCode, started.body).toBe(201);
      ids.push(started.json<{ session: { id: string } }>().session.id);
    }
    const [mine, other] = ids as [string, string];
    const token = app.runner.starts[0]!.env["HOLT_SESSION_TOKEN"]!;

    expect((await event(app, mine, undefined)).status).toBe(401);
    expect((await event(app, mine, ["hst", "0".repeat(64)].join("_"))).status).toBe(401);
    expect((await event(app, mine, cookie.slice(cookie.indexOf("=") + 1))).status).toBe(401);
    expect((await event(app, other, token)).status).toBe(403);
    expect((await event(app, mine, token)).status).toBe(200);
    // The token is worth nothing on the web socket.
    const onWeb = await overSocket(app.webSocket, "GET", "/api/status", {
      "x-forwarded-for": PHONE,
      authorization: `Bearer ${token}`,
    });
    expect(onWeb.status).toBe(401);
  });
});
