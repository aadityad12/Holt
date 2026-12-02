import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  it("enforces #6 auth on /, SPA routes, and static assets", async () => {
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
    });
  });

  it("serves built assets and SPA fallback with #6 security headers when signed in", async () => {
    await withSignedInStaticApp(async ({ cookie, request }) => {
      for (const url of ["/", "/picks", "/work", "/work/job-9", "/some/unknown/spa/view"]) {
        const res = await request({ url, headers: { cookie } });
        expect(res.statusCode, url).toBe(200);
        expect(res.headers["content-type"], url).toBe("text/html; charset=utf-8");
        expect(res.headers["cache-control"], url).toBe("private, no-cache");
        expect(res.body).toContain('<script type="module" src="/assets/index-abc123.js"></script>');
        expectSecurityHeaders(res, url);
      }

      const headRoot = await request({ method: "HEAD", url: "/", headers: { cookie } });
      expect(headRoot.statusCode).toBe(200);
      expect(headRoot.body).toBe("");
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

      const audit = await request({ url: "/audit", headers: { cookie } });
      expect(audit.statusCode).toBe(200);
      expect(audit.headers["content-security-policy"]).toBe(AUDIT_PAGE_CSP);

      const status = await request({ url: "/api/status", headers: { cookie } });
      expect(status.statusCode).toBe(200);
      expect(status.headers["cache-control"]).toBe("no-store");

      for (const url of [
        "/api/missing",
        "/API/missing",
        "/%61pi/missing",
        "/ws",
        "/ws/session-1",
        "/WS/session-1",
        "/%77s/session-1",
        "/audit/extra",
        "/pair/extra",
        "/assets/does-not-exist.js",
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
});
