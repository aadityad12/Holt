import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { entrypointStartOptions } from "../src/index.js";
import { createAudit } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { insertSession } from "../src/auth/sessions.js";
import { Secret } from "../src/credentials.js";
import { listRoutes } from "../src/http.js";
import { LAST_GOOD_FILE } from "../src/scout/last-good.js";
import { shutdown, startServer, type StartOptions } from "../src/runtime.js";
import { RunsPoller } from "../src/scout/runs.js";
import { ScoutSync } from "../src/scout/sync.js";
import { openDatabase } from "../src/db.js";
import { setExactSecrets } from "../src/redact.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { dashboard } from "./scout-helpers.js";

function fakes() {
  const sync = {
    start: vi.fn(),
    stop: vi.fn(async () => undefined),
    loadCached: vi.fn(async () => undefined),
    syncFromApi: vi.fn(),
    summary: vi.fn(),
    item: vi.fn(),
    pullRequests: vi.fn(() => []),
    inFlightStatus: vi.fn(() => undefined),
    repoModes: vi.fn(() => undefined),
    syncAfterCurrent: vi.fn(),
    status: vi.fn(),
  };
  const runs = {
    start: vi.fn(),
    stop: vi.fn(async () => undefined),
    getSnapshot: vi.fn(),
    onUpdate: vi.fn(() => () => undefined),
    pollNow: vi.fn(),
    expectRuns: vi.fn(),
  };
  const options: StartOptions = {
    env: {},
    logStream: createLogCapture().stream,
    scoutSync: sync,
    runsPoller: runs,
  };
  return { sync, runs, options };
}

describe("scout services in startServer", () => {
  it("does not start them unless asked, and stops them on close", async () => {
    const { sync, runs, options } = fakes();
    const server = await startServer(makeConfig(makeTempDir()), options);
    expect(sync.start).not.toHaveBeenCalled();
    expect(runs.start).not.toHaveBeenCalled();
    expect(sync.stop).not.toHaveBeenCalled();
    await server.close();
    expect(sync.stop).toHaveBeenCalledTimes(1);
    expect(runs.stop).toHaveBeenCalledTimes(1);
  });

  it("starts them after the server listens when startBackground is set", async () => {
    const { sync, runs, options } = fakes();
    const server = await startServer(makeConfig(makeTempDir()), {
      ...options,
      startBackground: true,
    });
    try {
      expect(sync.start).toHaveBeenCalledTimes(1);
      expect(runs.start).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it("serves the saved data to the first request, with no sync", async () => {
    const root = makeTempDir();
    const commit = "a".repeat(40);
    writeFileSync(
      join(root, LAST_GOOD_FILE),
      JSON.stringify({ commit, payload: dashboard({ note: "saved" }) }),
    );
    const syncNow = vi.spyOn(ScoutSync.prototype, "syncNow");
    const server = await startServer(makeConfig(root), {
      env: {},
      logStream: createLogCapture().stream,
      identity: allowEveryone,
    });
    try {
      const code = createPairingCode(
        server.db,
        createAudit({ db: server.db, logger: server.app.log }),
        "admin:test",
        {},
      );
      const paired = await server.app.inject({
        method: "POST",
        url: "/api/pair",
        headers: {
          origin: "https://holt.example.ts.net",
          "content-type": "application/json",
        },
        payload: JSON.stringify({ code: formatPairingCode(code.code), device_label: "phone" }),
      });
      const response = await server.app.inject({
        url: "/api/scout",
        headers: { cookie: String(paired.headers["set-cookie"]).split(";")[0]! },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        note: "saved",
        sync: { commit, schema: "ok", last_ok_at: null, last_error: null },
      });
      expect(syncNow).not.toHaveBeenCalled();
    } finally {
      await server.close();
      vi.restoreAllMocks();
    }
  });

  it("includes nightly_dispatch on GET /api/runs and act metadata on GET /api/scout", async () => {
    const root = makeTempDir();
    const server = await startServer(makeConfig(root), {
      env: {},
      logStream: createLogCapture().stream,
      identity: allowEveryone,
    });
    try {
      const { secret } = insertSession(server.db, "phone", Date.now());
      const headers = { cookie: `__Host-holt_session=${secret}` };
      const runs = await server.app.inject({ url: "/api/runs", headers });
      expect(runs.statusCode).toBe(200);
      expect(runs.json()).toHaveProperty("nightly_dispatch", null);

      const scout = await server.app.inject({ url: "/api/scout", headers });
      expect(scout.statusCode).toBe(200);
      expect(scout.json()).toMatchObject({
        snooze_days: expect.any(Number),
        enabled_actions: expect.any(Array),
      });
    } finally {
      await server.close();
    }
  });

  it("loads the saved data before it reports readiness", async () => {
    const { sync, options } = fakes();
    const order: string[] = [];
    sync.loadCached.mockImplementation(async () => {
      await sleep(20);
      order.push("loaded");
    });
    const server = await startServer(makeConfig(makeTempDir()), {
      ...options,
      env: { NOTIFY_SOCKET: "/run/notify" },
      notifyExec: async () => {
        order.push("ready");
      },
    });
    await server.close();
    expect(order).toEqual(["loaded", "ready"]);
  });

  it("stops them when start-up fails", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as { port: number };
    const { sync, runs, options } = fakes();
    const root = makeTempDir();
    const config = makeConfig(root, {
      listen: {
        web_socket: `${root}/web.sock`,
        agent_socket: `${root}/agent.sock`,
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    sync.stop.mockRejectedValueOnce(new Error("also broken"));
    try {
      await expect(
        startServer(config, { ...options, env: { HOLT_DEV: "1" }, startBackground: true }),
      ).rejects.toThrow(/EADDRINUSE/);
      expect(sync.stop).toHaveBeenCalled();
      expect(runs.stop).toHaveBeenCalled();
      expect(sync.start).not.toHaveBeenCalled();
    } finally {
      taken.close();
    }
  });

  it("builds a ScoutSync and a RunsPoller by default, idle until asked", async () => {
    const syncStart = vi.spyOn(ScoutSync.prototype, "start");
    const runsStart = vi.spyOn(RunsPoller.prototype, "start");
    const server = await startServer(makeConfig(makeTempDir()), {
      env: {},
      logStream: createLogCapture().stream,
    });
    try {
      const routes = await server.app.inject({ url: "/api/scout" });
      // Registered and behind the sign-in rules, which refuse this caller.
      expect(routes.statusCode).toBe(403);
      expect(syncStart).not.toHaveBeenCalled();
      expect(runsStart).not.toHaveBeenCalled();
    } finally {
      await server.close();
      vi.restoreAllMocks();
    }
  });

  it("stops the background work before waiting for requests, so they can drain", async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = openDatabase(makeTempDir());
    await shutdown({
      app: {
        server: createServer(),
        // Like a request waiting for a sync: it ends only once the sync is stopped.
        close: () => {
          order.push("app.close");
          return blocked;
        },
      },
      db,
      extraServers: [],
      timeoutMs: 5_000,
      log: { warn: () => order.push("forced") },
      stopBackground: async () => {
        order.push("stop");
        release();
      },
    });
    expect(order).toEqual(["stop", "app.close"]);
    expect(db.open).toBe(false);
  });
});

describe("who gets which credential", () => {
  it("gives the poller github-dispatch only, and git no token at all", async () => {
    const tokens = {
      "github-read": "read-token-value-1111",
      "github-dispatch": "dispatch-token-value-2222",
      "ntfy-token": "ntfy-token-value-3333",
    };
    const credentials = makeTempDir();
    for (const [name, value] of Object.entries(tokens)) {
      writeFileSync(join(credentials, name), `${value}\n`, { mode: 0o600 });
    }
    // A `git` that records how it was run, and fails.
    const bin = makeTempDir();
    const record = join(bin, "record");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n{ echo "ARGV $*"; env; echo "DONE"; } >> '${record}'\nexit 1\n`,
    );
    chmodSync(join(bin, "git"), 0o755);

    const authorizations: (string | undefined)[] = [];
    const github = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.writeHead(200).end('{"workflow_runs":[]}');
    });
    await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
      realFetch(String(input).replace("https://api.github.com", base), init),
    );
    const server = await startServer(makeConfig(makeTempDir()), {
      env: { CREDENTIALS_DIRECTORY: credentials, PATH: `${bin}:/usr/bin:/bin` },
      logStream: createLogCapture().stream,
      startBackground: true,
    });
    try {
      await vi.waitFor(() => {
        expect(authorizations).toHaveLength(3);
        expect(readFileSync(record, "utf8")).toContain("DONE\n");
      });
    } finally {
      await server.close();
      github.closeAllConnections();
      github.close();
      vi.restoreAllMocks();
      setExactSecrets([]);
    }
    expect(authorizations).toEqual(Array(3).fill(`Bearer ${tokens["github-dispatch"]}`));
    const ran = readFileSync(record, "utf8");
    expect(ran).toContain(" init --quiet ");
    expect(ran).toContain(`CREDENTIALS_DIRECTORY=${credentials}`);
    for (const value of Object.values(tokens)) {
      expect(ran).not.toContain(value);
    }
  });
});

describe("the Arena runner in startServer", () => {
  it("is built once with the configured providers, and only under the start-up lock", async () => {
    const { options } = fakes();
    const config = makeConfig(makeTempDir());
    const createArenaRunner = vi.fn<NonNullable<StartOptions["createArenaRunner"]>>(() => ({
      unavailable: () => null,
      notReady: vi.fn(),
      run: vi.fn(),
    }));
    const server = await startServer(config, { ...options, createArenaRunner });
    try {
      expect(createArenaRunner).toHaveBeenCalledTimes(1);
      expect([...createArenaRunner.mock.calls[0]![0].providers.keys()]).toEqual(
        Object.keys(config.providers),
      );
      // A second start must not clear the staging folder of the running one.
      await expect(startServer(config, { ...options, createArenaRunner })).rejects.toThrow(
        /already running/,
      );
      expect(createArenaRunner).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });
});

describe("the entrypoint's start options", () => {
  it("requires credentials and starts the background work", () => {
    const env = { PATH: "/usr/bin" };
    expect(entrypointStartOptions(env)).toEqual({
      env,
      requireCredentials: true,
      startBackground: true,
    });
  });

  it("ignores HOLT_SCOUT_BACKGROUND=0 in production", () => {
    const env = { NODE_ENV: "production", HOLT_SCOUT_BACKGROUND: "0" };
    expect(entrypointStartOptions(env).startBackground).toBe(true);
  });

  it("turns the background work off with HOLT_SCOUT_BACKGROUND=0 only", () => {
    expect(entrypointStartOptions({ HOLT_SCOUT_BACKGROUND: "0" }).startBackground).toBe(false);
    expect(entrypointStartOptions({ HOLT_SCOUT_BACKGROUND: "1" }).startBackground).toBe(true);
  });

  it("sets up the Arena runner in production only", () => {
    expect(entrypointStartOptions({ NODE_ENV: "production" }).createArenaRunner).toBeTypeOf(
      "function",
    );
    expect(entrypointStartOptions({}).createArenaRunner).toBeUndefined();
  });
});

describe("action services in startServer", () => {
  it("registers the routes, follows the runs poller and stops following on close", async () => {
    const { runs, options } = fakes();
    const unsubscribe = vi.fn();
    runs.onUpdate.mockReturnValue(unsubscribe);
    const server = await startServer(makeConfig(makeTempDir()), options);
    try {
      expect(listRoutes(server.app)).toEqual(
        expect.arrayContaining([
          { method: "GET", url: "/api/pending" },
          { method: "POST", url: "/api/actions" },
          { method: "POST", url: "/api/run-again" },
        ]),
      );
      // The pending actions and the nightly dispatches each follow the runs.
      expect(runs.onUpdate).toHaveBeenCalledTimes(2);
      expect(runs.expectRuns).toHaveBeenCalledTimes(2);
      expect(unsubscribe).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("dispatches end to end with the config's allowlist and the dispatch credential", async () => {
    const { runs, options } = fakes();
    const credentials = {
      githubRead: new Secret("e2e-read-value"),
      githubDispatch: new Secret("e2e-dispatch-value"),
      ntfyToken: new Secret("e2e-ntfy-value"),
    };
    const github = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", github);
    const server = await startServer(
      makeConfig(makeTempDir(), { actions: { enabled: ["skip"] } }),
      { ...options, credentials, identity: allowEveryone },
    );
    try {
      const { secret } = insertSession(server.db, "phone", Date.now());
      const post = (action: string) =>
        server.app.inject({
          method: "POST",
          url: "/api/actions",
          headers: {
            origin: "https://holt.example.ts.net",
            cookie: `__Host-holt_session=${secret}`,
            "content-type": "application/json",
          },
          payload: JSON.stringify({ key: "o/r#7", action }),
        });
      expect((await post("later")).json()).toEqual({ ok: false, error: "bad action" });
      expect(github).not.toHaveBeenCalled();
      expect((await post("skip")).statusCode).toBe(200);
      expect(github).toHaveBeenCalledOnce();
      expect(github).toHaveBeenCalledWith(
        expect.stringContaining("/repos/someone/oss-scout-data/actions/workflows/act.yml/"),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer e2e-dispatch-value" }),
        }),
      );
      // The new dispatch is looked for at once.
      expect(runs.pollNow).toHaveBeenCalledOnce();
    } finally {
      await server.close();
      vi.unstubAllGlobals();
      setExactSecrets([]);
    }
  });
});
