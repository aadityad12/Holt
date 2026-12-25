-- Questions about a highlighted passage, and the edits that Holt suggests for its lines.
-- What the question is about, as JSON; NULL for a question about the whole role.
ALTER TABLE applier_messages ADD COLUMN selection TEXT;

CREATE TABLE applier_suggestions (
  -- the answer it came with
  message_id INTEGER PRIMARY KEY REFERENCES applier_messages (id),
  application_id TEXT NOT NULL,
  -- the document and the lines it replaces, from 1; a version never changes, so neither do they
  version INTEGER NOT NULL,
  part TEXT NOT NULL CHECK (part IN ('resume', 'cover_letter')),
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  -- '' takes the lines out
  replacement TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'rejected', 'refused')),
  -- the version it became
  saved_version INTEGER,
  FOREIGN KEY (application_id, version) REFERENCES applier_versions (application_id, version),
  FOREIGN KEY (application_id, saved_version) REFERENCES applier_versions (application_id, version),
  CHECK ((state = 'accepted') = (saved_version IS NOT NULL))
) STRICT;
