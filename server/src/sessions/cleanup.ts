/**
 * Clean up one finished session: refuse while work is still only on this
 * machine, then archive a redacted transcript, switch a clean clone back to
 * its default branch, and leave every branch and the clone in place.
 *
 * Nothing here runs `git push`, `git branch -D`, `git clean`, or `rm -r` on a
 * clone. The only git command is `agentctl switch-default`, and only when the
 * tree is clean.
 *
 * `revokeHookToken` is the optional hook for issue #18: when a session has a
 * hook token, cleanup revokes it. With no revoker, that step is skipped.
 */
import { rm } from "node:fs/promises";
import {
  isActiveSessionStatus,
  slugOfKey,
  type HistoryEntryDto,
  type SessionStatus,
  type WorkspaceStatus,
} from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import type { ActionDispatcher } from "../dispatch/dispatcher.js";
import { redactText } from "../redact.js";
import type { AgentctlRunner } from "../workspaces/agentctl.js";
import { writeTranscriptArchive } from "./archive.js";
import type { HistoryInsert, HistoryStore } from "./history.js";
import { redactTranscript } from "./redact-transcript.js";
import type { BriefingExporter } from "./briefing.js";
import type { SessionContext, SessionErrorStatus, SessionManager } from "./manager.js";
import type { SessionRunner } from "./runner.js";

/** A pull request from the scout's synced `contributions.prs`. */
export interface ScoutPullRequest {
  repo: string;
  number: number;
  status: string;
  branch: string | null;
}

/**
 * Statuses that mean this item is still paired with the scout, so cleanup
 * sends `unpair` when no pull request is open or submitted.
 */
const PAIRED_STATUSES: ReadonlySet<string> = new Set(["paired", "claimed"]);

const MAX_REASON = 300;

export interface CleanupRequest {
  stopFirst?: boolean | undefined;
  force?: boolean | undefined;
  confirmKey?: string | undefined;
}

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
  status: SessionStatus;
  dir: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
}

type StatusReport = WorkspaceStatus & { dirty_paths?: readonly string[] };

export interface SessionCleanupOptions {
  db: Db;
  history: HistoryStore;
  manager: Pick<SessionManager, "stop">;
  agentctl: Pick<AgentctlRunner, "workspaceStatus" | "switchDefault">;
  runner: Pick<SessionRunner, "exportTranscript" | "deleteTranscript" | "stop">;
  pending: { hasUnfinished(key: string): boolean };
  scout: {
    item(slug: string): Record<string, unknown> | undefined;
    pullRequests(): readonly ScoutPullRequest[];
  };
  dispatcher: Pick<ActionDispatcher, "dispatchAction">;
  exporter: Pick<BriefingExporter, "discard">;
  audit: AuditFn;
  archiveDir: string;
  /** Optional. Issue #18 sets this so cleanup revokes the session's hook token. */
  revokeHookToken?: HookTokenRevoker;
  now?: () => number;
}

function plain(text: string): string {
  return redactText(text)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_REASON);
}

function issueNumber(key: string): number | undefined {
  const raw = key.slice(key.indexOf("#") + 1);
  if (!/^[0-9]+$/.test(raw)) {
    return undefined;
  }
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : undefined;
}

function sameRepo(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** A PR that is about this item: the same repo and number, or the session's branch. */
function matchesItem(
  pr: ScoutPullRequest,
  repo: string,
  number: number | undefined,
  branch: string | null,
): boolean {
  const repoMatch = sameRepo(pr.repo, repo) && number !== undefined && pr.number === number;
  const branchMatch =
    sameRepo(pr.repo, repo) && branch !== null && pr.branch !== null && pr.branch === branch;
  return repoMatch || branchMatch;
}

/**
 * Why cleanup must refuse for an open pull request or a suggestion that is
 * still `submitting`. Undefined when neither applies.
 */
export function openWorkReason(
  key: string,
  repo: string,
  branch: string | null,
  suggestionStatus: string,
  prs: readonly ScoutPullRequest[],
): string | undefined {
  if (suggestionStatus === "submitting") {
    return "the suggestion is still submitting";
  }
  const number = issueNumber(key);
  for (const pr of prs) {
    if (pr.status.toLowerCase() !== "open" || !matchesItem(pr, repo, number, branch)) {
      continue;
    }
    if (pr.branch !== null && branch !== null && pr.branch === branch) {
      return `an open pull request on branch ${plain(pr.branch)} is in the scout data`;
    }
    return `an open pull request for ${plain(repo)}#${pr.number} is in the scout data`;
  }
  return undefined;
}

function blocksUnpair(
  key: string,
  repo: string,
  branch: string | null,
  prs: readonly ScoutPullRequest[],
): boolean {
  const number = issueNumber(key);
  return prs.some(
    (pr) =>
      (pr.status.toLowerCase() === "open" || pr.status.toLowerCase() === "submitted") &&
      matchesItem(pr, repo, number, branch),
  );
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
    if (this.cleaning.has(id))
      return this.refuse(
        row,
        context,
        409,
        "cleanup is already in progress",
        request.force === true,
      );
    this.cleaning.add(id);
    try {
      return await this.runLocked(row, request, context);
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
    if (this.options.history.has(id)) {
      return this.refuse(row, context, 409, "this session was cleaned up already");
    }
    const force = request.force === true;
    if (force && request.confirmKey !== row.key) {
      return this.refuse(row, context, 400, "type the item's exact key to force clean up", true);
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
        return this.refuse(current, context, stopped.status, stopped.error);
      }
      const again = this.row(id);
      if (again === undefined) {
        return this.refuse(current, context, 404, "no such session");
      }
      current = again;
      if (isActiveSessionStatus(current.status)) {
        return this.refuse(current, context, 409, "the session is still running");
      }
    }

    try {
      await this.options.runner.stop(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.refuse(current, context, 502, plain(message), force);
    }

    let status: StatusReport;
    try {
      status = await this.options.agentctl.workspaceStatus(current.repo);
    } catch (error) {
      if (force) {
        status = absentStatus();
      } else {
        const message = error instanceof Error ? error.message : String(error);
        return this.refuse(current, context, 502, plain(message));
      }
    }

    if (!force) {
      const blocked = this.blockers(current, status);
      if (blocked !== undefined) {
        return this.refuse(current, context, 409, blocked);
      }
    }

    return this.perform(current, status, context, force);
  }

  private blockers(row: SessionRow, status: StatusReport): string | undefined {
    if (!status.exists) {
      return `the clone for ${plain(row.repo)} is missing`;
    }
    if (status.dirty) {
      return dirtyReason(row.repo, status.dirty_paths ?? []);
    }
    if (status.unpushed_branches.length > 0) {
      return `the clone for ${plain(row.repo)} has unpushed commits on ${status.unpushed_branches.map(plain).join(", ")}`;
    }
    const item = this.item(row);
    const suggestion = typeof item?.["status"] === "string" ? item["status"] : "";
    const open = openWorkReason(
      row.key,
      row.repo,
      status.branch,
      suggestion,
      this.options.scout.pullRequests(),
    );
    if (open !== undefined) {
      return open;
    }
    if (this.options.pending.hasUnfinished(row.key)) {
      return "a GitHub action for this item is still pending";
    }
    return undefined;
  }

  private item(row: SessionRow): Record<string, unknown> | undefined {
    const slug = row.slug || slugOfKey(row.key);
    return slug === undefined ? undefined : this.options.scout.item(slug);
  }

  private async perform(
    row: SessionRow,
    status: StatusReport,
    context: SessionContext,
    force: boolean,
  ): Promise<CleanupOutcome> {
    let archived: string | null = null;
    try {
      const raw = await this.options.runner.exportTranscript(row.id);
      if (raw !== null) {
        const text = redactTranscript(raw);
        archived = await writeTranscriptArchive(
          this.options.archiveDir,
          row.id,
          text,
          new Date(this.now()),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!force || !/transcript is (?:a symlink|not a regular file|not owned)/i.test(message)) {
        return this.refuse(row, context, 502, plain(message), force);
      }
      this.refuse(row, context, 502, plain(message), true);
      await this.options.runner.deleteTranscript(row.id).catch(() => undefined);
    }

    let committed = false;
    try {
      let switched = false;
      if (status.exists && !status.dirty) {
        try {
          await this.options.agentctl.switchDefault(row.dir);
          switched = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return this.refuse(row, context, 502, plain(message), force);
        }
      }

      const item = this.item(row);
      const suggestion = typeof item?.["status"] === "string" ? item["status"] : "";
      let unpaired = false;
      if (
        PAIRED_STATUSES.has(suggestion) &&
        suggestion !== "submitting" &&
        !blocksUnpair(row.key, row.repo, status.branch, this.options.scout.pullRequests())
      ) {
        try {
          const sent = await this.options.dispatcher.dispatchAction(
            { key: row.key, action: "unpair" },
            { actor: context.actor, ...(context.peer === undefined ? {} : { peer: context.peer }) },
          );
          if (!sent.ok) {
            if (!force) return this.refuse(row, context, sent.status, sent.error, force);
            this.refuse(row, context, sent.status, sent.error, true);
          } else {
            unpaired = true;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!force) return this.refuse(row, context, 502, plain(message), force);
          this.refuse(row, context, 502, plain(message), true);
        }
      }

      const slug = row.slug || slugOfKey(row.key);
      if (slug !== undefined) {
        await this.options.exporter.discard(slug);
      }
      try {
        await this.revokeHookToken(row.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return this.refuse(row, context, 502, plain(message), force);
      }

      const note = outcomeNote(force, archived !== null, switched, unpaired);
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
      } satisfies HistoryInsert);
      committed = true;
      await this.options.runner.deleteTranscript(row.id).catch(() => undefined);
      const action = force ? "cleanup.forced" : "cleanup.done";
      this.options.audit({
        actor: context.actor,
        ...(context.peer === undefined ? {} : { peer: context.peer }),
        action,
        target: row.id,
        result: "ok",
        detail: {
          key: plain(row.key),
          session_id: row.id,
          archived: archived !== null,
          unpaired,
          switched,
        },
      });
      const entry = await this.options.history.get(history.id);
      if (entry === undefined) {
        return this.refuse(row, context, 500, "the history row was not written", force);
      }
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
    row: SessionRow,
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
        key: plain(row.key),
        session_id: row.id,
        reason: plain(reason),
        status,
        ...(force ? { forced: true } : {}),
      },
    });
    return { ok: false, status, error: reason };
  }

  private row(id: string): SessionRow | undefined {
    return this.dbRow(id);
  }

  private dbRow(id: string): SessionRow | undefined {
    return this.options.db
      .prepare(
        "SELECT id, key, slug, repo, mode, provider, status, dir, started_at, ended_at, exit_code " +
          "FROM agent_sessions WHERE id = ?",
      )
      .get(id) as SessionRow | undefined;
  }
}

function outcomeNote(
  force: boolean,
  archived: boolean,
  switched: boolean,
  unpaired: boolean,
): string {
  const parts = [force ? "forced clean up" : "cleaned up"];
  if (archived) {
    parts.push("transcript archived");
  }
  if (switched) {
    parts.push("clone left on its default branch");
  }
  if (unpaired) {
    parts.push("unpair dispatched");
  }
  return parts.join("; ");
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
