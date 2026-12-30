-- A helper is a chat that the agent of another chat started, in the same folder
-- (docs/decisions/helpers.md). It holds no folder of its own, so the rule of one active session
-- per folder is about the others.

ALTER TABLE agent_sessions ADD COLUMN parent_id TEXT REFERENCES agent_sessions (id);

DROP INDEX agent_sessions_one_active_per_folder;
CREATE UNIQUE INDEX agent_sessions_one_active_per_folder ON agent_sessions (dir COLLATE NOCASE)
  WHERE status IN ('pending_attach', 'starting', 'running', 'waiting') AND parent_id IS NULL;
CREATE INDEX agent_sessions_by_parent ON agent_sessions (parent_id) WHERE parent_id IS NOT NULL;
