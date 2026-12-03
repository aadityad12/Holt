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

-- The primary key lets one project have one row. A row is 'reserved' from before
-- the scout is told of the work until it has answered, so no second start and no
-- crash in between can leave the item paired with nothing holding the project.
CREATE TABLE active_work (
  repo TEXT PRIMARY KEY COLLATE NOCASE,
  key TEXT NOT NULL UNIQUE COLLATE NOCASE,
  session_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'active')),
  started_at TEXT NOT NULL,
  -- the pending_actions row of a `pair` GitHub did not confirm. The reservation
  -- ends if that action fails or times out.
  pending_id TEXT
) STRICT;
