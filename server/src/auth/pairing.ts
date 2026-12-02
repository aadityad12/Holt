import type { AuditFn } from "../audit.js";
import type { Db } from "../db.js";
import { newPairingCode, normalizePairingCode, PAIRING_CODE_LENGTH, sha256Hex } from "./codes.js";
import { insertSession } from "./sessions.js";

/**
 * One-time pairing codes. `holt-admin pair` creates one and prints it once;
 * `POST /api/pair` trades it for a session. The table holds only the code's
 * SHA-256 (of the normalized code, see normalizePairingCode).
 */

/** How long a pairing code works after it is printed. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
/** Failed attempts allowed within PAIRING_WINDOW_MS, across all callers, before refusing. */
export const PAIRING_MAX_FAILURES = 5;
export const PAIRING_WINDOW_MS = 60 * 1000;
/** How long every attempt is refused once the limit is reached. */
export const PAIRING_LOCKOUT_MS = 10 * 60 * 1000;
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

export interface CreatedCode {
  /** The code, unformatted. Print it once; it is stored nowhere. */
  code: string;
  expiresAt: string;
}

/**
 * Stores the digest of a new code and returns the code. The row and its
 * `pair.create` audit row commit together: when the audit write fails, no
 * code is created (the caller prints nothing) and this throws.
 */
export function createPairingCode(
  db: Db,
  audit: AuditFn,
  actor: string,
  detail: Readonly<Record<string, unknown>>,
  nowMs: number = Date.now(),
): CreatedCode {
  return db
    .transaction((): CreatedCode => {
      db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").run(
        iso(nowMs - CODE_RETENTION_MS),
      );
      const code = newPairingCode();
      const expiresAt = iso(nowMs + PAIRING_CODE_TTL_MS);
      db.prepare(
        "INSERT INTO pairing_codes (code_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, NULL)",
      ).run(sha256Hex(code), iso(nowMs), expiresAt);
      const written = audit({
        actor,
        action: "pair.create",
        result: "ok",
        detail: { ...detail, expires_at: expiresAt },
      });
      if (!written.ok) {
        throw new Error("the audit log entry could not be written, so no code was created");
      }
      return { code, expiresAt };
    })
    .immediate();
}

export type RedeemResult = { ok: true; sessionId: number; secret: string } | { ok: false };

/** What a device label becomes when it would reveal a pairing code. */
export const REDACTED_DEVICE_LABEL = "unnamed device";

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
  // The label the way a code is read: upper case, only letters and digits, I and L as 1, O as 0.
  const folded = label
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (folded.includes(normalizedCode)) {
    return REDACTED_DEVICE_LABEL;
  }
  const hashes = new Set<string>();
  for (let start = 0; start + PAIRING_CODE_LENGTH <= folded.length; start += 1) {
    hashes.add(sha256Hex(folded.slice(start, start + PAIRING_CODE_LENGTH)));
  }
  if (hashes.size === 0) {
    return label;
  }
  const marks = Array.from(hashes, () => "?").join(", ");
  const known = db
    .prepare(`SELECT 1 FROM pairing_codes WHERE code_hash IN (${marks}) LIMIT 1`)
    .get(...hashes);
  return known === undefined ? label : REDACTED_DEVICE_LABEL;
}

/**
 * Marks the code used and creates a session, in one transaction with the
 * audit row `record` writes (it gets the session id and the label as
 * stored, see storableDeviceLabel): when `record` returns false, nothing
 * changes (the code stays unused, no session exists) and this throws. Fails the
 * same way, after the same single lookup by digest, for a code that does not
 * exist, has expired, was used already, or cannot be a code at all.
 */
export function redeemPairingCode(
  db: Db,
  input: string,
  deviceLabel: string,
  nowMs: number,
  record: (sessionId: number, storedLabel: string) => boolean = () => true,
): RedeemResult {
  const normalized = normalizePairingCode(input);
  // A malformed code is hashed and looked up like any other, so it takes as long.
  const hash = sha256Hex(normalized ?? `invalid:${input}`);
  return db
    .transaction((): RedeemResult => {
      const now = iso(nowMs);
      const used = db
        .prepare(
          "UPDATE pairing_codes SET used_at = ? " +
            "WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id",
        )
        .get(now, hash, now);
      if (used === undefined || normalized === undefined) {
        return { ok: false };
      }
      const storedLabel = storableDeviceLabel(db, deviceLabel, normalized);
      const session = insertSession(db, storedLabel, nowMs);
      if (!record(session.id, storedLabel)) {
        throw new Error("the audit log entry could not be written, so no session was created");
      }
      return { ok: true, sessionId: session.id, secret: session.secret };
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
