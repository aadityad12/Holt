-- The audit log: structured records of decisions (sign-ins, dispatches,
-- sessions, terminals, admin commands), not debug output. Rows are written only
-- by audit() in server/src/audit.ts, which also computes the hash chain.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- UTC, ISO 8601 with milliseconds: 2026-11-29T08:15:30.123Z
  ts TEXT NOT NULL,
  -- owner:<device label>, system, admin:<user>, hook:<session id>
  actor TEXT NOT NULL,
  -- tailnet node name or address, or ''
  peer TEXT NOT NULL,
  -- dotted name such as login.ok or server.start
  action TEXT NOT NULL,
  -- such as owner/repo#12 or a session id, or ''
  target TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('ok', 'refused', 'error')),
  -- a JSON object of at most 1024 bytes
  detail TEXT NOT NULL CHECK (json_valid(detail) AND length(CAST(detail AS BLOB)) <= 1024),
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash TEXT NOT NULL UNIQUE CHECK (length(hash) = 64)
) STRICT;

-- Append-only: no row can be changed or removed, by the server or anyone else
-- who goes through SQLite. An UPSERT's DO UPDATE runs the UPDATE trigger.
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only: UPDATE is not allowed');
END;

CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only: DELETE is not allowed');
END;

-- INSERT OR REPLACE removes the conflicting row without running DELETE
-- triggers (recursive_triggers is off), so refuse an insert that would replace
-- an existing row.
CREATE TRIGGER audit_no_replace BEFORE INSERT ON audit
WHEN EXISTS (SELECT 1 FROM audit WHERE id = NEW.id OR hash = NEW.hash)
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only: replacing a row is not allowed');
END;
