/**
 * The projects and their separate copies, as the database has them. A project is a
 * folder that holds many chats; nothing here reads or changes a folder.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Db } from "../db.js";

export interface ProjectRow {
  id: string;
  name: string;
  repo: string | null;
  dir: string;
  created_at: string;
}

export interface CopyRow {
  id: string;
  project_id: string;
  created_at: string;
}

const COLUMNS = "id, name, repo, dir, created_at";

/** True for the folder of a separate copy, by its name alone. */
export function copyIdOf(dir: string): string | undefined {
  return /\/(copy-[0-9a-f]{8})$/.exec(dir)?.[1];
}

export class ProjectStore {
  constructor(
    private readonly db: Db,
    private readonly contribDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** The projects on the list, by name. */
  list(): ProjectRow[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM projects WHERE removed_at IS NULL ORDER BY name COLLATE NOCASE, id`,
      )
      .all() as ProjectRow[];
  }

  /** A project on the list. */
  get(id: string): ProjectRow | undefined {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM projects WHERE id = ? AND removed_at IS NULL`)
      .get(id) as ProjectRow | undefined;
  }

  /** The folders with no repository, also of projects taken off the list. */
  plainFolders(): ProjectRow[] {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM projects WHERE repo IS NULL ORDER BY id`)
      .all() as ProjectRow[];
  }

  /** The project of a repository, made or put back on the list, with its folder as it is now. */
  ensure(repo: string, dir: string): ProjectRow {
    return this.db
      .prepare(
        "INSERT INTO projects (id, name, repo, dir, created_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo) DO UPDATE SET dir = excluded.dir, removed_at = NULL " +
          `RETURNING ${COLUMNS}`,
      )
      .get(this.newId("project"), repo, repo, dir, this.at()) as ProjectRow;
  }

  /** A project that is only a folder, named by its id: the owner's text is never a path. */
  addFolder(name: string): ProjectRow {
    const id = this.newId("project");
    return this.db
      .prepare(
        `INSERT INTO projects (id, name, dir, created_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`,
      )
      .get(id, name, join(this.contribDir, id), this.at()) as ProjectRow;
  }

  /** Undoes `addFolder` when the folder could not be made. */
  forget(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  rename(id: string, name: string): ProjectRow | undefined {
    return this.db
      .prepare(
        `UPDATE projects SET name = ? WHERE id = ? AND removed_at IS NULL RETURNING ${COLUMNS}`,
      )
      .get(name, id) as ProjectRow | undefined;
  }

  /** Its notes go with it: added again, it starts without them. */
  remove(id: string): void {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE projects SET removed_at = ? WHERE id = ? AND removed_at IS NULL")
        .run(this.at(), id);
      this.db.prepare("DELETE FROM context_notes WHERE scope = ?").run(`project/${id}`);
    })();
  }

  copies(projectId: string): CopyRow[] {
    return this.db
      .prepare("SELECT * FROM project_copies WHERE project_id = ? ORDER BY created_at, id")
      .all(projectId) as CopyRow[];
  }

  /** Every copy with its repository, also of projects taken off the list. */
  allCopies(): { repo: string; dir: string }[] {
    const rows = this.db
      .prepare(
        "SELECT c.id, p.repo FROM project_copies c JOIN projects p ON p.id = c.project_id " +
          "WHERE p.repo IS NOT NULL ORDER BY p.repo, c.id",
      )
      .all() as { id: string; repo: string }[];
    return rows.map(({ id, repo }) => ({ repo, dir: this.copyDir(id) }));
  }

  copyDir(id: string): string {
    return join(this.contribDir, id);
  }

  /** Records a copy before its folder is made, so none is left without a record. */
  addCopy(projectId: string): string {
    const id = this.newId("copy");
    this.db
      .prepare("INSERT INTO project_copies (id, project_id, created_at) VALUES (?, ?, ?)")
      .run(id, projectId, this.at());
    return id;
  }

  /** Once its folder is gone. */
  dropCopy(id: string): void {
    this.db.prepare("DELETE FROM project_copies WHERE id = ?").run(id);
  }

  /** An active session works in the folder. */
  hasActiveSession(dir: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM agent_sessions WHERE dir = ? COLLATE NOCASE " +
            "AND status IN ('pending_attach', 'starting', 'running', 'waiting')",
        )
        .get(dir) !== undefined
    );
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  private newId(kind: "project" | "copy"): string {
    const table = kind === "copy" ? "project_copies" : "projects";
    for (;;) {
      const id = `${kind}-${randomBytes(4).toString("hex")}`;
      if (this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) === undefined) return id;
    }
  }
}
