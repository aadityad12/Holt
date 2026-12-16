import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preview } from "vite";

const webDir = fileURLToPath(new URL("..", import.meta.url));
if (!existsSync(join(webDir, "dist", "index.html"))) {
  throw new Error('Missing web/dist/index.html. Run "pnpm --filter @holt/web build" before e2e.');
}

const jsonBodies = {
  "/api/status": {
    version: "0.1.0",
    uptime_seconds: 65,
    database: { state: "ok", schema_version: 10 },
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
  "/api/history": { entries: [] },
  "/healthz": { status: "ok" },
};

const textBodies = {
  "/ws": "upgrade required",
  "/audit": "<!doctype html><title>Audit</title>",
  "/pair": "<!doctype html><title>Pair</title>",
  "/pair.js": "// pair script",
};

await preview({
  root: webDir,
  configFile: false,
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  plugins: [
    {
      name: "mock-api",
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === undefined) return next();
          const pathname = new URL(req.url, "http://127.0.0.1").pathname;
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
