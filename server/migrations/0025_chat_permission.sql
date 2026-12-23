-- What the agent of a chat may do without asking: `read`, `edit` or `full`. A row
-- made without a level gets the strictest. What exists goes on as before: `edit`.
ALTER TABLE agent_sessions ADD COLUMN permission TEXT NOT NULL DEFAULT 'read'
  CHECK (permission IN ('read', 'edit', 'full'));
UPDATE agent_sessions SET permission = 'edit';
