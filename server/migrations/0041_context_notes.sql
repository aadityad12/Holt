-- The owner's notes that Holt gives to the model of a chat, and whether a chat uses them. What a
-- model was given is an event of its chat. Times are UTC, ISO 8601.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE context_notes (
  -- 'about', 'work' or 'project/<id of the project>'
  scope TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

ALTER TABLE agent_sessions ADD COLUMN use_notes INTEGER NOT NULL DEFAULT 1
  CHECK (use_notes IN (0, 1));
