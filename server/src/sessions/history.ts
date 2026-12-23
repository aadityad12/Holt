/**
 * Rows written when a session is cleaned up, newest first, and the plain text
 * of a stored transcript.
 */
import type { HistoryEntryDto, TestsResult } from "@holt/shared";
import type { Db } from "../db.js";
import { archiveExists, readTranscriptArchive } from "./archive.js";

interface HistoryRow {
  id: number;
  session_id: string;
  key: string | null;
  repo: string | null;
  title: string | null;
  mode: HistoryEntryDto["mode"];
  provider: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  archive_path: string | null;
  outcome_note: string;
  created_at: string;
}

const COLUMNS =
  "id, session_id, key, repo, title, mode, provider, started_at, ended_at, exit_code, " +
  "archive_path, outcome_note, created_at";

const MAX_LISTED = 200;

export interface HistoryInsert {
  sessionId: string;
  title?: string;
  key: string | null;
  repo: string | null;
  mode: HistoryEntryDto["mode"];
  provider: string;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  archivePath: string | null;
  outcomeNote: string;
  testsResult?: TestsResult | undefined;
  taskKind?: string | undefined;
}

export class HistoryStore {
  constructor(
    private readonly db: Db,
    private readonly archiveDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when this session was cleaned up already. */
  has(sessionId: string): boolean {
    return (
      this.db.prepare("SELECT 1 FROM session_history WHERE session_id = ?").get(sessionId) !==
      undefined
    );
  }

  insert(row: HistoryInsert): HistoryRow {
    const createdAt = new Date(this.now()).toISOString();
    const inserted = this.db
      .prepare(
        "INSERT INTO session_history " +
          "(session_id, key, repo, title, mode, provider, started_at, ended_at, exit_code, " +
          "archive_path, outcome_note, created_at, tests_result, task_kind) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          COLUMNS,
      )
      .get(
        row.sessionId,
        row.key,
        row.repo,
        row.title ?? null,
        row.mode,
        row.provider,
        row.startedAt,
        row.endedAt,
        row.exitCode,
        row.archivePath,
        row.outcomeNote,
        createdAt,
        row.testsResult ?? "unknown",
        row.taskKind ?? null,
      ) as HistoryRow;
    return inserted;
  }

  async list(): Promise<HistoryEntryDto[]> {
    const rows = this.db
      .prepare(`SELECT ${COLUMNS} FROM session_history ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(MAX_LISTED) as HistoryRow[];
    const entries: HistoryEntryDto[] = [];
    for (const row of rows) {
      entries.push(await this.toDto(row));
    }
    return entries;
  }

  async get(id: number): Promise<HistoryEntryDto | undefined> {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM session_history WHERE id = ?`).get(id) as
      HistoryRow | undefined;
    return row === undefined ? undefined : this.toDto(row);
  }

  /** The archive text, or undefined when this row has none. */
  async transcript(id: number): Promise<string | undefined> {
    const row = this.db.prepare("SELECT archive_path FROM session_history WHERE id = ?").get(id) as
      { archive_path: string | null } | undefined;
    if (row?.archive_path == null) {
      return undefined;
    }
    return readTranscriptArchive(this.archiveDir, row.archive_path);
  }

  private async toDto(row: HistoryRow): Promise<HistoryEntryDto> {
    return {
      id: row.id,
      session_id: row.session_id,
      key: row.key,
      repo: row.repo,
      title: row.title,
      mode: row.mode,
      provider: row.provider,
      started_at: row.started_at,
      ended_at: row.ended_at,
      exit_code: row.exit_code,
      duration_seconds: durationSeconds(row.started_at, row.ended_at),
      outcome_note: row.outcome_note,
      transcript_available: await archiveExists(this.archiveDir, row.archive_path),
      created_at: row.created_at,
    };
  }
}

function durationSeconds(started: string, ended: string | null): number | null {
  if (ended === null) {
    return null;
  }
  const ms = Date.parse(ended) - Date.parse(started);
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  return Math.round(ms / 1000);
}
