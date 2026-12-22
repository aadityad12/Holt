-- Chat model and effort selection, persisted defaults, CLI model cache,
-- once-only initial prompt tracking, and system note events in chat_events.
-- Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

ALTER TABLE agent_sessions ADD COLUMN model TEXT;
ALTER TABLE agent_sessions ADD COLUMN effort TEXT
  CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max'));
ALTER TABLE agent_sessions ADD COLUMN initial_prompt_sent INTEGER NOT NULL DEFAULT 0
  CHECK (initial_prompt_sent IN (0, 1));

-- The owner's last chosen model and effort, used as the default for new chats.
CREATE TABLE chat_preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  updated_at TEXT NOT NULL
) STRICT;

-- Models reported by each chat CLI's initialize response, cached across restarts.
CREATE TABLE chat_provider_models (
  provider TEXT PRIMARY KEY,
  models_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- Allow Holt-generated 'note' events (e.g. a short "Started on <key>" line) in chat_events.
CREATE TABLE chat_events_next (
  session_id TEXT NOT NULL REFERENCES agent_sessions (id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  ts TEXT NOT NULL,
  type TEXT NOT NULL CHECK (
    type IN (
      'user_message', 'assistant_text', 'assistant_thinking_summary', 'tool_use',
      'tool_result', 'permission_request', 'status', 'result', 'error', 'note'
    )
  ),
  payload TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;

INSERT INTO chat_events_next (session_id, seq, ts, type, payload)
  SELECT session_id, seq, ts, type, payload FROM chat_events;

DROP TABLE chat_events;
ALTER TABLE chat_events_next RENAME TO chat_events;
