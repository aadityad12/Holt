-- Arena matches and runs. Stores only ids, version hashes, timings, check outcomes,
-- question/stop counts, and subscription limit readings — never prompt text,
-- instructions, transcripts, or agent output.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE arena_matches (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_version TEXT NOT NULL,
  repeats INTEGER NOT NULL CHECK (repeats >= 1),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'cancelled', 'interrupted')),
  estimate_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
) STRICT;

CREATE INDEX arena_matches_task_version_idx
  ON arena_matches (task_id, task_version, created_at DESC);
CREATE INDEX arena_matches_status_idx ON arena_matches (status);

CREATE TABLE arena_runs (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES arena_matches (id),
  task_id TEXT NOT NULL,
  task_version TEXT NOT NULL,
  recipe_id TEXT NOT NULL,
  recipe_version INTEGER NOT NULL CHECK (recipe_version >= 1),
  provider_account TEXT NOT NULL,
  provider_accounts TEXT NOT NULL CHECK (json_valid(provider_accounts)),
  repeat_number INTEGER NOT NULL CHECK (repeat_number >= 1),
  schedule_order INTEGER NOT NULL CHECK (schedule_order >= 0),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'finished', 'timed_out', 'failed', 'cancelled', 'interrupted')
  ),
  failure TEXT,
  session_id TEXT NOT NULL UNIQUE
    CHECK (session_id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  check_passed INTEGER CHECK (check_passed IN (0, 1)),
  check_exit_code INTEGER,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER CHECK (duration_ms >= 0),
  questions INTEGER NOT NULL DEFAULT 0 CHECK (questions >= 0),
  stops INTEGER NOT NULL DEFAULT 0 CHECK (stops >= 0),
  limit_5h_before REAL,
  limit_5h_after REAL,
  limit_5h_delta REAL,
  limit_5h_blank_reason TEXT,
  limit_7d_before REAL,
  limit_7d_after REAL,
  limit_7d_delta REAL,
  limit_7d_blank_reason TEXT
) STRICT;

CREATE INDEX arena_runs_match_idx ON arena_runs (match_id, schedule_order);
CREATE INDEX arena_runs_task_recipe_idx
  ON arena_runs (task_id, task_version, recipe_id, recipe_version);
CREATE INDEX arena_runs_status_idx ON arena_runs (status);
CREATE INDEX arena_runs_account_time_idx ON arena_runs (provider_account, started_at, ended_at);
