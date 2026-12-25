-- What a chat left running after its turn (a detached build, say), as the chat broker last
-- reported it. Kept so that after a restart Holt still shows it, or says that it ended.
CREATE TABLE chat_work (
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  work_id TEXT NOT NULL,
  command TEXT NOT NULL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (session_id, work_id)
) STRICT;
