-- Which subscription the jobs of the apps use (docs/operations.md, "Saving quota").

-- The owner's numbers. No row: the defaults.
CREATE TABLE quota_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  threshold_percent INTEGER NOT NULL CHECK (threshold_percent BETWEEN 1 AND 99),
  leftover INTEGER NOT NULL CHECK (leftover IN (0, 1)),
  leftover_hours INTEGER NOT NULL CHECK (leftover_hours BETWEEN 1 AND 24)
) STRICT;

-- One row for each app the owner made a rule for. No row: its jobs start as they always did.
CREATE TABLE quota_apps (
  app TEXT PRIMARY KEY CHECK (app IN ('applier', 'inbox')),
  when_low TEXT NOT NULL CHECK (when_low IN ('run', 'wait')),
  -- a JSON array of provider names, in order
  also TEXT NOT NULL CHECK (json_valid(also))
) STRICT;

-- Arena matches the owner confirmed, to be started when quota is left over.
CREATE TABLE arena_waiting (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_version TEXT NOT NULL,
  -- a JSON array of recipe ids and versions
  setups TEXT NOT NULL CHECK (json_valid(setups)),
  repeats INTEGER NOT NULL CHECK (repeats >= 1),
  created_at TEXT NOT NULL
) STRICT;

-- For the last decisions.
CREATE INDEX audit_action_idx ON audit (action, id);
