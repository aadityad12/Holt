import { randomBytes } from "node:crypto";
import {
  INBOX_ARCHIVE_AFTER_MS,
  type InboxCounts,
  type InboxEntry,
  type InboxEntryStatus,
  type InboxSuggestedAction,
  type InboxSummaryError,
  type InboxSummaryStatus,
} from "@holt/shared";
import type { Db } from "../db.js";

const MAX_LIST_ITEMS = 500;

interface InboxRow {
  id: string;
  text: string;
  note: string;
  url: string | null;
  status: InboxEntryStatus;
  summary_status: InboxSummaryStatus;
  summary_title: string | null;
  summary_text: string | null;
  suggested_action: InboxSuggestedAction | null;
  summary_error: InboxSummaryError | null;
  chat_session_id: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  restored_at: string | null;
}

function toEntry(row: InboxRow): InboxEntry {
  return {
    id: row.id,
    text: row.text,
    note: row.note,
    url: row.url,
    status: row.status,
    summary_status: row.summary_status,
    summary_title: row.summary_title,
    summary_text: row.summary_text,
    suggested_action: row.suggested_action,
    summary_error: row.summary_error,
    chat_session_id: row.chat_session_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
  };
}

export interface CreateInboxRow {
  text: string;
  note: string;
  url: string | null;
  summaryStatus: "pending" | "unavailable";
  summaryError: "unavailable" | null;
}

export interface UpdateInboxRow {
  status?: InboxEntryStatus;
  note?: string;
  chatSessionId?: string | null;
}

export class InboxStore {
  constructor(private readonly db: Db) {}

  /** Marks any unfinished summaries from a previous process as interrupted (no auto-retry). */
  interruptPending(nowMs: number): number {
    const nowIso = new Date(nowMs).toISOString();
    return this.db
      .prepare(
        "UPDATE inbox_items SET summary_status = 'failed', summary_error = 'interrupted', updated_at = ? " +
          "WHERE summary_status IN ('pending', 'running')",
      )
      .run(nowIso).changes;
  }

  /**
   * Moves unhandled (`status = 'new'`) items older than 30 days into `archived`.
   * Kept items are never auto-archived. Restored items use `restored_at` so they
   * get a fresh 30-day window.
   */
  archiveExpired(nowMs: number): number {
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - INBOX_ARCHIVE_AFTER_MS).toISOString();
    return this.db
      .prepare(
        "UPDATE inbox_items SET status = 'archived', archived_at = ?, updated_at = ? " +
          "WHERE status = 'new' AND COALESCE(restored_at, created_at) <= ?",
      )
      .run(nowIso, nowIso, cutoffIso).changes;
  }

  counts(nowMs: number): InboxCounts {
    this.archiveExpired(nowMs);
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM inbox_items GROUP BY status")
      .all() as { status: InboxEntryStatus; n: number }[];
    const result: InboxCounts = { new: 0, kept: 0, done: 0, archived: 0 };
    for (const row of rows) {
      result[row.status] = row.n;
    }
    return result;
  }

  list(status: InboxEntryStatus | undefined, nowMs: number): InboxEntry[] {
    this.archiveExpired(nowMs);
    const rows = (
      status === undefined
        ? this.db
            .prepare(
              "SELECT * FROM inbox_items " +
                "ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'kept' THEN 1 ELSE 2 END, " +
                "created_at DESC, rowid DESC LIMIT ?",
            )
            .all(MAX_LIST_ITEMS)
        : this.db
            .prepare(
              "SELECT * FROM inbox_items WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            )
            .all(status, MAX_LIST_ITEMS)
    ) as InboxRow[];
    return rows.map(toEntry);
  }

  get(id: string, nowMs: number): InboxEntry | undefined {
    this.archiveExpired(nowMs);
    const row = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
      InboxRow | undefined;
    return row === undefined ? undefined : toEntry(row);
  }

  create(input: CreateInboxRow, nowMs: number): InboxEntry {
    const id = `inb_${randomBytes(12).toString("hex")}`;
    const nowIso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        "INSERT INTO inbox_items " +
          "(id, text, note, url, status, summary_status, summary_error, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, 'new', ?, ?, ?, ?)",
      )
      .run(
        id,
        input.text,
        input.note,
        input.url,
        input.summaryStatus,
        input.summaryError,
        nowIso,
        nowIso,
      );
    return {
      id,
      text: input.text,
      note: input.note,
      url: input.url,
      status: "new",
      summary_status: input.summaryStatus,
      summary_title: null,
      summary_text: null,
      suggested_action: null,
      summary_error: input.summaryError,
      chat_session_id: null,
      created_at: nowIso,
      updated_at: nowIso,
      archived_at: null,
    };
  }

  update(id: string, patch: UpdateInboxRow, nowMs: number): InboxEntry | undefined {
    this.archiveExpired(nowMs);
    return this.db
      .transaction(() => {
        const current = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
          InboxRow | undefined;
        if (current === undefined) return undefined;
        const nowIso = new Date(nowMs).toISOString();
        const nextStatus = patch.status ?? current.status;
        const nextNote = patch.note ?? current.note;
        const nextChatSessionId =
          patch.chatSessionId !== undefined ? patch.chatSessionId : current.chat_session_id;
        let nextArchivedAt = current.archived_at;
        let nextRestoredAt = current.restored_at;

        if (patch.status !== undefined && patch.status !== current.status) {
          if (patch.status === "archived") {
            nextArchivedAt = nowIso;
          } else {
            nextArchivedAt = null;
            // Back in the Inbox from anywhere: the 30 days start again.
            if (patch.status === "new") {
              nextRestoredAt = nowIso;
            }
          }
        }

        this.db
          .prepare(
            "UPDATE inbox_items SET status = ?, note = ?, chat_session_id = ?, " +
              "archived_at = ?, restored_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(nextStatus, nextNote, nextChatSessionId, nextArchivedAt, nextRestoredAt, nowIso, id);
        const updated = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
          InboxRow | undefined;
        return updated === undefined ? undefined : toEntry(updated);
      })
      .immediate();
  }

  remove(id: string): boolean {
    return this.db.prepare("DELETE FROM inbox_items WHERE id = ?").run(id).changes === 1;
  }

  claimForSummary(id: string, nowMs: number): InboxEntry | undefined {
    const nowIso = new Date(nowMs).toISOString();
    return this.db
      .transaction(() => {
        const claimed = this.db
          .prepare(
            "UPDATE inbox_items SET summary_status = 'running', summary_error = NULL, updated_at = ? " +
              "WHERE id = ? AND summary_status = 'pending'",
          )
          .run(nowIso, id);
        if (claimed.changes !== 1) return undefined;
        const row = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
          InboxRow | undefined;
        return row === undefined ? undefined : toEntry(row);
      })
      .immediate();
  }

  markSummaryReady(
    id: string,
    summary: { title: string; summary: string; suggested_action: InboxSuggestedAction },
    nowMs: number,
  ): boolean {
    const nowIso = new Date(nowMs).toISOString();
    return (
      this.db
        .prepare(
          "UPDATE inbox_items SET summary_status = 'ready', summary_title = ?, summary_text = ?, " +
            "suggested_action = ?, summary_error = NULL, updated_at = ? " +
            "WHERE id = ? AND summary_status = 'running'",
        )
        .run(summary.title, summary.summary, summary.suggested_action, nowIso, id).changes === 1
    );
  }

  markSummaryFailed(
    id: string,
    status: "failed" | "unavailable",
    reason: InboxSummaryError,
    nowMs: number,
  ): boolean {
    const nowIso = new Date(nowMs).toISOString();
    return (
      this.db
        .prepare(
          "UPDATE inbox_items SET summary_status = ?, summary_error = ?, updated_at = ? " +
            "WHERE id = ? AND summary_status IN ('pending', 'running')",
        )
        .run(status, reason, nowIso, id).changes === 1
    );
  }

  resetSummaryForRetry(
    id: string,
    nowMs: number,
  ): { ok: true; item: InboxEntry } | { ok: false; reason: "not_found" | "in_progress" } {
    this.archiveExpired(nowMs);
    const nowIso = new Date(nowMs).toISOString();
    return this.db
      .transaction(
        (): { ok: true; item: InboxEntry } | { ok: false; reason: "not_found" | "in_progress" } => {
          const current = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
            InboxRow | undefined;
          if (current === undefined) return { ok: false, reason: "not_found" };
          if (current.summary_status === "pending" || current.summary_status === "running") {
            return { ok: false, reason: "in_progress" };
          }
          this.db
            .prepare(
              "UPDATE inbox_items SET summary_status = 'pending', summary_error = NULL, updated_at = ? " +
                "WHERE id = ?",
            )
            .run(nowIso, id);
          const updated = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
            InboxRow | undefined;
          if (updated === undefined) return { ok: false, reason: "not_found" };
          return { ok: true, item: toEntry(updated) };
        },
      )
      .immediate();
  }
}
