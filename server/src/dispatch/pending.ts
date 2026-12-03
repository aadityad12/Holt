/**
 * Tracks every dispatched action until its `act.yml` run ends, in the
 * `pending_actions` table. A run is found by its title in the runs poller's
 * list. See docs/operations.md, "Scout actions".
 */
import type { PendingActionDto, RunsResponse, WorkflowRun } from "@holt/shared";
import type { Db } from "../db.js";
import { redactText } from "../redact.js";
import { ACTIVE_STATUSES } from "../scout/runs.js";
import { scheduleTimer, type Schedule } from "../scout/schedule.js";
import type { RunsService, ScoutSyncService } from "../scout/routes.js";
import { runName } from "./contract.js";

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

const COLUMNS = "id, key, action, dispatched_at, run_id, run_url, status, finished_at, error";
const UNFINISHED = "status IN ('dispatched', 'running')";

/** True when the database has the pending actions table (migration 0004 has run). */
export function hasPendingTable(db: Db): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_actions'")
      .get() !== undefined
  );
}

/** The `pending_actions` table. */
export class PendingStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `work` in one write transaction: a throw undoes all of it. */
  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /**
   * Records a dispatch about to be made. Returns undefined when `key` already
   * has an unfinished action: the unique index decides, so two writers cannot
   * both succeed.
   */
  insert(key: string, action: string): PendingActionDto | undefined {
    this.sweep();
    try {
      const result = this.db
        .prepare(
          "INSERT INTO pending_actions (key, action, dispatched_at, status) " +
            "VALUES (?, ?, ?, 'dispatched')",
        )
        .run(key, action, this.timestamp());
      return this.get(Number(result.lastInsertRowid));
    } catch (error) {
      if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        return undefined;
      }
      throw error;
    }
  }

  get(id: number): PendingActionDto | undefined {
    return this.db.prepare(`SELECT ${COLUMNS} FROM pending_actions WHERE id = ?`).get(id) as
      PendingActionDto | undefined;
  }

  /** The unfinished actions, oldest first. */
  unfinished(): PendingActionDto[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM pending_actions WHERE ${UNFINISHED} ORDER BY dispatched_at, id`,
      )
      .all() as PendingActionDto[];
  }

  /** The unfinished actions and those finished in the last day, newest first. */
  list(): PendingActionDto[] {
    this.sweep();
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM pending_actions WHERE ${UNFINISHED} OR finished_at >= ? ` +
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

  /** Records the run of an unfinished action and that it has not ended. */
  setRun(id: number, run: Pick<WorkflowRun, "id" | "html_url">, running: boolean): void {
    this.db
      .prepare(
        "UPDATE pending_actions SET run_id = ?, run_url = ?, " +
          "status = CASE WHEN ? THEN 'running' ELSE status END " +
          `WHERE id = ? AND ${UNFINISHED}`,
      )
      .run(run.id, run.html_url, running ? 1 : 0, id);
  }

  /** Ends an unfinished action. A finished one is never changed. */
  finish(id: number, status: "succeeded" | "failed", error: string | null): void {
    this.db
      .prepare(
        "UPDATE pending_actions SET status = ?, finished_at = ?, error = ? " +
          `WHERE id = ? AND ${UNFINISHED}`,
      )
      .run(status, this.timestamp(), error === null ? null : cleanError(error), id);
  }

  /** Marks every unfinished action older than the timeout. */
  sweep(): void {
    this.db
      .prepare(
        "UPDATE pending_actions SET status = 'timed_out', finished_at = ?, error = ? " +
          `WHERE ${UNFINISHED} AND dispatched_at <= ?`,
      )
      .run(
        this.timestamp(),
        TIMEOUT_ERROR,
        new Date(this.now() - PENDING_TIMEOUT_MS).toISOString(),
      );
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
  const earliest = Date.parse(row.dispatched_at) - MATCH_SLACK_MS;
  return runs
    .filter(
      (run) =>
        run.event === "workflow_dispatch" &&
        run.display_title === title &&
        Date.parse(run.created_at) >= earliest &&
        !store.isClaimed(run.id, row.id),
    )
    .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at))[0];
}

/** Moves the pending actions along as their runs do, and syncs after a success. */
export class PendingTracker {
  private unsubscribe: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;

  constructor(private readonly options: PendingTrackerOptions) {}

  /** Follows the runs poller and checks the timeout until `stop()`. */
  start(): void {
    if (this.unsubscribe !== undefined) {
      return;
    }
    const { runs, store } = this.options;
    runs.expectRuns(() => this.unsubscribe !== undefined && store.unfinished().length > 0);
    this.unsubscribe = runs.onUpdate((snapshot) => {
      this.apply(snapshot);
    });
    this.arm();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /** Looks for the run of a new dispatch now, which also speeds up the polling. */
  expect(): void {
    void this.options.runs.pollNow();
  }

  /** Matches unfinished actions to runs, then times out the old ones. */
  apply(snapshot: RunsResponse): void {
    const { store } = this.options;
    const succeeded = store.transaction(() => {
      let any = false;
      for (const row of store.unfinished()) {
        const run = findRun(store, row, snapshot.workflows.act);
        if (run === undefined) {
          continue;
        }
        const completed = run.status === "completed";
        store.setRun(row.id, run, !completed && ACTIVE_STATUSES.has(run.status ?? ""));
        if (!completed) {
          continue;
        }
        if (run.conclusion === "success") {
          store.finish(row.id, "succeeded", null);
          any = true;
        } else {
          store.finish(row.id, "failed", `workflow ${run.conclusion ?? "failed"}`);
        }
      }
      store.sweep();
      return any;
    });
    if (succeeded) {
      // The run pushed new data, so fetch it. The sync reports its own failures.
      void this.options.sync.syncAfterCurrent();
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
