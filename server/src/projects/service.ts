/**
 * What the owner does with projects: add one, rename it, take it off the list,
 * and look after its separate copies. Folders are made and deleted by `agentctl`
 * alone, as `agent`, and only by ids and repository names checked here.
 */
import { sanitizeRefName, type CopyState, type ProjectCopyDto } from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { SessionContext } from "../sessions/manager.js";
import { AgentctlError, type AgentctlRunner, type RemoveResult } from "../workspaces/agentctl.js";
import { WorkspaceError, type WorkspaceManager } from "../workspaces/manager.js";
import { cloneFolderName, isCloneOf } from "../workspaces/repo.js";
import type { ProjectRow } from "./store.js";

export type ProjectErrorStatus = 400 | 403 | 404 | 409 | 413 | 502 | 503;

export interface ProjectRefusal {
  ok: false;
  status: ProjectErrorStatus;
  error: string;
  /** The folder holds work that is only there: the owner may confirm and send it again. */
  unsaved?: true;
}
export type ProjectOutcome = { ok: true; project: ProjectRow } | ProjectRefusal;

export interface ProjectServiceOptions {
  db: Db;
  workspaces: WorkspaceManager;
  agentctl: Pick<AgentctlRunner, "workspaceStatus" | "removeFolder">;
  audit: AuditFn;
  logger?: { warn: (fields: object, message: string) => void };
}

type Ids = { project_id?: string; copy_id?: string };

export class ProjectService {
  constructor(private readonly options: ProjectServiceOptions) {}

  private get store() {
    return this.options.workspaces.projects;
  }

  list(): ProjectRow[] {
    return this.store.list();
  }

  /** Adds a repository, cloned if it is not yet, or an empty folder with a name. */
  async create(
    request: { repo: string } | { name: string },
    context: SessionContext,
  ): Promise<ProjectOutcome> {
    let project: ProjectRow;
    try {
      if ("repo" in request) {
        project = await this.options.workspaces.addRepository(request.repo);
      } else {
        project = this.store.addFolder(request.name);
        try {
          await this.options.workspaces.prepareFolder(project, project.dir, project.id);
        } catch (error) {
          this.store.forget(project.id);
          throw error;
        }
      }
    } catch (error) {
      return this.failed(error, context, {});
    }
    this.record("project.create", context, { project_id: project.id });
    return { ok: true, project };
  }

  rename(id: string, name: string, context: SessionContext): ProjectOutcome {
    const project = this.store.rename(id, name);
    if (project === undefined) return this.refuse(404, "no such project", context, {});
    this.record("project.rename", context, { project_id: id });
    return { ok: true, project };
  }

  /**
   * Takes a project off the list. Its folders stay, unless `deleteFiles`: then the
   * separate copies and the main folder are deleted, and what is only there needs
   * `confirmed`. Never while a chat runs in one of them.
   */
  async remove(
    id: string,
    { deleteFiles, confirmed }: { deleteFiles: boolean; confirmed: boolean },
    context: SessionContext,
  ): Promise<{ ok: true } | ProjectRefusal> {
    const ids = { project_id: id };
    const project = this.store.get(id);
    if (project === undefined) return this.refuse(404, "no such project", context, {});
    const { workspaces } = this.options;
    const locks = [project.dir, ...this.copyDirs(id)].map((dir) => ({
      dir,
      lock: workspaces.hold(dir),
    }));
    try {
      if (locks.some(({ dir, lock }) => lock.starting || workspaces.isBusy(dir))) {
        return this.refuse(409, "Stop the chats running in this project first.", context, ids);
      }
      if (deleteFiles) {
        const copies = this.store.copies(id);
        // Verify main clone origin and check all copies + main folder for unsaved work
        // BEFORE deleting any folder, so a refusal never leaves earlier copies destroyed.
        if (project.repo !== null) {
          const mainStatus = await this.options.agentctl.workspaceStatus(project.repo);
          if (mainStatus.exists && !isCloneOf(mainStatus.origin_url, project.repo)) {
            throw new WorkspaceError(
              409,
              `The folder ${cloneFolderName(project.repo)} is not a clone of ${project.repo}, so it was left alone.`,
            );
          }
          if (!confirmed && this.hasUnsavedWork(mainStatus)) {
            return this.kept("has_work", context, ids)!;
          }
          if (!confirmed) {
            for (const copy of copies) {
              const copyStatus = await this.options.agentctl.workspaceStatus(copy.id);
              if (this.hasUnsavedWork(copyStatus)) {
                return this.kept("has_work", context, ids)!;
              }
            }
          }
        }
        for (const copy of copies) {
          const refused = this.kept(await workspaces.removeCopy(copy.id, confirmed), context, ids);
          if (refused !== undefined) return refused;
        }
        const refused = this.kept(await this.removeMain(project, confirmed), context, ids);
        if (refused !== undefined) return refused;
      }
      this.store.remove(id);
    } catch (error) {
      return this.failed(error, context, ids);
    } finally {
      for (const { lock } of locks) lock.release();
    }
    this.record("project.remove", context, { ...ids, deleted_files: deleteFiles, confirmed });
    return { ok: true };
  }

  private hasUnsavedWork(status: Awaited<ReturnType<AgentctlRunner["workspaceStatus"]>>): boolean {
    return (
      status.exists &&
      (status.dirty ||
        status.unpushed_branches.length > 0 ||
        status.detached_unpushed === true ||
        status.stashed === true)
    );
  }

  private copyDirs(id: string): string[] {
    return this.store.copies(id).map((copy) => this.store.copyDir(copy.id));
  }

  private async removeMain(project: ProjectRow, confirmed: boolean): Promise<RemoveResult> {
    const { agentctl, workspaces } = this.options;
    const { repo } = project;
    return workspaces.inTurn(project.dir, async () => {
      if (repo !== null) {
        // `a__b/c` and `a/b__c` share a folder name: never the clone of another repository.
        const status = await agentctl.workspaceStatus(repo);
        if (status.exists && !isCloneOf(status.origin_url, repo)) {
          throw new WorkspaceError(
            409,
            `The folder ${cloneFolderName(repo)} is not a clone of ${repo}, so it was left alone.`,
          );
        }
      }
      const result = await agentctl.removeFolder(repo ?? project.id, confirmed);
      if (result === "deleted" && repo !== null) workspaces.forgetClone(repo);
      return result;
    });
  }

  /** Each separate copy with whether it holds work that is only there. */
  async copies(id: string): Promise<ProjectCopyDto[] | undefined> {
    if (this.store.get(id) === undefined) return undefined;
    const copies: ProjectCopyDto[] = [];
    // One at a time: each status walks a whole clone.
    for (const copy of this.store.copies(id)) {
      const dir = this.store.copyDir(copy.id);
      let state: CopyState = "unknown";
      let branch: string | null = null;
      try {
        const status = await this.options.agentctl.workspaceStatus(copy.id);
        branch = status.branch === null ? null : sanitizeRefName(status.branch);
        const unsaved =
          status.exists &&
          (status.dirty ||
            status.unpushed_branches.length > 0 ||
            status.detached_unpushed === true ||
            status.stashed === true);
        state = unsaved ? "unsaved" : "clean";
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a copy's state could not be read");
      }
      const session = this.options.db
        .prepare(
          "SELECT id FROM agent_sessions WHERE dir = ? COLLATE NOCASE AND parent_id IS NULL ORDER BY started_at DESC LIMIT 1",
        )
        .get(dir) as { id: string } | undefined;
      copies.push({
        id: copy.id,
        dir,
        created_at: copy.created_at,
        state,
        branch,
        session_id: session?.id ?? null,
        in_use: this.options.workspaces.isBusy(dir),
      });
    }
    return copies;
  }

  async deleteCopy(
    id: string,
    copyId: string,
    confirmed: boolean,
    context: SessionContext,
  ): Promise<{ ok: true } | ProjectRefusal> {
    if (
      this.store.get(id) === undefined ||
      !this.store.copies(id).some((copy) => copy.id === copyId)
    ) {
      return this.refuse(404, "no such copy", context, {});
    }
    const ids = { project_id: id, copy_id: copyId };
    const { workspaces } = this.options;
    const dir = this.store.copyDir(copyId);
    const lock = workspaces.hold(dir);
    try {
      if (lock.starting || workspaces.isBusy(dir)) {
        return this.refuse(409, "Stop the chat running in this copy first.", context, ids);
      }
      const refused = this.kept(await workspaces.removeCopy(copyId, confirmed), context, ids);
      if (refused !== undefined) return refused;
    } catch (error) {
      return this.failed(error, context, ids);
    } finally {
      lock.release();
    }
    this.record("project.copy_delete", context, { ...ids, confirmed });
    return { ok: true };
  }

  /** The refusal for a folder that was not deleted. */
  private kept(result: RemoveResult, context: SessionContext, ids: Ids) {
    if (result === "deleted") return undefined;
    if (result === "busy") {
      return this.refuse(
        409,
        "A chat is still shutting down there. Try again in a moment.",
        context,
        ids,
      );
    }
    const refusal = this.refuse(
      409,
      "There is work here that is not on GitHub. Deleting it cannot be undone.",
      context,
      ids,
    );
    return { ...refusal, unsaved: true as const };
  }

  private failed(error: unknown, context: SessionContext, ids: Ids): ProjectRefusal {
    if (error instanceof WorkspaceError) {
      return this.refuse(error.status, error.message, context, ids);
    }
    if (error instanceof AgentctlError) return this.refuse(502, error.message, context, ids);
    throw error;
  }

  /** Refuses a request and records it, without its text. */
  refuse(
    status: ProjectErrorStatus,
    error: string,
    context: SessionContext,
    ids: Ids = {},
  ): ProjectRefusal {
    this.options.audit({
      ...context,
      action: "project.refused",
      target: ids.copy_id ?? ids.project_id ?? "",
      result: status >= 500 ? "error" : "refused",
      detail: { ...ids, status },
    });
    return { ok: false, status, error };
  }

  private record(
    action: "project.create" | "project.rename" | "project.remove" | "project.copy_delete",
    context: SessionContext,
    detail: Ids & Readonly<Record<string, string | boolean>>,
  ): void {
    this.options.audit({
      ...context,
      action,
      target: detail.copy_id ?? detail.project_id ?? "",
      result: "ok",
      detail,
    });
  }
}
