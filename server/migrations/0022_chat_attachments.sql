-- File attachments uploaded by the owner for chat messages.
-- Staged rows live in Holt's private uploads folder until committed through the
-- broker into /srv/agent/chat-attachments/<session_id>/<stored_name>.
CREATE TABLE chat_attachments (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'att_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  session_id TEXT REFERENCES agent_sessions(id),
  status TEXT NOT NULL CHECK (status IN ('staged', 'committing', 'stored')),
  original_name TEXT NOT NULL CHECK (length(original_name) BETWEEN 1 AND 255),
  stored_name TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf', 'image', 'text')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT NOT NULL,
  message_seq INTEGER,
  created_at TEXT NOT NULL,
  stored_at TEXT
) STRICT;

CREATE INDEX idx_chat_attachments_session ON chat_attachments (session_id, status);
CREATE INDEX idx_chat_attachments_staged_created ON chat_attachments (status, created_at)
  WHERE status = 'staged';
