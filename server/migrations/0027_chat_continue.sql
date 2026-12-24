-- The agent's own conversation of a chat (a Claude session or a Codex thread), as the runner
-- named it, and whose it is. A chat that ended is continued with it.
ALTER TABLE agent_sessions ADD COLUMN conversation_id TEXT;
ALTER TABLE agent_sessions ADD COLUMN conversation_provider TEXT;
