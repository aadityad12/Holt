import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  runsResponseSchema,
  scoutItemResponseSchema,
  scoutSummaryResponseSchema,
  syncRateLimitedResponseSchema,
  syncResponseSchema,
} from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { createAudit, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { Secret } from "../src/credentials.js";
import { openDatabase } from "../src/db.js";
import { buildApp, listRoutes, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { runGit } from "../src/scout/git.js";
import { RunsPoller } from "../src/scout/runs.js";
import { ScoutSync } from "../src/scout/sync.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { dashboard, makeRemote, nested, rawDashboard, type Remote } from "./scout-helpers.js";

const ORIGIN = "https://holt.example.ts.net";

interface Scout {
  app: HoltApp;
  remote: Remote;
  commit: string;
  advance: (ms: number) => void;
  /** Makes every fetch from the remote fail with this message. */
  breakNetwork: (message: string) => void;
  /** A request with a session cookie and, unless given, the right Origin. */
  request: (options: InjectOptions & { url: string }) => Promise<LightMyRequestResponse>;
  post: () => Promise<LightMyRequestResponse>;
  syncSpy: ReturnType<typeof vi.fn>;
  fetchSpy: ReturnType<typeof vi.fn>;
  rows: () => AuditRow[];
  logs: () => string;
}

async function withScout(test: (s: Scout) => Promise<void>): Promise<void> {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("info", capture.stream);
  const audit = createAudit({ db, logger });
  const config = makeConfig(root, { submit_url: "https://scout.example.com" });
  const remote = makeRemote();
  const commit = remote.publish();
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const now = (): number => clock;
  let broken: string | undefined;
  const syncSpy = vi.fn();
  const sync = new ScoutSync({
    config: config.scout,
    dataDir: join(root, "data"),
    remoteUrl: remote.url,
    now,
    runGit: (args, options) => {
      syncSpy(args);
      return broken !== undefined && args.includes("fetch")
        ? Promise.reject(new Error(broken))
        : runGit(args, options);
    },
  });
  const fetchSpy = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 1,
              status: "queued",
              conclusion: null,
              html_url: "https://github.com/o/r/actions/runs/1",
              created_at: "2026-12-01T00:00:00Z",
              display_title: "act: later o/r#7",
              event: "workflow_dispatch",
            },
          ],
        }),
      ),
  );
  const runs = new RunsPoller({
    config: config.scout,
    credential: new Secret("route-test-dispatch"),
    fetchFn: fetchSpy,
    now,
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit },
    scout: { sync, runs, dataRepo: config.scout.data_repo, submitUrl: config.submit_url },
  });
  try {
    const paired = await app.inject({
      method: "POST",
      url: "/api/pair",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: JSON.stringify({
        code: formatPairingCode(createPairingCode(db, audit, "admin:test", {}).code),
        device_label: "phone",
      }),
    });
    const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;
    const request: Scout["request"] = (options) =>
      app.inject({
        ...options,
        headers: { cookie, ...(options.headers as Record<string, string>) },
      });
    await test({
      app,
      remote,
      commit,
      advance: (ms) => {
        clock += ms;
      },
      breakNetwork: (message) => {
        broken = message;
      },
      request,
      post: () =>
        request({
          method: "POST",
          url: "/api/sync",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          payload: "{}",
        }),
      syncSpy,
      fetchSpy,
      logs: capture.text,
      rows: () =>
        db
          .prepare("SELECT * FROM audit WHERE action = 'scout.sync' ORDER BY id")
          .all() as AuditRow[],
    });
  } finally {
    await sync.stop();
    await runs.stop();
    await app.close();
    db.close();
    setExactSecrets([]);
  }
}

const READ_ROUTES = ["/api/scout", "/api/scout/item/o__r__7", "/api/runs"];

describe("sign-in and Origin on the scout routes", () => {
  it("registers them under /api", async () => {
    await withScout(async (s) => {
      const urls = listRoutes(s.app).map((route) => `${route.method} ${route.url}`);
      expect(urls).toEqual(
        expect.arrayContaining([
          "GET /api/scout",
          "GET /api/scout/item/:slug",
          "POST /api/sync",
          "GET /api/runs",
        ]),
      );
    });
  });

  it("answers 401 without a session and starts no sync", async () => {
    await withScout(async (s) => {
      for (const url of READ_ROUTES) {
        const response = await s.app.inject({ url });
        expect(response.statusCode, url).toBe(401);
        expect(response.json()).toEqual({ error: "unauthorized" });
      }
      const post = await s.app.inject({
        method: "POST",
        url: "/api/sync",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: "{}",
      });
      expect(post.statusCode).toBe(401);
      expect(s.syncSpy).not.toHaveBeenCalled();
      expect(s.rows()).toEqual([]);
    });
  });

  it.each([
    ["no Origin", {}],
    ["another Origin", { origin: "https://evil.example" }],
  ])("refuses POST /api/sync with %s", async (_label, headers) => {
    await withScout(async (s) => {
      const response = await s.request({
        method: "POST",
        url: "/api/sync",
        headers: { ...headers, "content-type": "application/json" },
        payload: "{}",
      });
      expect(response.statusCode).toBe(403);
      expect(s.syncSpy).not.toHaveBeenCalled();
    });
  });

  it("wants JSON on POST /api/sync", async () => {
    await withScout(async (s) => {
      const response = await s.request({
        method: "POST",
        url: "/api/sync",
        headers: { origin: ORIGIN },
      });
      expect(response.statusCode).toBe(415);
      expect(s.syncSpy).not.toHaveBeenCalled();
    });
  });

  it("registers none of them without scout services", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
    });
    try {
      expect((await app.inject({ url: "/api/scout" })).statusCode).toBe(404);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("POST /api/sync and GET /api/scout", () => {
  it("syncs, audits, and serves a summary without the heavy fields", async () => {
    await withScout(async (s) => {
      const before = await s.request({ url: "/api/scout" });
      expect(before.json()).toMatchObject({ generated_at: null, sync: { schema: "missing" } });

      const synced = await s.post();
      expect(synced.statusCode).toBe(200);
      expect(synced.headers["cache-control"]).toBe("no-store");
      expect(syncResponseSchema.parse(synced.json())).toMatchObject({
        ok: true,
        sync: { commit: s.commit, schema: "ok", last_error: null },
      });

      const response = await s.request({ url: "/api/scout" });
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = scoutSummaryResponseSchema.parse(response.json());
      expect(body).toEqual(response.json());
      expect(body).toMatchObject({
        generated_at: "2026-12-01T00:00:00+00:00",
        to_do: 2,
        note: "a note",
        login: "someone",
        submit_url: "https://scout.example.com",
        in_flight: [{ key: "o/r#9" }],
        limits: { featured: 3, summary: 200 },
        run_again: { daily_cap: 1, cooldown_minutes: 60 },
        portfolio: { merged_prs: 3, open_prs: 1, projects_with_merged_pr: 1, total_projects: 3 },
        log: { actions: [{ action: "later" }], runs: [{ found: 1 }] },
        sync: { commit: s.commit },
      });
      expect(body).not.toHaveProperty("digest");
      expect(body).not.toHaveProperty("projects");
      const items = body.inbox.flatMap((group) => group.items);
      expect(items).toHaveLength(3);
      for (const item of items) {
        for (const key of ["patch", "pr", "post"]) {
          expect(item).not.toHaveProperty(key);
        }
        if ("briefing" in item) {
          expect(item["briefing"]).toEqual({});
        }
      }
      expect(items[0]).toMatchObject({ headline: "Fix a crash" });
      expect(items[2]!["followup"]).toEqual({
        dir: "followups/o__r__10",
        kind: "small",
        reply: "Done, thanks.",
        talking_points: ["one"],
        comments_addressed: [1],
        problems: [],
        done: false,
      });
      expect(response.body).not.toContain("secret follow-up");

      // Stripping the summary leaves the item itself whole, however often it is served.
      await s.request({ url: "/api/scout" });
      const waiting = await s.request({ url: "/api/scout/item/o__r__10" });
      expect(waiting.json().item.followup).toMatchObject({
        kind: "small",
        patch: "diff --git a/x b/x\n+secret follow-up\n",
      });

      expect(s.rows()).toMatchObject([
        { actor: "owner", result: "ok", target: "someone/oss-scout-data" },
      ]);
      expect(JSON.parse(s.rows()[0]!.detail)).toEqual({ commit: s.commit, schema: "ok" });
    });
  });

  it("omits run_again when the scout does", async () => {
    await withScout(async (s) => {
      const payload = dashboard();
      delete payload["run_again"];
      s.remote.commit({ "dashboard.json": JSON.stringify(payload) });
      await s.post();
      expect((await s.request({ url: "/api/scout" })).json()).not.toHaveProperty("run_again");
    });
  });

  it("keeps briefing mode, difficulty, and time_estimate in summary while stripping markdown", async () => {
    await withScout(async (s) => {
      const payload = dashboard({
        inbox: [
          {
            id: "ready",
            label: "Ready",
            items: [
              {
                key: "o/r#7",
                slug: "o__r__7",
                mode: "draft",
                briefing: {
                  mode: "own",
                  difficulty: "medium",
                  time_estimate: "2 hours",
                  summary: "long secret summary",
                  why: "secret why",
                  walkthrough: "secret walkthrough",
                  plan_steps: ["secret step"],
                  risks: ["secret risk"],
                },
              },
            ],
          },
        ],
      });
      s.remote.commit({ "dashboard.json": JSON.stringify(payload) });
      await s.post();

      const summaryRes = await s.request({ url: "/api/scout" });
      expect(summaryRes.statusCode).toBe(200);
      const summary = scoutSummaryResponseSchema.parse(summaryRes.json());
      const summaryItem = summary.inbox[0]?.items[0];
      expect(summaryItem).toMatchObject({
        mode: "draft",
        briefing: {
          mode: "own",
          difficulty: "medium",
          time_estimate: "2 hours",
        },
      });
      expect(summaryRes.body).not.toContain("long secret summary");
      expect(summaryRes.body).not.toContain("secret why");
      expect(summaryRes.body).not.toContain("secret walkthrough");
      expect(summaryRes.body).not.toContain("secret step");
      expect(summaryRes.body).not.toContain("secret risk");

      const itemRes = await s.request({ url: "/api/scout/item/o__r__7" });
      expect(itemRes.json().item.briefing).toMatchObject({
        mode: "own",
        summary: "long secret summary",
        plan_steps: ["secret step"],
      });
    });
  });

  it("preserves briefing presence and marks non-string briefing modes as null in summary", async () => {
    await withScout(async (s) => {
      const payload = dashboard({
        inbox: [
          {
            id: "ready",
            label: "Ready",
            items: [
              { key: "o/r#1", slug: "o__r__1", mode: "own", briefing: {} },
              { key: "o/r#2", slug: "o__r__2", mode: "draft", briefing: { mode: null } },
              { key: "o/r#3", slug: "o__r__3", mode: "draft", briefing: { mode: { nested: 1 } } },
            ],
          },
        ],
      });
      s.remote.commit({ "dashboard.json": JSON.stringify(payload) });
      await s.post();

      const summaryRes = await s.request({ url: "/api/scout" });
      expect(summaryRes.statusCode).toBe(200);
      const items = scoutSummaryResponseSchema.parse(summaryRes.json()).inbox[0]?.items ?? [];
      expect(items[0]?.["briefing"]).toEqual({});
      expect(items[1]?.["briefing"]).toEqual({ mode: null });
      expect(items[2]?.["briefing"]).toEqual({ mode: null });
    });
  });

  it("returns briefing files, the failed send, and the public summary on the item", async () => {
    await withScout(async (s) => {
      const payload = dashboard({
        inbox: [
          {
            id: "ready",
            label: "Ready",
            items: [
              {
                key: "o/r#11",
                slug: "o__r__11",
                status: "approved",
                kind: "pr",
                repo: "o/r",
                failure: {
                  plain: "Couldn't send.",
                  fix_action: "refresh",
                  refresh_by: "2026-12-20",
                },
                refresh_attempts: 1,
              },
            ],
          },
        ],
        portfolio: {
          merged_prs: 1,
          open_prs: 0,
          projects: [{ repo: "o/r", merged: 1 }],
          featured: [
            {
              repo: "o/r",
              number: 11,
              title: "Fix",
              summary: "Stops the crash",
              url: "https://github.com/o/r/pull/11",
              status: "merged",
            },
          ],
          prs: [],
        },
      });
      s.remote.commit({
        "dashboard.json": JSON.stringify(payload),
        "briefings/o__r__11/draft.patch": "+<script>alert(1)</script>\n",
        "briefings/o__r__11/pr.json": JSON.stringify({
          title: "Fix",
          body: "Body",
          disclosure: "Assisted by a tool.",
          branch: "fix",
          base: "main",
        }),
        "briefings/o__r__11/post.md": "a comment",
        "briefings/o__r__11/briefing.json": JSON.stringify({
          summary: "The crash",
          risks: "Might miss a case",
        }),
        "briefings/o__r__11/followups/2026-12-01/followup.json": JSON.stringify({
          kind: "small",
          reply: "Done.",
          talking_points: ["rename it"],
          patch: "followup.patch",
        }),
        "briefings/o__r__11/followups/2026-12-01/followup.patch": "+fixed\n",
      });
      await s.post();
      const response = await s.request({ url: "/api/scout/item/o__r__11" });
      expect(response.statusCode).toBe(200);
      expect(response.json().item).toMatchObject({
        patch: "+<script>alert(1)</script>\n",
        pr: {
          title: "Fix",
          body: "Body",
          disclosure: "Assisted by a tool.",
          branch: "fix",
          base: "main",
        },
        post: "a comment",
        featured: true,
        public_summary: "Stops the crash",
        failure: { plain: "Couldn't send.", refresh_by: "2026-12-20" },
        refresh_attempts: 1,
        followup: { kind: "small", reply: "Done.", patch: "+fixed\n" },
        briefing: { summary: "The crash", risks: "Might miss a case" },
      });
      const summary = scoutSummaryResponseSchema.parse(
        (await s.request({ url: "/api/scout" })).json(),
      );
      expect(summary.public_prs).toEqual([
        expect.objectContaining({ key: "o/r#11", featured: true, summary: "Stops the crash" }),
      ]);
    });
  });

  it("includes snooze_days and enabled_actions from the act contract and config", async () => {
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    const config = makeConfig(root);
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      scout: {
        sync: new ScoutSync({ config: config.scout, dataDir: root }),
        runs: new RunsPoller({ config: config.scout, credential: undefined }),
        dataRepo: config.scout.data_repo,
        act: { snoozeDays: 3, enabledActions: ["later", "skip", "pair", "unpair"] },
      },
    });
    try {
      const res = await app.inject({ url: "/api/scout" });
      expect(res.statusCode).toBe(200);
      expect(scoutSummaryResponseSchema.parse(res.json())).toMatchObject({
        snooze_days: 3,
        enabled_actions: expect.arrayContaining(["later", "skip"]),
      });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("includes configured submit_url in GET /api/scout and omits it when unset", async () => {
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    const config = makeConfig(root, { submit_url: "https://worker.example.com" });
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      scout: {
        sync: new ScoutSync({ config: config.scout, dataDir: root }),
        runs: new RunsPoller({ config: config.scout, credential: undefined }),
        dataRepo: config.scout.data_repo,
        submitUrl: config.submit_url,
      },
    });
    const appWithoutSubmitUrl = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      scout: {
        sync: new ScoutSync({ config: config.scout, dataDir: root }),
        runs: new RunsPoller({ config: config.scout, credential: undefined }),
        dataRepo: config.scout.data_repo,
      },
    });
    try {
      const resWith = await app.inject({ url: "/api/scout" });
      expect(resWith.statusCode).toBe(200);
      expect(scoutSummaryResponseSchema.parse(resWith.json()).submit_url).toBe(
        "https://worker.example.com",
      );

      const resWithout = await appWithoutSubmitUrl.inject({ url: "/api/scout" });
      expect(resWithout.statusCode).toBe(200);
      expect(resWithout.json()).not.toHaveProperty("submit_url");
    } finally {
      await app.close();
      await appWithoutSubmitUrl.close();
      db.close();
    }
  });

  it("answers 429 with Retry-After within 10 seconds", async () => {
    await withScout(async (s) => {
      await s.post();
      const calls = s.syncSpy.mock.calls.length;
      s.advance(4_000);
      const limited = await s.post();
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBe("6");
      expect(syncRateLimitedResponseSchema.parse(limited.json())).toMatchObject({
        retry_after_seconds: 6,
        sync: { commit: s.commit },
      });
      expect(s.syncSpy.mock.calls.length).toBe(calls);
      expect(s.rows().map((row) => row.result)).toEqual(["ok", "refused"]);
      expect(JSON.parse(s.rows()[1]!.detail)).toMatchObject({ error: "rate limited" });

      s.advance(6_000);
      expect((await s.post()).statusCode).toBe(200);
    });
  });

  it("keeps both read routes working when a newer dashboard is nested too deeply", async () => {
    await withScout(async (s) => {
      await s.post();
      const items = [{ key: "k", slug: "o__r__7", briefing: "@raw" }];
      s.remote.commit({
        "dashboard.json": rawDashboard(
          { inbox: [{ id: "a", label: "A", items }], in_flight: [{ deep: "@raw" }] },
          nested(100_000),
        ),
      });
      s.advance(10_000);
      expect((await s.post()).json()).toMatchObject({ ok: false, sync: { schema: "invalid" } });

      for (const url of ["/api/scout", "/api/scout/item/o__r__7"]) {
        const response = await s.request({ url });
        expect(response.statusCode, url).toBe(200);
        expect(response.json().sync.commit).toBe(s.commit);
      }
    });
  });

  it("serves whatever depth of nesting it accepts", async () => {
    await withScout(async (s) => {
      let accepted = 0;
      for (let depth = 500; depth <= 64_000; depth *= 2) {
        const items = [{ key: "k", slug: "o__r__1", briefing: "@raw" }];
        s.remote.commit({
          "dashboard.json": rawDashboard(
            { inbox: [{ id: "a", label: "A", items }], log: { runs: ["@raw"] } },
            nested(depth),
          ),
        });
        s.advance(10_000);
        accepted += (await s.post()).json().ok ? 1 : 0;
        for (const url of ["/api/scout", "/api/scout/item/o__r__1"]) {
          expect((await s.request({ url })).statusCode, `${url} at ${depth}`).toBe(200);
        }
      }
      expect(accepted).toBeGreaterThan(0);
    });
  });

  it("keeps serving the last data when the remote fails, with a redacted error", async () => {
    await withScout(async (s) => {
      await s.post();
      const token = `github_pat_${"c".repeat(40)}`;
      s.breakNetwork(`could not resolve host, tried ${token} ${"z".repeat(900)}`);
      s.advance(10_000);

      const response = await s.post();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: false, sync: { commit: s.commit } });
      const scout = await s.request({ url: "/api/scout" });
      expect(scout.json()).toMatchObject({ to_do: 2 });
      expect(scout.json().sync.last_error).toContain("could not resolve host, tried [redacted]");
      expect(response.body + scout.body).not.toContain(token);

      const row = s.rows()[1]!;
      expect(row.result).toBe("error");
      expect(row.detail).not.toContain(token);
      expect(JSON.parse(row.detail).error).toHaveLength(300);
    });
  });
});

describe("GET /api/scout/item/:slug", () => {
  it("returns the full item, heavy fields included", async () => {
    await withScout(async (s) => {
      await s.post();
      const response = await s.request({ url: "/api/scout/item/o__r__7" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(scoutItemResponseSchema.parse(response.json()).item).toMatchObject({
        patch: "+secret patch",
        pr: { title: "Fix" },
        post: "I would like to take this.",
        briefing: { summary: "long text" },
      });
      expect(response.json().sync.commit).toBe(s.commit);
    });
  });

  it("answers 404 for an unknown item", async () => {
    await withScout(async (s) => {
      await s.post();
      const response = await s.request({ url: "/api/scout/item/o__r__999" });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "item not found" });
    });
  });

  it.each([
    "..%2F..%2Fetc%2Fpasswd",
    "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
    "a__b__x",
    "..__repo__1",
    "owner__..__1",
    "o__r__7%00",
  ])("answers 400 to the slug %s", async (slug) => {
    await withScout(async (s) => {
      const response = await s.request({ url: `/api/scout/item/${slug}` });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid slug" });
    });
  });

  it("accepts a slug as long as GitHub names allow", async () => {
    await withScout(async (s) => {
      const slug = `${"o".repeat(39)}__${"r".repeat(100)}__1234567`;
      s.remote.publish({
        inbox: [{ id: "ready", label: "Ready", items: [{ key: "long", slug }] }],
      });
      await s.post();
      const response = await s.request({ url: `/api/scout/item/${slug}` });
      expect(response.statusCode).toBe(200);
    });
  });

  it("returns the first group's item when a slug repeats", async () => {
    await withScout(async (s) => {
      const item = (from: string) => ({ key: "o/r#1", slug: "o__r__1", from });
      s.remote.publish({
        inbox: [
          { id: "waiting", label: "Waiting", items: [item("waiting")] },
          { id: "snoozed", label: "Snoozed", items: [item("snoozed")] },
        ],
      });
      await s.post();
      const response = await s.request({ url: "/api/scout/item/o__r__1" });
      expect(response.json().item.from).toBe("waiting");
    });
  });
});

describe("GET /api/runs", () => {
  it("returns the poller's snapshot without calling GitHub per request", async () => {
    await withScout(async (s) => {
      const empty = await s.request({ url: "/api/runs" });
      expect(runsResponseSchema.parse(empty.json())).toMatchObject({ runs: [], polled_at: null });
      expect(s.fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("says why there are no runs without a credential, and syncs without sign-in", async () => {
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    const config = makeConfig(root);
    const runs = new RunsPoller({
      config: config.scout,
      credential: undefined,
    });
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      scout: {
        sync: new ScoutSync({
          config: config.scout,
          dataDir: root,
          remoteUrl: pathToFileURL(join(root, "no-such-repository")).href,
        }),
        runs,
        dataRepo: config.scout.data_repo,
      },
    });
    try {
      const response = await app.inject({ url: "/api/runs" });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({
        last_error: "github-dispatch credential is not configured",
      });
      // Without sign-in dependencies the sync still answers; its audit row is not written.
      const sync = await app.inject({
        method: "POST",
        url: "/api/sync",
        headers: { "content-type": "application/json" },
        payload: "{}",
      });
      expect(sync.statusCode).toBe(200);
      // With no public origin configured, any Origin is foreign.
      const foreign = await app.inject({ url: "/api/runs", headers: { origin: ORIGIN } });
      expect(foreign.statusCode).toBe(403);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("lists the runs after a poll", async () => {
    const server = createServer((request, response) => {
      const name = /workflows\/(\w+)\.yml/.exec(request.url!)![1]!;
      const id = ["act", "nightly", "track"].indexOf(name) + 1;
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          workflow_runs: [
            {
              id,
              status: "completed",
              conclusion: "success",
              html_url: `https://github.com/o/r/actions/runs/${id}`,
              created_at: `2026-12-01T00:00:0${id}Z`,
              display_title: name,
              event: "schedule",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    const config = makeConfig(root);
    const runs = new RunsPoller({
      config: config.scout,
      credential: new Secret("route-test-dispatch"),
      githubApiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
    const app = buildApp({
      db,
      logger: createLogger("info", createLogCapture().stream),
      signInGate: async () => undefined,
      scout: {
        sync: new ScoutSync({ config: config.scout, dataDir: root }),
        runs,
        dataRepo: config.scout.data_repo,
      },
    });
    try {
      await runs.pollNow();
      const response = await app.inject({ url: "/api/runs" });
      const body = runsResponseSchema.parse(response.json());
      expect(body.last_error).toBeNull();
      expect(body.polled_at).not.toBeNull();
      for (const name of ["act", "nightly", "track"] as const) {
        expect(body.workflows[name]).toMatchObject([{ workflow: name, display_title: name }]);
      }
      expect(body.runs.map((run) => run.workflow)).toEqual(["track", "nightly", "act"]);
    } finally {
      await runs.stop();
      await app.close();
      db.close();
      server.closeAllConnections();
      server.close();
      setExactSecrets([]);
    }
  });
});

describe("the POST /api/sync body", () => {
  const send = (s: Scout, payload: string) =>
    s.request({
      method: "POST",
      url: "/api/sync",
      headers: { origin: ORIGIN, "content-type": "application/json; charset=utf-8" },
      payload,
    });

  it.each([
    ["empty", ""],
    ["an empty object", "{}"],
  ])("may be %s", async (_label, payload) => {
    await withScout(async (s) => {
      const response = await send(s, payload);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true });
      expect(s.logs()).not.toContain("FST_ERR_CTP_EMPTY_JSON_BODY");
      expect(s.logs()).not.toContain("request failed");
    });
  });

  it.each(["[]", '"x"', "123", "null", '{"extra":1}', '{"__proto__":{}}', "{", " "])(
    "may not be %j",
    async (payload) => {
      await withScout(async (s) => {
        const response = await send(s, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid_body" });
        expect(s.syncSpy).not.toHaveBeenCalled();
        expect(s.rows()).toEqual([]);
        expect(s.logs()).not.toContain("request failed");
      });
    },
  );

  it("may not be over 1024 bytes", async () => {
    await withScout(async (s) => {
      const response = await send(s, `{}${" ".repeat(1023)}`);
      expect(response.statusCode).toBe(413);
      expect(s.syncSpy).not.toHaveBeenCalled();
    });
  });
});

describe("Origin on the scout reads", () => {
  it.each(READ_ROUTES)("refuses a foreign one on %s and allows none or ours", async (url) => {
    await withScout(async (s) => {
      await s.post();
      for (const origin of ["https://evil.example", "null", `${ORIGIN}:444`]) {
        const refused = await s.request({ url, headers: { origin } });
        expect(refused.statusCode, origin).toBe(403);
        expect(refused.json()).toEqual({ error: "forbidden" });
      }
      expect((await s.request({ url })).statusCode).toBe(200);
      expect((await s.request({ url, headers: { origin: ORIGIN } })).statusCode).toBe(200);
    });
  });
});
