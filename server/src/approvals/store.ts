import type { ApprovalDto, ApprovalSource, ApprovalStatus } from "@holt/shared";
import type { Db } from "../db.js";

/** What the card shows of a request besides its summary. */
export interface ApprovalDisplay {
  command?: string;
  file_path?: string;
  diff?: string;
  /** Part of the request was cut: it cannot be approved. */
  truncated?: boolean;
  /** Full access would run it unasked, so it may be answered with "Allow and stop asking". */
  full_runs?: boolean;
}

export interface ApprovalRecord {
  id: string;
  session_id: string;
  request_id: string;
  source: ApprovalSource;
  tool: string;
  summary: string;
  display: ApprovalDisplay;
  input_hash: string;
  guard_warning: boolean;
  status: ApprovalStatus;
  decision_message: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by_device: string | null;
}

interface Row {
  id: string;
  session_id: string;
  request_id: string;
  source: ApprovalSource;
  tool: string;
  summary: string;
  display: string;
  input_hash: string;
  guard_warning: number;
  status: ApprovalStatus;
  decision_message: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by_device: string | null;
}

function displayOf(text: string): ApprovalDisplay {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return {};
    const shown: ApprovalDisplay = {};
    for (const key of ["command", "file_path", "diff"] as const) {
      const part = (value as Record<string, unknown>)[key];
      if (typeof part === "string") shown[key] = part;
    }
    for (const key of ["truncated", "full_runs"] as const)
      if ((value as Record<string, unknown>)[key] === true) shown[key] = true;
    return shown;
  } catch {
    return {};
  }
}

function recordOf(row: Row): ApprovalRecord {
  return {
    id: row.id,
    session_id: row.session_id,
    request_id: row.request_id,
    source: row.source,
    tool: row.tool,
    summary: row.summary,
    display: displayOf(row.display),
    input_hash: row.input_hash,
    guard_warning: row.guard_warning === 1,
    status: row.status,
    decision_message: row.decision_message,
    created_at: row.created_at,
    expires_at: row.expires_at,
    decided_at: row.decided_at,
    decided_by_device: row.decided_by_device,
  };
}

/** What the owner's browser is given: no request id of the agent's, no device, no hash. */
export function toDto(record: ApprovalRecord): ApprovalDto {
  return {
    id: record.id,
    session_id: record.session_id,
    source: record.source,
    tool: record.tool,
    summary: record.summary,
    ...record.display,
    guard_warning: record.guard_warning,
    status: record.status,
    decision_message: record.decision_message,
    created_at: record.created_at,
    expires_at: record.expires_at,
    decided_at: record.decided_at,
  };
}

export interface NewApproval {
  id: string;
  session_id: string;
  request_id: string;
  source: ApprovalSource;
  tool: string;
  summary: string;
  display: ApprovalDisplay;
  input_hash: string;
  guard_warning: boolean;
  created_at: string;
  expires_at: string;
}

/** The most approvals a session's replay lists: the newest ones. */
export const MAX_LISTED_APPROVALS = 500;

/**
 * The `approvals` table. Every change of status is one `UPDATE ... WHERE status =
 * 'pending'`, so a request is decided or expired once and the loser of a race changes nothing.
 */
export class ApprovalStore {
  constructor(private readonly db: Db) {}

  get(id: string): ApprovalRecord | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? undefined : recordOf(row);
  }

  byRequest(sessionId: string, requestId: string): ApprovalRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE session_id = ? AND request_id = ?")
      .get(sessionId, requestId) as Row | undefined;
    return row === undefined ? undefined : recordOf(row);
  }

  /** The newest approvals of a session, oldest first. */
  list(sessionId: string): ApprovalRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM (SELECT * FROM approvals WHERE session_id = ? " +
          "ORDER BY created_at DESC, id DESC LIMIT ?) ORDER BY created_at, id",
      )
      .all(sessionId, MAX_LISTED_APPROVALS) as Row[];
    return rows.map(recordOf);
  }

  /** Every pending approval, for the timers and for a start after a restart. */
  pending(sessionId?: string): ApprovalRecord[] {
    const rows = (
      sessionId === undefined
        ? this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at")
        : this.db.prepare(
            "SELECT * FROM approvals WHERE status = 'pending' AND session_id = ? ORDER BY created_at",
          )
    ).all(...(sessionId === undefined ? [] : [sessionId])) as Row[];
    return rows.map(recordOf);
  }

  insert(approval: NewApproval): void {
    this.db
      .prepare(
        "INSERT INTO approvals (id, session_id, request_id, source, tool, summary, display, " +
          "input_hash, guard_warning, status, created_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
      )
      .run(
        approval.id,
        approval.session_id,
        approval.request_id,
        approval.source,
        approval.tool,
        approval.summary,
        JSON.stringify(approval.display),
        approval.input_hash,
        approval.guard_warning ? 1 : 0,
        approval.created_at,
        approval.expires_at,
      );
  }

  /** Decides a pending request. False when it was not pending: nothing changed. */
  decide(
    id: string,
    status: "approved" | "denied",
    at: string,
    device: string,
    message: string | null,
  ): boolean {
    return (
      this.db
        .prepare(
          "UPDATE approvals SET status = ?, decided_at = ?, decided_by_device = ?, " +
            "decision_message = ? WHERE id = ? AND status = 'pending'",
        )
        .run(status, at, device, message, id).changes === 1
    );
  }

  /** Expires a pending request. False when it was not pending: nothing changed. */
  expire(id: string, at: string, note: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ?, decision_message = ? " +
            "WHERE id = ? AND status = 'pending'",
        )
        .run(at, note, id).changes === 1
    );
  }

  /**
   * Withdraws an answer that never reached the agent: it was recorded, but nobody heard it,
   * so it must not stand as an approval. False when the request was not answered.
   */
  voidAnswer(id: string, at: string, note: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ?, decision_message = ? " +
            "WHERE id = ? AND status IN ('approved', 'denied')",
        )
        .run(at, note, id).changes === 1
    );
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM approvals WHERE session_id = ?").run(sessionId);
  }
}
