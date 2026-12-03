-- Nightly workflow dispatches Holt started via POST /api/run-again, tracked until their run ends.
-- Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE nightly_dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatched_at TEXT NOT NULL,
  -- when a poll of GitHub last showed the matched run queued or running; the
  -- run timeout counts from here
  last_seen_active_at TEXT,
  -- the GitHub Actions run, its attempt, and its page, once the run has been matched
  run_id INTEGER,
  run_attempt INTEGER,
  run_url TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('dispatched', 'running', 'succeeded', 'failed', 'timed_out')),
  finished_at TEXT,
  -- a short redacted note on why it failed or timed out, or gate refusal reason
  error TEXT,
  refusal_reason TEXT,
  -- 1 from a successful run until the data sync that follows has ended. Every
  -- process sees it, so none times such a dispatch out.
  syncing INTEGER NOT NULL DEFAULT 0 CHECK (syncing IN (0, 1))
) STRICT;

-- At most one active (unfinished) Holt-dispatched nightly run at a time.
CREATE UNIQUE INDEX idx_nightly_dispatches_active ON nightly_dispatches (1)
  WHERE status IN ('dispatched', 'running');

-- A run belongs to at most one nightly dispatch row.
CREATE UNIQUE INDEX idx_nightly_dispatches_run_id ON nightly_dispatches (run_id)
  WHERE run_id IS NOT NULL;
