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
import { dashboard, makeRemote, type Remote } from "./scout-helpers.js";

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
}

async function withScout(test: (s: Scout) => Promise<void>): Promise<void> {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  const logger = createLogger("info", createLogCapture().stream);
  const audit = createAudit({ db, logger });
  const config = makeConfig(root);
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
    scout: { sync, runs, dataRepo: config.scout.data_repo },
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
      expect(items).toHaveLength(2);
      for (const item of items) {
        for (const key of ["patch", "pr", "post", "briefing"]) {
          expect(item).not.toHaveProperty(key);
        }
      }
      expect(items[0]).toMatchObject({ headline: "Fix a crash" });

      expect(s.rows()).toMatchObject([
        { actor: "owner", result: "ok", target: "aadityad12/oss-scout-data" },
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

  it("lists the runs after a poll", async () => {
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
    } finally {
      await app.close();
      db.close();
    }
  });
});
