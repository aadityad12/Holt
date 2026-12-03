import type { RunsResponse, WorkflowRun } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { openDatabase, type Db } from "../src/db.js";
import {
  hasPendingTable,
  PendingStore,
  PendingTracker,
  PENDING_TIMEOUT_MS,
  SWEEP_INTERVAL_MS,
  type PendingTrackerOptions,
} from "../src/dispatch/pending.js";
import { canonicalItemKey } from "../src/dispatch/contract.js";
import { ActionDispatcher } from "../src/dispatch/dispatcher.js";
import { loadMigrations, migrate } from "../src/migrate.js";
import { RunsPoller, type RunsListener } from "../src/scout/runs.js";
import { setExactSecrets } from "../src/redact.js";
import { Secret } from "../src/credentials.js";
import { START, workflowRun } from "./dispatch-helpers.js";
import { makeConfig, makeTempDir } from "./helpers.js";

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

function setup(options: Partial<PendingTrackerOptions> = {}, root = makeTempDir()) {
  let clock = START;
  const db = open(root);
  const store = new PendingStore(db, () => clock);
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
  const entries: AuditEntry[] = [];
  const audit = vi.fn((entry: AuditEntry) => {
    entries.push(entry);
    return { ok: true as const, id: entries.length };
  });
  const timers: { callback: () => void; delayMs: number; cancel: ReturnType<typeof vi.fn> }[] = [];
  const tracker = new PendingTracker({
    store,
    runs,
    sync,
    audit,
    schedule: (callback, delayMs) => {
      const cancel = vi.fn();
      timers.push({ callback, delayMs, cancel });
      return cancel;
    },
    ...options,
  });
  return {
    db,
    store,
    tracker,
    runs,
    sync,
    entries,
    timers,
    unsubscribe,
    /** Lets a follow-up sync that has resolved end its actions. */
    settle: () => new Promise<void>((resolve) => setImmediate(resolve)),
    audited: () => entries.map((entry) => [entry.action, entry.result, entry.detail]),
    listener: () => listener,
    expecting: () => expecting!(),
    advance: (ms: number) => {
      clock += ms;
    },
    apply: (...act: WorkflowRun[]) => {
      tracker.apply(snapshot(act));
    },
    row: (id = 1) => store.get(id)!,
    syncing: (id = 1) =>
      db.prepare("SELECT syncing FROM pending_actions WHERE id = ?").pluck().get(id),
  };
}

describe("PendingStore", () => {
  it.each([
    ["o/r#7", "o/r#007"],
    ["o/r#007", "o/r#7"],
    ["Owner/Repo#7", "owner/repo#7"],
    ["Owner/Repo#007", "oWNER/rEPO#07"],
  ])("takes %s and %s for one item, whatever the action", (first, second) => {
    const { store, db } = setup();
    expect(store.insert(first, "pair")).toMatchObject({ key: first });
    expect(store.insert(second, "pair")).toBeUndefined();
    expect(store.insert(second, "unpair", true)).toBeUndefined();
    // Stored as it was sent.
    expect(db.prepare("SELECT key, canonical_item_key FROM pending_actions").all()).toEqual([
      { key: first, canonical_item_key: canonicalItemKey(second) },
    ]);
    store.finish(1, "succeeded", null);
    expect(store.insert(second, "pair")).toMatchObject({ key: second });
  });

  it("is stopped by the index over a row with no canonical key, as an older build writes", () => {
    const { store, db } = setup();
    db.prepare(
      "INSERT INTO pending_actions (key, action, dispatched_at, status) " +
        "VALUES ('o/r#7', 'later', ?, 'dispatched')",
    ).run(iso(START));
    expect(store.insert("o/r#7", "later")).toBeUndefined();
  });

  it("keeps items apart that differ in more than their spelling", () => {
    const { store } = setup();
    for (const key of ["o/r#7", "o/r#70", "o/r#700", "o/r7#7", "o/r#0"]) {
      expect(store.insert(key, "pair")).toBeDefined();
    }
  });

  it("looks for an earlier timeout under every spelling of the item", () => {
    const { store, advance } = setup();
    store.insert("Owner/Repo#007", "pair");
    advance(PENDING_TIMEOUT_MS);
    store.sweep();
    const next = store.insert("owner/repo#7", "pair")!;
    expect(store.lastTimedOutBefore(next)).toBe(iso(START + PENDING_TIMEOUT_MS));
    expect(store.lastTimedOutBefore({ ...next, action: "unpair" })).toBeNull();
    expect(store.lastTimedOutBefore({ ...next, key: "owner/repo#70" })).toBeNull();
  });

  it("knows whether the table is there", () => {
    const db = openDatabase(makeTempDir());
    dbs.push(db);
    expect(hasPendingTable(db)).toBe(false);
    migrate(db);
    expect(hasPendingTable(db)).toBe(true);
  });

  it("does not count the table from before its items had one spelling", () => {
    const db = openDatabase(makeTempDir());
    dbs.push(db);
    for (const { version, sql } of loadMigrations()) {
      if (version < 7) db.exec(sql);
    }
    expect(hasPendingTable(db)).toBe(false);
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
    expect(two.insert("o/r#7", "skip", true)).toBeUndefined();
    for (const status of ["dispatched", "running"]) {
      expect(() => raw.run("o/r#7", iso(Date.now()), status)).toThrow(/UNIQUE/);
    }
    one.finish(1, "failed", null);
    // A dry run holds the key like any other action.
    const dry = two.insert("o/r#7", "skip", true)!;
    expect(one.insert("o/r#7", "later")).toBeUndefined();
    expect(one.insert("o/r#7", "later", true)).toBeUndefined();
    two.finish(dry.id, "succeeded", null);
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
    expect(() => new PendingStore(db).insert("o/r#1", null as unknown as string)).toThrow(
      /NOT NULL/,
    );
    expect(() =>
      db
        .prepare(
          "INSERT INTO pending_actions (key, action, dispatched_at, status, dry_run) " +
            "VALUES ('k', 'later', 'now', 'failed', 2)",
        )
        .run(),
    ).toThrow(/CHECK/);
  });

  it("gives a run to one action only", () => {
    const store = new PendingStore(open());
    store.insert("o/r#1", "later");
    store.insert("o/r#2", "later");
    const run = { id: 5, html_url: "https://github.com/o/r/actions/runs/5" };
    store.setRun(1, run, true);
    expect(() => store.setRun(2, run, true)).toThrow(/UNIQUE/);
  });

  it("times out with nobody listening", () => {
    let clock = START;
    const store = new PendingStore(open(), () => clock);
    store.insert("o/r#7", "later");
    clock += 30 * MINUTE;
    store.sweep();
    expect(store.get(1)!.status).toBe("timed_out");
  });

  it("never lists a dry run", () => {
    const s = setup();
    s.store.insert("o/r#7", "later", true);
    expect(s.store.list()).toEqual([]);
    expect(s.store.unfinished()).toMatchObject([{ dry_run: 1 }]);
    s.store.finish(1, "succeeded", null);
    expect(s.store.list()).toEqual([]);
  });

  it("redacts and bounds an error, and never changes a finished action", () => {
    const s = setup();
    new Secret("pending-secret-value");
    s.store.insert("o/r#7", "later");
    s.store.finish(1, "failed", `pending-secret-value ${"x".repeat(400)}`);
    expect(s.row().error).toMatch(/^\[redacted\] x+$/);
    expect(s.row().error).toHaveLength(300);
    s.advance(MINUTE);
    expect(s.store.finish(1, "succeeded", null)).toBeUndefined();
    expect(s.store.setRun(1, { id: 5, html_url: "https://github.com/o/r" }, true)).toBeUndefined();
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

  it("takes the lower id of runs stamped in the same second", () => {
    const s = dispatched();
    s.apply(workflowRun({ id: 9 }), workflowRun({ id: 3 }), workflowRun({ id: 5 }));
    expect(s.row().run_id).toBe(3);
  });

  it("syncs once however many actions succeeded", async () => {
    const s = setup();
    s.store.insert("o/r#1", "later");
    s.store.insert("o/r#2", "skip");
    const done = { status: "completed", conclusion: "success" };
    s.apply(
      workflowRun({ id: 1, display_title: "act: later o/r#1", ...done }),
      workflowRun({ id: 2, display_title: "act: skip o/r#2", ...done }),
    );
    await s.settle();
    expect(s.store.list().map((row) => row.status)).toEqual(["succeeded", "succeeded"]);
    expect(s.sync.syncAfterCurrent).toHaveBeenCalledOnce();
  });

  it("takes a late success over the timeout, and times out a run still going", async () => {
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
    await s.settle();
    expect(s.row(1).status).toBe("succeeded");
    expect(s.row(2)).toMatchObject({ status: "timed_out", error: "check GitHub", run_id: 2 });
  });
});

const DONE = { status: "completed", conclusion: "success" };

/** A sync that ends only when the test says so. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("the sync after a successful run", () => {
  function syncing(options: Partial<PendingTrackerOptions> = {}, root?: string) {
    const s = setup(options, root);
    const sync = deferred();
    s.sync.syncAfterCurrent.mockReturnValue(sync.promise);
    s.store.insert("o/r#7", "later");
    s.apply(workflowRun(DONE));
    return { ...s, finish: sync };
  }

  it("keeps the action running, and its key taken, until the sync ends", async () => {
    const s = syncing();
    expect(s.row()).toMatchObject({ status: "running", run_id: 100, finished_at: null });
    s.apply(workflowRun(DONE));
    s.advance(31 * MINUTE);
    // Neither a new dispatch nor a list times it out meanwhile.
    expect(s.store.insert("o/r#7", "skip")).toBeUndefined();
    expect(s.store.list()).toMatchObject([{ status: "running" }]);
    expect(s.sync.syncAfterCurrent).toHaveBeenCalledOnce();
    s.finish.resolve();
    await s.settle();
    expect(s.row()).toMatchObject({ status: "succeeded", finished_at: iso(START + 31 * MINUTE) });
    expect(s.syncing()).toBe(0);
    expect(s.store.insert("o/r#7", "skip")).toBeDefined();
  });

  it("is seen by another process, which neither times it out nor takes its key", async () => {
    const root = makeTempDir();
    const s = syncing({}, root);
    expect(s.syncing()).toBe(1);
    // `holt-admin`: its own connection and store, half an hour and more later.
    const other = new PendingStore(open(root), () => START + 31 * MINUTE);
    const timedOut = vi.fn();
    other.onTimedOut = timedOut;
    const fetchFn = vi.fn();
    const admin = new ActionDispatcher({
      store: other,
      audit: () => ({ ok: true, id: 1 }),
      allowed: new Set(["later"]),
      dataRepo: "o/data",
      credential: new Secret("admin-test-value-5521"),
      fetchFn,
    });
    expect(
      await admin.dispatchAction({ key: "o/r#7", action: "later" }, { actor: "admin:me" }),
    ).toMatchObject({ ok: false, status: 409 });
    other.sweep();
    expect(other.list()).toMatchObject([{ status: "running", finished_at: null }]);
    expect(timedOut).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
    s.finish.resolve();
    await s.settle();
    expect(s.row().status).toBe("succeeded");
  });

  it("is run again by the next process after a crash, once", async () => {
    const root = makeTempDir();
    // This sync never ends: the process is gone.
    syncing({}, root);
    const next = setup({}, root);
    const sync = deferred();
    next.sync.syncAfterCurrent.mockReturnValue(sync.promise);
    next.advance(31 * MINUTE);
    next.tracker.start();
    // The run has left the list by now.
    next.listener()!(snapshot([]));
    next.listener()!(snapshot([workflowRun(DONE)]));
    expect(next.sync.syncAfterCurrent).toHaveBeenCalledOnce();
    expect(next.row().status).toBe("running");
    sync.resolve();
    await next.settle();
    expect(next.row()).toMatchObject({ status: "succeeded", run_id: 100 });
    expect(next.syncing()).toBe(0);
    expect(next.entries.map((entry) => entry.action)).toEqual(["action.run_finished"]);
    next.apply();
    expect(next.sync.syncAfterCurrent).toHaveBeenCalledOnce();
    next.tracker.stop();
  });

  it("is not started twice by a restart in the same process", async () => {
    const s = syncing();
    s.tracker.start();
    s.tracker.stop();
    s.tracker.start();
    s.apply();
    expect(s.sync.syncAfterCurrent).toHaveBeenCalledOnce();
    s.finish.resolve();
    await s.settle();
    expect(s.row().status).toBe("succeeded");
    s.tracker.stop();
  });

  it.each([true, false])("ends the action when the sync fails (logger: %s)", async (withLogger) => {
    const logger = { warn: vi.fn() };
    const s = syncing(withLogger ? { logger } : {});
    s.finish.reject(new Error("network down"));
    await s.settle();
    expect(s.row().status).toBe("succeeded");
    expect(logger.warn).toHaveBeenCalledTimes(withLogger ? 1 : 0);
  });

  it("writes nothing once stopped, and picks the action up at the next start", async () => {
    const s = syncing();
    s.tracker.start();
    s.tracker.stop();
    const finish = vi.spyOn(s.store, "finish");
    s.finish.resolve();
    await s.settle();
    expect(finish).not.toHaveBeenCalled();
    expect(s.row().status).toBe("running");
    expect(s.syncing()).toBe(1);
    s.sync.syncAfterCurrent.mockResolvedValue(undefined);
    s.tracker.start();
    s.apply(workflowRun(DONE));
    await s.settle();
    expect(s.row().status).toBe("succeeded");
    // The run was matched once, so it is recorded as matched once.
    expect(s.entries.map((entry) => entry.action)).toEqual([
      "action.run_matched",
      "action.run_finished",
    ]);
    s.tracker.stop();
  });

  it.each([true, false])(
    "tries again when the end cannot be written (logger: %s)",
    async (withLogger) => {
      const logger = { warn: vi.fn() };
      const s = syncing(withLogger ? { logger } : {});
      const finish = vi.spyOn(s.store, "finish").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      s.finish.resolve();
      await s.settle();
      expect(s.row().status).toBe("running");
      expect(logger.warn).toHaveBeenCalledTimes(withLogger ? 1 : 0);
      s.apply(workflowRun(DONE));
      await s.settle();
      expect(finish).toHaveBeenCalledTimes(2);
      expect(s.row().status).toBe("succeeded");
    },
  );

  it("leaves an action that something else ended", async () => {
    const s = syncing();
    s.store.finish(1, "failed", "ended elsewhere");
    s.finish.resolve();
    await s.settle();
    expect(s.row()).toMatchObject({ status: "failed", error: "ended elsewhere" });
    expect(s.entries.map((entry) => entry.action)).toEqual(["action.run_matched"]);
  });

  it("holds nothing when the update itself fails", () => {
    const s = setup();
    s.store.insert("o/r#7", "later");
    vi.spyOn(s.store, "sweep").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => {
      s.apply(workflowRun(DONE));
    }).toThrow("disk full");
    expect(s.syncing()).toBe(0);
    expect(s.row()).toMatchObject({ status: "dispatched", run_id: null });
    expect(s.sync.syncAfterCurrent).not.toHaveBeenCalled();
  });
});

describe("dry runs", () => {
  it.each([
    ["success", "succeeded", null],
    ["failure", "failed", "workflow failure"],
  ])("end on %s without a sync", (conclusion, status, error) => {
    const s = setup();
    s.store.insert("o/r#7", "later", true);
    s.apply(workflowRun({ status: "completed", conclusion }));
    expect(s.row()).toMatchObject({ status, error });
    expect(s.sync.syncAfterCurrent).not.toHaveBeenCalled();
    expect(s.entries.at(-1)!.detail).toMatchObject({ dry_run: true, status });
  });

  it("does not assign a run from before an earlier timed-out dry run to a later real action", async () => {
    const s = setup();
    s.store.insert("o/r#7", "later", true);
    const lateDryRunCreatedAt = iso(START + 30 * MINUTE - 2_000);
    s.advance(30 * MINUTE);
    s.store.sweep();

    const real = s.store.insert("o/r#7", "later")!;
    // A run created 2 seconds before the dry run timed out must not match the new real row.
    s.apply(workflowRun({ id: 401, created_at: lateDryRunCreatedAt, ...DONE }));
    expect(s.row(real.id)).toMatchObject({ status: "dispatched", run_id: null });

    // A run created at/after the real dispatch does match and completes normally.
    const realRunCreatedAt = iso(START + 30 * MINUTE);
    s.apply(workflowRun({ id: 402, created_at: realRunCreatedAt, ...DONE }));
    await s.settle();
    expect(s.row(real.id)).toMatchObject({ status: "succeeded", run_id: 402 });
  });
});

describe("what the tracker records", () => {
  const detail = { pending_id: 1, key: "o/r#7", action: "later", dry_run: false };
  const row = (name: string, result: string, extra: object) => ({
    actor: "system",
    peer: "local",
    action: name,
    target: "o/r#7",
    result,
    detail: { ...detail, ...extra },
  });

  it("records the run once, then the success", async () => {
    const s = setup();
    s.store.insert("o/r#7", "later");
    s.apply(workflowRun({ status: "in_progress" }));
    s.apply(workflowRun({ status: "in_progress" }));
    s.apply(workflowRun(DONE));
    await s.settle();
    expect(s.entries).toEqual([
      row("action.run_matched", "ok", { run_id: 100, status: "running" }),
      row("action.run_finished", "ok", { run_id: 100, status: "succeeded" }),
    ]);
  });

  it("records a failed run", () => {
    const s = setup();
    s.store.insert("o/r#7", "later");
    s.apply(workflowRun({ status: "completed", conclusion: "x".repeat(200) }));
    expect(s.entries[1]).toEqual(
      row("action.run_finished", "error", {
        run_id: 100,
        status: "failed",
        reason: `workflow ${"x".repeat(111)}`,
      }),
    );
  });

  it("records a timeout once, whatever ends it", () => {
    const s = setup();
    s.store.insert("o/r#7", "later");
    s.advance(30 * MINUTE);
    s.store.sweep();
    s.store.list();
    expect(s.entries).toEqual([
      row("action.run_finished", "error", {
        run_id: null,
        status: "timed_out",
        reason: "check GitHub",
      }),
    ]);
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

  it.each([true, false])(
    "lets the runs poller go on when the actions cannot be read (logger: %s)",
    async (withLogger) => {
      const logger = { warn: vi.fn() };
      const store = new PendingStore(open());
      const timers: number[] = [];
      const runs = new RunsPoller({
        config: makeConfig(makeTempDir()).scout,
        credential: new Secret("poller-test-value-3307"),
        fetchFn: async () => new Response(JSON.stringify({ workflow_runs: [] })),
        schedule: (_callback, delayMs) => {
          timers.push(delayMs);
          return () => undefined;
        },
      });
      const tracker = new PendingTracker({
        store,
        runs,
        sync: { syncAfterCurrent: vi.fn() },
        audit: () => ({ ok: false }),
        schedule: () => () => undefined,
        ...(withLogger ? { logger } : {}),
      });
      tracker.start();
      vi.spyOn(store, "unfinished").mockImplementation(() => {
        throw new Error("database is locked");
      });
      runs.start();
      await expect(runs.pollNow()).resolves.toMatchObject({ poll_interval_seconds: 60 });
      expect(timers).toEqual([60_000]);
      expect(logger.warn.mock.calls.length > 0).toBe(withLogger);
      tracker.stop();
      await runs.stop();
    },
  );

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
    const tracker = new PendingTracker({
      store: s.store,
      runs: s.runs,
      sync: s.sync,
      audit: () => ({ ok: false }),
    });
    const sweep = vi.spyOn(s.store, "sweep");
    tracker.start();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
    expect(sweep).toHaveBeenCalledOnce();
    tracker.stop();
    vi.advanceTimersByTime(SWEEP_INTERVAL_MS * 3);
    expect(sweep).toHaveBeenCalledOnce();
  });
});
