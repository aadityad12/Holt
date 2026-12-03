/**
 * The one piece of work allowed per project at a time. The clone is shared by
 * every item of a project, so two at once would work over each other.
 *
 * `SessionRegistry` is what the workspaces code asks; the agent sessions can
 * register in `ActiveWorkStore` under their own ids, or supply their own.
 */
import type { Db } from "../db.js";

export interface ActiveWork {
  id: string;
  key: string;
  repo: string;
}

export interface SessionRegistry {
  /** The work active in a project, if any. Names are compared without case. */
  find(repo: string): ActiveWork | undefined;
  /** The work registered under an id, if any. */
  findById(id: string): ActiveWork | undefined;
  /** False when the project, the key or the id is taken. */
  register(work: ActiveWork): boolean;
  /** Ends one session of one item, and returns it if it was still there. */
  release(key: string, id: string): ActiveWork | undefined;
}

/** The `active_work` table. */
export class ActiveWorkStore implements SessionRegistry {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  find(repo: string): ActiveWork | undefined {
    return this.db
      .prepare("SELECT session_id AS id, key, repo FROM active_work WHERE repo = ?")
      .get(repo) as ActiveWork | undefined;
  }

  findById(id: string): ActiveWork | undefined {
    return this.db
      .prepare("SELECT session_id AS id, key, repo FROM active_work WHERE session_id = ?")
      .get(id) as ActiveWork | undefined;
  }

  register(work: ActiveWork): boolean {
    const result = this.db
      .prepare(
        "INSERT INTO active_work (repo, key, session_id, started_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT DO NOTHING",
      )
      .run(work.repo, work.key, work.id, new Date(this.now()).toISOString());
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
}
