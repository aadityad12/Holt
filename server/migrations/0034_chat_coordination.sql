-- Chats of one project that know of each other (docs/operations.md, "Chats that work together").

-- A message between two chats is an event in both.
CREATE TABLE chat_events_next (
  session_id TEXT NOT NULL REFERENCES agent_sessions (id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  ts TEXT NOT NULL,
  type TEXT NOT NULL CHECK (
    type IN (
      'user_message', 'assistant_text', 'assistant_thinking_summary', 'tool_use',
      'tool_result', 'permission_request', 'status', 'result', 'error', 'note', 'chat_message'
    )
  ),
  payload TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;

INSERT INTO chat_events_next (session_id, seq, ts, type, payload)
  SELECT session_id, seq, ts, type, payload FROM chat_events;

DROP TABLE chat_events;
ALTER TABLE chat_events_next RENAME TO chat_events;

-- What the folder of a chat held when Holt last looked. No row: never looked at.
CREATE TABLE chat_board (
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions (id),
  branch TEXT,
  -- a JSON array of changed paths; NULL when they could not be read
  files TEXT CHECK (json_valid(files)),
  read_at TEXT NOT NULL
) STRICT;

CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  from_session TEXT NOT NULL REFERENCES agent_sessions (id),
  to_session TEXT NOT NULL REFERENCES agent_sessions (id),
  text TEXT NOT NULL,
  -- the owner's message the sender worked on (its seq in chat_events): the cap counts by it
  task_seq INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  -- when the receiving agent was given it
  delivered_at TEXT,
  -- the owner's message the receiver worked on when this one started a turn of it
  woke_task_seq INTEGER,
  CHECK (from_session <> to_session)
) STRICT;
CREATE INDEX chat_messages_from ON chat_messages (from_session, task_seq);
CREATE INDEX chat_messages_waiting ON chat_messages (to_session) WHERE delivered_at IS NULL;
CREATE INDEX chat_messages_project ON chat_messages (project_id);

-- Every two chats that were on a board together, and the most files both had changed at once.
CREATE TABLE chat_overlaps (
  chat_a TEXT NOT NULL REFERENCES agent_sessions (id),
  chat_b TEXT NOT NULL REFERENCES agent_sessions (id),
  project_id TEXT NOT NULL REFERENCES projects (id),
  -- whether chats were told of each other when the two were first seen together
  messages_on INTEGER NOT NULL CHECK (messages_on IN (0, 1)),
  same_files INTEGER NOT NULL CHECK (same_files >= 0),
  PRIMARY KEY (chat_a, chat_b),
  CHECK (chat_a < chat_b)
) STRICT;
CREATE INDEX chat_overlaps_project ON chat_overlaps (project_id);

-- Whether the agent of a chat has the tool that reads the board and writes to other chats. A
-- Codex conversation gets it as it begins or never.
ALTER TABLE agent_sessions ADD COLUMN message_tool INTEGER NOT NULL DEFAULT 0
  CHECK (message_tool IN (0, 1));
