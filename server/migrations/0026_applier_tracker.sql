-- Applier becomes a tracker of roles. Rebuilds applier_applications (its stages) and
-- applier_runs (steps, model, reasons); every role, run and version is kept. The owner's
-- documents are files under <data_dir>/applier-context, which this does not touch.
-- foreign-keys-off
CREATE TABLE applier_applications_next (
  id TEXT PRIMARY KEY,
  -- '' until the owner or the first Prepare names it
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  -- the day the role was added
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'preparing', 'ready', 'applied', 'assessment', 'interview', 'offer',
      'rejected', 'withdrawn', 'dealbreaker')
  ),
  posting TEXT NOT NULL,
  link TEXT,
  source TEXT NOT NULL DEFAULT '',
  deadline TEXT,
  location TEXT NOT NULL DEFAULT '',
  -- the owner's own score; Holt's stays in applier_fit
  score_override INTEGER CHECK (score_override BETWEEN 0 AND 100)
);
INSERT INTO applier_applications_next (id, company, role, date, status, posting)
SELECT id, company, role, date,
  CASE
    WHEN status = 'sent' THEN 'applied'
    WHEN status = 'closed' THEN 'withdrawn'
    WHEN EXISTS (SELECT 1 FROM applier_versions v WHERE v.application_id = a.id) THEN 'ready'
    ELSE 'queued'
  END,
  posting
FROM applier_applications a ORDER BY rowid;
DROP TABLE applier_applications;
ALTER TABLE applier_applications_next RENAME TO applier_applications;

CREATE TABLE applier_runs_next (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  kind TEXT NOT NULL CHECK (kind IN ('prepare', 'question')),
  provider TEXT NOT NULL,
  -- NULL for runs from before the model was recorded
  model TEXT,
  effort TEXT,
  -- the owner chose "Prepare anyway": no dealbreaker check
  anyway INTEGER NOT NULL DEFAULT 0 CHECK (anyway IN (0, 1)),
  state TEXT NOT NULL CHECK (
    state IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'stopped')
  ),
  step TEXT CHECK (step IN ('check', 'score', 'draft')),
  -- A fixed code for why a run did not complete; never provider output.
  reason TEXT CHECK (
    reason IN ('timeout', 'cleanup_unconfirmed', 'parse', 'provider', 'too_large', 'interrupted',
      'stopped', 'context')
  ),
  -- the stage to go back to when the run does not complete
  previous_status TEXT,
  -- the dealbreaker verdicts, as JSON
  check_result TEXT,
  created_at TEXT NOT NULL,
  -- NULL while it waits its turn
  started_at TEXT,
  ended_at TEXT
);
INSERT INTO applier_runs_next (id, application_id, kind, provider, state, reason, created_at, started_at)
SELECT id, application_id, 'prepare', provider, state, reason, started_at, started_at
FROM applier_runs ORDER BY rowid;
DROP TABLE applier_runs;
ALTER TABLE applier_runs_next RENAME TO applier_runs;
CREATE UNIQUE INDEX applier_active_run ON applier_runs (application_id, kind)
  WHERE state IN ('queued', 'running');
CREATE INDEX applier_run_history ON applier_runs (application_id, kind);

ALTER TABLE applier_versions ADD COLUMN format TEXT NOT NULL DEFAULT 'markdown'
  CHECK (format IN ('markdown', 'latex'));

-- One row per scored run: the requirements with their marks and proof, as JSON.
CREATE TABLE applier_fit (
  run_id TEXT PRIMARY KEY REFERENCES applier_runs (id),
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  -- NULL when the posting lists no requirements
  score INTEGER CHECK (score BETWEEN 0 AND 100),
  requirements TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX applier_fit_history ON applier_fit (application_id);

-- What was sent, written once when the owner marks a role Applied.
CREATE TABLE applier_sent (
  application_id TEXT PRIMARY KEY REFERENCES applier_applications (id),
  -- NULL when the owner sent documents that Holt does not hold
  version INTEGER,
  sent_on TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY (application_id, version) REFERENCES applier_versions (application_id, version)
) STRICT;
CREATE TRIGGER applier_sent_no_update BEFORE UPDATE ON applier_sent
BEGIN SELECT RAISE(ABORT, 'the record of what was sent does not change'); END;
CREATE TRIGGER applier_sent_no_delete BEFORE DELETE ON applier_sent
BEGIN SELECT RAISE(ABORT, 'the record of what was sent does not change'); END;
-- A sent version is only a number, so the text behind any number may not change either.
CREATE TRIGGER applier_versions_no_update
BEFORE UPDATE OF application_id, version, format, resume, cover_letter ON applier_versions
BEGIN SELECT RAISE(ABORT, 'a saved version does not change'); END;
CREATE TRIGGER applier_versions_no_delete BEFORE DELETE ON applier_versions
BEGIN SELECT RAISE(ABORT, 'a saved version does not change'); END;

-- The tracker's columns. The owner's own text columns have a label; Holt's do not.
CREATE TABLE applier_columns (
  id TEXT PRIMARY KEY,
  label TEXT CHECK (length(label) BETWEEN 1 AND 40),
  -- NULL for a column that is not shown
  position INTEGER
) STRICT;
INSERT INTO applier_columns (id, position) VALUES
  ('company', 0), ('role', 1), ('status', 2), ('score', 3), ('sent', 4),
  ('source', NULL), ('deadline', NULL), ('location', NULL), ('model', NULL);
CREATE TABLE applier_cells (
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  column_id TEXT NOT NULL REFERENCES applier_columns (id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  PRIMARY KEY (application_id, column_id)
) STRICT;

-- The model and effort chosen at the top of the tracker.
CREATE TABLE applier_choice (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT
) STRICT;

CREATE TABLE applier_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  work_authorization TEXT NOT NULL,
  degree TEXT NOT NULL,
  -- YYYY-MM, or ''
  graduation TEXT NOT NULL
) STRICT;
-- Library files that say how to write. Every other file holds facts ("About me").
CREATE TABLE applier_instruction_files (name TEXT PRIMARY KEY) STRICT;

CREATE TABLE applier_messages (
  id INTEGER PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applier_applications (id),
  author TEXT NOT NULL CHECK (author IN ('owner', 'holt')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX applier_messages_by_application ON applier_messages (application_id);
