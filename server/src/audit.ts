import { createHash } from "node:crypto";
import { types } from "node:util";
import type Database from "better-sqlite3";
import type { Db } from "./db.js";
import { knownErrorCode } from "./logger.js";
import { redact, redactText } from "./redact.js";

/**
 * The audit log: an append-only table of structured records of decisions
 * (who did what, when, and how it ended). Debug output stays in the journald
 * log. See docs/operations.md, "Audit log".
 *
 * Every row is chained to the one before it:
 *
 *   hash = lowercase hex SHA-256 of the UTF-8 bytes of (prev_hash + canonical)
 *
 * where `prev_hash` is the previous row's `hash` (64 zeros for the first row)
 * and `canonical` is the row's other fields as JSON with exactly these keys, in
 * this order, and no whitespace:
 *
 *   {"id":1,"ts":"...","actor":"...","peer":"...","action":"...","target":"...","result":"...","detail":"..."}
 *
 * `id` is a JSON number; every other value is a JSON string, written as
 * JSON.stringify writes it. `detail` is the stored JSON text itself, as one
 * string, so the hash covers its exact bytes.
 */

export const AUDIT_RESULTS = ["ok", "refused", "error"] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

/** The prev_hash of the first row. */
export const GENESIS_HASH = "0".repeat(64);

/** The most bytes `detail` may take, as UTF-8 JSON text. */
export const MAX_DETAIL_BYTES = 1024;

/** Text fields longer than this many characters are cut, and end in "…". */
const MAX_TEXT_CHARS: Readonly<Record<"actor" | "peer" | "target", number>> = {
  actor: 200,
  peer: 200,
  target: 500,
};

/** Dotted lower-case names such as `login.ok` or `owner_shell.open`. */
const ACTION_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const MAX_ACTION_CHARS = 64;

/**
 * Keys that are never stored, for any action, even when an allowlist below
 * names them by mistake. Store a length and a SHA-256 instead (see
 * `textFingerprint`), as `body_bytes` and `body_sha256`.
 */
export const NEVER_STORED_KEYS: ReadonlySet<string> = new Set(["body", "title"]);

const PUBLISH_DETAIL_KEYS = [
  "key",
  "session_id",
  "branch",
  "base",
  "title_length",
  "title_sha256",
  "body_length",
  "body_sha256",
  "attested",
  // The number of the open pull request the commits were pushed to.
  "pull",
] as const;

/**
 * The `detail` keys each action may store. Every other key is dropped and its
 * name listed under `_dropped`. An action that is not listed here stores no
 * detail keys at all. Each issue that adds an action adds its keys here.
 *
 * Values must be strings, finite numbers, booleans or null. A value of any
 * other type (an object, an array) is dropped like a key that is not allowed.
 */
export const DETAIL_KEYS: Readonly<Record<string, readonly string[]>> = {
  "server.start": ["version", "schema_version", "migrations_applied"],
  "server.stop": ["signal", "forced", "uptime_seconds"],
  "admin.migrate": ["command", "applied", "schema_version", "sudo_user"],
  "admin.audit_verify": ["rows", "broken_id", "sudo_user"],
  "admin.restore": ["file", "previous", "sudo_user"],
  "pair.create": ["expires_at", "sudo_user", "scope", "device_label"],
  "pair.ok": ["session_id", "device_label", "scope"],
  "pair.failed": ["reason", "locked"],
  "session.revoke": ["session_id", "all", "count", "sudo_user"],
  "request.refused": ["check", "reason", "method", "route", "suppressed"],
  "scout.sync": ["commit", "schema", "error"],
  // The target is `owner/repo#number`; never a title or a comment.
  "scout.pull_follow": [],
  "scout.pull_unfollow": [],
  "scout.pull_settle": [],
  "scout.pull_chat": ["session_id"],
  "scout.pull_refused": ["status"],
  "action.dispatch_start": [
    "body_sha256",
    "key",
    "action",
    "title_length",
    "body_length",
    "pending_id",
    "dry_run",
    "sudo_user",
  ],
  "action.dispatch": [
    "body_sha256",
    "key",
    "action",
    "title_length",
    "body_length",
    "run_id",
    "pending_id",
    "reason",
    "dry_run",
    "sudo_user",
  ],
  "action.run_matched": ["pending_id", "key", "action", "run_id", "status", "reason", "dry_run"],
  "action.run_finished": ["pending_id", "key", "action", "run_id", "status", "reason", "dry_run"],
  "workspace.start": ["key", "session_id", "pair_dispatched"],
  "workspace.refused": ["key", "reason", "status"],
  "workspace.drop": ["key", "session_id", "reason"],
  // Ids only: a project's name is the owner's own text.
  "project.create": ["project_id"],
  "project.rename": ["project_id"],
  "project.remove": ["project_id", "deleted_files", "confirmed"],
  "project.copy_delete": ["project_id", "copy_id", "confirmed"],
  "project.refused": ["project_id", "copy_id", "status"],
  // Which of the owner's notes and how long it is, never what it says.
  "context.save": ["scope", "bytes", "status"],
  "session.rename": ["session_id"],
  // Sizes and choices only, never the text of an item.
  "inbox.create": ["text_bytes", "note_bytes", "has_url"],
  "inbox.update": ["status", "note_bytes", "has_chat_session"],
  "inbox.summary": ["suggested_action", "reason"],
  // Ids, sizes and the chosen model only: never a file name, a posting, a question or a draft.
  "applier.context.save": ["bytes"],
  "applier.choice.save": ["provider", "model", "effort"],
  "applier.column.show": ["count"],
  "applier.application.create": ["posting_bytes"],
  "applier.application.status": ["status", "sent_version"],
  "applier.version.save": ["version", "part", "bytes", "pages"],
  "applier.version.pdf": ["version", "part", "pages"],
  "applier.template.save": ["bytes"],
  "applier.run.start": ["application_id", "kind", "provider", "model", "effort", "anyway"],
  "applier.run.finish": ["reason"],
  "session.start": ["key", "mode", "provider", "session_id", "parent_id"],
  "session.refused": ["key", "reason", "status", "mode", "provider"],
  "session.continue": ["key", "session_id", "mode", "provider"],
  "session.stop": ["key", "session_id", "reason"],
  "session.pause": ["key", "session_id", "reason"],
  "session.exit": ["key", "session_id", "exit_code", "reason"],
  "session.own_changed": [
    "key",
    "session_id",
    "dirty",
    "branch_changed",
    "unpushed_changed",
    "head_changed",
    "tree_changed",
  ],
  "cleanup.done": ["key", "session_id", "archived", "unpaired", "switched"],
  "cleanup.forced": ["key", "session_id", "archived", "unpaired", "switched", "warnings"],
  "cleanup.refused": ["key", "session_id", "reason", "status", "forced"],
  "terminal.open": ["session_id", "device_label"],
  "terminal.close": ["session_id", "device_label", "reason"],
  "chat.start": ["session_id", "key", "mode", "provider", "parent_id"],
  // Levels only: `from` and `to`, and whether the turn that runs keeps its earlier limits.
  "chat.permission_change": ["session_id", "from", "to", "status", "reason"],
  // Only how long the message was and attachment counts/sizes, never text or file names.
  "chat.message": ["session_id", "length", "attachment_count", "attachment_bytes"],
  // Between the agents of two chats: only its length, and never the text.
  "chat.peer_message": ["session_id", "to_session", "length"],
  "chat.attachment_upload": ["attachment_id", "session_id", "size_bytes", "kind"],
  "chat.attachment_delete": ["attachment_id", "session_id"],
  // Only the tool's name and the SHA-256 of its input summary, never the input.
  "chat.tool_use": ["session_id", "tool", "input_sha256"],
  "chat.end": ["session_id", "status", "turns"],
  // Ids only: the command and its output are the agent's text and may hold secrets.
  "chat.work_stop": ["session_id", "work_id", "result", "status"],
  "chat.model_change": ["session_id", "provider", "model", "effort", "queued"],
  // The default for new chats, set outside a chat.
  "chat.preferences": ["provider", "model", "effort"],
  // The tool, the SHA-256 of its cleaned input and the answer: never the command, the path or the note.
  "approval.requested": [
    "approval_id",
    "session_id",
    "tool",
    "input_sha256",
    "source",
    "guard_warning",
  ],
  "approval.decided": [
    "approval_id",
    "session_id",
    "tool",
    "input_sha256",
    "decision",
    "device",
    "source",
    "time_to_decide_ms",
    "guard_warning",
  ],
  "approval.expired": [
    "approval_id",
    "session_id",
    "tool",
    "input_sha256",
    "source",
    "reason",
    "waited_ms",
  ],
  // How long the answer took to reach the agent and for the agent to go on.
  "approval.resumed": [
    "approval_id",
    "session_id",
    "tool",
    "decision",
    "dispatch_ms",
    "resume_ms",
    "delivered",
  ],
  "approval.refused": ["approval_id", "session_id", "reason"],
  "owner_shell.open": ["device_label", "unix_user", "session_id", "repo"],
  "owner_shell.close": ["device_label", "unix_user", "reason"],
  "owner_shell.refused": ["device_label", "unix_user", "reason", "status", "repo"],
  // What Publish records of a pull request: lengths and hashes, never the text.
  "publish.start": PUBLISH_DETAIL_KEYS,
  "publish.push": PUBLISH_DETAIL_KEYS,
  "publish.pr": [...PUBLISH_DETAIL_KEYS, "pr_url"],
  "hook.event": ["event", "session_id"],
  "dispatch.nightly_start": ["dispatch_id"],
  "dispatch.nightly": ["dispatch_id", "run_id", "status", "reason"],
  "dispatch.nightly_matched": ["dispatch_id", "run_id", "status", "reason"],
  "dispatch.nightly_finished": ["dispatch_id", "run_id", "status", "reason"],
  "evaluations.export": ["row_count"],
  "experiment.create": ["experiment_id"],
  "experiment.stop": ["experiment_id"],
  "experiment.assign": ["experiment_id", "arm_id", "session_id"],
  "experiment.skipped": ["experiment_id", "session_id"],
  "usage.export": ["row_count", "from", "to"],
  // Counts only, never a record.
  "usage.ingest": ["device_label", "inserted", "updated", "duplicate", "rejected"],
  "usage.limit_snapshot": ["window", "saved"],
  "usage.limit_plan": ["effective_date"],
  "usage.limit_alert_settings": ["window", "threshold", "second_threshold"],
  "usage.unattended_settings": ["reserve_percent", "alert_hours"],
  // The readings in words that Holt writes itself: names of windows, percentages and ages.
  "quota.choice": ["app", "outcome", "provider", "reason", "readings"],
  "quota.settings": ["threshold_percent", "leftover", "leftover_hours"],
  "quota.rule": ["when_low", "also"],
  "arena.recipe_create": ["recipe_id", "version", "skill_file_count", "helper_agent_count"],
  "arena.recipe_update": ["recipe_id", "version", "skill_file_count", "helper_agent_count"],
  "arena.match_create": [
    "match_id",
    "task_id",
    "task_version",
    "setup_count",
    "repeats",
    "run_count",
  ],
  "arena.match_wait": ["task_id", "task_version", "setup_count", "repeats"],
  "arena.match_unwait": [],
  "arena.match_cancel": ["match_id", "cancelled_runs", "completed_runs"],
  "arena.match_delete": ["run_count"],
  "arena.task_create": ["task_version", "project_id", "file_count", "has_check"],
  "arena.task_delete": [],
};

for (const [action, keys] of Object.entries(DETAIL_KEYS)) {
  for (const key of keys) {
    if (NEVER_STORED_KEYS.has(key.toLowerCase()) || key.startsWith("_")) {
      throw new Error(`audit action ${action} may not allow the detail key ${key}`);
    }
  }
}

export interface AuditEntry {
  /** owner, system, admin:<user>, hook:<session id>. */
  actor: string;
  /** A dotted name such as `login.ok`. */
  action: string;
  result: AuditResult;
  /** The tailnet node name or address. Empty when there is none. */
  peer?: string;
  /** Such as `owner/repo#12` or a session id. Empty when there is none. */
  target?: string;
  /** Extra facts, filtered by DETAIL_KEYS, redacted and capped at MAX_DETAIL_BYTES. */
  detail?: Readonly<Record<string, unknown>>;
}

export interface AuditRow {
  id: number;
  ts: string;
  actor: string;
  peer: string;
  action: string;
  target: string;
  result: AuditResult;
  detail: string;
  prev_hash: string;
  hash: string;
}

/** What `audit()` returns. `ok: false` means no row was written; the reason is in the log. */
export type AuditOutcome = { ok: true; id: number } | { ok: false };

/**
 * Appends one row. Synchronous, and never throws.
 *
 * On any failure (the table is missing, the database is locked for longer
 * than the busy timeout, a bad action name) it logs `audit write failed`
 * through the logger and returns `{ ok: false }`. A caller whose action must
 * not happen without a record, such as a dispatch, writes the row first and
 * refuses the action (fails closed) when the result is not ok. Other callers
 * may ignore the result.
 *
 * Called inside an open transaction, the row commits or rolls back with it.
 */
export type AuditFn = (entry: AuditEntry) => AuditOutcome;

/** The part of a logger audit() needs. A pino logger fits. */
export interface AuditLogger {
  error: (fields: { reason: string }, message: string) => void;
}

export interface AuditDependencies {
  db: Db;
  logger: AuditLogger;
  /** The clock. Defaults to `new Date()`. */
  now?: () => Date;
}

/** The length in UTF-8 bytes and the SHA-256 of a text, for a body or title that is never stored. */
export function textFingerprint(text: string): { bytes: number; sha256: string } {
  const clean = wellFormed(text);
  return {
    bytes: Buffer.byteLength(clean, "utf8"),
    sha256: createHash("sha256").update(clean, "utf8").digest("hex"),
  };
}

/** The canonical JSON of a row without its hashes. See the top of this file. */
export function canonicalRow(row: Omit<AuditRow, "prev_hash" | "hash">): string {
  return JSON.stringify({
    id: row.id,
    ts: row.ts,
    actor: row.actor,
    peer: row.peer,
    action: row.action,
    target: row.target,
    result: row.result,
    detail: row.detail,
  });
}

/** The hash of a row whose predecessor's hash is `prevHash`. */
export function rowHash(prevHash: string, row: Omit<AuditRow, "prev_hash" | "hash">): string {
  return createHash("sha256")
    .update(prevHash + canonicalRow(row), "utf8")
    .digest("hex");
}

// Matching control characters is the point of this pattern.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `text` with every lone surrogate replaced by U+FFFD, like
 * String.prototype.toWellFormed. SQLite stores text as UTF-8, where a lone
 * surrogate cannot be written, so it would read back changed and no longer
 * match its hash.
 */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * A text field as it is stored: well-formed UTF-16 (a lone surrogate would be
 * stored as U+FFFD and no longer match its hash), control characters replaced
 * by U+FFFD, token-looking values redacted, then cut to `max` characters.
 * Redaction comes before the cut, so a cut cannot hide a token from it.
 */
function cleanText(value: unknown, max: number): string {
  if (value === undefined) {
    return "";
  }
  if (typeof value !== "string") {
    throw new TypeError("audit entry text fields must be strings");
  }
  const clean = redactText(wellFormed(value).replace(CONTROL_CHARACTERS, "\uFFFD"));
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, max - 1).join("")}…`;
}

function isDetailValue(value: unknown): boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** A dropped key's name as it is listed under `_dropped`. Odd names are not copied. */
function droppedName(key: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(key) ? key : "[other]";
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Cuts JSON text that is longer than MAX_DETAIL_BYTES. The result is still
 * valid JSON and says so plainly:
 *
 *   {"_truncated":true,"_bytes":<original size>,"_head":"<start of the original JSON text>"}
 *
 * `_head` is as long as fits.
 */
export function fitDetail(json: string): string {
  if (byteLength(json) <= MAX_DETAIL_BYTES) {
    return json;
  }
  const chars = Array.from(json);
  const make = (count: number): string =>
    JSON.stringify({
      _truncated: true,
      _bytes: byteLength(json),
      _head: chars.slice(0, count).join(""),
    });
  // The size grows with the head, so search for the longest head that fits.
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(make(mid)) <= MAX_DETAIL_BYTES) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return make(low);
}

/**
 * The stored `detail`: only the keys DETAIL_KEYS allows for `action`, with
 * plain values, then redacted (redact.ts), serialised and capped. When a key
 * is dropped, its name is listed under `_dropped`, so the row shows that
 * something was left out, but not what it held.
 */
export function buildDetail(
  action: string,
  detail: Readonly<Record<string, unknown>> | undefined,
): string {
  const allowed = new Set(Object.hasOwn(DETAIL_KEYS, action) ? (DETAIL_KEYS[action] ?? []) : []);
  const kept: Record<string, unknown> = {};
  const dropped = new Set<string>();
  if (detail !== undefined && detail !== null) {
    for (const key of Object.keys(detail)) {
      let value: unknown;
      try {
        value = detail[key];
      } catch {
        dropped.add(droppedName(key));
        continue;
      }
      if (!allowed.has(key) || NEVER_STORED_KEYS.has(key.toLowerCase()) || !isDetailValue(value)) {
        dropped.add(droppedName(key));
        continue;
      }
      kept[key] = typeof value === "string" ? wellFormed(value) : value;
    }
  }
  if (dropped.size > 0) {
    kept["_dropped"] = [...dropped].sort();
  }
  return fitDetail(JSON.stringify(redact(kept)));
}

type Statement = Database.Statement<unknown[]>;

interface Statements {
  last: Statement;
  sequence: Statement;
  insert: Statement;
}

const statementCache = new WeakMap<Db, Statements>();

function statementsFor(db: Db): Statements {
  let statements = statementCache.get(db);
  if (statements === undefined) {
    statements = {
      last: db.prepare<unknown[]>("SELECT id, hash FROM audit ORDER BY id DESC LIMIT 1"),
      sequence: db.prepare<unknown[]>("SELECT seq FROM sqlite_sequence WHERE name = 'audit'"),
      insert: db.prepare<unknown[]>(
        "INSERT INTO audit (id, ts, actor, peer, action, target, result, detail, prev_hash, hash) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
    };
    statementCache.set(db, statements);
  }
  return statements;
}

/**
 * Writes one row and returns its id. Throws on any problem; `audit()` catches.
 *
 * The previous hash is read and the row inserted in one BEGIN IMMEDIATE
 * transaction, which takes SQLite's write lock before the read. Two writers
 * (the server and holt-admin) are therefore serialised, and each one chains
 * onto the row the other committed, so the chain cannot fork.
 */
function appendRow(db: Db, entry: AuditEntry, now: Date): number {
  const action = entry.action;
  if (
    typeof action !== "string" ||
    action.length > MAX_ACTION_CHARS ||
    !ACTION_PATTERN.test(action) ||
    redactText(action) !== action
  ) {
    throw new TypeError("audit entry has an invalid action name");
  }
  if (!(AUDIT_RESULTS as readonly unknown[]).includes(entry.result)) {
    throw new TypeError("audit entry has an invalid result");
  }
  const actor = cleanText(entry.actor, MAX_TEXT_CHARS.actor);
  if (actor === "") {
    throw new TypeError("audit entry has no actor");
  }
  const fields = {
    ts: now.toISOString(),
    actor,
    peer: cleanText(entry.peer, MAX_TEXT_CHARS.peer),
    action,
    target: cleanText(entry.target, MAX_TEXT_CHARS.target),
    result: entry.result,
    detail: buildDetail(action, entry.detail),
  };
  const statements = statementsFor(db);
  const write = db.transaction((): number => {
    const last = statements.last.get() as { id: number; hash: string } | undefined;
    const sequence = statements.sequence.get() as { seq: number } | undefined;
    const id = Math.max(last?.id ?? 0, sequence?.seq ?? 0) + 1;
    const prevHash = last?.hash ?? GENESIS_HASH;
    const row = { id, ...fields };
    const hash = rowHash(prevHash, row);
    statements.insert.run(
      id,
      row.ts,
      row.actor,
      row.peer,
      row.action,
      row.target,
      row.result,
      row.detail,
      prevHash,
      hash,
    );
    return id;
  });
  return write.immediate();
}

/** Returns the `audit(entry)` function for one database. See AuditFn for the contract. */
export function createAudit(deps: AuditDependencies): AuditFn {
  const now = deps.now ?? (() => new Date());
  return (entry) => {
    try {
      return { ok: true, id: appendRow(deps.db, entry, now()) };
    } catch (error) {
      try {
        // A caller's getter may throw private text, or even an object with getters.
        const code = types.isNativeError(error)
          ? Object.getOwnPropertyDescriptor(error, "code")?.value
          : undefined;
        deps.logger.error({ reason: knownErrorCode(code) ?? "write_failed" }, "audit write failed");
      } catch {
        // The logger failing too must still not throw into the caller.
      }
      return { ok: false };
    }
  };
}

/** True when the database has the audit table (migration 0002 has run). */
export function hasAuditTable(db: Db): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit'").get() !==
    undefined
  );
}

export type VerifyResult =
  { ok: true; rows: number } | { ok: false; rows: number; brokenId: number; reason: string };

/**
 * Checks consecutive ids and hash links from genesis, then compares the last
 * id with SQLite's recorded sequence. Both reads share one snapshot.
 */
export function verifyAuditChain(db: Db): VerifyResult {
  const rows = db.prepare(
    "SELECT id, ts, actor, peer, action, target, result, detail, prev_hash, hash FROM audit ORDER BY id",
  );
  return db.transaction((): VerifyResult => {
    let expected = GENESIS_HASH;
    let count = 0;
    for (const row of rows.iterate() as IterableIterator<AuditRow>) {
      if (row.id !== count + 1) {
        return { ok: false, rows: count, brokenId: row.id, reason: `expected row id ${count + 1}` };
      }
      if (row.prev_hash !== expected) {
        return {
          ok: false,
          rows: count,
          brokenId: row.id,
          reason: "its prev_hash is not the hash of the row before it",
        };
      }
      if (rowHash(row.prev_hash, row) !== row.hash) {
        return {
          ok: false,
          rows: count,
          brokenId: row.id,
          reason: "its hash does not match its contents",
        };
      }
      expected = row.hash;
      count += 1;
    }
    const sequence = db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit'")
      .pluck()
      .get();
    if (typeof sequence === "number" && sequence > count) {
      return {
        ok: false,
        rows: count,
        brokenId: count + 1,
        reason: `rows after id ${count} were removed`,
      };
    }
    return { ok: true, rows: count };
  })();
}

export interface AuditQuery {
  /** At most this many rows, newest first. */
  limit: number;
  /** Only rows with a smaller id. */
  before?: number | undefined;
  /** Only rows whose action starts with this text, compared literally. Empty for all. */
  actionPrefix?: string | undefined;
  result?: AuditResult | undefined;
}

/**
 * Computes the tightest exclusive upper bound for a literal prefix scan under
 * SQLite's BINARY (UTF-8) collation, or null when the last code unit cannot be
 * incremented safely without crossing surrogates.
 */
function nextPrefixBound(prefix: string): string | null {
  if (prefix.length === 0) return null;
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd7ff) return null;
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

/**
 * Rows newest first. The prefix is compared literally (never LIKE, so `_` and
 * `%` are plain characters) using an indexable range scan when possible.
 */
export function queryAudit(db: Db, query: AuditQuery): AuditRow[] {
  const prefix =
    query.actionPrefix === undefined || query.actionPrefix === "" ? null : query.actionPrefix;
  const clauses: string[] = [];
  const params: Record<string, string | number> = { limit: query.limit };
  if (query.before !== undefined) {
    clauses.push("id < @before");
    params["before"] = query.before;
  }
  if (prefix !== null) {
    const prefixEnd = nextPrefixBound(prefix);
    params["prefix"] = prefix;
    if (prefixEnd !== null) {
      clauses.push("action >= @prefix AND action < @prefixEnd");
      params["prefixEnd"] = prefixEnd;
    } else {
      clauses.push("substr(action, 1, length(@prefix)) = @prefix");
    }
  }
  if (query.result !== undefined) {
    clauses.push("result = @result");
    params["result"] = query.result;
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")} ` : "";
  return db
    .prepare(
      "SELECT id, ts, actor, peer, action, target, result, detail, prev_hash, hash FROM audit " +
        `${where}ORDER BY id DESC LIMIT @limit`,
    )
    .all(params) as AuditRow[];
}
