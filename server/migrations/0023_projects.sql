-- Projects: a folder on the box that holds many chats. Times are UTC, ISO 8601.
-- Rebuilds agent_sessions (its general-chat CHECK and its foreign key) and
-- active_work (its key) without changing any existing row or child reference.
-- foreign-keys-off
CREATE TABLE projects (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'project-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 201),
  -- GitHub ignores case in names. NULL for a project that is only a folder.
  repo TEXT UNIQUE COLLATE NOCASE,
  -- the main folder; `workspaces` still records which clones Holt made
  dir TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL,
  -- taken off the list; its chats, and its folder unless deleted, are kept
  removed_at TEXT
) STRICT;

INSERT INTO projects (id, name, repo, dir, created_at)
SELECT 'project-' || lower(hex(randomblob(4))), repo, repo, dir, created_at FROM workspaces;

-- A session of a repository Holt has no clone record of. Two repositories may
-- share a folder name (`a__b/c` and `a/b__c`): the first one keeps it.
INSERT OR IGNORE INTO projects (id, name, repo, dir, created_at)
SELECT 'project-' || lower(hex(randomblob(4))), repo, repo, max(dir), min(started_at)
FROM agent_sessions
WHERE repo IS NOT NULL AND repo NOT IN (SELECT repo FROM projects)
GROUP BY repo ORDER BY min(started_at);

-- The separate clones made for chats while a project's main folder was busy. Each
-- is `<clones folder>/<id>`, and its row goes only once that folder is gone.
CREATE TABLE project_copies (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'copy-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  project_id TEXT NOT NULL REFERENCES projects (id),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX project_copies_by_project ON project_copies (project_id);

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
  -- The folder the agent works in and the folder of the exported briefing: what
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
  project_id TEXT REFERENCES projects (id),
  -- A chat without a Scout pick may be `pair` or `own` only by its project's rules.
  CHECK (
    (key IS NOT NULL AND slug IS NOT NULL AND repo IS NOT NULL AND briefing_dir IS NOT NULL
      AND title IS NULL AND start_request_id IS NULL AND pending_message IS NULL)
    OR
    (key IS NULL AND slug IS NULL AND repo IS NULL AND briefing_dir IS NULL
      AND title IS NOT NULL AND start_request_id IS NOT NULL
      AND kind = 'chat' AND (mode = 'draft' OR project_id IS NOT NULL) AND task_kind IS NULL
      AND (initial_prompt_sent = 0 OR pending_message IS NULL))
  )
) STRICT;

INSERT INTO agent_sessions_next (
  id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir, started_at,
  agent_started_at, ended_at, exit_code, end_reason, started_by, unattended_since,
  own_changed, own_changed_at, initial_workspace_status, kind, model, effort,
  initial_prompt_sent, task_kind, title, start_request_id, pending_message, project_id
)
SELECT s.*, (SELECT p.id FROM projects p WHERE p.repo = s.repo) FROM agent_sessions s;

DROP TABLE agent_sessions;
ALTER TABLE agent_sessions_next RENAME TO agent_sessions;

-- One active session per working folder, where it used to be one per repository.
CREATE UNIQUE INDEX agent_sessions_one_active_per_folder ON agent_sessions (dir COLLATE NOCASE)
  WHERE status IN ('pending_attach', 'starting', 'running', 'waiting');
CREATE INDEX agent_sessions_by_status ON agent_sessions (status);
CREATE INDEX agent_sessions_by_project ON agent_sessions (project_id);

-- The same rule for work that is still starting.
CREATE TABLE active_work_next (
  dir TEXT PRIMARY KEY COLLATE NOCASE,
  repo TEXT NOT NULL COLLATE NOCASE,
  key TEXT NOT NULL UNIQUE COLLATE NOCASE,
  session_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'active')),
  started_at TEXT NOT NULL,
  -- the pending_actions row of a `pair` GitHub did not confirm. The reservation
  -- ends if that action fails or times out.
  pending_id TEXT
) STRICT;
INSERT INTO active_work_next (dir, repo, key, session_id, state, started_at, pending_id)
SELECT coalesce(
    (SELECT s.dir FROM agent_sessions s WHERE s.id = w.session_id),
    (SELECT c.dir FROM workspaces c WHERE c.repo = w.repo),
    '/srv/agent/oss-contrib/' || replace(w.repo, '/', '__')
  ), w.repo, w.key, w.session_id, w.state, w.started_at, w.pending_id
FROM active_work w;
DROP TABLE active_work;
ALTER TABLE active_work_next RENAME TO active_work;
