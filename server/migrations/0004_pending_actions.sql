-- Scout actions Holt started through act.yml, tracked until their run ends.
-- Times are UTC, ISO 8601 with milliseconds. The title and body of an action
-- are never stored.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE pending_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  action TEXT NOT NULL,
  dispatched_at TEXT NOT NULL,
  -- the GitHub Actions run and its page, once the run has been matched
  run_id INTEGER,
  run_url TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('dispatched', 'running', 'succeeded', 'failed', 'timed_out')),
  finished_at TEXT,
  -- a short redacted note on why it failed or timed out
  error TEXT,
  -- 1 for a `holt-admin dispatch --dry-run`: followed like any action, but
  -- never listed
  dry_run INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  -- 1 from a successful run until the data sync that follows has ended. Every
  -- process sees it, so none times such an action out.
  syncing INTEGER NOT NULL DEFAULT 0 CHECK (syncing IN (0, 1))
) STRICT;

-- At most one unfinished action per item, whoever inserts. Dry runs count too:
-- their runs have the same title as real ones, so the two must not overlap.
CREATE UNIQUE INDEX idx_pending_actions_active_key ON pending_actions (key)
  WHERE status IN ('dispatched', 'running');

-- A run belongs to at most one action.
CREATE UNIQUE INDEX idx_pending_actions_run_id ON pending_actions (run_id)
  WHERE run_id IS NOT NULL;
