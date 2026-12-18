ALTER TABLE usage_events ADD COLUMN app TEXT DEFAULT NULL;

CREATE TABLE applier_applications (
  id TEXT PRIMARY KEY,
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('drafting', 'sent', 'closed')),
  posting TEXT NOT NULL
);

CREATE TABLE applier_runs (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  provider TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed', 'interrupted')),
  -- A fixed code for why a run did not complete; never provider output.
  reason TEXT CHECK (
    reason IN ('timeout', 'cleanup_unconfirmed', 'parse', 'provider', 'too_large', 'interrupted')
  ),
  started_at TEXT NOT NULL
);

CREATE UNIQUE INDEX applier_active_run ON applier_runs (application_id) WHERE state = 'running';
CREATE INDEX applier_run_history ON applier_runs (application_id, started_at DESC);

CREATE TABLE applier_versions (
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('agent', 'owner')),
  run_id TEXT UNIQUE REFERENCES applier_runs (id),
  resume TEXT NOT NULL,
  cover_letter TEXT NOT NULL,
  choices TEXT NOT NULL,
  source_documents TEXT NOT NULL,
  PRIMARY KEY (application_id, version)
);
