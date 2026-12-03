/**
 * The one piece of work allowed per project at a time. The clone is shared by
 * every item of a project, so two at once would work over each other.
 *
 * `SessionRegistry` is what the workspaces code asks; the agent sessions can
 * register in `ActiveWorkStore` under their own ids, or supply their own.
 *
 * A reservation whose `pair` GitHub did not confirm is held with its pending
 * action. It ends when that action fails or times out; this is looked at
 * whenever the registry is asked, so nothing has to be told of the outcome.
 */
import type { Db } from "../db.js";

export interface ActiveWork {
  id: string;
  key: string;
  repo: string;
}

export interface SessionRegistry {
  /** The work holding a project, reserved or active. Names are compared without case. */
  find(repo: string): ActiveWork | undefined;
  /** The work registered under an id, reserved or active. */
  findById(id: string): ActiveWork | undefined;
  /** Registers work that is active at once. False when the project, key or id is taken. */
  register(work: ActiveWork): boolean;
  /** Holds the project for work still starting. False when anything is taken. */
  reserve(work: ActiveWork): boolean;
  /** Makes a reservation active. False when it is no longer there. */
  commit(work: ActiveWork): boolean;
  /**
   * Keeps a reservation for as long as the pending action `pendingId` has not
   * failed or timed out. False when the reservation is no longer there.
   */
  holdUnconfirmed(work: ActiveWork, pendingId: number): boolean;
  /** Ends one session of one item, reserved or active, and returns it if it was still there. */
  release(key: string, id: string): ActiveWork | undefined;
}

/** The `active_work` table. */
export class ActiveWorkStore implements SessionRegistry {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  find(repo: string): ActiveWork | undefined {
    this.reconcile();
    return this.db
      .prepare("SELECT session_id AS id, key, repo FROM active_work WHERE repo = ?")
      .get(repo) as ActiveWork | undefined;
  }

  findById(id: string): ActiveWork | undefined {
    this.reconcile();
    return this.db
      .prepare("SELECT session_id AS id, key, repo FROM active_work WHERE session_id = ?")
      .get(id) as ActiveWork | undefined;
  }

  register(work: ActiveWork): boolean {
    return this.insert(work, "active");
  }

  reserve(work: ActiveWork): boolean {
    return this.insert(work, "reserved");
  }

  commit(work: ActiveWork): boolean {
    const result = this.db
      .prepare(
        "UPDATE active_work SET state = 'active', pending_id = NULL " +
          "WHERE key = ? AND session_id = ? AND state = 'reserved'",
      )
      .run(work.key, work.id);
    return result.changes === 1;
  }

  holdUnconfirmed(work: ActiveWork, pendingId: number): boolean {
    const result = this.db
      .prepare(
        "UPDATE active_work SET pending_id = ? " +
          "WHERE key = ? AND session_id = ? AND state = 'reserved'",
      )
      .run(String(pendingId), work.key, work.id);
    return result.changes === 1;
  }

  release(key: string, id: string): ActiveWork | undefined {
    return this.db
      .prepare(
        "DELETE FROM active_work WHERE key = ? AND session_id = ? " +
          "RETURNING session_id AS id, key, repo",
      )
      .get(key, id) as ActiveWork | undefined;
  }

  /** Ends the reservations whose unconfirmed `pair` did not happen after all. */
  private reconcile(): void {
    this.db
      .prepare(
        "DELETE FROM active_work WHERE state = 'reserved' AND EXISTS (" +
          "SELECT 1 FROM pending_actions WHERE id = CAST(active_work.pending_id AS INTEGER) " +
          "AND status IN ('failed', 'timed_out'))",
      )
      .run();
  }

  private insert(work: ActiveWork, state: "reserved" | "active"): boolean {
    this.reconcile();
    const result = this.db
      .prepare(
        "INSERT INTO active_work (repo, key, session_id, state, started_at) " +
          "VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(work.repo, work.key, work.id, state, new Date(this.now()).toISOString());
    return result.changes === 1;
  }
}
