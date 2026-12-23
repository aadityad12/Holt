-- Owner Inbox: quick-captured links, ideas, papers, applications, and skills.
-- Unhandled items (`status = 'new'`) auto-archive after 30 days unless kept.
-- `restored_at` restarts the 30 days when an item goes back to the Inbox.
CREATE TABLE inbox_items (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'inb_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 16000),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 4000),
  url TEXT CHECK (url IS NULL OR length(url) <= 2048),
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'kept', 'done', 'archived')),
  summary_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (summary_status IN ('pending', 'running', 'ready', 'failed', 'unavailable')),
  summary_title TEXT CHECK (summary_title IS NULL OR length(summary_title) <= 120),
  summary_text TEXT CHECK (summary_text IS NULL OR length(summary_text) <= 600),
  suggested_action TEXT CHECK (
    suggested_action IS NULL OR suggested_action IN ('chat', 'idea', 'apply', 'paper', 'skill')
  ),
  summary_error TEXT CHECK (
    summary_error IS NULL OR summary_error IN (
      'timeout',
      'cleanup_unconfirmed',
      'parse',
      'provider',
      'too_large',
      'interrupted',
      'busy',
      'unavailable'
    )
  ),
  chat_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  restored_at TEXT
) STRICT;

CREATE INDEX idx_inbox_items_status_created ON inbox_items (status, created_at DESC);
CREATE INDEX idx_inbox_items_summary_status ON inbox_items (summary_status, created_at ASC)
  WHERE summary_status IN ('pending', 'running');
