import type { WorkflowRun } from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { vi } from "vitest";
import { createAudit, type AuditFn, type AuditRow } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { Secret, type FetchLike } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import { effectiveActions } from "../src/dispatch/contract.js";
import { ActionDispatcher } from "../src/dispatch/dispatcher.js";
import type { TextCheckOptions } from "../src/dispatch/text-gate.js";
import { PendingStore, PendingTracker } from "../src/dispatch/pending.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { setExactSecrets } from "../src/redact.js";
import { RunsPoller } from "../src/scout/runs.js";
import { DEFAULT_ENABLED_ACTIONS } from "../src/config.js";
import type { SessionServices } from "../src/sessions/routes.js";
import type { WorkspaceServices } from "../src/workspaces/routes.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";

export const ORIGIN = "https://holt.example.ts.net";
export const TOKEN = "dispatch-test-value-8842";
export const START = Date.parse("2026-12-01T00:00:00.000Z");

export interface ActRun {
  id: number;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  display_title: string;
  event: string;
  html_url: string;
}

export function actRun(overrides: Partial<ActRun> = {}): ActRun {
  const id = overrides.id ?? 100;
  return {
    id,
    status: "queued",
    conclusion: null,
    created_at: new Date(START).toISOString(),
    display_title: "act: later o/r#7",
    event: "workflow_dispatch",
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    ...overrides,
  };
}

export function workflowRun(overrides: Partial<ActRun> = {}): WorkflowRun {
  return { ...actRun(overrides), workflow: "act" };
}

export interface Harness {
  app: HoltApp;
  db: Db;
  store: PendingStore;
  tracker: PendingTracker;
  dispatcher: ActionDispatcher;
  runs: RunsPoller;
  /** The `act` runs GitHub lists at the next poll. */
  setRuns: (runs: ActRun[]) => void;
  poll: () => Promise<unknown>;
  /** The calls made to dispatch a workflow. */
  github: ReturnType<typeof vi.fn<FetchLike>>;
  /** What GitHub does with the next dispatches. */
  answer: (reply: () => Promise<Response>) => void;
  sync: ReturnType<typeof vi.fn>;
  advance: (ms: number) => void;
  /** A request with a session cookie. */
  request: (options: InjectOptions & { url: string }) => Promise<LightMyRequestResponse>;
  /** `POST /api/actions` with a session, the right Origin and JSON. */
  post: (payload: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  pending: () => Promise<LightMyRequestResponse>;
  rows: (action?: string) => AuditRow[];
  tableRows: () => Record<string, unknown>[];
  logs: () => string;
}

export interface HarnessOptions {
  enabled?: readonly string[];
  credential?: Secret | undefined;
  /** Pre-send text check, shared by `POST /api/actions` and `/api/actions/check-text`. */
  textCheck?: TextCheckOptions;
  /** Replaces the audit function the dispatcher writes with. */
  wrapAudit?: (audit: AuditFn) => AuditFn;
  /** Adds the workspace routes, built on the harness's database and dispatcher. */
  workspaces?: (parts: {
    db: Db;
    dispatcher: ActionDispatcher;
    audit: AuditFn;
  }) => WorkspaceServices;
  /** Adds the session routes, built on the harness's database, dispatcher and clock. */
  sessions?: (parts: {
    db: Db;
    dispatcher: ActionDispatcher;
    audit: AuditFn;
    now: () => number;
  }) => SessionServices;
}

/** The whole app with a real database and sign-in; GitHub and the data sync are fakes. */
export async function withActions(
  test: (h: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("trace", capture.stream);
  let clock = START;
  const now = (): number => clock;
  const audit = createAudit({ db, logger, now: () => new Date(clock) });
  const config = makeConfig(root);
  const credential = "credential" in options ? options.credential : new Secret(TOKEN);

  let reply = async (): Promise<Response> => new Response(null, { status: 204 });
  const github = vi.fn<FetchLike>(() => reply());
  let listed: ActRun[] = [];
  const runs = new RunsPoller({
    config: config.scout,
    credential: new Secret("runs-test-value-1193"),
    now,
    fetchFn: async (url) =>
      new Response(JSON.stringify({ workflow_runs: url.includes("/act.yml/") ? listed : [] })),
  });
  const sync = vi.fn(async () => ({
    last_ok_at: null,
    last_error: null,
    commit: null,
    schema: "missing" as const,
  }));
  const store = new PendingStore(db, now);
  const tracker = new PendingTracker({
    store,
    runs,
    sync: { syncAfterCurrent: sync },
    audit,
    schedule: () => () => undefined,
  });
  tracker.start();
  const dispatcher = new ActionDispatcher({
    store,
    audit: options.wrapAudit?.(audit) ?? audit,
    allowed: effectiveActions(options.enabled ?? DEFAULT_ENABLED_ACTIONS),
    dataRepo: config.scout.data_repo,
    credential,
    ...(options.textCheck === undefined ? {} : { textCheck: options.textCheck }),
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
    actions: {
      dispatcher,
      store,
      ...(options.textCheck === undefined ? {} : { textCheck: options.textCheck }),
    },
    ...(options.workspaces === undefined
      ? {}
      : { workspaces: options.workspaces({ db, dispatcher, audit }) }),
    ...(options.sessions === undefined
      ? {}
      : { sessions: options.sessions({ db, dispatcher, audit, now }) }),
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
    const request: Harness["request"] = (init) =>
      app.inject({ ...init, headers: { cookie, ...(init.headers as Record<string, string>) } });
    await test({
      app,
      db,
      store,
      tracker,
      dispatcher,
      runs,
      setRuns: (next) => {
        listed = next;
      },
      poll: async () => {
        // A poll already running may hold the earlier list.
        await runs.pollNow();
        await runs.pollNow();
      },
      github,
      answer: (next) => {
        reply = next;
      },
      sync,
      advance: (ms) => {
        clock += ms;
      },
      request,
      post: (payload, headers = {}) =>
        request({
          method: "POST",
          url: "/api/actions",
          headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
          payload: typeof payload === "string" ? payload : JSON.stringify(payload),
        }),
      pending: () => request({ url: "/api/pending" }),
      rows: (action = "action.dispatch") =>
        db.prepare("SELECT * FROM audit WHERE action = ? ORDER BY id").all(action) as AuditRow[],
      tableRows: () =>
        db.prepare("SELECT * FROM pending_actions ORDER BY id").all() as Record<string, unknown>[],
      logs: capture.text,
    });
  } finally {
    tracker.stop();
    await runs.stop();
    await app.close();
    db.close();
    setExactSecrets([]);
  }
}
