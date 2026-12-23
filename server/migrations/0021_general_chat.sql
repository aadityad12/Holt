-- Rebuild the session tables without changing any existing rows or child references.
-- foreign-keys-off
CREATE TABLE agent_sessions_next (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  key TEXT,
  slug TEXT,
  -- GitHub ignores case in names
  repo TEXT COLLATE NOCASE,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'pair', 'own')),
  provider TEXT NOT NULL,
  tmux_name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (
    status IN ('pending_attach', 'starting', 'running', 'waiting', 'exited', 'ended')
  ),
  -- The clone the agent works in and the folder of the exported briefing: what
  -- a restart needs to go on watching the session.
  dir TEXT NOT NULL,
  briefing_dir TEXT,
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
  initial_workspace_status TEXT,
  kind TEXT NOT NULL DEFAULT 'terminal' CHECK (kind IN ('terminal', 'chat')),
  model TEXT,
  effort TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  initial_prompt_sent INTEGER NOT NULL DEFAULT 0 CHECK (initial_prompt_sent IN (0, 1)),
  task_kind TEXT,
  title TEXT CHECK (length(title) BETWEEN 1 AND 120),
  start_request_id TEXT UNIQUE,
  pending_message TEXT,
  CHECK (
    (key IS NOT NULL AND slug IS NOT NULL AND repo IS NOT NULL AND briefing_dir IS NOT NULL
      AND title IS NULL AND start_request_id IS NULL AND pending_message IS NULL)
    OR
    (key IS NULL AND slug IS NULL AND repo IS NULL AND briefing_dir IS NULL
      AND title IS NOT NULL AND start_request_id IS NOT NULL
      AND kind = 'chat' AND mode = 'draft' AND task_kind IS NULL
      AND (initial_prompt_sent = 0 OR pending_message IS NULL))
  )
) STRICT;

INSERT INTO agent_sessions_next (
  id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at,
  agent_started_at, ended_at, exit_code, end_reason, started_by, unattended_since,
  own_changed, own_changed_at, initial_workspace_status, kind, model, effort,
  initial_prompt_sent, task_kind
)
SELECT * FROM agent_sessions;

DROP TABLE agent_sessions;
ALTER TABLE agent_sessions_next RENAME TO agent_sessions;

CREATE UNIQUE INDEX agent_sessions_one_active_per_repo ON agent_sessions (repo)
  WHERE repo IS NOT NULL AND status IN ('pending_attach', 'starting', 'running', 'waiting');
CREATE INDEX agent_sessions_by_status ON agent_sessions (status);

CREATE TABLE session_history_next (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE
    CHECK (session_id GLOB 'holt-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  key TEXT,
  repo TEXT COLLATE NOCASE,
  mode TEXT NOT NULL CHECK (mode IN ('draft', 'pair', 'own')),
  provider TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  archive_path TEXT,
  outcome_note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  tests_result TEXT NOT NULL DEFAULT 'unknown'
    CHECK (tests_result IN ('unknown', 'passed', 'failed', 'not_run')),
  task_kind TEXT,
  title TEXT CHECK (length(title) BETWEEN 1 AND 120),
  CHECK (
    (key IS NOT NULL AND repo IS NOT NULL AND title IS NULL)
    OR (key IS NULL AND repo IS NULL AND title IS NOT NULL)
  )
) STRICT;
INSERT INTO session_history_next (
  id, session_id, key, repo, mode, provider, started_at, ended_at, exit_code, archive_path,
  outcome_note, created_at, tests_result, task_kind
)
SELECT * FROM session_history;

DROP TABLE session_history;
ALTER TABLE session_history_next RENAME TO session_history;
CREATE INDEX session_history_by_created ON session_history (created_at, id);
