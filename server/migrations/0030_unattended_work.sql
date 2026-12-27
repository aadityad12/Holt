-- Work that goes on with nobody watching (docs/operations.md, "Unattended work").

-- Why and since when Holt has paused the work of a chat. Null while it is not paused.
ALTER TABLE agent_sessions ADD COLUMN paused_reason TEXT
  CHECK (paused_reason IN ('approval', 'quota', 'time', 'restart'));
ALTER TABLE agent_sessions ADD COLUMN paused_at TEXT;
-- 1 from the start of a turn until it ends by itself or the owner stops it.
ALTER TABLE agent_sessions ADD COLUMN work_unfinished INTEGER NOT NULL DEFAULT 0
  CHECK (work_unfinished IN (0, 1));
-- 1 once the owner was told that the work has gone on unwatched for long.
ALTER TABLE agent_sessions ADD COLUMN unattended_told INTEGER NOT NULL DEFAULT 0
  CHECK (unattended_told IN (0, 1));

-- Messages that wait for the turn to end, so a pause or a restart loses none.
CREATE TABLE chat_queue (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  attachment_ids TEXT NOT NULL CHECK (json_valid(attachment_ids))
) STRICT;
CREATE INDEX chat_queue_session_idx ON chat_queue (session_id, id);

-- The owner's numbers. No row: the defaults.
CREATE TABLE unattended_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reserve_percent INTEGER NOT NULL CHECK (reserve_percent BETWEEN 0 AND 90),
  alert_hours INTEGER NOT NULL CHECK (alert_hours BETWEEN 1 AND 24)
) STRICT;
