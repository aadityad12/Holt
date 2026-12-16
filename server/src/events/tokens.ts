/**
 * The per-session hook token. Holt makes one when a session's agent starts and
 * hands it to the agent as HOLT_SESSION_TOKEN (through the 0600 variable file of
 * `agentctl start`, never as an argument). Only its SHA-256 is stored. The token
 * lets the agent's hook post events for that one session, on the agent socket,
 * and for nothing else; it stops working when the session ends.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.js";
import { forgetSecret, rememberSecret } from "../redact.js";

/**
 * A token is `hst_` and 64 hex digits (32 random bytes). The prefix lets the
 * redactor recognize one even after a restart, when it is no longer remembered.
 */
export const SESSION_TOKEN_PREFIX = "hst_";
const SESSION_TOKEN_SHAPE = /^hst_[0-9a-f]{64}$/;

/** The most characters of an `Authorization` header that are looked at. */
const MAX_HEADER_CHARS = 200;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The token in an `Authorization: Bearer <token>` header, or undefined when it is not well formed. */
export function bearerToken(header: unknown): string | undefined {
  if (typeof header !== "string" || header.length > MAX_HEADER_CHARS) {
    return undefined;
  }
  const match = /^Bearer ([^\s]+)$/.exec(header);
  const token = match?.[1];
  return token !== undefined && SESSION_TOKEN_SHAPE.test(token) ? token : undefined;
}

export type TokenCheck =
  { ok: true; sessionId: string } | { ok: false; reason: "missing" | "unknown" | "revoked" };

export class SessionTokens {
  /** Active tokens issued by this instance, so revoke/replace forgets them from `exactSecrets`. */
  private readonly liveTokens = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Makes the token of a session and stores its hash. Returns the token, which
   * exists nowhere else. A token the session had before is replaced.
   */
  issue(sessionId: string): string {
    const previous = this.liveTokens.get(sessionId);
    const token = `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
    // Before anything else can log it: from here on, text that holds it is redacted.
    rememberSecret(token);
    this.liveTokens.set(sessionId, token);
    try {
      this.db
        .prepare(
          "INSERT INTO session_tokens (session_id, token_hash, created_at, revoked_at) " +
            "VALUES (?, ?, ?, NULL) " +
            "ON CONFLICT (session_id) DO UPDATE SET token_hash = excluded.token_hash, " +
            "created_at = excluded.created_at, revoked_at = NULL",
        )
        .run(sessionId, hashToken(token), new Date(this.now()).toISOString());
    } catch (error) {
      forgetSecret(token);
      if (previous !== undefined) {
        this.liveTokens.set(sessionId, previous);
      } else {
        this.liveTokens.delete(sessionId);
      }
      throw error;
    }
    if (previous !== undefined) {
      forgetSecret(previous);
    }
    return token;
  }

  /** Ends a session's token. Safe to call again, and for a session that never had one. */
  revoke(sessionId: string): void {
    const live = this.liveTokens.get(sessionId);
    if (live !== undefined) {
      forgetSecret(live);
      this.liveTokens.delete(sessionId);
    }
    this.db
      .prepare(
        "UPDATE session_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
      )
      .run(new Date(this.now()).toISOString(), sessionId);
  }

  /** Which session a presented token belongs to, if it is live. */
  check(token: string | undefined): TokenCheck {
    if (token === undefined) {
      return { ok: false, reason: "missing" };
    }
    const presented = hashToken(token);
    const row = this.db
      .prepare("SELECT session_id, token_hash, revoked_at FROM session_tokens WHERE token_hash = ?")
      .get(presented) as
      { session_id: string; token_hash: string; revoked_at: string | null } | undefined;
    if (row === undefined) {
      return { ok: false, reason: "unknown" };
    }
    // The lookup is by hash, which tells an attacker nothing about the token;
    // the comparison itself is still constant-time.
    const stored = Buffer.from(row.token_hash, "utf8");
    const given = Buffer.from(presented, "utf8");
    if (stored.length !== given.length || !timingSafeEqual(stored, given)) {
      return { ok: false, reason: "unknown" };
    }
    if (row.revoked_at !== null) {
      return { ok: false, reason: "revoked" };
    }
    return { ok: true, sessionId: row.session_id };
  }
}
