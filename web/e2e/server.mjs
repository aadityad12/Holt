import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build, preview } from "vite";
import { hostileBodies } from "./hostile.mjs";

const webDir = fileURLToPath(new URL("..", import.meta.url));
if (!existsSync(join(webDir, "dist", "index.html"))) {
  throw new Error('Missing web/dist/index.html. Run "pnpm --filter @holt/web build" before e2e.');
}
if (!existsSync(join(webDir, "..", "server", "dist", "security-headers.js"))) {
  throw new Error('Missing server/dist. Run "pnpm --filter @holt/server build" before e2e.');
}
// The very headers Holt sends, so the built app is held to Holt's real policy.
// They come from the built server, which plain Node can load on any version
// Holt supports (the TypeScript source it cannot, before Node 22.18).
const { CONTENT_SECURITY_POLICY, FIXED_HEADERS, enforcedPolicies } =
  await import("../../server/dist/security-headers.js");
const audit = await import("../../server/dist/audit-routes.js");

const jsonBodies = {
  "/api/status": {
    version: "0.1.0",
    uptime_seconds: 65,
    database: { state: "ok", schema_version: 16 },
  },
  "/api/scout": {
    generated_at: "2026-12-03T00:00:00Z",
    to_do: 0,
    note: "",
    login: "owner",
    submit_url: "https://example.com",
    inbox: [],
    in_flight: [],
    limits: { featured: 3, summary: 200 },
    portfolio: {
      merged_prs: 0,
      open_prs: 0,
      projects_with_merged_pr: 0,
      total_projects: 0,
    },
    log: { actions: [], runs: [] },
    sync: {
      last_ok_at: "2026-12-03T00:00:00Z",
      last_error: null,
      commit: "abc123",
      schema: "ok",
    },
  },
  "/api/scout/availability": { items: [] },
  "/api/scout/pulls": { available: true, pulls: [] },
  "/api/runs": {
    runs: [],
    workflows: { act: [], nightly: [], track: [] },
    polled_at: null,
    poll_interval_seconds: 60,
    last_error: null,
    nightly_dispatch: null,
  },
  "/api/pending": { pending: [] },
  "/api/sessions": { max_sessions: 2, providers: [], sessions: [] },
  "/api/projects": { projects: [] },
  "/api/context": { notes: [] },
  "/api/chat/models": { providers: [], last_choice: null },
  "/api/history": { entries: [] },
  "/api/usage": {
    disclaimer: "API-equivalent estimate at public per-token prices. Not your bill.",
    prices: {
      version: 1,
      hash: "000000000000",
      newest_checked: "2026-12-17",
      oldest_checked: "2026-12-17",
      stale: false,
    },
    has_active_sessions: false,
    summary: {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      web_search_requests: 0,
      total_tokens: 0,
      cost_usd: 0,
      known_count: 0,
      unknown_count: 0,
    },
    skipped: { unparsed: 0, unknown_shape: 0 },
    by_session: [],
    by_model: [],
    by_provider: [],
    by_app: [],
    by_day: [],
    by_week: [],
    by_month: [],
    by_project: [],
    by_key: [],
  },
  "/healthz": { status: "ok" },
};

const textBodies = {
  "/ws": "upgrade required",
  "/pair": "<!doctype html><title>Pair</title>",
  "/pair.js": "// pair script",
};

/** Which answers a browser gets: its `holt_fixture` cookie says. */
function fixtureOf(req) {
  return /(?:^|;\s*)holt_fixture=([a-z-]+)/.exec(req.headers.cookie ?? "")?.[1];
}

/** What stands for any image of GitHub's. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function answer(res, status, type, body) {
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.end(body);
}

/** Holt's own pairing page, from the built server (`pnpm --filter @holt/server build`). */
async function pairingPage(pathname) {
  const pair = await import("../../server/dist/auth/pair-routes.js");
  return pathname === "/pair"
    ? ["text/html; charset=utf-8", pair.renderPairPage()]
    : ["text/javascript; charset=utf-8", pair.buildPairScript("/")];
}

/** Holt's own audit page with no rows, and the strict policy its route adds to the baseline. */
function auditPage() {
  return audit.renderAuditPage(
    { limit: audit.DEFAULT_AUDIT_LIMIT, before: undefined, action: "", result: "" },
    [],
    false,
  );
}

// The page that shows the LaTeX components on their own (web/e2e/latex). It is not in dist.
const latexDir = mkdtempSync(join(tmpdir(), "holt-latex-harness-"));
process.on("exit", () => rmSync(latexDir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
await build({
  root: join(webDir, "e2e", "latex"),
  base: "/latex-harness/",
  configFile: false,
  logLevel: "error",
  plugins: [react()],
  resolve: { conditions: ["development"] },
  build: { outDir: latexDir, emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});
const latexTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".pdf": "application/pdf",
};

function answerLatexHarness(res, pathname) {
  const name = pathname.slice("/latex-harness/".length) || "index.html";
  const file = join(latexDir, name);
  if (!/^[\w./-]+$/.test(name) || name.includes("..") || !existsSync(file)) {
    answer(res, 404, "text/plain", "not found");
    return;
  }
  answer(res, 200, latexTypes[extname(name)] ?? "application/octet-stream", readFileSync(file));
}

await preview({
  root: webDir,
  configFile: false,
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  plugins: [
    {
      name: "mock-api",
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          res.setHeader("content-security-policy", CONTENT_SECURITY_POLICY);
          for (const [name, value] of Object.entries(FIXED_HEADERS)) res.setHeader(name, value);
          if (req.url === undefined) return next();
          const pathname = new URL(req.url, "http://127.0.0.1").pathname;
          const fixture = fixtureOf(req);
          if (fixture === "signed-out") {
            if (pathname.startsWith("/api/")) {
              answer(res, 401, "application/json", JSON.stringify({ error: "unauthorized" }));
              return;
            }
            if (pathname === "/pair" || pathname === "/pair.js") {
              pairingPage(pathname).then(([type, body]) => answer(res, 200, type, body), next);
              return;
            }
          }
          if (pathname.startsWith("/latex-harness/")) {
            answerLatexHarness(res, pathname);
            return;
          }
          if (pathname === "/audit") {
            // Both policies are sent, as by the server; a browser enforces each.
            res.setHeader("content-security-policy", enforcedPolicies(audit.AUDIT_PAGE_CSP));
            answer(res, 200, "text/html; charset=utf-8", auditPage());
            return;
          }
          if (fixture === "hostile" && pathname === "/api/scout/images") {
            answer(res, 200, "image/png", PIXEL);
            return;
          }
          if (fixture === "hostile" && Object.hasOwn(hostileBodies, pathname)) {
            answer(res, 200, "application/json", JSON.stringify(hostileBodies[pathname]));
            return;
          }
          if (Object.hasOwn(jsonBodies, pathname)) {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(jsonBodies[pathname]));
            return;
          }
          if (Object.hasOwn(textBodies, pathname)) {
            res.statusCode = 200;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end(textBodies[pathname]);
            return;
          }
          if (
            req.method === "GET" &&
            /^\/api\/sessions\/holt-[0-9a-f]{8}\/approvals$/.test(pathname)
          ) {
            answer(res, 200, "application/json", JSON.stringify({ approvals: [] }));
            return;
          }
          if (pathname.startsWith("/api/usage/session/")) {
            answer(
              res,
              200,
              "application/json",
              JSON.stringify({
                disclaimer: "API-equivalent estimate at public per-token prices. Not your bill.",
                prices: {
                  version: 1,
                  hash: "000000000000",
                  newest_checked: "2026-12-17",
                  stale: false,
                },
                session_id: decodeURIComponent(pathname.slice("/api/usage/session/".length)),
                summary: jsonBodies["/api/usage"].summary,
                skipped: { unparsed: 0, unknown_shape: 0 },
                by_model: [],
              }),
            );
            return;
          }
          if (pathname.startsWith("/api/")) {
            res.statusCode = 404;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: "not found" }));
            return;
          }
          return next();
        });
      },
    },
  ],
});
