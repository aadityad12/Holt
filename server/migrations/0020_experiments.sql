-- A/B experiments, arm definitions, session assignments and skipped sessions.
-- Assignments and skips survive session clean up and outcomes rebuilds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE experiments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  variable TEXT NOT NULL CHECK (variable IN ('model', 'provider')),
  task_kind TEXT NOT NULL CHECK (length(task_kind) BETWEEN 1 AND 40),
  seed INTEGER NOT NULL CHECK (seed >= 0 AND seed <= 4294967295),
  status TEXT NOT NULL CHECK (status IN ('running', 'stopped')),
  created_at TEXT NOT NULL,
  stopped_at TEXT
) STRICT;

-- At most one running experiment per task kind.
CREATE UNIQUE INDEX experiments_one_running_per_task_kind
  ON experiments (task_kind)
  WHERE status = 'running';

CREATE TABLE experiment_arms (
  id INTEGER PRIMARY KEY,
  experiment_id INTEGER NOT NULL REFERENCES experiments (id),
  slot INTEGER NOT NULL CHECK (slot IN (0, 1)),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 40),
  model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 140),
  UNIQUE (experiment_id, slot)
) STRICT;

CREATE TABLE experiment_assignments (
  session_id TEXT PRIMARY KEY
    CHECK (session_id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  experiment_id INTEGER NOT NULL REFERENCES experiments (id),
  arm_id INTEGER NOT NULL REFERENCES experiment_arms (id),
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  assigned_provider TEXT NOT NULL,
  assigned_model TEXT,
  assigned_effort TEXT
    CHECK (assigned_effort IS NULL OR assigned_effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  setting_changed INTEGER NOT NULL DEFAULT 0 CHECK (setting_changed IN (0, 1)),
  assigned_at TEXT NOT NULL,
  UNIQUE (experiment_id, sequence)
) STRICT;

CREATE INDEX experiment_assignments_by_experiment
  ON experiment_assignments (experiment_id, sequence);

CREATE TABLE experiment_skips (
  id INTEGER PRIMARY KEY,
  experiment_id INTEGER NOT NULL REFERENCES experiments (id),
  session_id TEXT
    CHECK (
      session_id IS NULL OR
      session_id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
    ),
  skipped_at TEXT NOT NULL
) STRICT;

CREATE INDEX experiment_skips_by_experiment ON experiment_skips (experiment_id);

-- Task kind chosen when starting a session; prefills Clean up and carries into outcomes.
ALTER TABLE agent_sessions ADD COLUMN task_kind TEXT;

-- Derived outcome rows record their experiment assignment when rebuilt.
ALTER TABLE session_outcomes ADD COLUMN experiment_id INTEGER;
ALTER TABLE session_outcomes ADD COLUMN experiment_arm_id INTEGER;
