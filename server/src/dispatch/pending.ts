/**
 * Tracks every dispatched action until its `act.yml` run ends, in the
 * `pending_actions` table. A run is found by its title in the runs poller's
 * list. See docs/operations.md, "Scout actions".
 */
import type { PendingActionDto, RunsResponse, WorkflowRun } from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import { redactText } from "../redact.js";
import { ACTIVE_STATUSES } from "../scout/runs.js";
import { scheduleTimer, type Schedule } from "../scout/schedule.js";
import type { RunsService, ScoutSyncService } from "../scout/routes.js";
import { canonicalItemKey, runName } from "./contract.js";

/** An action with no finished run this long after its dispatch is given up on. */
export const PENDING_TIMEOUT_MS = 30 * 60 * 1000;
/** How long a finished action stays listed. */
export const PENDING_HISTORY_MS = 24 * 60 * 60 * 1000;
/** A run may be stamped this much before the dispatch was recorded (clocks differ). */
export const MATCH_SLACK_MS = 5_000;
/** How often the timeout is checked when nothing else does it. */
export const SWEEP_INTERVAL_MS = 60_000;

export const TIMEOUT_ERROR = "check GitHub";
const MAX_ERROR_CHARS = 300;
/** Audit fields are bounded so a row's detail never has to be cut. */
const MAX_AUDIT_KEY_CHARS = 140;
const MAX_AUDIT_REASON_CHARS = 120;

const COLUMNS = "id, key, action, dispatched_at, run_id, run_url, status, finished_at, error";
const ROW_COLUMNS = `${COLUMNS}, dry_run, syncing`;
const UNFINISHED = "status IN ('dispatched', 'running')";

/** A row as the tracker sees it. `dry_run` and `syncing` never reach a client. */
export type PendingRow = PendingActionDto & { dry_run: number; syncing: number };

/** Records a matched run, or how an action ended, in the audit log. */
export function recordRun(
  audit: AuditFn,
  name: "action.run_matched" | "action.run_finished",
  row: PendingRow,
): void {
  audit({
    actor: "system",
    peer: "local",
    action: name,
    target: row.key,
    result: name === "action.run_matched" || row.status === "succeeded" ? "ok" : "error",
    detail: {
      pending_id: row.id,
      key: row.key.slice(0, MAX_AUDIT_KEY_CHARS),
      action: row.action,
      run_id: row.run_id,
      status: row.status,
      dry_run: row.dry_run === 1,
      ...(row.error === null ? {} : { reason: row.error.slice(0, MAX_AUDIT_REASON_CHARS) }),
    },
  });
}

/**
 * True when the database has the pending actions table as this build writes it
 * (migrations 0004 and 0007 have run).
 */
export function hasPendingTable(db: Db): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('pending_actions') WHERE name = 'canonical_item_key'",
      )
      .get() !== undefined
  );
}

/** The `pending_actions` table. */
export class PendingStore {
  /** Told of each action the timeout ends, in the transaction that ends it. */
  onTimedOut: (row: PendingRow) => void = () => undefined;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `work` in one write transaction: a throw undoes all of it. */
  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /**
   * Records a dispatch about to be made. Returns undefined when the item of
   * `key`, however it is spelled, already has an unfinished action, a dry run or
   * a real one. The check and the insert are one write transaction, so two
   * writers cannot both succeed.
   */
  insert(key: string, action: string, dryRun = false): PendingActionDto | undefined {
    this.sweep();
    return this.transaction(() => {
      const item = canonicalItemKey(key);
      const busy = this.db
        .prepare(`SELECT 1 FROM pending_actions WHERE canonical_item_key = ? AND ${UNFINISHED}`)
        .get(item);
      if (busy !== undefined) {
        return undefined;
      }
      try {
        const result = this.db
          .prepare(
            "INSERT INTO pending_actions " +
              "(key, canonical_item_key, action, dispatched_at, status, dry_run) " +
              "VALUES (?, ?, ?, ?, 'dispatched', ?)",
          )
          .run(key, item, action, this.timestamp(), dryRun ? 1 : 0);
        return this.get(Number(result.lastInsertRowid));
      } catch (error) {
        if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
          return undefined;
        }
        throw error;
      }
    });
  }

  get(id: number): PendingActionDto | undefined {
    return this.db.prepare(`SELECT ${COLUMNS} FROM pending_actions WHERE id = ?`).get(id) as
      PendingActionDto | undefined;
  }

  /** True when this item, however it is spelled, still has an unfinished action. */
  hasUnfinished(key: string): boolean {
    this.sweep();
    const item = canonicalItemKey(key);
    return (
      this.db
        .prepare(`SELECT 1 FROM pending_actions WHERE canonical_item_key = ? AND ${UNFINISHED}`)
        .get(item) !== undefined
    );
  }

  /** The unfinished actions, dry runs included, oldest first. */
  unfinished(): PendingRow[] {
    return this.db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM pending_actions WHERE ${UNFINISHED} ` +
          "ORDER BY dispatched_at, id",
      )
      .all() as PendingRow[];
  }

  /** The unfinished real actions and those finished in the last day, newest first. */
  list(): PendingActionDto[] {
    this.sweep();
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM pending_actions ` +
          `WHERE dry_run = 0 AND (${UNFINISHED} OR finished_at >= ?) ` +
          "ORDER BY dispatched_at DESC, id DESC",
      )
      .all(new Date(this.now() - PENDING_HISTORY_MS).toISOString()) as PendingActionDto[];
  }

  /** True when another action has already been matched to this run. */
  isClaimed(runId: number, byOtherThan: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM pending_actions WHERE run_id = ? AND id <> ?")
        .get(runId, byOtherThan) !== undefined
    );
  }

  /**
   * Records the run of an unfinished action and that it has not ended.
   * `syncing` says its data sync is due, which keeps the timeout away. Returns
   * the changed row, or undefined when the action had finished already.
   */
  setRun(
    id: number,
    run: Pick<WorkflowRun, "id" | "html_url">,
    running: boolean,
    syncing = false,
  ): PendingRow | undefined {
    return this.db
      .prepare(
        "UPDATE pending_actions SET run_id = ?, run_url = ?, " +
          "status = CASE WHEN ? THEN 'running' ELSE status END, syncing = ? " +
          `WHERE id = ? AND ${UNFINISHED} RETURNING ${ROW_COLUMNS}`,
      )
      .get(run.id, run.html_url, running ? 1 : 0, syncing ? 1 : 0, id) as PendingRow | undefined;
  }

  /**
   * Ends an unfinished action. A finished one is never changed, and gives
   * undefined.
   */
  finish(id: number, status: "succeeded" | "failed", error: string | null): PendingRow | undefined {
    return this.db
      .prepare(
        "UPDATE pending_actions SET status = ?, finished_at = ?, error = ?, syncing = 0 " +
          `WHERE id = ? AND ${UNFINISHED} RETURNING ${ROW_COLUMNS}`,
      )
      .get(status, this.timestamp(), error === null ? null : cleanError(error), id) as
      PendingRow | undefined;
  }

  /** Marks every unfinished action older than the timeout, unless it is syncing. */
  sweep(): void {
    this.transaction(() => {
      const swept = this.db
        .prepare(
          "UPDATE pending_actions SET status = 'timed_out', finished_at = ?, error = ? " +
            `WHERE ${UNFINISHED} AND syncing = 0 AND dispatched_at <= ? ` +
            `RETURNING ${ROW_COLUMNS}`,
        )
        .all(
          this.timestamp(),
          TIMEOUT_ERROR,
          new Date(this.now() - PENDING_TIMEOUT_MS).toISOString(),
        ) as PendingRow[];
      for (const row of swept) {
        this.onTimedOut(row);
      }
    });
  }

  /** Latest finish time of an earlier unclaimed timed-out row for the same item and action. */
  lastTimedOutBefore(row: Pick<PendingActionDto, "id" | "key" | "action">): string | null {
    const found = this.db
      .prepare(
        "SELECT MAX(finished_at) AS latest FROM pending_actions " +
          "WHERE canonical_item_key = ? AND action = ? AND id < ? " +
          "AND status = 'timed_out' AND run_id IS NULL",
      )
      .get(canonicalItemKey(row.key), row.action, row.id) as { latest: string | null };
    return found.latest;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

function cleanError(error: string): string {
  return redactText(error).slice(0, MAX_ERROR_CHARS);
}

export interface PendingTrackerOptions {
  store: PendingStore;
  runs: Pick<RunsService, "onUpdate" | "pollNow" | "expectRuns">;
  sync: Pick<ScoutSyncService, "syncAfterCurrent">;
  audit: AuditFn;
  schedule?: Schedule;
  logger?: { warn: (fields: object, message: string) => void };
}

/** The oldest unclaimed run that could be the one `row` dispatched. */
function findRun(
  store: PendingStore,
  row: PendingActionDto,
  runs: readonly WorkflowRun[],
): WorkflowRun | undefined {
  if (row.run_id !== null) {
    return runs.find((run) => run.id === row.run_id);
  }
  const title = runName(row.action, row.key);
  const timedOutBefore = store.lastTimedOutBefore(row);
  const earliest = Math.max(
    Date.parse(row.dispatched_at) - MATCH_SLACK_MS,
    timedOutBefore === null ? -Infinity : Date.parse(timedOutBefore),
  );
  return runs
    .filter(
      (run) =>
        run.event === "workflow_dispatch" &&
        run.display_title === title &&
        Date.parse(run.created_at) >= earliest &&
        !store.isClaimed(run.id, row.id),
    )
    .sort(
      (left, right) =>
        Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id,
    )[0];
}

/** Moves the pending actions along as their runs do, and syncs after a success. */
export class PendingTracker {
  private unsubscribe: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;
  private stopped = false;
  /** Actions whose sync this process is running now, so none is started twice. */
  private readonly activeSyncs = new Set<number>();

  constructor(private readonly options: PendingTrackerOptions) {
    options.store.onTimedOut = (row) => {
      recordRun(options.audit, "action.run_finished", row);
    };
  }

  /** Follows the runs poller and checks the timeout until `stop()`. */
  start(): void {
    if (this.unsubscribe !== undefined) {
      return;
    }
    this.stopped = false;
    const { runs } = this.options;
    runs.expectRuns(() => this.expectingRuns());
    this.unsubscribe = runs.onUpdate((snapshot) => {
      this.apply(snapshot);
    });
    this.arm();
  }

  /** After this, a data sync still running writes nothing when it ends. */
  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /** Looks for the run of a new dispatch now, which also speeds up the polling. */
  expect(): void {
    void this.options.runs.pollNow();
  }

  /**
   * Matches unfinished actions to runs, oldest first, then times out the old
   * ones. A real action whose run succeeded stays `running` until the data the
   * run pushed has been fetched. A sync left over from an earlier process, or
   * one whose end could not be written, is run again.
   */
  apply(snapshot: RunsResponse): void {
    const { store, audit } = this.options;
    const toSync: number[] = [];
    store.transaction(() => {
      for (const row of store.unfinished()) {
        // Its run has succeeded already, whether or not it is still listed.
        if (row.syncing === 1) {
          if (!this.activeSyncs.has(row.id)) {
            toSync.push(row.id);
          }
          continue;
        }
        const run = findRun(store, row, snapshot.workflows.act);
        if (run === undefined) {
          continue;
        }
        const completed = run.status === "completed";
        const success = completed && run.conclusion === "success";
        // A dry run pushes no data.
        const needsSync = success && row.dry_run === 0;
        const matched = store.setRun(
          row.id,
          run,
          needsSync || (!completed && ACTIVE_STATUSES.has(run.status ?? "")),
          needsSync,
        )!;
        if (row.run_id === null) {
          recordRun(audit, "action.run_matched", matched);
        }
        if (needsSync) {
          toSync.push(row.id);
        } else if (completed) {
          const finished = success
            ? store.finish(row.id, "succeeded", null)
            : store.finish(row.id, "failed", `workflow ${run.conclusion ?? "failed"}`);
          recordRun(audit, "action.run_finished", finished!);
        }
      }
      store.sweep();
    });
    if (toSync.length > 0) {
      void this.finishAfterSync(toSync);
    }
  }

  /**
   * Fetches the data the successful runs pushed, then ends their actions. Until
   * then no second action can start on data that is out of date. A sync that
   * fails still ends them: the runs did succeed. Never rejects.
   */
  private async finishAfterSync(ids: readonly number[]): Promise<void> {
    const { store, sync, audit, logger } = this.options;
    for (const id of ids) {
      this.activeSyncs.add(id);
    }
    try {
      await sync.syncAfterCurrent();
    } catch (error) {
      logger?.warn({ err: error }, "the sync after an action failed");
    }
    try {
      // After stop() the database may be closed. They stay marked as syncing,
      // so the next start picks them up.
      if (!this.stopped) {
        store.transaction(() => {
          for (const id of ids) {
            const finished = store.finish(id, "succeeded", null);
            if (finished !== undefined) {
              recordRun(audit, "action.run_finished", finished);
            }
          }
        });
      }
    } catch (error) {
      // Still marked as syncing, so the next poll tries again.
      logger?.warn({ err: error }, "the pending actions could not be finished");
    } finally {
      for (const id of ids) {
        this.activeSyncs.delete(id);
      }
    }
  }

  /** Asked by the runs poller as it schedules, so it must not throw. */
  private expectingRuns(): boolean {
    try {
      return this.unsubscribe !== undefined && this.options.store.unfinished().length > 0;
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the pending actions could not be read");
      return false;
    }
  }

  private arm(): void {
    this.cancelTimer = (this.options.schedule ?? scheduleTimer)(() => {
      try {
        this.options.store.sweep();
      } catch (error) {
        this.options.logger?.warn({ err: error }, "the pending actions could not be checked");
      }
      this.arm();
    }, SWEEP_INTERVAL_MS);
  }
}
