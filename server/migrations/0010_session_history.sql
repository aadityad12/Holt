-- One row per cleaned-up agent session. The archive is a redacted, compressed
-- transcript; the path is Holt's, mode 0600. Times are UTC, ISO 8601.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE session_history (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE
    CHECK (session_id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  key TEXT NOT NULL,
  repo TEXT NOT NULL COLLATE NOCASE,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'pair', 'own')),
  provider TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  archive_path TEXT,
  outcome_note TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX session_history_by_created ON session_history (created_at, id);
