-- One reusable clone per project, and the one piece of work allowed in it at a
-- time. Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- GitHub ignores case in names, so neither may differ by case alone.
CREATE TABLE workspaces (
  repo TEXT PRIMARY KEY COLLATE NOCASE,
  dir TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
) STRICT;

-- The primary key lets one project have one row.
CREATE TABLE active_work (
  repo TEXT PRIMARY KEY COLLATE NOCASE,
  key TEXT NOT NULL UNIQUE COLLATE NOCASE,
  session_id TEXT NOT NULL UNIQUE,
  started_at TEXT NOT NULL
) STRICT;
