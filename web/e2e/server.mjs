import { preview } from "vite";

await preview({
  configFile: false,
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  plugins: [
    {
      name: "mock-api",
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith("/api/")) return next();
          const bodies = {
            "/api/status": {
              version: "0.1.0",
              uptime_seconds: 65,
              database: { state: "ok", schema_version: 3 },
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
              polled_at: null,
              poll_interval_seconds: 60,
              last_error: null,
              nightly_dispatch: null,
            },
            "/api/pending": { pending: [] },
            "/api/sessions": { max_sessions: 2, providers: [], sessions: [] },
          };
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(bodies[req.url] ?? {}));
        });
      },
    },
  ],
});
