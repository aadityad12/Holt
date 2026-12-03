import type { RunsResponse, WorkflowRun } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../src/db.js";
import {
  hasPendingTable,
  PendingStore,
  PendingTracker,
  SWEEP_INTERVAL_MS,
  type PendingTrackerOptions,
} from "../src/dispatch/pending.js";
import { migrate } from "../src/migrate.js";
import type { RunsListener } from "../src/scout/runs.js";
import { setExactSecrets } from "../src/redact.js";
import { Secret } from "../src/credentials.js";
import { START, workflowRun } from "./dispatch-helpers.js";
import { makeTempDir } from "./helpers.js";

const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  setExactSecrets([]);
  vi.useRealTimers();
});

function open(root = makeTempDir()): Db {
  const db = openDatabase(root);
  migrate(db);
  dbs.push(db);
  return db;
}

function snapshot(act: WorkflowRun[]): RunsResponse {
  return {
    workflows: { act, nightly: [], track: [] },
    runs: act,
    polled_at: null,
    poll_interval_seconds: 60,
    last_error: null,
  };
}

function setup(options: Partial<PendingTrackerOptions> = {}) {
  let clock = START;
  const store = new PendingStore(open(), () => clock);
  let listener: RunsListener | undefined;
  let expecting: (() => boolean) | undefined;
  const unsubscribe = vi.fn(() => {
    listener = undefined;
  });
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
  const sync = { syncAfterCurrent: vi.fn() };
  const timers: { callback: () => void; delayMs: number; cancel: ReturnType<typeof vi.fn> }[] = [];
  const tracker = new PendingTracker({
    store,
    runs,
    sync,
    schedule: (callback, delayMs) => {
      const cancel = vi.fn();
      timers.push({ callback, delayMs, cancel });
      return cancel;
    },
    ...options,
  });
  return {
    store,
    tracker,
    runs,
    sync,
    timers,
    unsubscribe,
    listener: () => listener,
    expecting: () => expecting!(),
    advance: (ms: number) => {
      clock += ms;
    },
    apply: (...act: WorkflowRun[]) => {
      tracker.apply(snapshot(act));
    },
    row: (id = 1) => store.get(id)!,
  };
}

describe("PendingStore", () => {
  it("knows whether the table is there", () => {
    const db = openDatabase(makeTempDir());
    dbs.push(db);
    expect(hasPendingTable(db)).toBe(false);
    migrate(db);
    expect(hasPendingTable(db)).toBe(true);
  });

  it("cannot hold two unfinished actions for one key, whoever writes", () => {
    const root = makeTempDir();
    const first = open(root);
    const second = open(root);
    const one = new PendingStore(first);
    const two = new PendingStore(second);
    expect(one.insert("o/r#7", "later")).toMatchObject({ id: 1 });
    expect(two.insert("o/r#7", "skip")).toBeUndefined();
    const raw = second.prepare(
      "INSERT INTO pending_actions (key, action, dispatched_at, status) VALUES (?, 'skip', ?, ?)",
    );
    for (const status of ["dispatched", "running"]) {
      expect(() => raw.run("o/r#7", iso(Date.now()), status)).toThrow(/UNIQUE/);
    }
    one.finish(1, "failed", null);
    expect(two.insert("o/r#7", "skip")).toMatchObject({ action: "skip", status: "dispatched" });
  });

  it("refuses an unknown status and passes other errors on", () => {
    const db = open();
    expect(() =>
      db
        .prepare(
          "INSERT INTO pending_actions (key, action, dispatched_at, status) " +
            "VALUES ('k', 'later', 'now', 'lost')",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() => new PendingStore(db).insert(null as unknown as string, "later")).toThrow(
      /NOT NULL/,
    );
  });

  it("redacts and bounds an error, and never changes a finished action", () => {
    const s = setup();
    new Secret("pending-secret-value");
    s.store.insert("o/r#7", "later");
    s.store.finish(1, "failed", `pending-secret-value ${"x".repeat(400)}`);
    expect(s.row().error).toMatch(/^\[redacted\] x+$/);
    expect(s.row().error).toHaveLength(300);
    s.advance(MINUTE);
    s.store.finish(1, "succeeded", null);
    s.store.setRun(1, { id: 5, html_url: "https://github.com/o/r" }, true);
    expect(s.row()).toMatchObject({ status: "failed", finished_at: iso(START), run_id: null });
  });

  it("lists unfinished actions and the last day's, newest first", () => {
    const s = setup();
    s.store.insert("o/r#1", "later");
    s.store.finish(1, "succeeded", null);
    s.advance(24 * 60 * MINUTE);
    s.store.insert("o/r#2", "later");
    expect(s.store.list().map((row) => row.id)).toEqual([2, 1]);
    s.advance(1);
    expect(s.store.list().map((row) => row.id)).toEqual([2]);
  });
});

describe("matching an action to its run", () => {
  function dispatched() {
    const s = setup();
    s.store.insert("o/r#7", "later");
    return s;
  }

  it.each([
    ["another event", { event: "schedule" }],
    ["another action", { display_title: "act: skip o/r#7" }],
    ["another item", { display_title: "act: later o/r#70" }],
    ["a run from before the dispatch", { created_at: iso(START - 5_001) }],
    ["a run with no readable time", { created_at: "soon" }],
  ])("ignores %s", (_label, overrides) => {
    const s = dispatched();
    s.apply(workflowRun({ status: "completed", conclusion: "success", ...overrides }));
    expect(s.row()).toMatchObject({ status: "dispatched", run_id: null });
    expect(s.sync.syncAfterCurrent).not.toHaveBeenCalled();
  });

  it("allows for a clock 5 seconds apart", () => {
    const s = dispatched();
    s.apply(workflowRun({ created_at: iso(START - 5_000) }));
    expect(s.row()).toMatchObject({ status: "running", run_id: 100 });
  });

  it.each(["queued", "in_progress", "waiting", "requested", "pending"])(
    "calls a %s run running",
    (status) => {
      const s = dispatched();
      s.apply(workflowRun({ status }));
      expect(s.row()).toMatchObject({
        status: "running",
        run_url: "https://github.com/o/r/actions/runs/100",
        finished_at: null,
      });
    },
  );

  it.each([[null], ["something_new"]])("only notes the run in the state %j", (status) => {
    const s = dispatched();
    s.apply(workflowRun({ status }));
    expect(s.row()).toMatchObject({ status: "dispatched", run_id: 100 });
  });

  it.each([
    ["failure", "workflow failure"],
    ["cancelled", "workflow cancelled"],
    ["timed_out", "workflow timed_out"],
    ["action_required", "workflow action_required"],
    [null, "workflow failed"],
  ])("fails on the conclusion %j", (conclusion, error) => {
    const s = dispatched();
    s.apply(workflowRun({ status: "completed", conclusion }));
    expect(s.row()).toMatchObject({
      status: "failed",
      error,
      finished_at: iso(START),
      run_url: "https://github.com/o/r/actions/runs/100",
    });
    expect(s.sync.syncAfterCurrent).not.toHaveBeenCalled();
  });

  it("follows the run it matched, not a newer one of the same title", () => {
    const s = dispatched();
    s.apply(workflowRun({ id: 1 }));
    const other = workflowRun({ id: 2, status: "completed", conclusion: "success" });
    s.apply(other);
    expect(s.row()).toMatchObject({ status: "running", run_id: 1 });
    s.apply(other, workflowRun({ id: 1, status: "completed", conclusion: "failure" }));
    expect(s.row()).toMatchObject({ status: "failed", run_id: 1 });
  });

  it("takes the oldest of several runs, and never one another action has", () => {
    const s = dispatched();
    const older = workflowRun({ id: 1, created_at: iso(START) });
    const newer = workflowRun({ id: 2, created_at: iso(START + 1_000) });
    s.apply(newer, older);
    expect(s.row(1).run_id).toBe(1);
    s.store.finish(1, "failed", null);
    s.store.insert("o/r#7", "later");
    s.apply(older);
    expect(s.row(2).run_id).toBeNull();
    s.apply(newer, older);
    expect(s.row(2).run_id).toBe(2);
  });

  it("syncs once however many actions succeeded", () => {
    const s = setup();
    s.store.insert("o/r#1", "later");
    s.store.insert("o/r#2", "skip");
    const done = { status: "completed", conclusion: "success" };
    s.apply(
      workflowRun({ id: 1, display_title: "act: later o/r#1", ...done }),
      workflowRun({ id: 2, display_title: "act: skip o/r#2", ...done }),
    );
    expect(s.store.list().map((row) => row.status)).toEqual(["succeeded", "succeeded"]);
    expect(s.sync.syncAfterCurrent).toHaveBeenCalledOnce();
  });

  it("takes a late success over the timeout, and times out a run still going", () => {
    const s = setup();
    s.store.insert("o/r#1", "later");
    s.store.insert("o/r#2", "later");
    s.advance(31 * MINUTE);
    s.apply(
      workflowRun({
        id: 1,
        display_title: "act: later o/r#1",
        status: "completed",
        conclusion: "success",
      }),
      workflowRun({ id: 2, display_title: "act: later o/r#2", status: "in_progress" }),
    );
    expect(s.row(1).status).toBe("succeeded");
    expect(s.row(2)).toMatchObject({ status: "timed_out", error: "check GitHub", run_id: 2 });
  });
});

describe("PendingTracker", () => {
  it("subscribes once, applies updates and stops cleanly", () => {
    const s = setup();
    s.tracker.stop();
    s.tracker.start();
    s.tracker.start();
    expect(s.runs.onUpdate).toHaveBeenCalledOnce();
    expect(s.timers).toHaveLength(1);
    expect(s.expecting()).toBe(false);
    s.store.insert("o/r#7", "later");
    expect(s.expecting()).toBe(true);
    s.listener()!(snapshot([workflowRun()]));
    expect(s.row().status).toBe("running");
    s.tracker.stop();
    expect(s.unsubscribe).toHaveBeenCalledOnce();
    expect(s.timers[0]!.cancel).toHaveBeenCalledOnce();
    // Once stopped it no longer reads the database for the poller.
    expect(s.expecting()).toBe(false);
  });

  it("polls when told to expect a run", () => {
    const s = setup();
    s.tracker.expect();
    expect(s.runs.pollNow).toHaveBeenCalledOnce();
  });

  it("checks the timeout on its own timer", () => {
    const s = setup();
    s.tracker.start();
    s.store.insert("o/r#7", "later");
    expect(s.timers[0]!.delayMs).toBe(SWEEP_INTERVAL_MS);
    s.advance(30 * MINUTE);
    s.timers[0]!.callback();
    expect(s.row().status).toBe("timed_out");
    expect(s.timers).toHaveLength(2);
    s.tracker.stop();
    expect(s.timers[1]!.cancel).toHaveBeenCalledOnce();
  });

  it.each([true, false])("keeps its timer when a check fails (logger: %s)", (withLogger) => {
    const logger = { warn: vi.fn() };
    const s = setup(withLogger ? { logger } : {});
    const failure = new Error("database is locked");
    vi.spyOn(s.store, "sweep").mockImplementation(() => {
      throw failure;
    });
    s.tracker.start();
    s.timers[0]!.callback();
    expect(s.timers).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledTimes(withLogger ? 1 : 0);
  });

  it("uses an ordinary timer by default", () => {
    vi.useFakeTimers();
    const s = setup();
    const tracker = new PendingTracker({ store: s.store, runs: s.runs, sync: s.sync });
    const sweep = vi.spyOn(s.store, "sweep");
    tracker.start();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledOnce();
    tracker.stop();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS * 3);
    expect(sweep).toHaveBeenCalledOnce();
  });
});
