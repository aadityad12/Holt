-- Chat sessions: the structured events of an agent session's chat, and how a
-- session is watched. Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- `terminal` is the agent's screen in tmux (every session made before this),
-- `chat` is the structured chat of /ws/chat/:sessionId.
ALTER TABLE agent_sessions
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'terminal' CHECK (kind IN ('terminal', 'chat'));

-- The last events of each chat session, 5000 at most (older rows are deleted as
-- new ones arrive). `payload` is the event as JSON, after truncation and
-- redaction: a value that looks like a credential is never stored here.
CREATE TABLE chat_events (
  session_id TEXT NOT NULL REFERENCES agent_sessions (id),
  -- counts from 1 within a session; never reused, so a reconnect can tell what it has
  seq INTEGER NOT NULL CHECK (seq >= 1),
  ts TEXT NOT NULL,
  type TEXT NOT NULL CHECK (
    type IN (
      'user_message', 'assistant_text', 'assistant_thinking_summary', 'tool_use',
      'tool_result', 'permission_request', 'status', 'result', 'error'
    )
  ),
  payload TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;
