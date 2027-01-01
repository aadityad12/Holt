/**
 * One reusable clone per project under `OSS_CONTRIB_DIR`, by the rules of the
 * `/contribute` skill, and the start and drop of work on an item. Holt never
 * writes inside a clone: `agentctl` makes it, as `agent`.
 *
 * A folder holds one piece of work at a time. When a project's main folder is
 * busy, the next one gets a separate copy: an ordinary clone of its own.
 */
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  sanitizeWorkspaceStatus,
  type AuditFinding,
  type WorkspaceStatus,
  type WorkspaceSummary,
} from "@holt/shared";
import type { AuditFn, AuditResult } from "../audit.js";
import type { Db } from "../db.js";
import { canonicalItemKey, isActKey } from "../dispatch/contract.js";
import type { ActionDispatcher, DispatchContext } from "../dispatch/dispatcher.js";
import { copyIdOf, ProjectStore, type ProjectRow } from "../projects/store.js";
import { redactText } from "../redact.js";
import type { ActiveWork, SessionRegistry } from "./active-work.js";
import {
  AgentctlError,
  type AgentctlRunner,
  type PullCommit,
  type RemoveResult,
} from "./agentctl.js";
import { auditClone } from "./audit-clone.js";
import { cloneFolderName, DEFAULT_CONTRIB_DIR, isCloneOf, isWorkspaceRepo } from "./repo.js";

/** The suggestion statuses `pair` accepts (`pair()` in oss-scout's `scout/act.py`). */
export const PAIRABLE_STATUSES: ReadonlySet<string> = new Set(["suggested", "ready", "approved"]);

const MAX_AUDIT_TEXT_CHARS = 140;
/** Safe in a message, an audit row and a tmux session name. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type WorkspaceErrorStatus = 400 | 409 | 413 | 502 | 503;

/** A refusal with the HTTP status it stands for. The message is safe to show. */
export class WorkspaceError extends Error {
  override readonly name: string = "WorkspaceError";

  constructor(
    readonly status: WorkspaceErrorStatus,
    message: string,
  ) {
    super(message);
  }
}

export function dirtyMessage(repo: string): string {
  return `The clone for ${repo} has uncommitted changes or an unpushed branch. Open the owner shell to deal with it.`;
}

function folderTaken(repo: string): WorkspaceError {
  return new WorkspaceError(409, `the clone folder of ${repo} belongs to another project`);
}

function notThisProject(repo: string): WorkspaceError {
  return new WorkspaceError(
    409,
    `The clone in the folder for ${repo} does not have that project as its origin. Open the owner shell to deal with it.`,
  );
}

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The folder as `agentctl` found it spelled, when that is `folder` in some case. */
function spelledOnDisk(status: WorkspaceStatus, folder: string): string | undefined {
  const name = status.dir_name;
  return name !== undefined && asciiLower(name) === asciiLower(folder) ? name : undefined;
}

/** Something is there, or that cannot be told. */
function mayBe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** The skill's "stop and ask" rule. */
export class WorkspaceDirtyError extends WorkspaceError {
  override readonly name = "WorkspaceDirtyError";

  constructor(repo: string) {
    super(409, dirtyMessage(repo));
  }
}

export interface WorkspaceRecord {
  repo: string;
  dir: string;
  created_at: string;
  last_used_at: string;
}

export interface Workspace {
  workspace: WorkspaceRecord;
  status: WorkspaceStatus;
}

export interface WorkRequest {
  /** `owner/repo#number`. */
  key: string;
  /** Who asked: from the session or the operating system, never from the request. */
  actor: string;
  peer?: string;
}

export interface StartWorkRequest extends WorkRequest {
  /** The `owner/repo` of `key`. */
  repo: string;
  /** The item's status in the synced data. */
  suggestionStatus: string;
  /** The item's own branch, which may hold unpushed commits. */
  expectedBranch?: string;
  /** The caller's own session id, such as an agent session's. Made here when absent. */
  sessionId?: string;
}

/** Something that has a folder while it starts. A chat without an item has no key. */
interface FolderHold {
  id: string;
  key: string | null;
}

/** Keeps new work out of a folder until `release` is called. */
export interface FolderLock {
  /** Work is on its way into the folder already. */
  starting: boolean;
  release: () => void;
}

/** What the owner shell checks. `plain`: a folder that need not be a clone. */
export interface CheckedFolder {
  repo: string;
  dir: string;
  plain?: true;
}

export type StartWorkOutcome =
  | ({ ok: true; session: ActiveWork; pair_dispatched: boolean } & Workspace)
  | { ok: false; status: WorkspaceErrorStatus; error: string; session?: FolderHold };

export type DropWorkOutcome =
  | { ok: true; released: ActiveWork | undefined }
  | { ok: false; status: WorkspaceErrorStatus; error: string };

export interface WorkspaceManagerOptions {
  db: Db;
  runner: AgentctlRunner;
  dispatcher: Pick<ActionDispatcher, "dispatchAction">;
  audit: AuditFn;
  sessions: SessionRegistry;
  /** Where the clones are. `agentctl` has this folder built in; tests change it. */
  contribDir?: string;
  now?: () => number;
  logger?: { warn: (fields: object, message: string) => void };
}

function repoOfKey(key: string): string {
  return key.slice(0, key.indexOf("#"));
}

function contextOf(request: WorkRequest): DispatchContext {
  return {
    actor: request.actor,
    ...(request.peer === undefined ? {} : { peer: request.peer }),
  };
}

function shortText(text: string): string {
  return redactText(text)
    .slice(0, MAX_AUDIT_TEXT_CHARS)
    .replace(/[^\x20-\x7e]/g, "?");
}

export class WorkspaceManager {
  private readonly contribDir: string;
  private readonly now: () => number;
  readonly projects: ProjectStore;
  /** Starts still running, by folder, so a second one cannot slip in before the first is registered. */
  private readonly starting = new Map<string, FolderHold>();
  /** Folders being cleaned up or removed, with how many hold each. */
  private readonly held = new Map<string, number>();
  /** The end of each folder's queue, by its path in lower case. */
  private readonly queues = new Map<string, Promise<void>>();
  private listing: Promise<WorkspaceSummary[]> | undefined;

  constructor(private readonly options: WorkspaceManagerOptions) {
    this.contribDir = options.contribDir ?? DEFAULT_CONTRIB_DIR;
    this.now = options.now ?? Date.now;
    this.projects = new ProjectStore(options.db, this.contribDir, this.now);
  }

  /** The main folder of a repository, where it is or where it will be. */
  private mainFolder(repo: string): string {
    // GitHub ignores case in names: another spelling must not make a second clone.
    return this.clone(repo)?.dir ?? join(this.contribDir, cloneFolderName(repo));
  }

  /** Work is active in the folder, or on its way into it. */
  isBusy(dir: string): boolean {
    return (
      this.starting.has(asciiLower(dir)) ||
      this.options.sessions.findByDir(dir) !== undefined ||
      this.projects.hasActiveSession(dir)
    );
  }

  /**
   * The folder for new work: the project's main folder, or a new separate copy
   * when that is busy or `copy` asks for one. It answers at once and must be claimed before anything is
   * awaited: by the caller's session row, in the same transaction, or by `starting`.
   */
  chooseFolder(project: Pick<ProjectRow, "repo" | "dir">, copy = false): string {
    const { repo } = project;
    const main = repo === null ? project.dir : this.mainFolder(repo);
    if (this.held.has(asciiLower(main))) {
      throw new WorkspaceError(
        409,
        `${repo ?? "this project"} is being cleaned up; try again shortly`,
      );
    }
    if (!copy && !this.isBusy(main)) return main;
    if (repo === null) {
      throw new WorkspaceError(
        409,
        "A chat is already running in this project. A project without a repository holds one running chat at a time.",
      );
    }
    return this.projects.copyDir(this.projects.addCopy(this.enlist(repo, main).id));
  }

  /** The project of a repository, on the list. Two repositories may share a folder name. */
  private enlist(repo: string, dir: string): ProjectRow {
    try {
      return this.projects.ensure(repo, dir);
    } catch (error) {
      if ((error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw folderTaken(repo);
      }
      throw error;
    }
  }

  /**
   * Makes the folder chosen for a chat ready: cloned, and the right repository.
   * Unlike work on an item, a chat may start among uncommitted changes. Returns
   * the folder as it is spelled on disk. A new copy is made at the commit of `pull`.
   */
  async prepareFolder(
    project: ProjectRow,
    dir: string,
    sessionId: string,
    pull?: PullCommit,
  ): Promise<string> {
    const { repo } = project;
    return this.whileStarting(dir, { id: sessionId, key: null }, () =>
      this.inTurn(dir, async () => {
        if (repo !== null) {
          return (await this.prepare(repo, dir, { anyState: true, pull })).workspace.dir;
        }
        await this.agentctl(() => this.options.runner.createFolder(project.id));
        return dir;
      }),
    );
  }

  private async whileStarting<T>(
    dir: string,
    hold: FolderHold,
    task: () => Promise<T>,
  ): Promise<T> {
    const slot = asciiLower(dir);
    this.starting.set(slot, hold);
    try {
      return await task();
    } finally {
      if (this.starting.get(slot) === hold) this.starting.delete(slot);
    }
  }

  /** Refuses new work in a folder until `release` is called, for what changes or deletes it. */
  hold(dir: string): FolderLock {
    const slot = asciiLower(dir);
    this.held.set(slot, (this.held.get(slot) ?? 0) + 1);
    let released = false;
    return {
      starting: this.starting.has(slot),
      release: () => {
        if (released) return;
        released = true;
        const left = (this.held.get(slot) ?? 1) - 1;
        if (left > 0) this.held.set(slot, left);
        else this.held.delete(slot);
      },
    };
  }

  /**
   * Deletes a separate copy, and forgets it once it is gone. Without `confirmed`
   * only when it holds no uncommitted and no unpushed work.
   */
  async removeCopy(copyId: string, confirmed = false): Promise<RemoveResult> {
    return this.inTurn(this.projects.copyDir(copyId), async () => {
      const result = await this.agentctl(() => this.options.runner.removeFolder(copyId, confirmed));
      if (result === "deleted") this.projects.dropCopy(copyId);
      return result;
    });
  }

  /** After a start that failed: its separate copy goes, unless there is work in it. */
  async discardCopy(dir: string): Promise<void> {
    const copyId = copyIdOf(dir);
    if (copyId === undefined) return;
    try {
      await this.removeCopy(copyId);
    } catch (error) {
      this.options.logger?.warn({ err: error }, "an unused copy could not be removed");
    }
  }

  /** Calls `agentctl`, with its failures as refusals. */
  private async agentctl<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof AgentctlError)) throw error;
      this.options.logger?.warn({ reason: error.message }, "agentctl failed");
      throw new WorkspaceError(502, error.message);
    }
  }

  /**
   * Makes sure the project is cloned, once, and that its clone is free to work
   * in: nothing uncommitted, and no unpushed branch but `expectedBranch`.
   * Throws WorkspaceError, or WorkspaceDirtyError for a clone that is not free.
   */
  async ensureWorkspace(requested: string, expectedBranch?: string): Promise<Workspace> {
    if (!isWorkspaceRepo(requested)) {
      throw new WorkspaceError(400, "bad repository name");
    }
    const dir = this.mainFolder(requested);
    return this.inTurn(dir, () => this.prepare(requested, dir, { expectedBranch }));
  }

  /** Clones a repository, if it is not yet, and puts it on the list of projects. */
  async addRepository(repo: string): Promise<ProjectRow> {
    if (!isWorkspaceRepo(repo)) {
      throw new WorkspaceError(400, "bad repository name");
    }
    const dir = this.mainFolder(repo);
    if (this.held.has(asciiLower(dir))) {
      throw new WorkspaceError(409, `${repo} is being cleaned up; try again shortly`);
    }
    return this.inTurn(dir, async () => {
      const { workspace } = await this.prepare(repo, dir, { anyState: true });
      return this.enlist(workspace.repo, workspace.dir);
    });
  }

  /**
   * Makes `target` a clone of the project, for a caller that already has its
   * turn: its main folder or a separate copy. `anyState` accepts a main folder
   * that is not free for work on an item.
   */
  private async prepare(
    requested: string,
    target: string,
    {
      expectedBranch,
      anyState = false,
      pull,
    }: {
      expectedBranch?: string | undefined;
      anyState?: boolean;
      pull?: PullCommit | undefined;
    },
  ): Promise<Workspace> {
    const known = this.options.db
      .prepare("SELECT repo FROM workspaces WHERE repo = ? COLLATE NOCASE")
      .get(requested) as { repo: string } | undefined;
    const repo = known?.repo ?? requested;
    const folder = cloneFolderName(repo);
    const dir = join(this.contribDir, folder);
    const copyId = copyIdOf(target);
    if (copyId !== undefined) {
      const status = await this.cloned(repo, copyId, () =>
        this.options.runner.cloneCopy(repo, copyId, ...(pull === undefined ? [] : [pull])),
      );
      const at = new Date(this.now()).toISOString();
      return {
        workspace: { repo, dir: target, created_at: at, last_used_at: at },
        status: sanitizeWorkspaceStatus(status),
      };
    }
    // `a__b/c` and `a/b__c` would share a folder.
    if (
      this.options.db
        .prepare("SELECT 1 FROM workspaces WHERE dir = ? AND repo <> ?")
        .get(dir, repo) !== undefined
    ) {
      throw folderTaken(repo);
    }
    const status = await this.cloned(repo, repo, () => this.options.runner.clone(repo));
    // A folder made by hand may be spelled in another case.
    const name = spelledOnDisk(status, folder);
    // Listed from now on, but not "used" when it is not free to work in.
    this.remember(repo, dir, name === undefined ? undefined : join(this.contribDir, name));
    if (
      !anyState &&
      (status.dirty || status.unpushed_branches.some((branch) => branch !== expectedBranch))
    ) {
      throw new WorkspaceDirtyError(repo);
    }
    return { workspace: this.touch(repo), status: sanitizeWorkspaceStatus(status) };
  }

  /** Clones and reads the state of what is there then, which must be this project. */
  private async cloned(
    repo: string,
    target: string,
    clone: () => Promise<unknown>,
  ): Promise<WorkspaceStatus> {
    const status = await this.agentctl(async () => {
      await clone();
      return this.options.runner.workspaceStatus(target);
    });
    if (!status.exists) {
      throw new WorkspaceError(502, `the clone for ${repo} is missing`);
    }
    // `a__b/c` and `a/b__c` share a folder name, and a clone Holt has no record
    // of may be either one: only its origin says which, so nothing is recorded
    // or sent for a clone of anything else.
    if (!isCloneOf(status.origin_url, repo)) {
      throw notThisProject(repo);
    }
    return status;
  }

  /**
   * Prepares a folder, reserves it, tells the scout (`pair`, for a
   * status it accepts) and then marks the work active. When any step is refused,
   * nothing stays reserved or active. The one exception is a `pair` GitHub did
   * not confirm: the folder stays reserved, as `session` in the outcome says,
   * until that pending action fails or times out, or the item is dropped.
   */
  async startWork(request: StartWorkRequest): Promise<StartWorkOutcome> {
    const { key, repo } = request;
    if (!isActKey(key)) {
      return this.refuseStart(request, 400, "bad key");
    }
    if (!isWorkspaceRepo(repo) || repoOfKey(key) !== repo) {
      return this.refuseStart(request, 400, "the key is not an item of that repository");
    }
    const held = this.startingOf(key) ?? this.options.sessions.findByKey(key);
    if (held !== undefined) {
      return this.refuseActive(request, held);
    }
    const id = request.sessionId ?? `work-${randomBytes(4).toString("hex")}`;
    if (!SESSION_ID.test(id)) {
      return this.refuseStart(request, 400, "bad session id");
    }
    // Checked now: after `pair` is sent it would be too late to refuse.
    if (
      this.options.sessions.findById(id) !== undefined ||
      [...this.starting.values()].some((work) => work.id === id)
    ) {
      return this.refuseStart(request, 409, `session id ${id} is already in use`);
    }
    let dir: string;
    try {
      dir = this.chooseFolder({ repo, dir: "" });
    } catch (error) {
      if (!(error instanceof WorkspaceError)) throw error;
      return this.refuseStart(request, error.status, error.message);
    }
    return this.whileStarting(dir, { id, key }, async () => {
      try {
        return await this.inTurn(dir, () => this.begin(request, { id, key, repo, dir }));
      } finally {
        // Not when the work goes on, or its `pair` is still unconfirmed.
        if (this.options.sessions.findById(id) === undefined) await this.discardCopy(dir);
      }
    });
  }

  /** The start still running for an item, however its key is spelled. */
  private startingOf(key: string): FolderHold | undefined {
    const wanted = canonicalItemKey(key);
    return [...this.starting.values()].find(
      (hold) => hold.key !== null && canonicalItemKey(hold.key) === wanted,
    );
  }

  private async begin(request: StartWorkRequest, chosen: ActiveWork): Promise<StartWorkOutcome> {
    const { key, repo, suggestionStatus, expectedBranch } = request;
    let prepared: Workspace;
    try {
      prepared = await this.prepare(repo, chosen.dir, { expectedBranch });
    } catch (error) {
      if (!(error instanceof WorkspaceError)) {
        throw error;
      }
      return this.refuseStart(request, error.status, error.message);
    }
    const session: ActiveWork = { ...chosen, dir: prepared.workspace.dir };
    const pair = PAIRABLE_STATUSES.has(suggestionStatus);
    // Held before `pair` is sent: other code can register work meanwhile, and a
    // crash after the scout was told must not leave the folder looking free.
    if (!this.options.sessions.reserve(session)) {
      const { sessions } = this.options;
      const taken = sessions.findByKey(key) ?? sessions.findByDir(session.dir);
      if (taken !== undefined) {
        return this.refuseActive(request, taken);
      }
      const error =
        sessions.findById(session.id) === undefined
          ? `another session is active in the folder of ${repo}`
          : `session id ${session.id} is already in use`;
      return this.refuseStart(request, 409, error);
    }
    let committed = false;
    let held = false;
    try {
      if (pair) {
        const sent = await this.options.dispatcher.dispatchAction(
          { key, action: "pair" },
          {
            ...contextOf(request),
            // Link the reservation to the pending row in the same pre-send
            // SQLite transaction so a crash mid-request still reconciles.
            onPendingCreated: (pendingId) => {
              this.options.sessions.holdUnconfirmed(session, pendingId);
            },
          },
        );
        if (!sent.ok) {
          // GitHub may be running an unconfirmed `pair`: the folder stays held.
          if (sent.pendingId !== undefined) {
            held = this.options.sessions.holdUnconfirmed(session, sent.pendingId);
          }
          const refused = this.refuseStart(request, sent.status, sent.error);
          return held ? { ...refused, session } : refused;
        }
      }
      committed = this.options.sessions.commit(session);
      if (!committed) {
        return this.refuseStart(request, 409, "the start of this item was cancelled");
      }
    } finally {
      if (!committed && !held) {
        this.options.sessions.release(session.key, session.id);
      }
    }
    this.record("workspace.start", request, "ok", {
      session_id: session.id,
      pair_dispatched: pair,
    });
    return { ok: true, session, pair_dispatched: pair, ...prepared };
  }

  /**
   * Gives an item up: tells the scout (`unpair`) and ends its active work. When
   * the dispatch is refused the work stays active, so it can be dropped again.
   * The clone is left as it is.
   */
  async dropWork(request: WorkRequest): Promise<DropWorkOutcome> {
    const { key } = request;
    if (!isActKey(key)) {
      this.record("workspace.drop", request, "refused", { reason: "bad key" });
      return { ok: false, status: 400, error: "bad key" };
    }
    if (this.startingOf(key) !== undefined) {
      const error = `work is still starting on ${key}; try again in a moment`;
      this.record("workspace.drop", request, "refused", { reason: shortText(error) });
      return { ok: false, status: 409, error };
    }
    const dir = this.options.sessions.findByKey(key)?.dir ?? this.mainFolder(repoOfKey(key));
    return this.inTurn(dir, () => this.end(request));
  }

  private async end(request: WorkRequest): Promise<DropWorkOutcome> {
    const { key } = request;
    // Read before the dispatch: work registered while it runs is not this drop's to end.
    const dropped = this.options.sessions.findByKey(key);
    // The key is sent as the work was started with it, however it is spelled now.
    const sent = await this.options.dispatcher.dispatchAction(
      { key: dropped?.key ?? key, action: "unpair" },
      contextOf(request),
    );
    if (!sent.ok) {
      const result = sent.status === 502 || sent.status === 503 ? "error" : "refused";
      this.record("workspace.drop", request, result, { reason: shortText(sent.error) });
      return { ok: false, status: sent.status, error: sent.error };
    }
    const released =
      dropped === undefined ? undefined : this.options.sessions.release(dropped.key, dropped.id);
    this.record("workspace.drop", request, "ok", {
      ...(released === undefined ? {} : { session_id: released.id }),
    });
    return { ok: true, released };
  }

  /** The recorded clone of one project, or undefined when Holt has none. */
  clone(repo: string): WorkspaceRecord | undefined {
    return this.options.db
      .prepare(
        "SELECT repo, dir, created_at, last_used_at FROM workspaces WHERE repo = ? COLLATE NOCASE",
      )
      .get(repo) as WorkspaceRecord | undefined;
  }

  /**
   * Every folder an agent may have worked in: the recorded clones, and the
   * copies and plain project folders that are there now.
   */
  clones(): CheckedFolder[] {
    const main = this.options.db
      .prepare("SELECT repo, dir FROM workspaces ORDER BY repo")
      .all() as CheckedFolder[];
    // Named by its id: the owner's name for it is not a repository.
    const plain = this.projects
      .plainFolders()
      .map(({ id, dir }): CheckedFolder => ({ repo: id, dir, plain: true }));
    return [...main, ...[...this.projects.allCopies(), ...plain].filter(({ dir }) => mayBe(dir))];
  }

  /** After its folder is gone. */
  forgetClone(repo: string): void {
    this.options.db.prepare("DELETE FROM workspaces WHERE repo = ? COLLATE NOCASE").run(repo);
  }

  /**
   * Every project Holt has a clone of, with its state now. Calls made while one
   * is running share its answer: each status walks a whole clone.
   */
  listWorkspaces(): Promise<WorkspaceSummary[]> {
    this.listing ??= this.readWorkspaces().finally(() => {
      this.listing = undefined;
    });
    return this.listing;
  }

  private async readWorkspaces(): Promise<WorkspaceSummary[]> {
    const rows = this.options.db
      .prepare("SELECT repo, dir, created_at, last_used_at FROM workspaces ORDER BY repo")
      .all() as WorkspaceRecord[];
    const summaries: WorkspaceSummary[] = [];
    // One at a time: each walks a whole clone.
    for (const row of rows) {
      let status: WorkspaceStatus | null = null;
      try {
        status = await this.options.runner.workspaceStatus(row.repo);
      } catch (error) {
        this.options.logger?.warn({ err: error }, "a workspace status could not be read");
      }
      // A folder renamed only in case is listed and checked as it is now.
      const name = status?.exists ? spelledOnDisk(status, basename(row.dir)) : undefined;
      const dir = name === undefined ? row.dir : join(dirname(row.dir), name);
      if (dir !== row.dir) {
        await this.respell(row.repo, dir);
      }
      const active = this.options.sessions.findByDir(dir);
      summaries.push({
        ...row,
        dir,
        status: status === null ? null : sanitizeWorkspaceStatus(status),
        active_session: active === undefined ? null : { id: active.id, key: active.key },
        size_kb: status?.size_kb ?? null,
        audit_findings: await this.findings({ ...row, dir }),
      });
    }
    return summaries;
  }

  /**
   * Records the folder's spelling, in its turn. A listing does not wait for a
   * start already running in that folder, which may take minutes.
   */
  private async respell(repo: string, dir: string): Promise<void> {
    const busy = this.queues.has(asciiLower(dir));
    const done = this.inTurn(dir, async () => {
      this.options.db.transaction(() => {
        this.options.db.prepare("UPDATE workspaces SET dir = ? WHERE repo = ?").run(dir, repo);
        this.options.db.prepare("UPDATE projects SET dir = ? WHERE repo = ?").run(dir, repo);
      })();
    }).catch((error: unknown) => {
      this.options.logger?.warn({ err: error }, "a workspace folder could not be recorded");
    });
    if (!busy) await done;
  }

  /** null when this process cannot read the clone, which is not the same as clean. */
  private async findings({ dir, repo }: WorkspaceRecord): Promise<AuditFinding[] | null> {
    try {
      await readdir(dir);
    } catch {
      return null;
    }
    try {
      return (await auditClone(dir, { expectedRepo: repo })).findings;
    } catch (error) {
      this.options.logger?.warn({ err: error }, "a workspace could not be audited");
      return null;
    }
  }

  /**
   * Runs `task` after everything queued before it for the same folder, so two
   * never work on one clone or one reservation at once.
   */
  async inTurn<T>(dir: string, task: () => Promise<T>): Promise<T> {
    const slot = asciiLower(dir);
    const run = (this.queues.get(slot) ?? Promise.resolve()).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(slot, tail);
    try {
      return await run;
    } finally {
      if (this.queues.get(slot) === tail) this.queues.delete(slot);
    }
  }

  /**
   * Records a clone once, and puts its project on the list. Its folder changes after that only to `onDisk`, the
   * spelling agentctl found.
   */
  private remember(repo: string, dir: string, onDisk: string | undefined): void {
    const at = new Date(this.now()).toISOString();
    const again = onDisk === undefined ? "DO NOTHING" : "DO UPDATE SET dir = excluded.dir";
    try {
      this.options.db.transaction(() => {
        this.options.db
          .prepare(
            "INSERT INTO workspaces (repo, dir, created_at, last_used_at) VALUES (?, ?, ?, ?) " +
              `ON CONFLICT (repo) ${again}`,
          )
          .run(repo, onDisk ?? dir, at, at);
        this.enlist(repo, this.mainFolder(repo));
      })();
    } catch (error) {
      if ((error as { code?: unknown }).code !== "SQLITE_CONSTRAINT_UNIQUE") {
        throw error;
      }
      throw folderTaken(repo);
    }
  }

  private touch(repo: string): WorkspaceRecord {
    return this.options.db
      .prepare(
        "UPDATE workspaces SET last_used_at = ? WHERE repo = ? " +
          "RETURNING repo, dir, created_at, last_used_at",
      )
      .get(new Date(this.now()).toISOString(), repo) as WorkspaceRecord;
  }

  private refuseActive(request: StartWorkRequest, held: FolderHold): StartWorkOutcome {
    const error = `${held.key} already has an active session: ${held.id}`;
    return { ...this.refuseStart(request, 409, error), session: held };
  }

  private refuseStart(
    request: StartWorkRequest,
    status: WorkspaceErrorStatus,
    error: string,
  ): StartWorkOutcome & { ok: false } {
    const result = status === 502 || status === 503 ? "error" : "refused";
    this.record("workspace.refused", request, result, { reason: shortText(error), status });
    return { ok: false, status, error };
  }

  private record(
    action: "workspace.start" | "workspace.refused" | "workspace.drop",
    request: WorkRequest,
    result: AuditResult,
    detail: Readonly<Record<string, unknown>>,
  ): void {
    const key = shortText(typeof request.key === "string" ? request.key : "");
    this.options.audit({
      ...contextOf(request),
      action,
      target: key,
      result,
      detail: { key, ...detail },
    });
  }
}
