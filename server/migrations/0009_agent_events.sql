-- Agent events (hook calls from the agent sessions) and the per-session tokens
-- that authorize them. Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- One token per session, handed to the agent as HOLT_SESSION_TOKEN. Only its
-- SHA-256 is stored, so the database never holds a value that can be replayed.
-- A revoked token (the session ended) is kept, with revoked_at, and never works again.
CREATE TABLE session_tokens (
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions (id),
  -- lower-case hex SHA-256 of the token
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  created_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

-- The last events of each session, newest 200 (older rows are deleted as new ones arrive).
-- message is a short text from the agent's hook, never shown outside the owner's own pages.
CREATE TABLE agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES agent_sessions (id),
  event TEXT NOT NULL CHECK (event IN ('Notification', 'PermissionRequest', 'Stop', 'Activity')),
  message TEXT,
  received_at TEXT NOT NULL
) STRICT;

CREATE INDEX agent_events_by_session ON agent_events (session_id, id);
