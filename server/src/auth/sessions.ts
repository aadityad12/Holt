import type { Db } from "../db.js";
import { digestsEqual, isSessionSecretShape, newSessionSecret, sha256Hex } from "./codes.js";

/**
 * Browser sessions. A session is created by a pairing code (pairing.ts) and
 * carried by the `__Host-holt_session` cookie, whose value is a random secret.
 * The `sessions` table stores only the secret's SHA-256.
 */

export const SESSION_COOKIE = "__Host-holt_session";
/** A session not used for this long ends. */
export const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** A session ends this long after it was created, however much it is used. */
export const SESSION_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
/** last_seen_at is written at most this often per session. */
export const LAST_SEEN_WRITE_MS = 60 * 1000;
/** How often open WebSockets are checked against the sessions table. */
export const CONNECTION_SWEEP_MS = 1000;

/**
 * What a session may do. `full` is the owner's browser. `usage:push` is a device
 * that uploads usage counts (#36): the request rules accept it on POST
 * /api/usage/ingest alone (rules.ts).
 */
export type SessionScope = "full" | "usage:push";
export const SESSION_SCOPES: readonly SessionScope[] = ["full", "usage:push"];

export function isSessionScope(value: unknown): value is SessionScope {
  return value === "full" || value === "usage:push";
}

export interface SessionRow {
  id: number;
  device_label: string;
  scope: SessionScope;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  /**
   * When the box vouched for this sign-in (a code of holt-admin was redeemed).
   * A session paired from another browser has that browser's value, so pairing
   * never makes a sign-in fresher. Freshness checks use this, not created_at.
   */
  verified_at: string;
  /** The session whose browser made the pairing code, or null when paired on the box. */
  added_by: number | null;
}

/** The columns of a SessionRow after `id`. A row without verified_at counts from its creation. */
const SESSION_COLUMNS =
  "device_label, scope, created_at, last_seen_at, expires_at, " +
  "coalesce(verified_at, created_at) AS verified_at, added_by";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** True when a session row is still usable at `nowMs`: not past either lifetime. */
export function sessionIsLive(row: SessionRow, nowMs: number): boolean {
  const expires = Date.parse(row.expires_at);
  const lastSeen = Date.parse(row.last_seen_at);
  return (
    Number.isFinite(expires) &&
    Number.isFinite(lastSeen) &&
    nowMs < expires &&
    nowMs < lastSeen + SESSION_IDLE_MS
  );
}

/**
 * The `Set-Cookie` value for a new session secret.
 * Uses `SameSite=Lax` so installed Android home-screen launches (which Chrome
 * treats as cross-site top-level navigations) still send the cookie on `GET /`;
 * CSRF is blocked by requiring exact `Origin` on non-GET requests and WebSocket upgrades.
 */
export function sessionCookie(secret: string): string {
  return (
    `${SESSION_COOKIE}=${secret}; Max-Age=${Math.floor(SESSION_ABSOLUTE_MS / 1000)}; ` +
    "Path=/; HttpOnly; Secure; SameSite=Lax"
  );
}

/**
 * The session secret from a Cookie header, or undefined when there is none,
 * when the cookie appears more than once, or when its value does not have the
 * shape of a secret. Other cookies are ignored.
 */
export function sessionSecretFromCookies(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const values: string[] = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index !== -1 && part.slice(0, index).trim() === SESSION_COOKIE) {
      values.push(part.slice(index + 1).trim());
    }
  }
  const [value] = values;
  return values.length === 1 && value !== undefined && isSessionSecretShape(value)
    ? value
    : undefined;
}

/** Where a session comes from: the values a browser's pairing code hands on. */
export interface SessionOrigin {
  verifiedAt: string;
  addedBy: number | null;
}

/**
 * Inserts a session and returns its id and secret. Call inside the pairing
 * transaction. Without an `origin`, the session was paired on the box just now.
 */
export function insertSession(
  db: Db,
  deviceLabel: string,
  nowMs: number,
  scope: SessionScope = "full",
  origin?: SessionOrigin,
): { id: number; secret: string } {
  const secret = newSessionSecret();
  const now = iso(nowMs);
  const result = db
    .prepare(
      "INSERT INTO sessions (secret_hash, device_label, created_at, last_seen_at, expires_at, scope, " +
        "verified_at, added_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      sha256Hex(secret),
      deviceLabel,
      now,
      now,
      iso(nowMs + SESSION_ABSOLUTE_MS),
      scope,
      origin?.verifiedAt ?? now,
      origin?.addedBy ?? null,
    );
  return { id: Number(result.lastInsertRowid), secret };
}

/**
 * The live session the secret belongs to, or undefined. Updates last_seen_at
 * when it is older than LAST_SEEN_WRITE_MS.
 */
export function findSession(db: Db, secret: string, nowMs: number): SessionRow | undefined {
  const hash = sha256Hex(secret);
  const row = db
    .prepare(
      `SELECT id, secret_hash, ${SESSION_COLUMNS} FROM sessions ` +
        "WHERE secret_hash = ? AND revoked_at IS NULL",
    )
    .get(hash) as (SessionRow & { secret_hash: string }) | undefined;
  // The lookup is by digest; comparing it again in constant time costs nothing.
  if (
    row === undefined ||
    !digestsEqual(row.secret_hash, hash) ||
    !sessionIsLive(row, nowMs) ||
    !isSessionScope(row.scope)
  ) {
    return undefined;
  }
  if (nowMs - Date.parse(row.last_seen_at) >= LAST_SEEN_WRITE_MS) {
    const now = iso(nowMs);
    const updated = db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now, row.id);
    // Revoked (by holt-admin, in another process) since the lookup above.
    if (updated.changes === 0) {
      return undefined;
    }
    row.last_seen_at = now;
  }
  return {
    id: row.id,
    device_label: row.device_label,
    scope: row.scope,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    expires_at: row.expires_at,
    verified_at: row.verified_at,
    added_by: row.added_by,
  };
}

/** The live session with this id, or undefined. Does not touch last_seen_at. */
export function liveSession(db: Db, id: number, nowMs: number): SessionRow | undefined {
  const row = db
    .prepare(`SELECT id, ${SESSION_COLUMNS} FROM sessions WHERE id = ? AND revoked_at IS NULL`)
    .get(id) as SessionRow | undefined;
  return row !== undefined && sessionIsLive(row, nowMs) && isSessionScope(row.scope)
    ? row
    : undefined;
}

/** Every session that is not revoked and not past either lifetime, oldest first. */
export function listLiveSessions(db: Db, nowMs: number): SessionRow[] {
  const rows = db
    .prepare(`SELECT id, ${SESSION_COLUMNS} FROM sessions WHERE revoked_at IS NULL ORDER BY id`)
    .all() as SessionRow[];
  return rows.filter((row) => sessionIsLive(row, nowMs));
}

/**
 * Revokes one live session and every session paired from it, directly or through
 * another one, and uses up the pairing codes any of their browsers made. Returns
 * the ids it revoked, `id` first, or none when there is no live session with that id.
 */
export function revokeSessionTree(db: Db, id: number, nowMs: number): number[] {
  return db
    .transaction((): number[] => {
      if (liveSession(db, id, nowMs) === undefined) {
        return [];
      }
      const tree = db
        .prepare(
          "WITH RECURSIVE tree(id) AS (" +
            "SELECT id FROM sessions WHERE id = ? AND revoked_at IS NULL " +
            "UNION SELECT s.id FROM sessions AS s JOIN tree AS t ON s.added_by = t.id " +
            "WHERE s.revoked_at IS NULL) SELECT id FROM tree ORDER BY id",
        )
        .pluck()
        .all(id) as number[];
      const now = iso(nowMs);
      const revoke = db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?");
      // Marked used, not deleted: it can never be redeemed, and still counts for the hourly limit.
      // One that has expired cannot be redeemed either, and stays "expired".
      const useUp = db.prepare(
        "UPDATE pairing_codes SET used_at = ?, cancelled_at = ? " +
          "WHERE created_by_session = ? AND used_at IS NULL AND expires_at > ?",
      );
      for (const revoked of tree) {
        revoke.run(now, revoked);
        useUp.run(now, now, revoked, now);
      }
      return tree;
    })
    .immediate();
}

/** `revokeSessionTree` for a caller that only asks whether there was such a session. */
export function revokeSession(db: Db, id: number, nowMs: number): boolean {
  return revokeSessionTree(db, id, nowMs).length > 0;
}

/** Revokes every session that is not revoked yet. Returns how many live ones it ended. */
export function revokeAllSessions(db: Db, nowMs: number): number {
  return db
    .transaction((): number => {
      const live = listLiveSessions(db, nowMs).length;
      const now = iso(nowMs);
      db.prepare("UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL").run(now);
      // Codes printed on the box stay valid: they belong to no session.
      db.prepare(
        "UPDATE pairing_codes SET used_at = ?, cancelled_at = ? " +
          "WHERE created_by_session IS NOT NULL AND used_at IS NULL AND expires_at > ?",
      ).run(now, now, now);
      return live;
    })
    .immediate();
}

/** Something that can be closed, such as a WebSocket or the socket under it. */
export interface Closable {
  close: () => void;
}

/**
 * The open WebSockets of each session, so revoking a session closes them.
 *
 * A WebSocket route registers each connection with `track` once the upgrade
 * has passed the request rules (which put the session on the request, see
 * `sessionOf` in rules.ts). Sessions are revoked by `holt-admin`, another
 * process, so while any connection is open the registry checks the sessions
 * table every CONNECTION_SWEEP_MS and closes the connections of every session
 * that was revoked or has run out. When the table cannot be read, every
 * connection is closed (fail closed): a revocation could be hiding in it, and
 * the clients reconnect. Revoking from inside the server can call
 * `closeSession` directly.
 */
export class SessionConnections {
  private readonly bySession = new Map<number, Set<Closable>>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
    private readonly sweepMs: number = CONNECTION_SWEEP_MS,
    /** Told why a sweep that could not read the sessions table closed every connection. */
    private readonly onSweepError: (error: unknown) => void = () => undefined,
  ) {}

  /** Registers an open connection of a session. Returns the function that unregisters it. */
  track(sessionId: number, connection: Closable): () => void {
    if (this.stopped) {
      safeClose(connection);
      return () => undefined;
    }
    let set = this.bySession.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.bySession.set(sessionId, set);
    }
    set.add(connection);
    this.timer ??= setInterval(() => {
      this.sweep();
    }, this.sweepMs).unref();
    return () => {
      const current = this.bySession.get(sessionId);
      current?.delete(connection);
      if (current?.size === 0) {
        this.bySession.delete(sessionId);
      }
      this.idle();
    };
  }

  /** How many connections are open, for tests and diagnostics. */
  size(): number {
    let total = 0;
    for (const set of this.bySession.values()) {
      total += set.size;
    }
    return total;
  }

  /** Closes every open connection of one session. */
  closeSession(sessionId: number): void {
    const set = this.bySession.get(sessionId);
    this.bySession.delete(sessionId);
    for (const connection of set ?? []) {
      safeClose(connection);
    }
    this.idle();
  }

  /**
   * Closes the connections of every tracked session that is no longer live.
   * When the sessions table cannot be read, or the database is closed, it
   * closes every connection instead: it cannot tell which sessions were
   * revoked. After an error, later connections are accepted again and checked
   * on the next sweep; after the database was closed they are closed at once.
   */
  sweep(): void {
    if (this.bySession.size === 0) {
      return;
    }
    if (!this.db.open) {
      this.closeAll();
      return;
    }
    let live: Set<number>;
    try {
      const trackedIds = [...this.bySession.keys()];
      const marks = trackedIds.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, ${SESSION_COLUMNS} FROM sessions ` +
            `WHERE id IN (${marks}) AND revoked_at IS NULL`,
        )
        .all(...trackedIds) as SessionRow[];
      const nowMs = this.now();
      live = new Set(rows.filter((row) => sessionIsLive(row, nowMs)).map((row) => row.id));
    } catch (error) {
      for (const id of [...this.bySession.keys()]) {
        this.closeSession(id);
      }
      try {
        this.onSweepError(error);
      } catch {
        // Reporting must not undo the closing.
      }
      return;
    }
    for (const id of [...this.bySession.keys()]) {
      if (!live.has(id)) {
        this.closeSession(id);
      }
    }
  }

  /** Closes every connection and stops checking. Further connections are closed at once. */
  closeAll(): void {
    this.stopped = true;
    for (const id of [...this.bySession.keys()]) {
      this.closeSession(id);
    }
    this.idle();
  }

  private idle(): void {
    if (this.bySession.size === 0 && this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

function safeClose(connection: Closable): void {
  try {
    connection.close();
  } catch {
    // One connection failing to close must not keep the others open.
  }
}
