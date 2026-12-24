-- Resumes and cover letters in LaTeX: the owner's templates, the PDF of each document, and
-- the new steps and the new reason of a Prepare run, for which applier_runs is rebuilt.
-- foreign-keys-off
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
  step TEXT CHECK (step IN ('check', 'score', 'draft', 'pdf', 'repair')),
  -- A fixed code for why a run did not complete; never provider output.
  reason TEXT CHECK (
    reason IN ('timeout', 'cleanup_unconfirmed', 'parse', 'provider', 'too_large', 'interrupted',
      'stopped', 'context', 'layout', 'template_broken')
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
INSERT INTO applier_runs_next (id, application_id, kind, provider, model, effort, anyway, state, step,
  reason, previous_status, check_result, created_at, started_at, ended_at)
SELECT id, application_id, kind, provider, model, effort, anyway, state, step,
  reason, previous_status, check_result, created_at, started_at, ended_at
FROM applier_runs ORDER BY rowid;
DROP TABLE applier_runs;
ALTER TABLE applier_runs_next RENAME TO applier_runs;
CREATE UNIQUE INDEX applier_active_run ON applier_runs (application_id, kind)
  WHERE state IN ('queued', 'running');
CREATE INDEX applier_run_history ON applier_runs (application_id, kind);

-- The owner's own templates. Without a row, Holt's built-in one is used.
CREATE TABLE applier_templates (
  part TEXT PRIMARY KEY CHECK (part IN ('resume', 'cover_letter')),
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  -- the PDF of the last save that compiled, and the compiler's error as JSON when the
  -- saved source did not
  pdf BLOB,
  pages INTEGER,
  error TEXT,
  CHECK ((pdf IS NULL) = (pages IS NULL) AND (pdf IS NOT NULL OR error IS NOT NULL))
) STRICT;

-- The PDF of one document of a version, or why the last try gave none (JSON). No row: Holt
-- has not tried. The text of a version never changes, so a PDF made from it does not either.
CREATE TABLE applier_pdfs (
  application_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  part TEXT NOT NULL CHECK (part IN ('resume', 'cover_letter')),
  pdf BLOB,
  pages INTEGER,
  -- the gzipped SyncTeX file: which place in the PDF comes from which line
  synctex BLOB,
  error TEXT,
  PRIMARY KEY (application_id, version, part),
  FOREIGN KEY (application_id, version) REFERENCES applier_versions (application_id, version),
  CHECK ((pdf IS NULL) = (pages IS NULL) AND (pdf IS NULL) = (error IS NOT NULL))
) STRICT;
CREATE TRIGGER applier_pdfs_no_update BEFORE UPDATE ON applier_pdfs WHEN OLD.pdf IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a saved PDF does not change'); END;
CREATE TRIGGER applier_pdfs_no_delete BEFORE DELETE ON applier_pdfs WHEN OLD.pdf IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a saved PDF does not change'); END;
