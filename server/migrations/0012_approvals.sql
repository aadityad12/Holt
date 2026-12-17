-- Phone approvals: what an agent asks before it acts, and what the owner answered.
-- Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- One row per request. `id` is made by Holt (`apr_` and 24 hex digits) and is the only
-- thing the owner's browser sends back; `request_id` is the id the agent's own program
-- gave the request, unique within its session, so a request is never stored twice.
-- Nothing here holds a credential: `summary` and `display` are cut and redacted before
-- they are stored. `input_hash` is the SHA-256 of that cleaned input.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY CHECK (id GLOB 'apr_[0-9a-f]*' AND length(id) = 28),
  session_id TEXT NOT NULL REFERENCES agent_sessions (id),
  request_id TEXT NOT NULL,
  -- `chat` is the chat of /ws/chat, `terminal` the permission hook of a terminal session.
  source TEXT NOT NULL CHECK (source IN ('chat', 'terminal')),
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  -- {"command"?, "file_path"?, "diff"?} as JSON: what the decision card shows.
  display TEXT NOT NULL DEFAULT '{}',
  input_hash TEXT NOT NULL,
  -- 1 when the input names an action the guard blocks (a GitHub write, `git push`).
  guard_warning INTEGER NOT NULL DEFAULT 0 CHECK (guard_warning IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  -- The owner's note of a denial, or why a request expired.
  decision_message TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by_device TEXT,
  UNIQUE (session_id, request_id)
) STRICT;

CREATE INDEX approvals_by_session ON approvals (session_id, created_at);
CREATE INDEX approvals_pending_by_expiry ON approvals (expires_at) WHERE status = 'pending';
