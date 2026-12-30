import type { PairingCodeStatusDto } from "@holt/shared";
import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import { newPairingCode, normalizePairingCode, PAIRING_CODE_LENGTH, sha256Hex } from "./codes.js";
import {
  insertSession,
  isSessionScope,
  liveSession,
  type SessionOrigin,
  type SessionRow,
  type SessionScope,
} from "./sessions.js";

/**
 * One-time pairing codes. `holt-admin pair` creates one and prints it once, and
 * a signed-in browser can make one for another device; `POST /api/pair` trades
 * it for a session. The table holds only the code's SHA-256 (of the normalized
 * code, see normalizePairingCode).
 *
 * A code of the box makes a freshly verified session. A code of a browser hands
 * on that browser's `verified_at`, so it never renews what the owner shell and
 * Publish ask for, and works only while the browser that made it is signed in.
 */

/** How long a pairing code works after it is printed. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
/** Failed attempts allowed within PAIRING_WINDOW_MS, across all callers, before refusing. */
export const PAIRING_MAX_FAILURES = 5;
export const PAIRING_WINDOW_MS = 60 * 1000;
/** How long every attempt is refused once the limit is reached. */
export const PAIRING_LOCKOUT_MS = 10 * 60 * 1000;
/** Codes one browser may make within BROWSER_CODE_WINDOW_MS. */
export const BROWSER_CODES_PER_WINDOW = 5;
export const BROWSER_CODE_WINDOW_MS = 60 * 60 * 1000;
/** Used and expired codes are deleted this long after they expire. */
const CODE_RETENTION_MS = 24 * 60 * 60 * 1000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** True when the database has the sign-in tables (migration 0003 has run). */
export function hasSignInTables(db: Db): boolean {
  const count = db
    .prepare(
      "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('pairing_codes', 'sessions')",
    )
    .pluck()
    .get();
  return count === 2;
}

/**
 * What a code grants. A `usage:push` code also names the device: its label is
 * chosen by holt-admin, never by the device, because it becomes the `source` of
 * every row the device sends.
 */
export type PairingGrant = { scope: "full" } | { scope: "usage:push"; deviceLabel: string };

export const FULL_GRANT: PairingGrant = { scope: "full" };

/** The longest label of a usage device: it is stored as `limit_snapshots.source` too. */
export const MAX_PUSH_LABEL_CHARS = 40;
const PUSH_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** Sources Holt writes itself, which a device may not be named after. */
const RESERVED_SOURCES: ReadonlySet<string> = new Set([
  "box",
  "manual",
  "codex_log",
  "gemini_usage",
  "mini-pc",
]);

/**
 * True when `label` may name a usage device: a letter or digit, then letters,
 * digits, `.`, `_` or `-`, at most MAX_PUSH_LABEL_CHARS, and none of the
 * sources Holt writes itself.
 */
export function isPushDeviceLabel(label: string): boolean {
  return PUSH_LABEL.test(label) && !RESERVED_SOURCES.has(label.toLowerCase());
}

/** Three groups of four code characters, joined by nothing or by one separator throughout. */
const CODE_SHAPE = /^[0-9A-TV-Z]{4}([-._]?)[0-9A-TV-Z]{4}\1[0-9A-TV-Z]{4}$/i;

/**
 * True when a usage device label is, or may be, a pairing code: it has the shape
 * of one, or holds a stored one. Such a label is refused before it is written
 * anywhere, because it goes into the tables and the audit log as it is. A code of
 * another server is not in this database, so the shape alone is enough.
 */
export function looksLikePairingCode(db: Db, label: string): boolean {
  return CODE_SHAPE.test(label) || holdsStoredCode(db, foldLabel(label));
}

/** Thrown by createPairingCode for a usage device label that looks like a pairing code. */
export class PairingCodeLabelError extends Error {
  constructor() {
    super("a usage device label must not look like a pairing code");
    this.name = "PairingCodeLabelError";
  }
}

export interface CreatedCode {
  /** The code, unformatted. Print it once; it is stored nowhere. */
  code: string;
  expiresAt: string;
}

/**
 * Stores the digest of a new code and returns the code. The row and its
 * `pair.create` audit row commit together: when the audit write fails, no
 * code is created (the caller prints nothing) and this throws. It throws a
 * PairingCodeLabelError, and writes nothing, for a label that looks like a code.
 */
export function createPairingCode(
  db: Db,
  audit: AuditFn,
  actor: string,
  detail: Readonly<Record<string, unknown>>,
  nowMs: number = Date.now(),
  grant: PairingGrant = FULL_GRANT,
): CreatedCode {
  if (grant.scope === "usage:push" && !isPushDeviceLabel(grant.deviceLabel)) {
    throw new Error("a usage device label must be 1 to 40 letters, digits, '.', '_' or '-'");
  }
  const label = grant.scope === "usage:push" ? grant.deviceLabel : null;
  return db
    .transaction((): CreatedCode => {
      if (label !== null && looksLikePairingCode(db, label)) {
        throw new PairingCodeLabelError();
      }
      db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").run(
        iso(nowMs - CODE_RETENTION_MS),
      );
      const code = newPairingCode();
      const expiresAt = iso(nowMs + PAIRING_CODE_TTL_MS);
      db.prepare(
        "INSERT INTO pairing_codes (code_hash, created_at, expires_at, used_at, scope, device_label) " +
          "VALUES (?, ?, ?, NULL, ?, ?)",
      ).run(sha256Hex(code), iso(nowMs), expiresAt, grant.scope, label);
      const written = audit({
        actor,
        action: "pair.create",
        result: "ok",
        detail: {
          ...detail,
          expires_at: expiresAt,
          scope: grant.scope,
          ...(label === null ? {} : { device_label: label }),
        },
      });
      if (!written.ok) {
        throw new Error("the audit log entry could not be written, so no code was created");
      }
      return { code, expiresAt };
    })
    .immediate();
}

export type BrowserCodeError =
  /** The issuer is signed out, expired, or not a `full` session. */
  | "issuer_not_allowed"
  /** A browser that was itself paired by a browser may not add another one. */
  | "only_direct_session_can_pair"
  | "invalid_label"
  | "rate_limited";

export type BrowserCodeResult =
  | {
      ok: true;
      id: number;
      /** The code, unformatted. Show it once; it is stored nowhere. */
      code: string;
      expires_at: string;
      scope: SessionScope;
    }
  | { ok: false; error: BrowserCodeError };

/**
 * Makes a pairing code for a signed-in browser. Everything is decided and
 * written in one transaction, on the issuer's row as it is now and not as the
 * request saw it:
 *
 * - the issuer must be a live `full` session, and for a `full` code one that was
 *   paired on the box, so a stolen paired browser cannot start a chain;
 * - at most BROWSER_CODES_PER_WINDOW codes per issuer and window;
 * - an earlier unused code of the issuer stops working.
 *
 * Throws, and creates nothing, when the audit row cannot be written.
 */
export function createBrowserPairingCode(
  db: Db,
  audit: AuditFn,
  issuerSession: Pick<SessionRow, "id">,
  nowMs: number,
  grant: PairingGrant,
  options: { peer?: string } = {},
): BrowserCodeResult {
  if (grant.scope === "usage:push" && !isPushDeviceLabel(grant.deviceLabel)) {
    return { ok: false, error: "invalid_label" };
  }
  const label = grant.scope === "usage:push" ? grant.deviceLabel : null;
  return db
    .transaction((): BrowserCodeResult => {
      const issuer = liveSession(db, issuerSession.id, nowMs);
      if (issuer === undefined || issuer.scope !== "full") {
        return { ok: false, error: "issuer_not_allowed" };
      }
      if (grant.scope === "full" && issuer.added_by !== null) {
        return { ok: false, error: "only_direct_session_can_pair" };
      }
      if (label !== null && looksLikePairingCode(db, label)) {
        return { ok: false, error: "invalid_label" };
      }
      const made = db
        .prepare(
          "SELECT count(*) FROM pairing_codes WHERE created_by_session = ? AND created_at > ?",
        )
        .pluck()
        .get(issuer.id, iso(nowMs - BROWSER_CODE_WINDOW_MS)) as number;
      if (made >= BROWSER_CODES_PER_WINDOW) {
        return { ok: false, error: "rate_limited" };
      }
      const now = iso(nowMs);
      db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").run(
        iso(nowMs - CODE_RETENTION_MS),
      );
      // Marked used, not deleted, so replaced codes still count for the limit above.
      db.prepare(
        "UPDATE pairing_codes SET used_at = ?, cancelled_at = ? " +
          "WHERE created_by_session = ? AND used_at IS NULL AND expires_at > ?",
      ).run(now, now, issuer.id, now);
      const code = newPairingCode();
      const expiresAt = iso(nowMs + PAIRING_CODE_TTL_MS);
      const inserted = db
        .prepare(
          "INSERT INTO pairing_codes (code_hash, created_at, expires_at, used_at, scope, " +
            "device_label, verified_at, created_by_session) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)",
        )
        .run(sha256Hex(code), now, expiresAt, grant.scope, label, issuer.verified_at, issuer.id);
      const written = audit({
        actor: "owner",
        action: "pair.create",
        result: "ok",
        target: `session:${issuer.id}`,
        ...(options.peer === undefined ? {} : { peer: options.peer }),
        detail: {
          via: "browser",
          issuer_session_id: issuer.id,
          expires_at: expiresAt,
          scope: grant.scope,
          ...(label === null ? {} : { device_label: label }),
        },
      });
      if (!written.ok) {
        throw new Error("the audit log entry could not be written, so no code was created");
      }
      return {
        ok: true,
        id: Number(inserted.lastInsertRowid),
        code,
        expires_at: expiresAt,
        scope: grant.scope,
      };
    })
    .immediate();
}

/**
 * Ends an unused code that this session's browser made. Returns false, and
 * records nothing, when there is no such code. A code that has expired, or is of
 * another session or of the box, answers the same.
 */
export function cancelPairingCode(
  db: Db,
  audit: AuditFn,
  codeId: number,
  issuerSessionId: number,
  peer: string,
  nowMs: number = Date.now(),
): boolean {
  const now = iso(nowMs);
  const cancelled = db
    .prepare(
      "UPDATE pairing_codes SET used_at = ?, cancelled_at = ? " +
        "WHERE id = ? AND created_by_session = ? AND used_at IS NULL AND expires_at > ?",
    )
    .run(now, now, codeId, issuerSessionId, now);
  if (cancelled.changes === 0) {
    return false;
  }
  // The code stays cancelled when this row cannot be written, like a revoked session.
  audit({
    actor: "owner",
    action: "pair.cancel",
    result: "ok",
    peer,
    target: `session:${issuerSessionId}`,
    detail: { issuer_session_id: issuerSessionId },
  });
  return true;
}

/** Never reveal whether a code belongs to another session or was printed on the box. */
export function getBrowserPairingCodeStatus(
  db: Db,
  codeId: number,
  issuerSessionId: number,
  nowMs: number,
): PairingCodeStatusDto | undefined {
  const row = db
    .prepare(
      "SELECT p.redeemed_session_id, p.cancelled_at, p.used_at, p.expires_at, s.device_label " +
        "FROM pairing_codes p LEFT JOIN sessions s ON s.id = p.redeemed_session_id " +
        "WHERE p.id = ? AND p.created_by_session = ?",
    )
    .get(codeId, issuerSessionId) as
    | {
        redeemed_session_id: number | null;
        cancelled_at: string | null;
        used_at: string | null;
        expires_at: string;
        device_label: string | null;
      }
    | undefined;
  if (row === undefined) return undefined;
  if (row.redeemed_session_id !== null) {
    return {
      id: codeId,
      status: "redeemed",
      session_id: row.redeemed_session_id,
      ...(row.device_label ? { device_label: row.device_label } : {}),
    };
  }
  // Revoking the issuing session also consumes its unused codes.
  if (row.cancelled_at !== null || row.used_at !== null) return { id: codeId, status: "cancelled" };
  return { id: codeId, status: Date.parse(row.expires_at) <= nowMs ? "expired" : "pending" };
}

export type RedeemResult =
  | { ok: true; sessionId: number; secret: string; scope: SessionScope; deviceLabel: string }
  | { ok: false };

/** What a device label becomes when it would reveal a pairing code. */
export const REDACTED_DEVICE_LABEL = "unnamed device";

/** A label the way a code is read: upper case, only letters and digits, I and L as 1, O as 0. */
function foldLabel(label: string): string {
  return label
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/** True when any PAIRING_CODE_LENGTH characters of a folded label are a stored code. */
function holdsStoredCode(db: Db, folded: string): boolean {
  const hashes = new Set<string>();
  for (let start = 0; start + PAIRING_CODE_LENGTH <= folded.length; start += 1) {
    hashes.add(sha256Hex(folded.slice(start, start + PAIRING_CODE_LENGTH)));
  }
  if (hashes.size === 0) {
    return false;
  }
  const marks = Array.from(hashes, () => "?").join(", ");
  return (
    db
      .prepare(`SELECT 1 FROM pairing_codes WHERE code_hash IN (${marks}) LIMIT 1`)
      .get(...hashes) !== undefined
  );
}

/**
 * The device label to store. A label that holds the pairing code being
 * redeemed or any other stored code (in any case, with or without separators,
 * with look-alike letters, inside longer text) is replaced by
 * REDACTED_DEVICE_LABEL: the label goes into the sessions table, the audit
 * log and `holt-admin sessions`, and a code that was typed in the wrong field
 * must not end up there. Only the code's digest is ever stored, so every
 * 12-character window of the label, read as a code, is hashed and looked up.
 */
export function storableDeviceLabel(db: Db, label: string, normalizedCode: string): string {
  const folded = foldLabel(label);
  return folded.includes(normalizedCode) || holdsStoredCode(db, folded)
    ? REDACTED_DEVICE_LABEL
    : label;
}

/**
 * Marks the code used and creates a session, in one transaction with the
 * audit row `record` writes (it gets the session id and the label as
 * stored, see storableDeviceLabel): when `record` returns false, nothing
 * changes (the code stays unused, no session exists) and this throws. Fails the
 * same way, after the same single lookup by digest, for a code that does not
 * exist, has expired, was used already, or cannot be a code at all, and, when
 * `expectedScope` is given, for a code of another scope (which stays unused):
 * the laptop command asks for `usage:push`, so a full code typed into it never
 * leaves a full session on the laptop.
 *
 * A code that a browser made also fails, and is used up, when that browser's
 * session was revoked or ran out: the caller sees the same refusal.
 *
 * The session gets the code's scope. A `usage:push` session gets the code's
 * label; the label the device sent is ignored.
 */
export function redeemPairingCode(
  db: Db,
  input: string,
  deviceLabel: string,
  nowMs: number,
  record: (sessionId: number, storedLabel: string, scope: SessionScope) => boolean = () => true,
  expectedScope?: SessionScope,
): RedeemResult {
  const normalized = normalizePairingCode(input);
  // A malformed code is hashed and looked up like any other, so it takes as long.
  const hash = sha256Hex(normalized ?? `invalid:${input}`);
  return db
    .transaction((): RedeemResult => {
      const now = iso(nowMs);
      // The immediate transaction holds the write lock through the session insert and code update.
      const used = db
        .prepare(
          "SELECT id, scope, device_label, verified_at, created_by_session FROM pairing_codes " +
            "WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? AND scope = coalesce(?, scope)",
        )
        .get(hash, now, expectedScope ?? null) as
        | {
            id: number;
            scope: string;
            device_label: string | null;
            verified_at: string | null;
            created_by_session: number | null;
          }
        | undefined;
      if (used === undefined || normalized === undefined || !isSessionScope(used.scope)) {
        return { ok: false };
      }
      let origin: SessionOrigin | undefined;
      if (used.created_by_session !== null) {
        const issuer = liveSession(db, used.created_by_session, nowMs);
        if (issuer === undefined || issuer.scope !== "full") {
          db.prepare("UPDATE pairing_codes SET used_at = ?, cancelled_at = ? WHERE id = ?").run(
            now,
            now,
            used.id,
          );
          return { ok: false };
        }
        // Never "now": only the box makes a sign-in fresh.
        origin = { verifiedAt: used.verified_at ?? issuer.verified_at, addedBy: issuer.id };
      }
      const scope = used.scope;
      const storedLabel =
        scope === "usage:push" && used.device_label !== null
          ? used.device_label
          : storableDeviceLabel(db, deviceLabel, normalized);
      const session = insertSession(db, storedLabel, nowMs, scope, origin);
      db.prepare("UPDATE pairing_codes SET used_at = ?, redeemed_session_id = ? WHERE id = ?").run(
        now,
        session.id,
        used.id,
      );
      if (!record(session.id, storedLabel, scope)) {
        throw new Error("the audit log entry could not be written, so no session was created");
      }
      return {
        ok: true,
        sessionId: session.id,
        secret: session.secret,
        scope,
        deviceLabel: storedLabel,
      };
    })
    .immediate();
}

/**
 * The pairing rate limit, shared by every caller: at most
 * PAIRING_MAX_FAILURES failed attempts within PAIRING_WINDOW_MS. The failure
 * that reaches the limit starts PAIRING_LOCKOUT_MS during which every attempt
 * is refused before its code is looked at, a correct one included.
 *
 * It lives in memory: a restart of the server clears it, which only the
 * holt user can cause.
 */
export class PairingLimiter {
  private failures: number[] = [];
  private lockedUntil = 0;
  private lockouts = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Milliseconds until attempts are allowed again, or 0 when they are. */
  lockedForMs(): number {
    return Math.max(0, this.lockedUntil - this.now());
  }

  /** How many lockouts have started, so a caller can tell a new one from one it has seen. */
  lockoutCount(): number {
    return this.lockouts;
  }

  /** Counts a failed attempt. Returns true when this failure started a lockout. */
  recordFailure(): boolean {
    const now = this.now();
    this.failures = this.failures.filter((at) => now - at < PAIRING_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length >= PAIRING_MAX_FAILURES) {
      this.failures = [];
      this.lockedUntil = now + PAIRING_LOCKOUT_MS;
      this.lockouts += 1;
      return true;
    }
    return false;
  }

  /** Failed attempts in the current window. */
  recentFailures(): number {
    const now = this.now();
    return this.failures.filter((at) => now - at < PAIRING_WINDOW_MS).length;
  }
}
