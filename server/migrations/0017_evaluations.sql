-- Cleanup annotations survive rebuilding the derived outcomes.
ALTER TABLE session_history ADD COLUMN tests_result TEXT NOT NULL DEFAULT 'unknown'
  CHECK (tests_result IN ('unknown', 'passed', 'failed', 'not_run'));
ALTER TABLE session_history ADD COLUMN task_kind TEXT;

CREATE TABLE session_outcomes (
  session_id TEXT PRIMARY KEY NOT NULL,
  key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'pair', 'own')),
  provider TEXT,
  model TEXT,
  model_mixed INTEGER CHECK (model_mixed IN (0, 1)),
  task_kind TEXT,
  context_mode TEXT NOT NULL CHECK (context_mode = 'off'),
  tests_result TEXT NOT NULL CHECK (tests_result IN ('unknown', 'passed', 'failed', 'not_run')),
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER CHECK (cache_write_tokens >= 0),
  cost_usd REAL CHECK (cost_usd >= 0),
  duration_seconds REAL CHECK (duration_seconds >= 0),
  waiting_minutes REAL CHECK (waiting_minutes >= 0),
  approvals INTEGER CHECK (approvals >= 0),
  denials INTEGER CHECK (denials >= 0),
  pr_key TEXT,
  pr_opened TEXT NOT NULL CHECK (pr_opened IN ('yes', 'no', 'unknown')),
  pr_status TEXT NOT NULL CHECK (pr_status IN ('open', 'merged', 'closed', 'unknown')),
  days_to_merge REAL CHECK (days_to_merge >= 0),
  changes_requested INTEGER CHECK (changes_requested IN (0, 1)),
  review_rounds INTEGER CHECK (review_rounds >= 0)
) STRICT;

-- Latest known waiting state on a UTC day, and whether a review asking for
-- changes was seen at any point on that day.
CREATE TABLE pr_observations (
  pr_key TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  day TEXT GENERATED ALWAYS AS (substr(observed_at, 1, 10)) STORED NOT NULL,
  waiting_on_you INTEGER CHECK (waiting_on_you IN (0, 1)),
  changes_requested INTEGER CHECK (changes_requested IN (0, 1)),
  UNIQUE (pr_key, day)
) STRICT;
