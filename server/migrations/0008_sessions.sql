-- Agent sessions run in tmux as the agent user. One row per session; the id is
-- also the name of its tmux session. Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE agent_sessions (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  key TEXT NOT NULL,
  slug TEXT NOT NULL,
  -- GitHub ignores case in names
  repo TEXT NOT NULL COLLATE NOCASE,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'pair', 'own')),
  provider TEXT NOT NULL,
  tmux_name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (
    status IN ('pending_attach', 'starting', 'running', 'waiting', 'exited', 'ended')
  ),
  -- The clone the agent works in and the folder of the exported briefing: what
  -- a restart needs to go on watching the session.
  dir TEXT NOT NULL,
  briefing_dir TEXT NOT NULL,
  started_at TEXT NOT NULL,
  -- when the agent process was started; later than started_at for pair and own
  agent_started_at TEXT,
  ended_at TEXT,
  exit_code INTEGER,
  -- stopped, exited, attach_timeout, unattended, lost, start_failed
  end_reason TEXT,
  started_by TEXT NOT NULL,
  -- since when nobody watches a running pair or own session
  unattended_since TEXT,
  -- an own project's files changed while its session ran (the red banner)
  own_changed INTEGER NOT NULL DEFAULT 0 CHECK (own_changed IN (0, 1)),
  own_changed_at TEXT,
  -- the clone's workspace status (JSON) when an own session's agent started
  initial_workspace_status TEXT
) STRICT;

-- One active session per project: the clone is shared by every item of it.
CREATE UNIQUE INDEX agent_sessions_one_active_per_repo ON agent_sessions (repo)
  WHERE status IN ('pending_attach', 'starting', 'running', 'waiting');

CREATE INDEX agent_sessions_by_status ON agent_sessions (status);
