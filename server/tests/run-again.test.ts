import {
  runAgainResponseSchema,
  runsResponseSchema,
  type RunsResponse,
  type WorkflowRun,
} from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit, type AuditEntry, type AuditFn, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { Secret, type FetchLike } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import {
  NO_AUDIT_ERROR,
  NO_CREDENTIAL_ERROR,
  UNCONFIRMED_ERROR,
} from "../src/dispatch/dispatcher.js";
import {
  NIGHTLY_BUSY_ERROR,
  NIGHTLY_HISTORY_MS,
  NIGHTLY_RUN_TIMEOUT_MS,
  NIGHTLY_TIMEOUT_MS,
  NightlyDispatchStore,
  RunAgainDispatcher,
  RunAgainTracker,
  sendNightlyDispatch,
  SWEEP_INTERVAL_MS,
  type RunAgainTrackerOptions,
} from "../src/dispatch/run-again.js";
import { buildApp, listRoutes, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import type { ScoutSyncService } from "../src/scout/routes.js";
import { RunsPoller, type RunsListener, type RunsPollerOptions } from "../src/scout/runs.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const DISPATCH_TOKEN = "run-again-test-value-5521";
const START = Date.parse("2026-12-01T20:00:00.000Z");
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const SYNC_OK = { last_ok_at: null, last_error: null, commit: null, schema: "missing" as const };

const dbs: Db[] = [];
const pollers: RunsPoller[] = [];
const apps: HoltApp[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(pollers.splice(0).map((poller) => poller.stop()));
  for (const db of dbs.splice(0)) db.close();
  setExactSecrets([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function open(): Db {
  const db = openDatabase(makeTempDir());
  migrate(db);
  dbs.push(db);
  return db;
}

function nightlyRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const id = overrides.id ?? 500;
  return {
    id,
    workflow: "nightly",
    status: "queued",
    conclusion: null,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    created_at: iso(START),
    display_title: "nightly",
    event: "workflow_dispatch",
    ...overrides,
  };
}

const failed = (overrides: Partial<WorkflowRun> = {}): WorkflowRun =>
  nightlyRun({ status: "completed", conclusion: "failure", ...overrides });
const succeeded = (overrides: Partial<WorkflowRun> = {}): WorkflowRun =>
  nightlyRun({ status: "completed", conclusion: "success", ...overrides });

function snapshot(nightly: WorkflowRun[]): RunsResponse {
  return {
    workflows: { act: [], nightly, track: [] },
    runs: nightly,
    polled_at: null,
    poll_interval_seconds: 60,
    last_error: null,
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** Answers the runs poller: the nightly list, a run's jobs and a job's annotations. */
function fakeActions() {
  const state = {
    nightly: [] as WorkflowRun[],
    jobs: (): Response => json({ jobs: [{ id: 9001, name: "gate", conclusion: "failure" }] }),
    annotations: (): Response =>
      json([
        { title: null, message: "unrelated warning" },
        {
          title: "Run again refused",
          message: "Daily limit reached: 1 extra run per Pacific day.",
        },
      ]),
    etag: false,
  };
  const fetchFn = vi.fn<FetchLike>(async (url, init) => {
    if (url.includes("/annotations")) return state.annotations();
    if (url.includes("/jobs")) return state.jobs();
    if (!url.includes("/nightly.yml/")) return json({ workflow_runs: [] });
    if (state.etag && (init.headers as Record<string, string>)["If-None-Match"] !== undefined) {
      return new Response(null, { status: 304 });
    }
    return new Response(JSON.stringify({ workflow_runs: state.nightly }), {
      headers: state.etag ? { etag: '"one"' } : {},
    });
  });
  const detailCalls = (): string[] =>
    fetchFn.mock.calls
      .map(([url]) => url)
      .filter((url) => url.includes("/jobs") || url.includes("/annotations"));
  return { state, fetchFn, detailCalls };
}

function makePoller(fetchFn: FetchLike, options: Partial<RunsPollerOptions> = {}): RunsPoller {
  const poller = new RunsPoller({
    config: makeConfig(makeTempDir()).scout,
    credential: new Secret("runs-test-value-7712"),
    fetchFn,
    schedule: () => () => undefined,
    ...options,
  });
  pollers.push(poller);
  return poller;
}

interface Harness {
  app: HoltApp;
  db: Db;
  store: NightlyDispatchStore;
  runs: RunsPoller;
  actions: ReturnType<typeof fakeActions>;
  github: ReturnType<typeof vi.fn<FetchLike>>;
  answer: (reply: () => Promise<Response>) => void;
  sync: ReturnType<typeof vi.fn<ScoutSyncService["syncAfterCurrent"]>>;
  advance: (ms: number) => void;
  poll: () => Promise<void>;
  request: (options: InjectOptions & { url: string }) => Promise<LightMyRequestResponse>;
  post: (payload?: string, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  rows: (action?: string) => AuditRow[];
  details: (action?: string) => Record<string, unknown>[];
  tableRows: () => Record<string, unknown>[];
  logs: () => string;
}

interface HarnessOptions {
  credential?: Secret | undefined;
  wrapAudit?: (audit: AuditFn) => AuditFn;
}

/** The whole app with a real database and sign-in; GitHub and the data sync are fakes. */
async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  dbs.push(db);
  const capture = createLogCapture();
  const logger = createLogger("trace", capture.stream);
  let clock = START;
  const now = (): number => clock;
  const audit = createAudit({ db, logger, now: () => new Date(clock) });
  const config = makeConfig(root);
  const credential = "credential" in options ? options.credential : new Secret(DISPATCH_TOKEN);
  let reply = async (): Promise<Response> => new Response(null, { status: 204 });
  const github = vi.fn<FetchLike>(() => reply());
  const actions = fakeActions();
  const runs = makePoller(actions.fetchFn, { now });
  const sync = vi.fn<ScoutSyncService["syncAfterCurrent"]>(async () => SYNC_OK);
  const store = new NightlyDispatchStore(db, now);
  const tracker = new RunAgainTracker({
    store,
    runs,
    sync: { syncAfterCurrent: sync },
    toolRepo: config.scout.tool_repo,
    audit,
    schedule: () => () => undefined,
    logger,
  });
  tracker.start();
  const dispatcher = new RunAgainDispatcher({
    store,
    audit: options.wrapAudit?.(audit) ?? audit,
    toolRepo: config.scout.tool_repo,
    credential,
    fetchFn: github,
    onDispatched: () => {
      tracker.expect();
    },
    logger,
  });
  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit, now },
    scout: {
      sync: {} as ScoutSyncService,
      runs,
      dataRepo: config.scout.data_repo,
      nightlyDispatch: () => store.current(),
    },
    runAgain: { dispatcher },
  });
  apps.push(app);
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
  const request: Harness["request"] = (init) =>
    app.inject({ ...init, headers: { cookie, ...(init.headers as Record<string, string>) } });
  const rows = (action = "dispatch.nightly"): AuditRow[] =>
    db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[];
  return {
    app,
    db,
    store,
    runs,
    actions,
    github,
    answer: (next) => {
      reply = next;
    },
    sync,
    advance: (ms) => {
      clock += ms;
    },
    poll: async () => {
      // A poll already running may hold the earlier list.
      await runs.pollNow();
      await runs.pollNow();
    },
    request,
    post: (payload, headers = {}) =>
      request({
        method: "POST",
        url: "/api/run-again",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        ...(payload === undefined ? {} : { payload }),
      }),
    rows,
    details: (action) =>
      rows(action).map((row) => JSON.parse(row.detail) as Record<string, unknown>),
    tableRows: () =>
      db.prepare("SELECT * FROM nightly_dispatches ORDER BY id").all() as Record<string, unknown>[],
    logs: capture.text,
  };
}

describe("POST /api/run-again request rules", () => {
  it("is a route of its own, outside the act.yml actions", async () => {
    const h = await harness();
    expect(listRoutes(h.app)).toContainEqual({ method: "POST", url: "/api/run-again" });
    expect(listRoutes(h.app)).not.toContainEqual({ method: "POST", url: "/api/actions" });
  });

  it("answers 403 to a wrong or missing Origin and calls GitHub zero times", async () => {
    const h = await harness();
    expect((await h.post("{}", { origin: "https://evil.example" })).statusCode).toBe(403);
    const missing = await h.request({
      method: "POST",
      url: "/api/run-again",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    expect(missing.statusCode).toBe(403);
    expect(h.github).not.toHaveBeenCalled();
    expect(h.tableRows()).toEqual([]);
  });

  it("refuses a cross-site form post", async () => {
    const h = await harness();
    const response = await h.post("a=1", {
      origin: "https://evil.example",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(response.statusCode).toBe(403);
    expect(h.github).not.toHaveBeenCalled();
  });

  it("answers 401 without a session cookie and records it", async () => {
    const h = await harness();
    const response = await h.app.inject({
      method: "POST",
      url: "/api/run-again",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(401);
    expect(h.github).not.toHaveBeenCalled();
    expect(h.details("request.refused")).toMatchObject([
      { check: "session", route: "/api/run-again" },
    ]);
  });

  it("answers 415 to a body that is not JSON by type", async () => {
    const h = await harness();
    for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
      expect((await h.post("{}", { "content-type": type })).statusCode, type).toBe(415);
    }
    expect(h.github).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", undefined],
    ["an empty body", ""],
    ["an empty object", "{}"],
  ])("accepts %s", async (_label, payload) => {
    const h = await harness();
    expect((await h.post(payload)).statusCode).toBe(200);
    expect(h.github).toHaveBeenCalledOnce();
  });

  it.each([
    ["text that is not JSON", "not json", "bad JSON"],
    ["an array", "[]", "run again takes no body"],
    ["null", "null", "run again takes no body"],
    ["a number", "7", "run again takes no body"],
    ["a string", '"main"', "run again takes no body"],
    ["inputs", '{"inputs":{}}', "run again takes no body"],
    ["a ref", '{"ref":"other"}', "run again takes no body"],
  ])("answers 400 to %s and sends nothing", async (_label, payload, error) => {
    const h = await harness();
    const response = await h.post(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ ok: false, error });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(h.github).not.toHaveBeenCalled();
    expect(h.tableRows()).toEqual([]);
    expect(h.rows()).toMatchObject([{ result: "refused", actor: "owner:phone" }]);
  });

  it("answers 413 to a body over 1024 bytes, and records it", async () => {
    const h = await harness();
    const response = await h.post(`{}${" ".repeat(1023)}`);
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ ok: false, error: "request too large" });
    expect(h.github).not.toHaveBeenCalled();
    expect(h.details()).toMatchObject([{ reason: "request too large", run_id: null }]);
    expect((await h.post(`{}${" ".repeat(1022)}`)).statusCode).toBe(200);
  });

  it("records a badly framed request and leaves its answer to the app", async () => {
    const h = await harness();
    const response = await h.post("{} ", { "content-length": "2" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "bad_request" });
    expect(h.rows()).toMatchObject([{ result: "refused" }]);
    expect(h.github).not.toHaveBeenCalled();
  });

  it("answers 500 to an unexpected failure without calling GitHub", async () => {
    const h = await harness();
    vi.spyOn(h.store, "insert").mockImplementation(() => {
      throw new Error("disk gone");
    });
    const response = await h.post("{}");
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "internal_error" });
    expect(h.github).not.toHaveBeenCalled();
    expect(h.rows()).toEqual([]);
  });
});

describe("POST /api/run-again dispatch", () => {
  it('starts nightly.yml with exactly {"ref":"main"} and the dispatch credential', async () => {
    const h = await harness();
    const response = await h.post("{}");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(runAgainResponseSchema.parse(response.json())).toEqual({
      ok: true,
      dispatch: {
        id: 1,
        dispatched_at: iso(START),
        run_id: null,
        run_url: null,
        status: "dispatched",
        finished_at: null,
        error: null,
        refusal_reason: null,
      },
    });
    expect(h.github).toHaveBeenCalledOnce();
    const [url, init] = h.github.mock.calls[0]!;
    expect(url).toBe(
      "https://api.github.com/repos/aadityad12/oss-scout/actions/workflows/nightly.yml/dispatches",
    );
    expect(init).toMatchObject({ method: "POST", redirect: "error", body: '{"ref":"main"}' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${DISPATCH_TOKEN}`,
      "Content-Type": "application/json",
    });
    expect(h.rows("dispatch.nightly_start")).toMatchObject([
      { result: "ok", actor: "owner:phone", target: "aadityad12/oss-scout" },
    ]);
    expect(h.rows()).toMatchObject([{ result: "ok", actor: "owner:phone" }]);
    expect(h.details()).toEqual([{ run_id: null, dispatch_id: 1, status: "dispatched" }]);
    expect(h.logs()).not.toContain(DISPATCH_TOKEN);
  });

  it("answers 503 without the credential and records the attempt", async () => {
    const h = await harness({ credential: undefined });
    const response = await h.post("{}");
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, error: NO_CREDENTIAL_ERROR });
    expect(h.github).not.toHaveBeenCalled();
    expect(h.tableRows()).toEqual([]);
    expect(h.rows()).toMatchObject([{ result: "error" }]);
  });

  it("sends nothing when the audit row cannot be written", async () => {
    const h = await harness({
      wrapAudit: (audit) => (entry) =>
        entry.action === "dispatch.nightly_start" ? { ok: false } : audit(entry),
    });
    const response = await h.post("{}");
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, error: NO_AUDIT_ERROR });
    expect(h.github).not.toHaveBeenCalled();
    expect(h.tableRows()).toEqual([]);
  });

  it("answers 409 while the dispatched run is queued, in progress or syncing", async () => {
    const h = await harness();
    let release = (): void => {};
    h.sync.mockImplementation(
      () =>
        new Promise((done) => {
          release = () => done(SYNC_OK);
        }),
    );
    expect((await h.post("{}")).statusCode).toBe(200);
    const busy = async (label: string) => {
      const response = await h.post("{}");
      expect(response.statusCode, label).toBe(409);
      expect(response.json()).toEqual({ ok: false, error: NIGHTLY_BUSY_ERROR });
    };
    await busy("no run yet");
    for (const status of ["queued", "in_progress"]) {
      h.actions.state.nightly = [nightlyRun({ status })];
      await h.poll();
      expect(h.tableRows()).toMatchObject([{ status: "running", run_id: 500 }]);
      await busy(status);
    }
    h.actions.state.nightly = [succeeded()];
    await h.poll();
    expect(h.tableRows()).toMatchObject([{ status: "running", syncing: 1 }]);
    await busy("syncing");
    expect(h.sync).toHaveBeenCalledOnce();
    expect(h.github).toHaveBeenCalledOnce();
    expect(h.rows().filter((row) => row.result === "refused")).toHaveLength(4);

    release();
    await vi.waitFor(() => {
      expect(h.tableRows()).toMatchObject([{ status: "succeeded", syncing: 0, error: null }]);
    });
    expect(h.rows("dispatch.nightly_matched")).toMatchObject([
      { result: "ok", actor: "system", peer: "local" },
    ]);
    expect(h.rows("dispatch.nightly_finished")).toMatchObject([{ result: "ok" }]);
    expect(h.details("dispatch.nightly_finished")).toEqual([
      { dispatch_id: 1, run_id: 500, status: "succeeded" },
    ]);
    expect((await h.post("{}")).statusCode).toBe(200);
  });

  it.each([false, true])(
    "keeps the 409 lock past two hours while the run is seen active (304: %s)",
    async (etag) => {
      const h = await harness();
      await h.post("{}");
      h.actions.state.nightly = [nightlyRun()];
      await h.poll();
      // With an ETag, every later look is answered 304.
      h.actions.state.etag = etag;
      await h.poll();
      for (let i = 0; i < 3; i += 1) {
        h.advance(NIGHTLY_RUN_TIMEOUT_MS - 1);
        await h.poll();
      }
      h.advance(1);
      h.store.sweep();
      const response = await h.post("{}");
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ ok: false, error: NIGHTLY_BUSY_ERROR });
      expect(h.tableRows()).toMatchObject([{ status: "running", run_id: 500 }]);

      // Gone from the list: it times out two hours after it was last shown.
      h.actions.state.etag = false;
      h.actions.state.nightly = [];
      h.advance(NIGHTLY_RUN_TIMEOUT_MS - 2);
      await h.poll();
      expect(h.tableRows()).toMatchObject([{ status: "running" }]);
      h.advance(1);
      await h.poll();
      expect(h.tableRows()).toMatchObject([{ status: "timed_out" }]);
      expect((await h.post("{}")).statusCode).toBe(200);
    },
  );

  it("does not take a failed poll as a sign that the run is still active", async () => {
    const h = await harness();
    await h.post("{}");
    h.actions.state.nightly = [nightlyRun()];
    await h.poll();
    h.actions.fetchFn.mockImplementation(async () => new Response(null, { status: 500 }));
    h.advance(NIGHTLY_RUN_TIMEOUT_MS - 1);
    await h.poll();
    expect(h.tableRows()).toMatchObject([{ status: "running" }]);
    h.advance(1);
    await h.poll();
    expect(h.tableRows()).toMatchObject([{ status: "timed_out" }]);
  });

  it("adds a refusal that could only be read after the dispatch had failed", async () => {
    const h = await harness();
    await h.post("{}");
    const working = h.actions.state.annotations;
    h.actions.state.annotations = () => json({}, 502);
    h.actions.state.nightly = [failed()];
    await h.poll();
    expect(h.tableRows()).toMatchObject([
      { status: "failed", error: "workflow failure", refusal_reason: null },
    ]);

    h.actions.state.annotations = working;
    await h.poll();
    const reason = "Daily limit reached: 1 extra run per Pacific day.";
    expect(h.tableRows()).toMatchObject([
      { status: "failed", error: `Refused: ${reason}`, refusal_reason: reason },
    ]);
    // The first reason read stays.
    h.store.addRefusal(500, 1, "another");
    expect(h.tableRows()).toMatchObject([{ refusal_reason: reason }]);
    expect(h.rows("dispatch.nightly_finished")).toHaveLength(1);
  });

  it("answers 502 to a 4xx, never passing GitHub's body on, and may be retried", async () => {
    const h = await harness();
    h.answer(async () => new Response("secret upstream detail", { status: 422 }));
    const response = await h.post("{}");
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ ok: false, error: "GitHub refused the request (422)" });
    expect(h.tableRows()).toMatchObject([
      { status: "failed", error: "GitHub refused the request (422)" },
    ]);
    expect(h.rows()).toMatchObject([{ result: "error" }]);
    expect(h.details()).toMatchObject([{ dispatch_id: 1, status: "failed" }]);
    expect(h.logs()).not.toContain("secret upstream detail");
    h.answer(async () => new Response(null, { status: 204 }));
    expect((await h.post("{}")).statusCode).toBe(200);
  });

  it.each([
    [
      "a 5xx",
      async () => new Response("secret upstream detail", { status: 503 }),
      "GitHub refused the request (503)",
    ],
    [
      "a broken connection",
      async (): Promise<Response> => {
        throw new Error("socket hang up");
      },
      UNCONFIRMED_ERROR,
    ],
    [
      "a timeout",
      async (): Promise<Response> => {
        throw Object.assign(new Error("late"), { name: "TimeoutError" });
      },
      UNCONFIRMED_ERROR,
    ],
  ])("keeps the dispatch reserved after %s, and follows its run", async (_label, reply, error) => {
    const h = await harness();
    h.answer(reply);
    const pollNow = vi.spyOn(h.runs, "pollNow");
    const response = await h.post("{}");
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ ok: false, error });
    expect(pollNow).toHaveBeenCalled();
    expect(h.tableRows()).toMatchObject([{ status: "dispatched" }]);
    expect(h.details()).toMatchObject([{ dispatch_id: 1, status: "dispatched" }]);
    expect((await h.post("{}")).statusCode).toBe(409);
    expect(h.logs()).not.toContain("secret upstream detail");

    h.actions.state.nightly = [nightlyRun()];
    await h.poll();
    expect(h.tableRows()).toMatchObject([{ status: "running", run_id: 500 }]);
  });

  it("shows the gate's refusal on the dispatch and the run", async () => {
    const h = await harness();
    await h.post("{}");
    h.actions.state.nightly = [failed()];
    await h.poll();
    const reason = "Daily limit reached: 1 extra run per Pacific day.";
    expect(h.tableRows()).toMatchObject([
      { status: "failed", refusal_reason: reason, error: `Refused: ${reason}` },
    ]);
    expect(h.rows("dispatch.nightly_finished")).toMatchObject([{ result: "error" }]);
    const response = await h.request({ url: "/api/runs" });
    const body = runsResponseSchema.parse(response.json());
    expect(body.workflows.nightly[0]!.refusal_reason).toBe(reason);
    expect(body.nightly_dispatch).toMatchObject({ status: "failed", refusal_reason: reason });
    expect(body.nightly_dispatch).not.toHaveProperty("syncing");
  });

  it("reports no nightly dispatch on /api/runs before the first", async () => {
    const h = await harness();
    const response = await h.request({ url: "/api/runs" });
    expect(runsResponseSchema.parse(response.json()).nightly_dispatch).toBeNull();
  });
});

describe("sendNightlyDispatch", () => {
  const credential = new Secret(DISPATCH_TOKEN);

  it("uses GitHub and the global fetch by default, and encodes the repository", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);
    expect(await sendNightlyDispatch({ toolRepo: "o w/r#r", credential })).toEqual({ ok: true });
    expect((fetchSpy.mock.calls[0] as unknown[])[0]).toBe(
      "https://api.github.com/repos/o%20w/r%23r/actions/workflows/nightly.yml/dispatches",
    );
  });

  it("takes another API base, and calls any other status below 500 refused", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => new Response("{}", { status: 200 }));
    expect(
      await sendNightlyDispatch({
        toolRepo: "o/r",
        credential,
        fetchFn,
        githubApiBase: "http://127.0.0.1:1",
      }),
    ).toEqual({
      ok: false,
      kind: "refused",
      status: 200,
      error: "GitHub refused the request (200)",
    });
    expect(fetchFn.mock.calls[0]![0]).toMatch(/^http:\/\/127\.0\.0\.1:1\/repos\/o\/r\//);
  });

  it.each([
    [422, "refused"],
    [503, "uncertain"],
  ])("keeps the meaning of a %d when its body cannot be cancelled", async (status, kind) => {
    const cancel = vi.fn(async () => {
      throw new Error("stream locked");
    });
    const read = vi.fn();
    const response = {
      status,
      body: { cancel, getReader: read },
      text: read,
      json: read,
      arrayBuffer: read,
    } as unknown as Response;
    expect(
      await sendNightlyDispatch({ toolRepo: "o/r", credential, fetchFn: async () => response }),
    ).toEqual({ ok: false, kind, status, error: `GitHub refused the request (${status})` });
    expect(cancel).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it("gives up after the timeout", async () => {
    const fetchFn: FetchLike = (_url, init) =>
      new Promise((_done, reject) => {
        const signal = init.signal!;
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    // The timeout of AbortSignal does not keep the process alive by itself.
    const alive = setTimeout(() => undefined, 5_000);
    try {
      expect(
        await sendNightlyDispatch({ toolRepo: "o/r", credential, fetchFn, timeoutMs: 5 }),
      ).toEqual({ ok: false, kind: "uncertain", error: "GitHub did not answer in time" });
    } finally {
      clearTimeout(alive);
    }
  });

  it("describes a failure that is not an Error, redacted", async () => {
    setExactSecrets([DISPATCH_TOKEN]);
    const fetchFn: FetchLike = async () => {
      throw `bad ${DISPATCH_TOKEN}`;
    };
    const result = await sendNightlyDispatch({ toolRepo: "o/r", credential, fetchFn });
    expect(result).toMatchObject({ ok: false, kind: "uncertain" });
    expect(JSON.stringify(result)).toContain("could not reach GitHub: bad ");
    expect(JSON.stringify(result)).not.toContain(DISPATCH_TOKEN);
  });
});

describe("RunAgainDispatcher without a peer, a logger or a listener", () => {
  it("records both outcomes", async () => {
    const entries: AuditEntry[] = [];
    const statuses = [204, 500, 422];
    const store = new NightlyDispatchStore(open());
    const dispatcher = new RunAgainDispatcher({
      store,
      audit: (entry) => {
        entries.push(entry);
        return { ok: true, id: entries.length };
      },
      toolRepo: "o/r",
      credential: new Secret(DISPATCH_TOKEN),
      fetchFn: async () => new Response(null, { status: statuses.shift()! }),
    });
    const context = { actor: "admin:test" };
    expect(await dispatcher.dispatch(context)).toMatchObject({ ok: true });
    store.finish(1, "failed", null);
    expect(await dispatcher.dispatch(context)).toMatchObject({ ok: false, status: 502 });
    store.finish(2, "failed", null);
    expect(await dispatcher.dispatch(context)).toMatchObject({ ok: false, status: 502 });
    expect(entries.filter((entry) => "peer" in entry)).toEqual([]);
    expect(entries).toHaveLength(6);
  });
});

describe("NightlyDispatchStore", () => {
  function setup() {
    let clock = START;
    const db = open();
    const store = new NightlyDispatchStore(db, () => clock);
    return {
      db,
      store,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("holds one unfinished dispatch, and uses the real clock by default", () => {
    const store = new NightlyDispatchStore(open());
    const first = store.insert()!;
    expect(Math.abs(Date.parse(first.dispatched_at) - Date.now())).toBeLessThan(MINUTE);
    expect(store.insert()).toBeUndefined();
  });

  it("passes on any other database error", () => {
    const { db, store } = setup();
    db.exec(
      "CREATE TRIGGER no_insert BEFORE INSERT ON nightly_dispatches " +
        "BEGIN SELECT RAISE(ABORT, 'nope'); END",
    );
    expect(() => store.insert()).toThrow("nope");
  });

  it("lists the active dispatch, then the finished one for a day", () => {
    const { store, advance } = setup();
    expect(store.current()).toBeNull();
    store.insert();
    expect(store.current()).toMatchObject({ id: 1, status: "dispatched" });
    expect(store.finish(1, "succeeded", null)).toMatchObject({ status: "succeeded" });
    expect(store.finish(1, "failed", "late")).toBeUndefined();
    expect(store.setRun(1, nightlyRun(), true)).toBeUndefined();
    advance(NIGHTLY_HISTORY_MS);
    expect(store.current()).toMatchObject({ id: 1, status: "succeeded" });
    advance(1);
    expect(store.current()).toBeNull();
  });

  it("times out a dispatch with no run after 30 minutes", () => {
    const { store, advance } = setup();
    store.insert();
    advance(NIGHTLY_TIMEOUT_MS - 1);
    store.sweep();
    expect(store.current()).toMatchObject({ status: "dispatched" });
    advance(1);
    // Reading alone changes nothing.
    expect(store.current()).toMatchObject({ status: "dispatched" });
    store.sweep();
    expect(store.current()).toMatchObject({ status: "timed_out", error: "check GitHub" });
    expect(store.insert()).toMatchObject({ id: 2 });
  });

  it("keeps a dispatch whose run is still going for two hours", () => {
    const { store, advance } = setup();
    store.insert();
    store.setRun(1, nightlyRun(), true);
    advance(NIGHTLY_RUN_TIMEOUT_MS - 1);
    expect(store.insert()).toBeUndefined();
    expect(store.current()).toMatchObject({ status: "running" });
    advance(1);
    store.sweep();
    expect(store.current()).toMatchObject({ status: "timed_out" });
  });

  it("counts the two hours from when the run was last seen active", () => {
    const { store, advance } = setup();
    store.insert();
    advance(MINUTE);
    store.setRun(1, nightlyRun(), true, false, true);
    advance(MINUTE);
    // A look that confirms nothing keeps the earlier time.
    store.setRun(1, nightlyRun(), true);
    advance(NIGHTLY_RUN_TIMEOUT_MS - MINUTE - 1);
    store.sweep();
    expect(store.current()).toMatchObject({ status: "running" });
    advance(1);
    store.sweep();
    expect(store.current()).toMatchObject({ status: "timed_out" });
  });

  it("never times out a dispatch that is syncing", () => {
    const { store, advance } = setup();
    store.insert();
    store.setRun(1, nightlyRun(), true, true);
    advance(24 * NIGHTLY_RUN_TIMEOUT_MS);
    store.sweep();
    expect(store.current()).toMatchObject({ status: "running" });
  });
});

describe("RunAgainTracker", () => {
  function setup(overrides: Partial<RunAgainTrackerOptions> = {}) {
    let clock = START;
    const db = open();
    const store = new NightlyDispatchStore(db, () => clock);
    const entries: AuditEntry[] = [];
    let listener: RunsListener | undefined;
    let expecting: (() => boolean) | undefined;
    let fire: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const cancel = vi.fn();
    const runs = {
      onUpdate: vi.fn((next: RunsListener) => {
        listener = next;
        return unsubscribe;
      }),
      pollNow: vi.fn(async () => snapshot([])),
      expectRuns: vi.fn((probe: () => boolean) => {
        expecting = probe;
      }),
    };
    const sync = vi.fn(async () => SYNC_OK);
    const warn = vi.fn();
    const options: RunAgainTrackerOptions = {
      store,
      runs,
      sync: { syncAfterCurrent: sync },
      toolRepo: "o/r",
      audit: (entry) => {
        entries.push(entry);
        return { ok: true, id: entries.length };
      },
      schedule: (callback, delayMs) => {
        expect(delayMs).toBe(SWEEP_INTERVAL_MS);
        fire = callback;
        return cancel;
      },
      logger: { warn },
      ...overrides,
    };
    const tracker = new RunAgainTracker(options);
    const row = () =>
      db.prepare("SELECT * FROM nightly_dispatches ORDER BY id DESC LIMIT 1").get() as Record<
        string,
        unknown
      >;
    return {
      db,
      store,
      tracker,
      runs,
      sync,
      warn,
      cancel,
      unsubscribe,
      row,
      names: () => entries.map((entry) => entry.action),
      emit: (nightly: WorkflowRun[]) => listener!(snapshot(nightly)),
      expecting: () => expecting!(),
      fire: () => fire!(),
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("starts once, and stops following and checking", () => {
    const t = setup();
    t.tracker.start();
    t.tracker.start();
    expect(t.runs.onUpdate).toHaveBeenCalledOnce();
    expect(t.runs.expectRuns).toHaveBeenCalledOnce();
    t.tracker.expect();
    expect(t.runs.pollNow).toHaveBeenCalledOnce();
    t.tracker.stop();
    expect(t.unsubscribe).toHaveBeenCalledOnce();
    expect(t.cancel).toHaveBeenCalledOnce();
    t.tracker.stop();
    expect(t.unsubscribe).toHaveBeenCalledOnce();
  });

  it("expects runs only while a dispatch is unfinished and it is running", () => {
    const t = setup();
    t.tracker.start();
    expect(t.expecting()).toBe(false);
    t.store.insert();
    expect(t.expecting()).toBe(true);
    vi.spyOn(t.store, "unfinished").mockImplementationOnce(() => {
      throw new Error("busy");
    });
    expect(t.expecting()).toBe(false);
    expect(t.warn).toHaveBeenCalledOnce();
    t.tracker.stop();
    expect(t.expecting()).toBe(false);
  });

  it("checks the timeout on its own timer, and survives a failure", () => {
    const t = setup();
    t.tracker.start();
    t.store.insert();
    t.advance(NIGHTLY_TIMEOUT_MS);
    t.fire();
    expect(t.row()).toMatchObject({ status: "timed_out" });
    expect(t.names()).toEqual(["dispatch.nightly_finished"]);
    vi.spyOn(t.store, "sweep").mockImplementationOnce(() => {
      throw new Error("locked");
    });
    t.fire();
    expect(t.warn).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      "the nightly dispatches could not be checked",
    );
    t.fire();
  });

  it("uses a real timer by default", () => {
    vi.useFakeTimers();
    const t = setup({ schedule: undefined as never });
    const sweep = vi.spyOn(t.store, "sweep");
    t.tracker.start();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledOnce();
    t.tracker.stop();
  });

  it("does nothing without an unfinished dispatch", () => {
    const t = setup();
    t.tracker.apply(snapshot([succeeded()]));
    expect(t.sync).not.toHaveBeenCalled();
    expect(t.names()).toEqual([]);
  });

  it("takes only a manual run no older than 5 seconds before the dispatch", () => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(
      snapshot([
        nightlyRun({ id: 1, event: "schedule" }),
        nightlyRun({ id: 2, created_at: iso(START - 5_001) }),
      ]),
    );
    expect(t.row()).toMatchObject({ run_id: null, status: "dispatched" });
    t.tracker.apply(
      snapshot([
        nightlyRun({ id: 5, created_at: iso(START + MINUTE) }),
        nightlyRun({ id: 4, created_at: iso(START - 5_000) }),
        nightlyRun({ id: 3, created_at: iso(START - 5_000) }),
      ]),
    );
    expect(t.row()).toMatchObject({ run_id: 3, status: "running" });
    expect(t.names()).toEqual(["dispatch.nightly_matched"]);
    // Its run is followed by id from now on, and matched only once.
    t.tracker.apply(snapshot([nightlyRun({ id: 4, status: "in_progress" })]));
    expect(t.row()).toMatchObject({ run_id: 3 });
    t.tracker.apply(snapshot([nightlyRun({ id: 3, status: "in_progress" })]));
    expect(t.names()).toEqual(["dispatch.nightly_matched"]);
  });

  it("stays dispatched while the run's status says nothing", () => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(snapshot([nightlyRun({ status: null })]));
    expect(t.row()).toMatchObject({ run_id: 500, status: "dispatched" });
  });

  it("never gives a run to two dispatches", () => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(snapshot([failed({ id: 1 })]));
    t.store.insert();
    t.tracker.apply(snapshot([failed({ id: 1 })]));
    expect(t.row()).toMatchObject({ id: 2, run_id: null, status: "dispatched" });
  });

  it("does not backfill a later rerun attempt's refusal onto an earlier attempt's failure", () => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(snapshot([failed({ id: 500 })]), undefined, new Map([[500, 1]]));
    expect(t.row()).toMatchObject({
      run_id: 500,
      status: "failed",
      error: "workflow failure",
      refusal_reason: null,
    });
    // Attempt 2 is gate-refused; attempt 1's recorded failure must remain untouched.
    t.tracker.apply(
      snapshot([failed({ id: 500, refusal_reason: "Daily limit reached." })]),
      undefined,
      new Map([[500, 2]]),
    );
    expect(t.row()).toMatchObject({
      run_id: 500,
      status: "failed",
      error: "workflow failure",
      refusal_reason: null,
    });
    // Attempt 1's own refusal backfills cleanly.
    t.tracker.apply(
      snapshot([failed({ id: 500, refusal_reason: "Cooldown active." })]),
      undefined,
      new Map([[500, 1]]),
    );
    expect(t.row()).toMatchObject({
      run_id: 500,
      status: "failed",
      error: "Refused: Cooldown active.",
      refusal_reason: "Cooldown active.",
    });
  });

  it("takes a refusal with no known attempt for the first attempt's", () => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(snapshot([failed({ id: 500 })]), undefined, new Map([[500, 1]]));
    t.tracker.apply(snapshot([failed({ id: 500, refusal_reason: "Cooldown active." })]));
    expect(t.row()).toMatchObject({ refusal_reason: "Cooldown active." });
  });

  it("does not take a run older than an earlier timed-out dispatch", () => {
    const t = setup();
    t.store.insert();
    t.advance(NIGHTLY_TIMEOUT_MS);
    t.store.sweep();
    t.advance(1_000);
    t.store.insert();
    // The first dispatch's late run: inside the second's 5 seconds, but not its own.
    t.tracker.apply(snapshot([nightlyRun({ id: 1, created_at: iso(START + 29 * MINUTE) })]));
    expect(t.row()).toMatchObject({ run_id: null });
    t.tracker.apply(snapshot([nightlyRun({ id: 2, created_at: iso(START + NIGHTLY_TIMEOUT_MS) })]));
    expect(t.row()).toMatchObject({ run_id: 2 });
  });

  it("takes a run created in the second an earlier dispatch timed out", () => {
    const t = setup();
    t.store.insert();
    t.advance(NIGHTLY_TIMEOUT_MS + 123);
    t.store.sweep();
    t.advance(1_000);
    t.store.insert();
    const second = START + NIGHTLY_TIMEOUT_MS;
    t.tracker.apply(snapshot([nightlyRun({ id: 1, created_at: iso(second - 2_000) })]));
    expect(t.row()).toMatchObject({ run_id: null });
    // GitHub gives whole seconds, with no milliseconds.
    const created = iso(second).replace(".000Z", "Z");
    t.tracker.apply(snapshot([nightlyRun({ id: 2, created_at: created })]));
    expect(t.row()).toMatchObject({ run_id: 2 });
  });

  it.each([
    ["failure", "workflow failure"],
    ["cancelled", "workflow cancelled"],
    [null, "workflow failed"],
  ])("ends the dispatch of a run concluded %s", (conclusion, error) => {
    const t = setup();
    t.store.insert();
    t.tracker.apply(snapshot([nightlyRun({ status: "completed", conclusion })]));
    expect(t.row()).toMatchObject({ status: "failed", error, refusal_reason: null });
    expect(t.names()).toEqual(["dispatch.nightly_matched", "dispatch.nightly_finished"]);
    expect(t.sync).not.toHaveBeenCalled();
  });

  it("holds a successful run until its one sync ends, even a failed one", async () => {
    let reject: (error: Error) => void = () => {};
    const sync = vi.fn(
      () =>
        new Promise<never>((_done, fail) => {
          reject = fail;
        }),
    );
    const t = setup({ sync: { syncAfterCurrent: sync } });
    t.store.insert();
    t.tracker.apply(snapshot([succeeded()]));
    t.tracker.apply(snapshot([]));
    expect(sync).toHaveBeenCalledOnce();
    expect(t.row()).toMatchObject({ status: "running", syncing: 1 });
    reject(new Error("offline"));
    await vi.waitFor(() => {
      expect(t.row()).toMatchObject({ status: "succeeded" });
    });
    expect(t.warn).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      "the sync after a nightly run failed",
    );
  });

  it("writes nothing for a sync that ends after stop(), and syncs again later", async () => {
    let release = (): void => {};
    const sync = vi.fn(
      () =>
        new Promise<typeof SYNC_OK>((done) => {
          release = () => done(SYNC_OK);
        }),
    );
    const t = setup({ sync: { syncAfterCurrent: sync } });
    t.tracker.start();
    t.store.insert();
    t.emit([succeeded()]);
    t.tracker.stop();
    release();
    await new Promise((done) => setImmediate(done));
    expect(t.row()).toMatchObject({ status: "running", syncing: 1 });

    t.tracker.start();
    t.emit([]);
    expect(sync).toHaveBeenCalledTimes(2);
    release();
    await vi.waitFor(() => {
      expect(t.row()).toMatchObject({ status: "succeeded" });
    });
  });

  it("tries again when the end of a sync cannot be written", async () => {
    const t = setup();
    t.store.insert();
    vi.spyOn(t.store, "finish").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    t.tracker.apply(snapshot([succeeded()]));
    await vi.waitFor(() => {
      expect(t.warn).toHaveBeenCalledWith(
        { err: expect.any(Error) },
        "the nightly dispatch could not be finished",
      );
    });
    t.tracker.apply(snapshot([]));
    await vi.waitFor(() => {
      expect(t.row()).toMatchObject({ status: "succeeded" });
    });
    expect(t.sync).toHaveBeenCalledTimes(2);
  });

  it("records no end for a dispatch another process already ended", async () => {
    const t = setup();
    t.store.insert();
    t.sync.mockImplementation(async () => {
      t.store.finish(1, "failed", "ended elsewhere");
      return SYNC_OK;
    });
    t.tracker.apply(snapshot([succeeded()]));
    await new Promise((done) => setImmediate(done));
    expect(t.row()).toMatchObject({ status: "failed" });
    expect(t.names()).toEqual(["dispatch.nightly_matched"]);
  });
});

describe("the gate's refusal reason", () => {
  async function poll(actions: ReturnType<typeof fakeActions>, poller: RunsPoller) {
    const result = await poller.pollNow();
    expect(result.last_error).toBeNull();
    return result.workflows.nightly;
  }

  function setup(options: Partial<RunsPollerOptions> = {}) {
    const actions = fakeActions();
    actions.state.nightly = [failed()];
    return { actions, poller: makePoller(actions.fetchFn, options) };
  }

  it("comes from the gate job's annotation, looked up once for each run", async () => {
    const { actions, poller } = setup();
    for (let i = 0; i < 2; i += 1) {
      expect(await poll(actions, poller)).toMatchObject([
        { refusal_reason: "Daily limit reached: 1 extra run per Pacific day." },
      ]);
    }
    expect(actions.detailCalls()).toEqual([
      "https://api.github.com/repos/aadityad12/oss-scout/actions/runs/500/attempts/1/jobs?per_page=10",
      "https://api.github.com/repos/aadityad12/oss-scout/check-runs/9001/annotations?per_page=10",
    ]);
    for (const [url, init] of actions.fetchFn.mock.calls) {
      expect(init, url).toMatchObject({ method: "GET", redirect: "error" });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toMatchObject({ Authorization: "Bearer runs-test-value-7712" });
    }
  });

  it("keeps updated_at, and drops the reason once the run succeeds", async () => {
    const { actions, poller } = setup();
    actions.state.nightly = [failed({ updated_at: iso(START) })];
    expect(await poll(actions, poller)).toMatchObject([{ updated_at: iso(START) }]);
    actions.state.nightly = [succeeded()];
    expect((await poll(actions, poller))[0]).not.toHaveProperty("refusal_reason");
  });

  it.each([
    ["a successful run", succeeded()],
    ["a running run", nightlyRun({ status: "in_progress", conclusion: "failure" })],
  ])("reads no jobs for %s", async (_label, run) => {
    const { actions, poller } = setup();
    actions.state.nightly = [run];
    const listed = await poll(actions, poller);
    expect(listed[0]).not.toHaveProperty("refusal_reason");
    expect(listed[0]).not.toHaveProperty("routine_started_at");
    expect(actions.detailCalls()).toEqual([]);
  });

  it.each([
    ["a scheduled run", failed({ event: "schedule" })],
    ["a cancelled run", nightlyRun({ status: "completed", conclusion: "cancelled" })],
  ])("is not read for %s, only its jobs", async (_label, run) => {
    const { actions, poller } = setup();
    actions.state.nightly = [run];
    const listed = await poll(actions, poller);
    expect(listed[0]).not.toHaveProperty("refusal_reason");
    expect(listed[0]).toMatchObject({ routine_started_at: null });
    expect(actions.detailCalls()).toEqual([expect.stringContaining("/jobs")]);
  });

  it("is looked up for every failed manual run, not only the newest", async () => {
    const { actions, poller } = setup();
    actions.state.nightly = [
      failed({ id: 2, created_at: iso(START + MINUTE) }),
      failed({ id: 1, created_at: iso(START - MINUTE) }),
    ];
    const listed = await poll(actions, poller);
    expect(listed.map((run) => run.refusal_reason)).toEqual([
      expect.stringContaining("Daily limit"),
      expect.stringContaining("Daily limit"),
    ]);
    expect(actions.detailCalls()).toHaveLength(4);
  });

  it("is looked up again for a rerun, and the attempt number is not passed on", async () => {
    const { actions, poller } = setup();
    const attempt = (run_attempt: number) => [{ ...failed(), run_attempt }];
    actions.state.nightly = attempt(1);
    expect((await poll(actions, poller))[0]).toHaveProperty("refusal_reason");
    actions.state.jobs = () => json({ jobs: [{ id: 2, name: "scan", conclusion: "failure" }] });
    actions.state.nightly = attempt(2);
    const [rerun] = await poll(actions, poller);
    expect(rerun).not.toHaveProperty("refusal_reason");
    expect(rerun).not.toHaveProperty("run_attempt");
    expect(poller.getSnapshot().runs[0]).not.toHaveProperty("run_attempt");
    expect(actions.detailCalls()).toHaveLength(3);
  });

  const COMPLETED = "2026-12-01T20:10:00Z";
  const ROUTINE = "Start the Claude routine";

  it.each([
    ["succeeded", [{ name: ROUTINE, conclusion: "success", completed_at: COMPLETED }], COMPLETED],
    ["failed", [{ name: ROUTINE, conclusion: "failure", completed_at: COMPLETED }], null],
    ["has no end time", [{ name: ROUTINE, conclusion: "success" }], undefined],
    [
      "has a null end time",
      [{ name: ROUTINE, conclusion: "success", completed_at: null }],
      undefined,
    ],
    [
      "has a bad end time",
      [{ name: ROUTINE, conclusion: "success", completed_at: "x" }],
      undefined,
    ],
    ["is not listed", [{ name: "Scan", conclusion: "success", completed_at: COMPLETED }], null],
  ])("notes when the routine started if its step %s", async (_label, steps, started) => {
    const { actions, poller } = setup();
    actions.state.jobs = () =>
      json({
        jobs: [
          { id: 1, name: "gate", conclusion: "success" },
          { id: 2, name: "scan", conclusion: "failure", steps },
        ],
      });
    const [run] = await poll(actions, poller);
    if (started === undefined) {
      expect(run).not.toHaveProperty("routine_started_at");
    } else {
      expect(run).toMatchObject({ routine_started_at: started });
    }
  });

  it("asks again about a job with an id that cannot be one", async () => {
    const { actions, poller } = setup();
    actions.state.jobs = () => json({ jobs: [{ id: 0, name: "gate", conclusion: "failure" }] });
    expect((await poll(actions, poller))[0]).not.toHaveProperty("routine_started_at");
  });

  it("tells listeners which workflows a poll could not confirm", async () => {
    const { actions, poller } = setup();
    const seen: string[][] = [];
    poller.onUpdate((_snapshot, stale) => seen.push([...stale!]));
    await poller.pollNow();
    actions.fetchFn.mockImplementation(async (url) =>
      url.includes("/nightly.yml/")
        ? new Response(null, { status: 500 })
        : json({ workflow_runs: [] }),
    );
    await poller.pollNow();
    expect(seen).toEqual([[], ["nightly"]]);
  });

  it.each([
    ["the gate passed", "jobs", { jobs: [{ id: 1, name: "gate", conclusion: "success" }] }],
    ["another job failed", "jobs", { jobs: [{ id: 1, name: "scan", conclusion: "failure" }] }],
    ["no annotation is a refusal", "annotations", [{ title: "Other", message: "broke" }]],
    ["the refusal says nothing", "annotations", [{ title: "Run again refused", message: " " }]],
    ["the refusal has no message", "annotations", [{ title: "Run again refused" }]],
  ] as const)("is absent, and remembered, when %s", async (_label, which, body) => {
    const { actions, poller } = setup();
    actions.state[which] = () => json(body);
    expect((await poll(actions, poller))[0]).not.toHaveProperty("refusal_reason");
    const calls = actions.detailCalls().length;
    await poll(actions, poller);
    expect(actions.detailCalls()).toHaveLength(calls);
  });

  const BROKEN: [string, () => Response][] = [
    ["answers an error", () => json({ message: "secret upstream detail" }, 500)],
    ["answers no JSON", () => new Response("<html>")],
    ["answers another shape", () => json({ nope: true })],
    ["answers too much", () => new Response("x".repeat(5_000))],
    [
      "cannot be reached",
      () => {
        throw new Error("offline");
      },
    ],
  ];

  it.each(["jobs", "annotations"] as const)(
    "never fails the poll, and asks again, when the %s call fails",
    async (which) => {
      for (const [label, broken] of BROKEN) {
        const { actions, poller } = setup({ maxResponseBytes: 2_000 });
        const working = actions.state[which];
        actions.state[which] = broken;
        expect((await poll(actions, poller))[0], label).not.toHaveProperty("refusal_reason");
        actions.state[which] = working;
        expect(await poll(actions, poller), label).toMatchObject([
          { refusal_reason: expect.any(String) },
        ]);
      }
    },
  );

  it("is asked again when the list has not changed", async () => {
    const { actions, poller } = setup();
    actions.state.etag = true;
    const working = actions.state.jobs;
    actions.state.jobs = () => json({}, 502);
    expect((await poll(actions, poller))[0]).not.toHaveProperty("refusal_reason");
    actions.state.jobs = working;
    expect(await poll(actions, poller)).toMatchObject([{ refusal_reason: expect.any(String) }]);
  });

  it("is redacted, on one line and at most 300 characters", async () => {
    setExactSecrets([DISPATCH_TOKEN]);
    const { actions, poller } = setup();
    actions.state.annotations = () =>
      json([
        {
          title: "Run again refused",
          message: `no\n\u0007 ${DISPATCH_TOKEN} ${"x".repeat(400)}`,
        },
      ]);
    const reason = (await poll(actions, poller))[0]!.refusal_reason!;
    expect(reason).toHaveLength(300);
    expect(reason).not.toContain(DISPATCH_TOKEN);
    expect(reason).not.toContain("\n");
    expect(reason).not.toContain("\u0007");
  });

  it("remembers at most 50 runs", async () => {
    const { actions, poller } = setup();
    for (let id = 1; id <= 51; id += 1) {
      actions.state.nightly = [failed({ id })];
      await poll(actions, poller);
    }
    actions.state.nightly = [failed({ id: 51 }), failed({ id: 1, event: "schedule" })];
    const listed = await poll(actions, poller);
    expect(listed.find((run) => run.id === 51)).toHaveProperty("refusal_reason");
    expect(listed.find((run) => run.id === 1)).not.toHaveProperty("refusal_reason");
  });
});
