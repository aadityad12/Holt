/**
 * Clean up one finished session: refuse while work is still only on this
 * machine, then archive a redacted transcript, switch a clean clone back to
 * its default branch, and leave every branch and the clone in place.
 *
 * Nothing here runs `git push`, `git branch -D`, `git clean`, or `rm -r` on a
 * project's main clone. The only git command is `agentctl switch-default`, and
 * only when the tree is clean, HEAD is on a branch and no other session holds
 * the folder. A separate copy is deleted instead, through `agentctl
 * folder-remove`, which refuses while it holds uncommitted or unpushed work.
 *
 * A forced clean up goes on past a step that fails and records it, in the
 * history row and in `cleanup.forced`: what runs as `agent` cannot brick it.
 *
 * `revokeHookToken` is the optional hook for issue #18: when a session has a
 * hook token, cleanup revokes it. With no revoker, that step is skipped.
 */
import { rm } from "node:fs/promises";
import {
  ACTIVE_SESSION_STATUSES,
  DEFAULT_TASK_KINDS,
  formatAttachmentSize,
  type CleanupRequest,
  isActiveSessionStatus,
  slugOfKey,
  type HistoryEntryDto,
  type SessionStatus,
  type WorkspaceStatus,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { ChatAttachmentService } from "../chat/attachments.js";
import { ChatStore } from "../chat/store.js";
import type { Db } from "../db.js";
import type { ActionDispatcher } from "../dispatch/dispatcher.js";
import { evaluationName } from "../eval/fields.js";
import { redactText } from "../redact.js";
import { copyIdOf } from "../projects/store.js";
import type { AgentctlRunner } from "../workspaces/agentctl.js";
import type { WorkspaceManager } from "../workspaces/manager.js";
import { writeTranscriptArchive } from "./archive.js";
import type { HistoryInsert, HistoryStore } from "./history.js";
import { redactTranscript } from "./redact-transcript.js";
import type { BriefingExporter } from "./briefing.js";
import {
  statusTarget,
  type SessionContext,
  type SessionErrorStatus,
  type SessionManager,
} from "./manager.js";
import type { SessionRunner } from "./runner.js";

/** A pull request from the scout's synced data. */
export interface ScoutPullRequest {
  repo: string;
  number: number;
  status: string;
  branch: string | null;
  /** The item the scout files it under, when it names one. */
  key?: string | undefined;
}

/**
 * A pull request in one of these is still in play: cleanup refuses, and never
 * sends `unpair` for its item.
 */
const LIVE_PR_STATUSES: ReadonlySet<string> = new Set(["open", "submitted"]);

const MAX_REASON = 300;
const MAX_WARNING = 120;
/** Keeps the audit `detail` under its cap. */
const MAX_AUDIT_WARNINGS = 400;

export type CleanupOutcome =
  { ok: true; history: HistoryEntryDto } | { ok: false; status: SessionErrorStatus; error: string };

/** Revokes the per-session hook token from issue #18, when that issue is wired in. */
export type HookTokenRevoker = (sessionId: string) => Promise<void>;

interface SessionRow {
  id: string;
  key: string;
  slug: string;
  repo: string;
  mode: HistoryEntryDto["mode"];
  provider: string;
  kind: string;
  status: SessionStatus;
  dir: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  initial_workspace_status: string | null;
  task_kind: string | null;
  project_id: string | null;
  project_repo: string | null;
  parent_id: string | null;
}

type CleanupRow =
  | (SessionRow & { title: null })
  | (Omit<SessionRow, "key" | "slug" | "repo"> & {
      key: null;
      slug: null;
      repo: null;
      title: string;
    });

type StatusReport = WorkspaceStatus & { dirty_paths?: readonly string[] };

interface PerformOptions {
  force: boolean;
  deleteFiles: boolean;
  testsResult: CleanupRequest["tests_result"];
  taskKind: CleanupRequest["task_kind"];
  /** Another active session holds the folder or the item: leave both alone. */
  shared: boolean;
  /** The tmux session of an exited session may still hold a dead pane. */
  stopTmux: boolean;
  warnings: string[];
}

export interface SessionCleanupOptions {
  db: Db;
  history: HistoryStore;
  manager: Pick<SessionManager, "stop" | "hold">;
  /** Deletes separate copies and forgets them. */
  workspaces: Pick<WorkspaceManager, "removeCopy" | "hold">;
  agentctl: Pick<
    AgentctlRunner,
    "workspaceStatus" | "switchDefault" | "deleteScratch" | "deleteAttachments"
  >;
  attachments?: Pick<ChatAttachmentService, "deleteSessionAttachments" | "hasSessionAttachments">;
  runner: Pick<SessionRunner, "exportTranscript" | "deleteTranscript" | "stop">;
  pending: { hasUnfinished(key: string): boolean };
  scout: {
    item(slug: string): Record<string, unknown> | undefined;
    /** Undefined until a snapshot of the scout data has been read. */
    pullRequests(): readonly ScoutPullRequest[] | undefined;
    /** The status of the item's `in_flight` row, which is where a submitting one is. */
    inFlightStatus(slug: string): string | undefined;
  };
  dispatcher: Pick<ActionDispatcher, "dispatchAction">;
  exporter: Pick<BriefingExporter, "discard">;
  audit: AuditFn;
  archiveDir: string;
  taskKinds?: readonly string[];
  onCleaned?: (sessionId: string) => void;
  /** Whether a chat left something running. Its folder may not go while it runs. */
  hasWork?: (id: string) => boolean;
  /** Optional. Issue #18 sets this so cleanup revokes the session's hook token. */
  revokeHookToken?: HookTokenRevoker;
  now?: () => number;
}

function plain(text: string): string {
  return redactText(text)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_REASON);
}

function messageOf(error: unknown): string {
  return plain(error instanceof Error ? error.message : String(error));
}

function warning(what: string, error: unknown): string {
  return `${what}: ${messageOf(error)}`.slice(0, MAX_WARNING);
}

function issueNumber(key: string): number | undefined {
  const raw = key.slice(key.indexOf("#") + 1);
  if (!/^[0-9]+$/.test(raw)) {
    return undefined;
  }
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : undefined;
}

function sameText(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * The live pull request about this item: the same repo and number, the same
 * item key, or one of the session's branches.
 */
function livePullRequest(
  key: string,
  repo: string,
  branches: readonly string[],
  prs: readonly ScoutPullRequest[],
): ScoutPullRequest | undefined {
  const number = issueNumber(key);
  return prs.find(
    (pr) =>
      LIVE_PR_STATUSES.has(pr.status.toLowerCase()) &&
      ((pr.key !== undefined && sameText(pr.key, key)) ||
        (sameText(pr.repo, repo) &&
          (pr.number === number || (pr.branch !== null && branches.includes(pr.branch))))),
  );
}

/** The branch HEAD is on now, and the one recorded for the session. */
function sessionBranches(row: SessionRow, status: StatusReport): string[] {
  const branches = status.branch === null ? [] : [status.branch];
  let recorded: unknown;
  try {
    recorded = (JSON.parse(row.initial_workspace_status ?? "null") as { branch?: unknown } | null)
      ?.branch;
  } catch {
    recorded = undefined;
  }
  // Every session starts somewhere: the default branch says nothing about it.
  if (typeof recorded === "string" && recorded !== status.default_branch) {
    branches.push(recorded);
  }
  return branches;
}

/**
 * Why cleanup must refuse for an open pull request or a suggestion that is
 * still `submitting`. Undefined when neither applies.
 */
export function openWorkReason(
  key: string,
  repo: string,
  branches: readonly string[],
  suggestionStatus: string,
  prs: readonly ScoutPullRequest[],
): string | undefined {
  if (suggestionStatus === "submitting") {
    return "the suggestion is still submitting";
  }
  const pr = livePullRequest(key, repo, branches, prs);
  if (pr === undefined) {
    return undefined;
  }
  if (pr.branch !== null && branches.includes(pr.branch)) {
    return `an open pull request on branch ${plain(pr.branch)} is in the scout data`;
  }
  return `an open pull request for ${plain(repo)}#${pr.number} is in the scout data`;
}

function dirtyReason(repo: string, paths: readonly string[]): string {
  const names = paths.filter((path) => path !== "").slice(0, 8);
  if (names.length === 0) {
    return `the clone for ${plain(repo)} has uncommitted files`;
  }
  const extra = paths.length > names.length ? ` and ${paths.length - names.length} more` : "";
  return `the clone for ${plain(repo)} has uncommitted files: ${names.map(plain).join(", ")}${extra}`;
}

export class SessionCleanup {
  private readonly cleaning = new Set<string>();
  private readonly now: () => number;
  private readonly revokeHookToken: HookTokenRevoker;

  constructor(private readonly options: SessionCleanupOptions) {
    this.now = options.now ?? Date.now;
    this.revokeHookToken = options.revokeHookToken ?? (async () => undefined);
  }

  async run(id: string, request: CleanupRequest, context: SessionContext): Promise<CleanupOutcome> {
    const row = this.row(id);
    if (row === undefined) {
      return { ok: false, status: 404, error: "no such session" };
    }
    if (row.parent_id !== null)
      return this.refuse(
        row,
        context,
        409,
        "a helper is cleaned up with the chat that started it",
        request.force === true,
      );
    if (this.cleaning.has(id))
      return this.refuse(
        row,
        context,
        409,
        "cleanup is already in progress",
        request.force === true,
      );
    if (this.options.hasWork?.(id) === true)
      return this.refuse(
        row,
        context,
        409,
        "something this chat started is still running: stop it first",
        request.force === true,
      );
    this.cleaning.add(id);
    try {
      return await (row.key === null
        ? this.archiveGeneral(row, request, context)
        : this.runLocked(row, request, context));
    } finally {
      this.cleaning.delete(id);
    }
  }

  private async runLocked(
    row: SessionRow,
    request: CleanupRequest,
    context: SessionContext,
  ): Promise<CleanupOutcome> {
    const id = row.id;
    const force = request.force === true;
    if (request.deleteFiles === true && row.kind !== "chat") {
      return this.refuse(row, context, 400, "file deletion applies only to chats");
    }
    if (this.options.history.has(id)) {
      return this.refuse(row, context, 409, "this session was cleaned up already", force);
    }
    if (force && request.confirmKey !== row.key) {
      return this.refuse(row, context, 400, "type the item's exact key to force clean up", true);
    }

    const rawTaskKind = request.task_kind;
    let taskKind: string | undefined;
    if (rawTaskKind === undefined) {
      taskKind = row.task_kind ?? undefined;
    } else if (rawTaskKind === null) {
      taskKind = undefined;
    } else if (
      !evaluationName.safeParse(rawTaskKind).success ||
      !(this.options.taskKinds ?? DEFAULT_TASK_KINDS).includes(rawTaskKind)
    ) {
      return this.refuse(row, context, 400, "choose a configured task kind", force);
    } else {
      taskKind = rawTaskKind;
    }

    let current = row;
    const wasActive = isActiveSessionStatus(current.status);
    if (wasActive) {
      if (!force && request.stopFirst !== true) {
        return this.refuse(
          current,
          context,
          409,
          "the session is still running; stop it first or choose Stop and clean up",
        );
      }
      const stopped = await this.options.manager.stop(id, context);
      if (!stopped.ok) {
        return this.refuse(current, context, stopped.status, stopped.error, force);
      }
      const again = this.row(id);
      if (again === undefined || again.key === null) {
        return this.refuse(current, context, 404, "no such session", force);
      }
      current = again;
      if (isActiveSessionStatus(current.status)) {
        return this.refuse(current, context, 409, "the session is still running", force);
      }
    }

    // No session starts on this item or in this folder while it is being cleaned up.
    const hold = this.options.manager.hold(current);
    try {
      const shared = hold.starting || this.otherSessionActive(current);
      if (shared && !force) {
        return this.refuse(
          current,
          context,
          409,
          "another session in this folder or for this item is active",
        );
      }

      const warnings: string[] = [];
      let status: StatusReport;
      try {
        status = await this.options.agentctl.workspaceStatus(statusTarget(current)!);
      } catch (error) {
        if (!force) {
          return this.refuse(current, context, 502, messageOf(error));
        }
        status = absentStatus();
        warnings.push(warning("the clone could not be checked", error));
      }

      if (!force) {
        const blocked = this.blockers(current, status);
        if (blocked !== undefined) {
          return this.refuse(current, context, 409, blocked);
        }
      }

      return await this.perform(current, status, context, {
        force,
        deleteFiles: request.deleteFiles === true,
        shared,
        testsResult: request.tests_result,
        taskKind,
        // Stopping an active session ended its tmux session already.
        stopTmux: !wasActive,
        warnings,
      });
    } finally {
      hold.release();
    }
  }

  private async archiveGeneral(
    row: Extract<CleanupRow, { key: null }>,
    request: CleanupRequest,
    context: SessionContext,
  ): Promise<CleanupOutcome> {
    if (
      request.force !== undefined ||
      request.confirmKey !== undefined ||
      request.tests_result !== undefined ||
      request.task_kind !== undefined
    ) {
      return this.refuse(row, context, 400, "invalid cleanup request for a general chat");
    }
    if (this.options.history.has(row.id)) {
      return this.refuse(row, context, 409, "this session was cleaned up already");
    }
    if (isActiveSessionStatus(row.status)) {
      if (request.stopFirst !== true) {
        return this.refuse(row, context, 409, "stop the chat first");
      }
      const stopped = await this.options.manager.stop(row.id, context);
      if (!stopped.ok) return this.refuse(row, context, stopped.status, stopped.error);
    }
    const ended = this.row(row.id);
    if (ended === undefined || ended.key !== null || isActiveSessionStatus(ended.status)) {
      return this.refuse(row, context, 409, "the chat is still running");
    }
    // Cancel any unsent opening before awaiting I/O, so a failed start cannot be
    // resumed while its folder is being archived.
    this.options.db
      .prepare("UPDATE agent_sessions SET pending_message = NULL WHERE id = ?")
      .run(row.id);
    const events = new ChatStore(this.options.db).listTail(row.id, 16 * 1024 * 1024).events;
    const transcript = events
      .flatMap(({ event }) => {
        if (event.type === "user_message") {
          const files =
            event.attachments !== undefined && event.attachments.length > 0
              ? `\nAttachments: ${event.attachments
                  .map((att) => `${att.name} (${formatAttachmentSize(att.size_bytes)})`)
                  .join(", ")}`
              : "";
          const body = event.text !== "" ? `\n${event.text}` : "";
          return [`You${files}${body}`];
        }
        if (event.type === "assistant_text")
          return [
            `Assistant
${event.text}`,
          ];
        return [];
      })
      .join("\n\n");
    let archive: string | null = null;
    let committed = false;
    try {
      if (transcript !== "") {
        archive = await writeTranscriptArchive(
          this.options.archiveDir,
          row.id,
          transcript,
          new Date(this.now()),
        );
      }
      // Only a private folder goes with its chat; a project's folder is never touched here.
      const result =
        row.project_id !== null
          ? "deleted"
          : await this.options.agentctl.deleteScratch?.(row.id, request.deleteFiles === true);
      if (result === "has_files") {
        return this.refuse(
          row,
          context,
          409,
          "confirm deletion of the files in this chat's workspace",
        );
      }
      if (result === "busy") {
        return this.refuse(row, context, 409, "the chat runner is still shutting down");
      }
      if (result !== "deleted") throw new Error("chat cleanup is unavailable");
      if (this.options.agentctl.deleteAttachments !== undefined) {
        const attResult = await this.options.agentctl.deleteAttachments(
          row.id,
          request.deleteFiles === true,
        );
        if (attResult === "has_files") {
          return this.refuse(
            row,
            context,
            409,
            "confirm deletion of the files in this chat's workspace",
          );
        }
        if (attResult === "busy") {
          return this.refuse(row, context, 409, "the chat runner is still shutting down");
        }
        if (attResult !== "deleted") throw new Error("chat attachment cleanup is unavailable");
      }
      const kept = await this.dropCopyOf(row);
      if (kept === "busy") {
        return this.refuse(row, context, 409, "the chat runner is still shutting down");
      }
      const history = this.options.db.transaction(() => {
        const latest = this.row(row.id);
        const entry = this.options.history.insert({
          sessionId: row.id,
          key: null,
          repo: null,
          title: latest?.title ?? row.title,
          mode: ended.mode,
          provider: ended.provider,
          startedAt: ended.started_at,
          endedAt: ended.ended_at,
          exitCode: ended.exit_code,
          archivePath: archive,
          outcomeNote:
            kept === "deleted"
              ? "Chat archived"
              : "Chat archived; its separate copy was kept, with the work in it",
        });
        forgetChat(this.options.db, row.id);
        return entry;
      })();
      await this.options.attachments?.deleteSessionAttachments(row.id).catch(() => undefined);
      this.options.db.prepare("DELETE FROM chat_attachments WHERE session_id = ?").run(row.id);
      committed = true;
      this.options.audit({
        actor: context.actor,
        ...(context.peer === undefined ? {} : { peer: context.peer }),
        action: "cleanup.done",
        target: row.id,
        result: "ok",
        detail: { session_id: row.id, archived: archive !== null },
      });
      return { ok: true, history: (await this.options.history.get(history.id))! };
    } catch {
      return this.refuse(row, context, 502, "the general chat could not be archived");
    } finally {
      if (!committed && archive !== null) await rm(archive, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Deletes the separate copy of an archived chat when nothing in it would be
   * lost. One that cannot be checked is kept, on its project's page.
   */
  private async dropCopyOf(row: CleanupRow): Promise<"deleted" | "has_work" | "busy"> {
    const copyId = copyIdOf(row.dir);
    if (copyId === undefined) return "deleted";
    const hold = this.options.workspaces.hold(row.dir);
    try {
      return await this.options.workspaces.removeCopy(copyId);
    } catch {
      return "has_work";
    } finally {
      hold.release();
    }
  }

  /** Another active session in the same folder or on the same item. */
  private otherSessionActive(row: SessionRow): boolean {
    const marks = ACTIVE_SESSION_STATUSES.map(() => "?").join(", ");
    return (
      this.options.db
        .prepare(
          `SELECT 1 FROM agent_sessions WHERE id <> ? AND status IN (${marks}) ` +
            "AND (dir = ? COLLATE NOCASE OR lower(key) = lower(?) OR lower(slug) = lower(?))",
        )
        .get(row.id, ...ACTIVE_SESSION_STATUSES, row.dir, row.key, row.slug) !== undefined
    );
  }

  private blockers(row: SessionRow, status: StatusReport): string | undefined {
    const copy = copyIdOf(row.dir) !== undefined;
    // A copy the owner deleted on the project's page leaves nothing to check.
    const gone = copy && !status.exists;
    if (!status.exists && !gone) {
      return `the clone for ${plain(row.repo)} is missing`;
    }
    if (status.dirty) {
      return dirtyReason(row.repo, status.dirty_paths ?? []);
    }
    if (status.branch === null && !gone) {
      return status.detached_unpushed === true
        ? "clone has a detached HEAD with commits not on a remote"
        : "clone is on a detached HEAD";
    }
    if (status.unpushed_branches.length > 0) {
      return `the clone for ${plain(row.repo)} has unpushed commits on ${status.unpushed_branches.map(plain).join(", ")}`;
    }
    // Deleting the copy would delete its stash too; a main clone is only switched.
    if (copy && status.stashed === true) {
      return `the separate copy of ${plain(row.repo)} has stashed work`;
    }
    const prs = this.options.scout.pullRequests();
    if (prs === undefined) {
      return "the scout data has not been synced yet, so open pull requests cannot be checked";
    }
    const open = openWorkReason(
      row.key,
      row.repo,
      sessionBranches(row, status),
      this.suggestion(row).status,
      prs,
    );
    if (open !== undefined) {
      return open;
    }
    if (this.options.pending.hasUnfinished(row.key)) {
      return "a GitHub action for this item is still pending";
    }
    return undefined;
  }

  /** The item's status in the scout data, and whether it is paired. */
  private suggestion(row: SessionRow): { status: string; paired: boolean } {
    const slug = row.slug || slugOfKey(row.key);
    if (slug === undefined) {
      return { status: "", paired: false };
    }
    const item = this.options.scout.item(slug);
    const inFlight = this.options.scout.inFlightStatus(slug);
    const status = typeof item?.["status"] === "string" ? item["status"] : "";
    return {
      status: inFlight === "submitting" ? inFlight : status,
      paired: item?.["pairing"] === true,
    };
  }

  private async perform(
    row: SessionRow,
    status: StatusReport,
    context: SessionContext,
    options: PerformOptions,
  ): Promise<CleanupOutcome> {
    const { force, shared, warnings } = options;
    if (options.stopTmux && row.kind !== "chat") {
      try {
        await this.options.runner.stop(row.id);
      } catch (error) {
        if (!force) return this.refuse(row, context, 502, messageOf(error));
        warnings.push(warning("the tmux session was not stopped", error));
      }
    }

    let raw: string | null = null;
    try {
      if (row.kind !== "chat") raw = await this.options.runner.exportTranscript(row.id);
    } catch (error) {
      if (!force) return this.refuse(row, context, 502, messageOf(error));
      warnings.push(warning("transcript not archived", error));
    }
    let archived: string | null = null;
    /** The raw file is the only copy when it was read but not archived. */
    let keepRaw = false;
    if (raw !== null) {
      try {
        archived = await writeTranscriptArchive(
          this.options.archiveDir,
          row.id,
          await redactTranscript(raw),
          new Date(this.now()),
        );
      } catch (error) {
        if (!force) return this.refuse(row, context, 502, messageOf(error));
        keepRaw = true;
        warnings.push(warning("transcript not archived, raw file kept", error));
      }
    }

    let committed = false;
    try {
      // Check unconfirmed attachment deletion BEFORE any irreversible work (copy removal,
      // briefing discard, hook revocation, or GitHub `unpair`).
      let attachmentsChecked = false;
      if (
        row.kind === "chat" &&
        !(options.deleteFiles || force) &&
        this.options.agentctl.deleteAttachments !== undefined
      ) {
        try {
          const attResult = await this.options.agentctl.deleteAttachments(row.id, false);
          if (attResult === "has_files") {
            return this.refuse(
              row,
              context,
              409,
              "confirm deletion of the attached files for this chat",
              force,
            );
          }
          if (attResult === "busy") {
            return this.refuse(row, context, 409, "the chat runner is still shutting down");
          }
          attachmentsChecked = true;
        } catch (error) {
          return this.refuse(row, context, 502, messageOf(error));
        }
      }

      let switched = false;
      const copyId = copyIdOf(row.dir);
      let copyDeleted = false;
      if (shared) {
        warnings.push("another session is active: clone, briefing and pairing left alone");
      } else if (copyId !== undefined) {
        try {
          const result = await this.options.workspaces.removeCopy(copyId);
          copyDeleted = result === "deleted";
          if (!copyDeleted) {
            const why =
              result === "busy"
                ? "the agent is still shutting down"
                : "the separate copy holds work that is only there";
            if (!force) return this.refuse(row, context, 409, why);
            warnings.push(`separate copy kept: ${why}`);
          }
        } catch (error) {
          if (!force) return this.refuse(row, context, 502, messageOf(error));
          warnings.push(warning("separate copy kept", error));
        }
      } else if (status.exists && !status.dirty) {
        if (status.branch === null) {
          warnings.push("clone left on its detached HEAD");
        } else {
          try {
            await this.options.agentctl.switchDefault(row.dir);
            switched = true;
          } catch (error) {
            if (!force) return this.refuse(row, context, 502, messageOf(error));
            warnings.push(warning("clone not switched", error));
          }
        }
      }

      // The local steps go first, so a failure in one sends no `unpair`.
      const slug = row.slug || slugOfKey(row.key);
      if (!shared && slug !== undefined) {
        try {
          await this.options.exporter.discard(slug);
        } catch (error) {
          if (!force) return this.refuse(row, context, 502, messageOf(error));
          warnings.push(warning("briefing not removed", error));
        }
      }
      try {
        await this.revokeHookToken(row.id);
      } catch (error) {
        if (!force) return this.refuse(row, context, 502, messageOf(error));
        warnings.push(warning("hook token not revoked", error));
      }

      let unpaired = false;
      const suggestion = this.suggestion(row);
      if (
        !shared &&
        suggestion.paired &&
        suggestion.status !== "submitting" &&
        livePullRequest(
          row.key,
          row.repo,
          sessionBranches(row, status),
          this.options.scout.pullRequests() ?? [],
        ) === undefined
      ) {
        try {
          const sent = await this.options.dispatcher.dispatchAction(
            { key: row.key, action: "unpair" },
            { actor: context.actor, ...(context.peer === undefined ? {} : { peer: context.peer }) },
          );
          if (sent.ok) {
            unpaired = true;
          } else {
            if (!force) return this.refuse(row, context, sent.status, sent.error);
            warnings.push(warning("unpair not sent", sent.error));
          }
        } catch (error) {
          if (!force) return this.refuse(row, context, 502, messageOf(error));
          warnings.push(warning("unpair not sent", error));
        }
      }

      // Clean up any confirmed/forced chat attachments through the broker before committing history.
      if (
        !attachmentsChecked &&
        row.kind === "chat" &&
        this.options.agentctl.deleteAttachments !== undefined
      ) {
        try {
          const attResult = await this.options.agentctl.deleteAttachments(
            row.id,
            options.deleteFiles || force,
          );
          if (attResult === "has_files") {
            return this.refuse(
              row,
              context,
              409,
              "confirm deletion of the attached files for this chat",
              force,
            );
          }
          if (attResult === "busy") {
            if (!force) {
              return this.refuse(row, context, 409, "the chat runner is still shutting down");
            }
            warnings.push("chat attachments could not be removed while busy");
          }
        } catch (error) {
          if (!force) return this.refuse(row, context, 502, messageOf(error));
          warnings.push(warning("chat attachments not removed", error));
        }
      }

      const note = outcomeNote(
        force,
        [
          archived !== null && "transcript archived",
          switched && "clone left on its default branch",
          copyDeleted && "separate copy deleted",
          unpaired && "unpair dispatched",
        ],
        warnings,
      );
      const history = this.options.history.insert({
        sessionId: row.id,
        key: row.key,
        repo: row.repo,
        mode: row.mode,
        provider: row.provider,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        exitCode: row.exit_code,
        archivePath: archived,
        outcomeNote: note,
        testsResult: options.testsResult,
        taskKind: options.taskKind ?? undefined,
      } satisfies HistoryInsert);
      committed = true;
      // The chat events of the session (already cleaned of credentials) go with its clone.
      forgetChat(this.options.db, row.id);
      await this.options.attachments?.deleteSessionAttachments(row.id).catch(() => undefined);
      this.options.db.prepare("DELETE FROM chat_attachments WHERE session_id = ?").run(row.id);
      if (!keepRaw && row.kind !== "chat") {
        await this.options.runner.deleteTranscript(row.id).catch(() => undefined);
      }
      this.options.audit({
        actor: context.actor,
        ...(context.peer === undefined ? {} : { peer: context.peer }),
        action: force ? "cleanup.forced" : "cleanup.done",
        target: row.id,
        result: "ok",
        detail: {
          key: plain(row.key),
          session_id: row.id,
          archived: archived !== null,
          unpaired,
          switched,
          ...(warnings.length === 0
            ? {}
            : { warnings: warnings.join("; ").slice(0, MAX_AUDIT_WARNINGS) }),
        },
      });
      const entry = await this.options.history.get(history.id);
      if (entry === undefined) {
        return this.refuse(row, context, 500, "the history row was not written", force);
      }
      this.options.onCleaned?.(row.id);
      return { ok: true, history: entry };
    } finally {
      if (!committed && archived !== null)
        await rm(archived, { force: true }).catch(() => undefined);
    }
  }

  refuseRequest(
    id: string,
    context: SessionContext,
    status: SessionErrorStatus,
    reason: string,
  ): CleanupOutcome {
    const row = this.row(id);
    if (row !== undefined) return this.refuse(row, context, status, reason);
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "cleanup.refused",
      target: plain(id),
      result: "refused",
      detail: { reason: plain(reason), status },
    });
    return { ok: false, status, error: reason };
  }

  private refuse(
    row: CleanupRow | SessionRow,
    context: SessionContext,
    status: SessionErrorStatus,
    reason: string,
    force = false,
  ): CleanupOutcome {
    this.options.audit({
      actor: context.actor,
      ...(context.peer === undefined ? {} : { peer: context.peer }),
      action: "cleanup.refused",
      target: row.id,
      result: status >= 500 ? "error" : "refused",
      detail: {
        ...(row.key === null ? {} : { key: plain(row.key), reason: plain(reason) }),
        session_id: row.id,
        status,
        ...(force ? { forced: true } : {}),
      },
    });
    return { ok: false, status, error: reason };
  }

  private row(id: string): CleanupRow | undefined {
    return this.options.db
      .prepare(
        "SELECT s.id, s.key, s.slug, s.repo, s.mode, s.provider, s.kind, s.status, s.dir, " +
          "s.started_at, s.ended_at, s.exit_code, s.initial_workspace_status, s.task_kind, " +
          "s.title, s.project_id, s.parent_id, p.repo AS project_repo " +
          "FROM agent_sessions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id = ?",
      )
      .get(id) as CleanupRow | undefined;
  }
}

/** What was said in a chat and in the chats of its helpers. */
function forgetChat(db: Db, id: string): void {
  for (const table of ["chat_events", "approvals", "chat_queue"])
    db.prepare(
      `DELETE FROM ${table} WHERE session_id = @id ` +
        "OR session_id IN (SELECT id FROM agent_sessions WHERE parent_id = @id)",
    ).run({ id });
}

function outcomeNote(
  force: boolean,
  done: readonly (string | false)[],
  warnings: readonly string[],
): string {
  const parts = [
    force ? "forced clean up" : "cleaned up",
    ...done.filter((part) => part !== false),
  ];
  return [...parts, ...warnings].join("; ");
}

function absentStatus(): StatusReport {
  return {
    exists: false,
    origin_url: null,
    branch: null,
    dirty: true,
    unpushed_branches: [],
    default_branch: null,
    size_kb: 0,
    dirty_paths: [],
  };
}
