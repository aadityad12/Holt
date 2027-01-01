import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { createAudit } from "../src/audit.js";
import { AUDIT_PAGE_CSP } from "../src/audit-routes.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { openDatabase } from "../src/db.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { CONTENT_SECURITY_POLICY } from "../src/security-headers.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody } from "./fake-localapi.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const OTHER = "100.64.0.3";
const START = Date.parse("2026-12-01T08:00:00.000Z");

const installIcons = [
  "apple-touch-icon.png",
  "icons/holt-192.png",
  "icons/holt-512.png",
  "icons/holt-512-maskable.png",
];

function createFakeWebDist(): { webDistDir: string; outsideFile: string } {
  const base = makeTempDir();
  const webDistDir = join(base, "dist");
  const outsideFile = join(base, "secret.txt");
  writeFileSync(outsideFile, "top-secret-file", "utf8");

  mkdirSync(join(webDistDir, "assets"), { recursive: true });
  mkdirSync(join(webDistDir, "icons"), { recursive: true });
  writeFileSync(
    join(webDistDir, "index.html"),
    '<!doctype html><html><head><title>Holt</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>',
    "utf8",
  );
  writeFileSync(join(webDistDir, "assets/index-abc123.js"), 'console.log("holt");', "utf8");
  writeFileSync(
    join(webDistDir, "assets/large-abc123.js"),
    `export const data = ${JSON.stringify("holt-payload-".repeat(200))};\n`,
    "utf8",
  );
  writeFileSync(join(webDistDir, "assets/index-abc123.css"), "body{margin:0}", "utf8");
  writeFileSync(
    join(webDistDir, "manifest.webmanifest"),
    JSON.stringify({ name: "Holt", short_name: "Holt", start_url: "/", display: "standalone" }),
    "utf8",
  );
  writeFileSync(join(webDistDir, "sw.js"), 'const CACHE_VERSION = "abc123";', "utf8");
  writeFileSync(
    join(webDistDir, "icons/icon-192.png"),
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  for (const path of installIcons) writeFileSync(join(webDistDir, path), "icon:" + path);
  symlinkSync(outsideFile, join(webDistDir, "escape.txt"));

  return { webDistDir, outsideFile };
}

async function withSignedInStaticApp(
  test: (ctx: {
    app: HoltApp;
    cookie: string;
    request: (options: InjectOptions & { url: string }) => Promise<LightMyRequestResponse>;
  }) => Promise<void>,
): Promise<void> {
  const { webDistDir } = createFakeWebDist();
  const fake = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${OTHER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
    },
  });
  const db = openDatabase(makeTempDir());
  migrate(db);
  const now = (): number => START;
  const logger = createLogger("info", createLogCapture().stream);
  const audit = createAudit({ db, logger, now: () => new Date(START) });
  const identity = createTailnetIdentity({
    ownerLogin: OWNER_LOGIN,
    socketPath: fake.socketPath,
    now,
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity, audit, now },
    webDistDir,
  });

  const request = (options: InjectOptions & { url: string }) =>
    app.inject({
      ...options,
      headers: { "x-forwarded-for": PHONE, ...(options.headers as Record<string, string>) },
    });

  try {
    const code = formatPairingCode(createPairingCode(db, audit, "admin:test", {}, START).code);
    const pairRes = await request({
      method: "POST",
      url: "/api/pair",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: JSON.stringify({ code, device_label: "phone" }),
    });
    expect(pairRes.statusCode).toBe(200);
    const cookie = String(pairRes.headers["set-cookie"]).split(";")[0] ?? "";
    await test({ app, cookie, request });
  } finally {
    await app.close();
    db.close();
    await fake.close();
  }
}

function expectSecurityHeaders(response: LightMyRequestResponse, label: string): void {
  expect(response.headers["content-security-policy"], label).toBe(CONTENT_SECURITY_POLICY);
  expect(response.headers["strict-transport-security"], label).toMatch(/^max-age=\d{7,}/);
  expect(response.headers["x-content-type-options"], label).toBe("nosniff");
  expect(response.headers["referrer-policy"], label).toBe("no-referrer");
  expect(response.headers["cross-origin-opener-policy"], label).toBe("same-origin");
  expect(response.headers["cross-origin-resource-policy"], label).toBe("same-origin");
}

describe("Server static asset and SPA serving", () => {
  it("serves only fixed install icons to the owner without a browser session", async () => {
    await withSignedInStaticApp(async ({ app, request }) => {
      for (const path of installIcons) {
        const url = "/" + path;
        const icon = await request({ url });
        expect(icon.statusCode).toBe(200);
        expect(icon.headers["content-type"]).toBe("image/png");
        expect(icon.body).toBe("icon:" + path);
        expect((await app.inject({ url, headers: { "x-forwarded-for": OTHER } })).statusCode).toBe(
          403,
        );
      }
      expect((await request({ url: "/icons/holt-192.png/extra" })).statusCode).toBe(401);
    });
  });

  it("enforces #6 auth on /, SPA routes, and static assets, redirecting HTML navigations to /pair", async () => {
    await withSignedInStaticApp(async ({ app, request }) => {
      for (const url of [
        "/",
        "/picks",
        "/work/123",
        "/manifest.webmanifest",
        "/sw.js",
        "/icons/icon-192.png",
        "/assets/index-abc123.js",
      ]) {
        const noCookie = await request({ url });
        expect(noCookie.statusCode, `noCookie ${url}`).toBe(401);
        expect(noCookie.json()).toEqual({ error: "unauthorized" });

        const wrongIdentity = await app.inject({ url, headers: { "x-forwarded-for": OTHER } });
        expect(wrongIdentity.statusCode, `wrongIdentity ${url}`).toBe(403);
        expect(wrongIdentity.json()).toEqual({ error: "forbidden" });
      }

      // Signed-out browser document navigations redirect 303 -> /pair (preserving ?next= for deep links).
      for (const [label, opts, expectedLocation] of [
        ["GET / Sec-Fetch-Mode", { url: "/", headers: { "sec-fetch-mode": "navigate" } }, "/pair"],
        [
          "GET /picks Accept",
          { url: "/picks", headers: { accept: "text/html,*/*;q=0.8" } },
          "/pair?next=%2Fpicks",
        ],
        [
          "GET /work/9 Accept",
          { url: "/work/9", headers: { accept: "text/html" } },
          "/pair?next=%2Fwork%2F9",
        ],
        [
          "GET /audit navigate",
          { url: "/audit", headers: { "sec-fetch-mode": "navigate" } },
          "/pair?next=%2Faudit",
        ],
        [
          "GET /inbox?url=... navigate",
          {
            url: "/inbox?url=https%3A%2F%2Fexample.com",
            headers: { "sec-fetch-mode": "navigate" },
          },
          "/pair?next=%2Finbox%3Furl%3Dhttps%253A%252F%252Fexample.com",
        ],
        [
          "HEAD / navigate",
          { method: "HEAD", url: "/", headers: { origin: ORIGIN, "sec-fetch-mode": "navigate" } },
          "/pair",
        ],
      ] as const) {
        const res = await request({ ...opts });
        expect(res.statusCode, label).toBe(303);
        expect(res.headers["location"], label).toBe(expectedLocation);
        expect(res.headers["cache-control"], label).toBe("no-store");
        expect(res.body, label).toBe("");
        expectSecurityHeaders(res, label);
      }

      // Wrong identity still gets 403 even on browser document navigation (HTML refusal page).
      const badIdentityNav = await app.inject({
        url: "/",
        headers: { "x-forwarded-for": OTHER, "sec-fetch-mode": "navigate", accept: "text/html" },
      });
      expect(badIdentityNav.statusCode).toBe(403);
      expect(badIdentityNav.headers["content-type"]).toContain("text/html");
      expect(badIdentityNav.body).toContain("This device uses another tailnet login");

      // /api/*, /ws/*, upgrades, non-GET/HEAD, and non-HTML fetches still return 401.
      for (const [label, opts] of [
        [
          "api navigate",
          { url: "/api/status", headers: { "sec-fetch-mode": "navigate", accept: "text/html" } },
        ],
        ["double-slash api", { url: "//api/status", headers: { accept: "text/html" } }],
        ["encoded api", { url: "/%61pi/status", headers: { accept: "text/html" } }],
        [
          "ws navigate",
          { url: "/ws/session-1", headers: { "sec-fetch-mode": "navigate", accept: "text/html" } },
        ],
        ["double-slash ws", { url: "//ws/session-1", headers: { accept: "text/html" } }],
        ["encoded ws", { url: "/%77s/session-1", headers: { accept: "text/html" } }],
        [
          "POST navigate",
          {
            method: "POST",
            url: "/picks",
            headers: { origin: ORIGIN, "sec-fetch-mode": "navigate", accept: "text/html" },
          },
        ],
        [
          "upgrade navigate",
          {
            url: "/picks",
            headers: {
              origin: ORIGIN,
              upgrade: "websocket",
              "sec-fetch-mode": "navigate",
              accept: "text/html",
            },
          },
        ],
        ["Accept application/json", { url: "/", headers: { accept: "application/json" } }],
        ["Accept text/html;q=0", { url: "/", headers: { accept: "text/html;q=0" } }],
        ["Sec-Fetch-Mode cors", { url: "/", headers: { "sec-fetch-mode": "cors" } }],
        [
          "Sec-Fetch-Mode cors with Accept text/html",
          { url: "/", headers: { "sec-fetch-mode": "cors", accept: "text/html" } },
        ],
        [
          "encoded-slash api",
          { url: "/%2fapi/status", headers: { "sec-fetch-mode": "navigate", accept: "text/html" } },
        ],
        [
          "encoded-slash ws",
          { url: "/%2fws/x", headers: { "sec-fetch-mode": "navigate", accept: "text/html" } },
        ],
        [
          "manifest navigate",
          {
            url: "/manifest.webmanifest",
            headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
          },
        ],
        [
          "icon navigate",
          {
            url: "/icons/icon-192.png",
            headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
          },
        ],
        [
          "HEAD sw.js navigate",
          {
            method: "HEAD",
            url: "/sw.js",
            headers: { origin: ORIGIN, "sec-fetch-mode": "navigate", accept: "text/html" },
          },
        ],
        [
          "asset navigate",
          {
            url: "/assets/index-abc123.js",
            headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
          },
        ],
      ] as const) {
        const res = await request({ ...opts });
        expect(res.statusCode, label).toBe(401);
        if (opts.method !== "HEAD") {
          expect(res.json(), label).toEqual({ error: "unauthorized" });
        }
      }
    });
  });

  it("serves built assets and SPA fallback with #6 security headers when signed in", async () => {
    await withSignedInStaticApp(async ({ cookie, request }) => {
      for (const url of [
        "/",
        "/picks",
        "/work",
        "/work/job-9",
        "/work/example.name",
        "/work/v1.2.3",
        "/work/foo.js",
        "/some/unknown/spa/view",
      ]) {
        const res = await request({ url, headers: { cookie } });
        expect(res.statusCode, url).toBe(200);
        expect(res.headers["content-type"], url).toBe("text/html; charset=utf-8");
        expect(res.headers["cache-control"], url).toBe("private, no-cache");
        expect(res.body).toContain('<script type="module" src="/assets/index-abc123.js"></script>');
        expectSecurityHeaders(res, url);
      }

      const topLevelNav = await request({
        url: "/",
        headers: {
          cookie,
          accept: "text/html,*/*;q=0.8",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-site": "cross-site",
        },
      });
      expect(topLevelNav.statusCode).toBe(200);
      expect(topLevelNav.headers["location"]).toBeUndefined();
      expect(topLevelNav.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(topLevelNav.body).toContain(
        '<script type="module" src="/assets/index-abc123.js"></script>',
      );
      expectSecurityHeaders(topLevelNav, "top-level GET /");

      const getRoot = await request({ url: "/", headers: { cookie } });
      const headRoot = await request({
        method: "HEAD",
        url: "/",
        headers: { cookie, origin: ORIGIN },
      });
      expect(headRoot.statusCode).toBe(200);
      expect(headRoot.body).toBe("");
      expect(headRoot.headers["content-type"]).toBe(getRoot.headers["content-type"]);
      expect(headRoot.headers["cache-control"]).toBe(getRoot.headers["cache-control"]);
      expect(headRoot.headers["content-length"]).toBe(getRoot.headers["content-length"]);
      expect(Number(headRoot.headers["content-length"])).toBeGreaterThan(0);
      expectSecurityHeaders(headRoot, "HEAD /");

      const js = await request({ url: "/assets/index-abc123.js", headers: { cookie } });
      expect(js.statusCode).toBe(200);
      expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(js.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
      expect(js.body).toBe('console.log("holt");');
      expectSecurityHeaders(js, "js");

      const css = await request({ url: "/assets/index-abc123.css", headers: { cookie } });
      expect(css.statusCode).toBe(200);
      expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
      expectSecurityHeaders(css, "css");

      const manifest = await request({ url: "/manifest.webmanifest", headers: { cookie } });
      expect(manifest.statusCode).toBe(200);
      expect(manifest.headers["content-type"]).toBe("application/manifest+json; charset=utf-8");
      expectSecurityHeaders(manifest, "manifest");

      const sw = await request({ url: "/sw.js", headers: { cookie } });
      expect(sw.statusCode).toBe(200);
      expect(sw.headers["content-type"]).toBe("text/javascript; charset=utf-8");
      expect(sw.headers["cache-control"]).toBe("private, no-cache");
      expectSecurityHeaders(sw, "sw");

      const icon = await request({ url: "/icons/icon-192.png", headers: { cookie } });
      expect(icon.statusCode).toBe(200);
      expect(icon.headers["content-type"]).toBe("image/png");
      expectSecurityHeaders(icon, "icon");
    });
  });

  it("keeps /api/*, /audit, /pair, /pair.js, /healthz exact #6 behavior and never SPA-fallbacks /ws or missing assets", async () => {
    await withSignedInStaticApp(async ({ cookie, request }) => {
      const healthz = await request({ url: "/healthz" });
      expect(healthz.statusCode).toBe(200);
      expect(healthz.body).toBe('{"ok":true}');

      const pair = await request({ url: "/pair" });
      expect(pair.statusCode).toBe(200);
      expect(pair.body).toContain('<script src="/pair.js" defer></script>');

      const pairJs = await request({ url: "/pair.js" });
      expect(pairJs.statusCode).toBe(200);
      expect(pairJs.body).toContain('window.location.assign(dest + (window.location.hash || ""))');
      expect(pairJs.body).toContain(': "/";');
      expect(pairJs.body).not.toContain('"/audit"');

      const audit = await request({ url: "/audit", headers: { cookie } });
      expect(audit.statusCode).toBe(200);
      expect(audit.headers["content-security-policy"]).toEqual([
        CONTENT_SECURITY_POLICY,
        AUDIT_PAGE_CSP,
      ]);

      const status = await request({ url: "/api/status", headers: { cookie } });
      expect(status.statusCode).toBe(200);
      expect(status.headers["cache-control"]).toBe("no-store");

      for (const url of [
        "/api/missing",
        "/API/missing",
        "/%61pi/missing",
        "//api/status",
        "//anything",
        "/ws",
        "/ws/session-1",
        "/WS/session-1",
        "/%77s/session-1",
        "/audit/extra",
        "/pair/extra",
        "/pair.js/",
        "/pair.js/extra",
        "/healthz/",
        "/healthz/extra",
        "/sw.js/",
        "/sw.js/extra",
        "/assets/does-not-exist.js",
        "/assets/index-abc123.js/sub",
        "/icons/missing.png",
        "/favicon.ico",
        "/escape.txt",
        "/..%2fsecret.txt",
        "/assets/%2e%2e/%2e%2e/secret.txt",
        "/assets/%2e%2e/missing.js",
      ]) {
        const res = await request({ url, headers: { cookie } });
        expect(res.statusCode, url).toBe(404);
        expect(res.json(), url).toEqual({ error: "not_found" });
        expect(res.body).not.toContain("top-secret-file");
      }

      const postSpa = await request({
        method: "POST",
        url: "/picks",
        headers: { cookie, origin: ORIGIN },
      });
      expect(postSpa.statusCode).toBe(404);
      expect(postSpa.json()).toEqual({ error: "not_found" });
    });
  });

  it("caches static assets in memory with ETags, 304 Not Modified, and precompressed brotli/gzip variants", async () => {
    await withSignedInStaticApp(async ({ cookie, request }) => {
      const first = await request({ url: "/", headers: { cookie } });
      expect(first.statusCode).toBe(200);
      const etag = first.headers["etag"];
      expect(typeof etag).toBe("string");
      expect(first.headers["vary"]).toBe("Accept-Encoding");

      const cached = await request({
        url: "/",
        headers: { cookie, "if-none-match": String(etag) },
      });
      expect(cached.statusCode).toBe(304);
      expect(cached.body).toBe("");
      expect(cached.headers["etag"]).toBe(etag);

      const expected = `export const data = ${JSON.stringify("holt-payload-".repeat(200))};\n`;
      const brRes = await request({
        url: "/assets/large-abc123.js",
        headers: { cookie, "accept-encoding": "gzip, br" },
      });
      expect(brRes.statusCode).toBe(200);
      expect(brRes.headers["content-encoding"]).toBe("br");
      expect(brotliDecompressSync(brRes.rawPayload).toString("utf8")).toBe(expected);

      const gzRes = await request({
        url: "/assets/large-abc123.js",
        headers: { cookie, "accept-encoding": "gzip" },
      });
      expect(gzRes.statusCode).toBe(200);
      expect(gzRes.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(gzRes.rawPayload).toString("utf8")).toBe(expected);
    });
  });
});
