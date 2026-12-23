/**
 * Dispatches `nightly.yml` via `POST /api/run-again` and tracks the resulting
 * run in `nightly_dispatches` until it finishes and any subsequent scout data
 * sync completes.
 */
import type { NightlyDispatchDto, RunsResponse, WorkflowName, WorkflowRun } from "@holt/shared";
import type { AuditFn, AuditResult } from "../audit.js";
import { SCOUT_NOT_CONNECTED_ERROR } from "../config.js";
import { bearerAuthorization, type FetchLike, type Secret } from "../credentials.js";
import type { Db } from "../db.js";
import { redactText } from "../redact.js";
import type { RunsService, ScoutSyncService } from "../scout/routes.js";
import { ACTIVE_STATUSES } from "../scout/runs.js";
import { scheduleTimer, type Schedule } from "../scout/schedule.js";
import {
  DISPATCH_TIMEOUT_MS,
  NO_AUDIT_ERROR,
  NO_CREDENTIAL_ERROR,
  UNCONFIRMED_ERROR,
  type SendResult,
} from "./dispatcher.js";

export const NIGHTLY_WORKFLOW_FILE = "nightly.yml";
export const NIGHTLY_REF = "main";
export const NIGHTLY_BUSY_ERROR = "a nightly run is already in progress";
/** A dispatch with no run seen this long after it was sent is given up on. */
export const NIGHTLY_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * The same once its run was seen, counted from when GitHub last showed that run
 * queued or running. A run still going therefore keeps its lock.
 */
export const NIGHTLY_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const NIGHTLY_HISTORY_MS = 24 * 60 * 60 * 1000;
export const MATCH_SLACK_MS = 5_000;
export const SWEEP_INTERVAL_MS = 60_000;
export const NIGHTLY_TIMEOUT_ERROR = "check GitHub";

const MAX_ERROR_CHARS = 300;
const MAX_AUDIT_REASON_CHARS = 120;

const COLUMNS = "id, dispatched_at, run_id, run_url, status, finished_at, error, refusal_reason";
const ROW_COLUMNS = `${COLUMNS}, syncing`;
const UNFINISHED = "status IN ('dispatched', 'running')";

/** A row as the tracker sees it. `syncing` never reaches a client. */
export type NightlyDispatchRow = NightlyDispatchDto & { syncing: number };

export interface NightlySendOptions {
  /** `scout.tool_repo`, the repository that has `nightly.yml`. */
  toolRepo: string;
  /** The `github-dispatch` credential, the only one this call is given. */
  credential: Secret;
  fetchFn?: FetchLike;
  githubApiBase?: string;
  timeoutMs?: number;
}

function cleanError(error: string): string {
  return redactText(error).slice(0, MAX_ERROR_CHARS);
}

function auditText(value: string, max: number): string {
  return redactText(value)
    .slice(0, max)
    .replace(/[^\x20-\x7e]/g, "?");
}

function refusalError(reason: string): string {
  return `Refused: ${reason}`;
}

function failureText(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "GitHub did not answer in time";
  }
  const message = error instanceof Error ? error.message : String(error);
  return redactText(`could not reach GitHub: ${message}`).slice(0, MAX_ERROR_CHARS);
}

/**
 * Asks GitHub to start `nightly.yml` with `{"ref":"main"}` and no `inputs` key.
 * Never rejects and never reads GitHub's response body.
 */
export async function sendNightlyDispatch(options: NightlySendOptions): Promise<SendResult> {
  const repo = options.toolRepo.split("/").map(encodeURIComponent).join("/");
  const url =
    `${options.githubApiBase ?? "https://api.github.com"}` +
    `/repos/${repo}/actions/workflows/${encodeURIComponent(NIGHTLY_WORKFLOW_FILE)}/dispatches`;
  try {
    const response = await (options.fetchFn ?? fetch)(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: bearerAuthorization(options.credential),
        "Content-Type": "application/json",
        "User-Agent": "holt",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ ref: NIGHTLY_REF }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DISPATCH_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    if (status === 204) {
      return { ok: true };
    }
    return {
      ok: false,
      kind: status >= 500 ? "uncertain" : "refused",
      status,
      error: `GitHub refused the request (${status})`,
    };
  } catch (error) {
    return { ok: false, kind: "uncertain", error: failureText(error) };
  }
}

/** The `nightly_dispatches` table. */
export class NightlyDispatchStore {
  onTimedOut: (row: NightlyDispatchRow) => void = () => undefined;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  /**
   * Records a nightly dispatch about to be sent. Returns undefined when one is
   * already active (enforced by the partial unique index).
   */
  insert(): NightlyDispatchDto | undefined {
    this.sweep();
    try {
      const result = this.db
        .prepare("INSERT INTO nightly_dispatches (dispatched_at, status) VALUES (?, 'dispatched')")
        .run(this.timestamp());
      return this.get(Number(result.lastInsertRowid));
    } catch (error) {
      if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        return undefined;
      }
      throw error;
    }
  }

  get(id: number): NightlyDispatchDto | undefined {
    return this.db.prepare(`SELECT ${COLUMNS} FROM nightly_dispatches WHERE id = ?`).get(id) as
      NightlyDispatchDto | undefined;
  }

  /** The currently active dispatch, if any. */
  unfinished(): NightlyDispatchRow | undefined {
    return this.db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM nightly_dispatches WHERE ${UNFINISHED} ORDER BY id LIMIT 1`,
      )
      .get() as NightlyDispatchRow | undefined;
  }

  /**
   * The active dispatch, or the most recent one finished within the last 24
   * hours. Only reads: timeouts are applied by `sweep()`.
   */
  current(): NightlyDispatchDto | null {
    const row = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM nightly_dispatches ` +
          `WHERE ${UNFINISHED} OR finished_at >= ? ` +
          "ORDER BY id DESC LIMIT 1",
      )
      .get(new Date(this.now() - NIGHTLY_HISTORY_MS).toISOString()) as
      NightlyDispatchDto | undefined;
    return row ?? null;
  }

  isClaimed(runId: number, byOtherThan: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM nightly_dispatches WHERE run_id = ? AND id <> ?")
        .get(runId, byOtherThan) !== undefined
    );
  }

  /** `seenActive` says GitHub has just shown the run queued or running. */
  setRun(
    id: number,
    run: Pick<WorkflowRun, "id" | "html_url">,
    running: boolean,
    syncing = false,
    seenActive = false,
    runAttempt = 1,
  ): NightlyDispatchRow | undefined {
    return this.db
      .prepare(
        "UPDATE nightly_dispatches SET run_id = ?, run_attempt = COALESCE(run_attempt, ?), run_url = ?, " +
          "status = CASE WHEN ? THEN 'running' ELSE status END, syncing = ?, " +
          "last_seen_active_at = COALESCE(?, last_seen_active_at) " +
          `WHERE id = ? AND ${UNFINISHED} RETURNING ${ROW_COLUMNS}`,
      )
      .get(
        run.id,
        runAttempt,
        run.html_url,
        running ? 1 : 0,
        syncing ? 1 : 0,
        seenActive ? this.timestamp() : null,
        id,
      ) as NightlyDispatchRow | undefined;
  }

  /** Adds a gate refusal learnt only after the same attempt of its dispatch had already failed. */
  addRefusal(runId: number, runAttempt: number, reason: string): void {
    this.db
      .prepare(
        "UPDATE nightly_dispatches SET refusal_reason = ?, error = ? " +
          "WHERE run_id = ? AND run_attempt = ? AND status = 'failed' AND refusal_reason IS NULL",
      )
      .run(cleanError(reason), cleanError(refusalError(reason)), runId, runAttempt);
  }

  finish(
    id: number,
    status: "succeeded" | "failed",
    error: string | null,
    refusalReason: string | null = null,
  ): NightlyDispatchRow | undefined {
    return this.db
      .prepare(
        "UPDATE nightly_dispatches SET status = ?, finished_at = ?, error = ?, " +
          "refusal_reason = ?, syncing = 0 " +
          `WHERE id = ? AND ${UNFINISHED} RETURNING ${ROW_COLUMNS}`,
      )
      .get(
        status,
        this.timestamp(),
        error === null ? null : cleanError(error),
        refusalReason === null ? null : cleanError(refusalReason),
        id,
      ) as NightlyDispatchRow | undefined;
  }

  sweep(): void {
    this.transaction(() => {
      const swept = this.db
        .prepare(
          "UPDATE nightly_dispatches SET status = 'timed_out', finished_at = ?, error = ? " +
            `WHERE ${UNFINISHED} AND syncing = 0 ` +
            "AND CASE WHEN run_id IS NULL THEN dispatched_at <= ? " +
            "ELSE COALESCE(last_seen_active_at, dispatched_at) <= ? END " +
            `RETURNING ${ROW_COLUMNS}`,
        )
        .all(
          this.timestamp(),
          NIGHTLY_TIMEOUT_ERROR,
          new Date(this.now() - NIGHTLY_TIMEOUT_MS).toISOString(),
          new Date(this.now() - NIGHTLY_RUN_TIMEOUT_MS).toISOString(),
        ) as NightlyDispatchRow[];
      for (const row of swept) {
        this.onTimedOut(row);
      }
    });
  }

  lastTimedOutBefore(id: number): string | null {
    const found = this.db
      .prepare(
        "SELECT MAX(finished_at) AS latest FROM nightly_dispatches " +
          "WHERE id < ? AND status = 'timed_out' AND run_id IS NULL",
      )
      .get(id) as { latest: string | null };
    return found.latest;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

export interface RunAgainContext {
  actor: string;
  peer?: string;
}

export type RunAgainOutcome =
  | { ok: true; status: 200; dispatch: NightlyDispatchDto }
  | { ok: false; status: 400 | 409 | 413 | 502 | 503; error: string };

export interface RunAgainDispatcherOptions extends Omit<
  NightlySendOptions,
  "credential" | "toolRepo"
> {
  /** `scout.tool_repo`, or undefined without Scout: then a run is refused. */
  toolRepo: string | undefined;
  store: NightlyDispatchStore;
  audit: AuditFn;
  credential: Secret | undefined;
  onDispatched?: () => void;
  logger?: { warn: (fields: object, message: string) => void };
}

class AuditUnavailable extends Error {}

export class RunAgainDispatcher {
  constructor(private readonly options: RunAgainDispatcherOptions) {}

  refuse(status: 400 | 413, error: string, context: RunAgainContext): RunAgainOutcome {
    return this.fail(context, "refused", status, error);
  }

  async dispatch(context: RunAgainContext): Promise<RunAgainOutcome> {
    const { credential, store, toolRepo } = this.options;
    if (toolRepo === undefined) {
      return this.fail(context, "refused", 503, SCOUT_NOT_CONNECTED_ERROR);
    }
    if (credential === undefined) {
      return this.fail(context, "error", 503, NO_CREDENTIAL_ERROR);
    }

    let started: NightlyDispatchDto | undefined;
    try {
      started = store.transaction(() => {
        const row = store.insert();
        if (row !== undefined && !this.recordStart(row.id, context)) {
          throw new AuditUnavailable();
        }
        return row;
      });
    } catch (error) {
      if (!(error instanceof AuditUnavailable)) {
        throw error;
      }
      return this.fail(context, "error", 503, NO_AUDIT_ERROR);
    }
    if (started === undefined) {
      return this.fail(context, "refused", 409, NIGHTLY_BUSY_ERROR);
    }

    const { id } = started;
    const sent = await sendNightlyDispatch({ ...this.options, toolRepo, credential });
    if (!sent.ok) {
      this.options.logger?.warn({ reason: sent.error }, "nightly dispatch failed");
      if (sent.kind === "refused") {
        store.finish(id, "failed", sent.error);
        return this.fail(context, "error", 502, sent.error, id, "failed");
      }
      // GitHub may have started the run, so keep the lock until it is matched or times out.
      this.options.onDispatched?.();
      const answer = sent.status === undefined ? UNCONFIRMED_ERROR : sent.error;
      return this.fail(context, "error", 502, answer, id, "dispatched", sent.error);
    }
    this.record("ok", context, id, "dispatched");
    this.options.onDispatched?.();
    return { ok: true, status: 200, dispatch: store.get(id)! };
  }

  private fail(
    context: RunAgainContext,
    result: AuditResult,
    status: 400 | 409 | 413 | 502 | 503,
    error: string,
    dispatchId?: number,
    dispatchStatus?: string,
    reason: string = error,
  ): RunAgainOutcome {
    this.record(result, context, dispatchId, dispatchStatus, reason);
    return { ok: false, status, error };
  }

  private recordStart(dispatchId: number, context: RunAgainContext): boolean {
    return this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "dispatch.nightly_start",
      target: this.options.toolRepo ?? "",
      result: "ok",
      detail: { dispatch_id: dispatchId },
    }).ok;
  }

  private record(
    result: AuditResult,
    context: RunAgainContext,
    dispatchId?: number,
    dispatchStatus?: string,
    reason?: string,
  ): boolean {
    return this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "dispatch.nightly",
      target: this.options.toolRepo ?? "",
      result,
      detail: {
        run_id: null,
        ...(dispatchId === undefined ? {} : { dispatch_id: dispatchId }),
        ...(dispatchStatus === undefined ? {} : { status: dispatchStatus }),
        ...(reason === undefined ? {} : { reason: auditText(reason, MAX_AUDIT_REASON_CHARS) }),
      },
    }).ok;
  }
}

export interface RunAgainTrackerOptions {
  store: NightlyDispatchStore;
  runs: Pick<RunsService, "onUpdate" | "pollNow" | "expectRuns">;
  sync: Pick<ScoutSyncService, "syncAfterCurrent">;
  toolRepo: string;
  audit: AuditFn;
  schedule?: Schedule;
  logger?: { warn: (fields: object, message: string) => void };
}

function recordLifecycle(
  audit: AuditFn,
  toolRepo: string,
  name: "dispatch.nightly_matched" | "dispatch.nightly_finished",
  row: NightlyDispatchRow,
): void {
  audit({
    actor: "system",
    peer: "local",
    action: name,
    target: toolRepo,
    result: name === "dispatch.nightly_matched" || row.status === "succeeded" ? "ok" : "error",
    detail: {
      dispatch_id: row.id,
      run_id: row.run_id,
      status: row.status,
      ...(row.error === null ? {} : { reason: auditText(row.error, MAX_AUDIT_REASON_CHARS) }),
    },
  });
}

function findNightlyRun(
  store: NightlyDispatchStore,
  row: NightlyDispatchRow,
  runs: readonly WorkflowRun[],
): WorkflowRun | undefined {
  if (row.run_id !== null) {
    return runs.find((run) => run.id === row.run_id);
  }
  const timedOutBefore = store.lastTimedOutBefore(row.id);
  const earliest = Math.max(
    Date.parse(row.dispatched_at) - MATCH_SLACK_MS,
    // GitHub gives `created_at` in whole seconds, so the cutoff is one too.
    timedOutBefore === null ? -Infinity : Math.floor(Date.parse(timedOutBefore) / 1000) * 1000,
  );
  return runs
    .filter(
      (run) =>
        run.event === "workflow_dispatch" &&
        Date.parse(run.created_at) >= earliest &&
        !store.isClaimed(run.id, row.id),
    )
    .sort(
      (left, right) =>
        Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id,
    )[0];
}

export class RunAgainTracker {
  private unsubscribe: (() => void) | undefined;
  private cancelTimer: (() => void) | undefined;
  private stopped = false;
  private readonly activeSyncs = new Set<number>();

  constructor(private readonly options: RunAgainTrackerOptions) {
    options.store.onTimedOut = (row) => {
      recordLifecycle(options.audit, options.toolRepo, "dispatch.nightly_finished", row);
    };
  }

  start(): void {
    if (this.unsubscribe !== undefined) {
      return;
    }
    this.stopped = false;
    const { runs } = this.options;
    runs.expectRuns(() => this.expectingRuns());
    this.unsubscribe = runs.onUpdate((snapshot, stale, attempts) => {
      this.apply(snapshot, stale, attempts);
    });
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  expect(): void {
    void this.options.runs.pollNow();
  }

  apply(
    snapshot: RunsResponse,
    stale?: ReadonlySet<WorkflowName>,
    attempts?: ReadonlyMap<number, number>,
  ): void {
    const { store, audit, toolRepo } = this.options;
    // After a failed poll the listed runs are old ones, which confirm nothing.
    const confirmed = stale?.has("nightly") !== true;
    const toSync: number[] = [];
    store.transaction(() => {
      const row = store.unfinished();
      if (row !== undefined) {
        if (row.syncing === 1) {
          if (!this.activeSyncs.has(row.id)) {
            toSync.push(row.id);
          }
        } else {
          const run = findNightlyRun(store, row, snapshot.workflows.nightly);
          if (run !== undefined) {
            const completed = run.status === "completed";
            const success = completed && run.conclusion === "success";
            const needsSync = success;
            const active = !completed && ACTIVE_STATUSES.has(run.status ?? "");
            const matched = store.setRun(
              row.id,
              run,
              needsSync || active,
              needsSync,
              active && confirmed,
              attempts?.get(run.id) ?? 1,
            )!;
            if (row.run_id === null) {
              recordLifecycle(audit, toolRepo, "dispatch.nightly_matched", matched);
            }
            if (needsSync) {
              toSync.push(row.id);
            } else if (completed) {
              const refusal = run.refusal_reason ?? null;
              const errorText =
                refusal !== null ? refusalError(refusal) : `workflow ${run.conclusion ?? "failed"}`;
              const finished = store.finish(row.id, "failed", errorText, refusal)!;
              recordLifecycle(audit, toolRepo, "dispatch.nightly_finished", finished);
            }
          }
        }
      }
      for (const run of snapshot.workflows.nightly) {
        if (run.refusal_reason) {
          store.addRefusal(run.id, attempts?.get(run.id) ?? 1, run.refusal_reason);
        }
      }
      store.sweep();
    });
    if (toSync.length > 0) {
      void this.finishAfterSync(toSync);
    }
  }

  private async finishAfterSync(ids: readonly number[]): Promise<void> {
    const { store, sync, audit, toolRepo, logger } = this.options;
    for (const id of ids) {
      this.activeSyncs.add(id);
    }
    try {
      await sync.syncAfterCurrent();
    } catch (error) {
      logger?.warn({ err: error }, "the sync after a nightly run failed");
    }
    try {
      if (!this.stopped) {
        store.transaction(() => {
          for (const id of ids) {
            const finished = store.finish(id, "succeeded", null, null);
            if (finished !== undefined) {
              recordLifecycle(audit, toolRepo, "dispatch.nightly_finished", finished);
            }
          }
        });
      }
    } catch (error) {
      logger?.warn({ err: error }, "the nightly dispatch could not be finished");
    } finally {
      for (const id of ids) {
        this.activeSyncs.delete(id);
      }
    }
  }

  private expectingRuns(): boolean {
    try {
      return this.unsubscribe !== undefined && this.options.store.unfinished() !== undefined;
    } catch (error) {
      this.options.logger?.warn({ err: error }, "the nightly dispatches could not be read");
      return false;
    }
  }

  private arm(): void {
    this.cancelTimer = (this.options.schedule ?? scheduleTimer)(() => {
      try {
        this.options.store.sweep();
      } catch (error) {
        this.options.logger?.warn({ err: error }, "the nightly dispatches could not be checked");
      }
      this.arm();
    }, SWEEP_INTERVAL_MS);
  }
}
