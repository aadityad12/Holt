-- Bookkeeping for the migration runner, plus a small key/value table.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
