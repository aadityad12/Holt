-- Pull requests Scout follows after they were sent. What GitHub says of an open one is read
-- again after every start and never kept here. Times are UTC, ISO 8601.
CREATE TABLE scout_pulls (
  -- owner/repo#number. GitHub ignores case in names.
  key TEXT PRIMARY KEY COLLATE NOCASE,
  -- the pick it came from
  item_key TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'merged', 'closed')),
  title TEXT NOT NULL DEFAULT '',
  added_at TEXT NOT NULL,
  finished_at TEXT,
  -- the owner said that nothing written until then needs an answer
  settled_at TEXT,
  -- taken off the list; Scout does not put it back by itself
  removed_at TEXT
) STRICT;

-- The chats begun for one, which Publish needs to know the pull request of.
CREATE TABLE scout_pull_chats (
  session_id TEXT PRIMARY KEY REFERENCES agent_sessions (id) ON DELETE CASCADE,
  pull_key TEXT NOT NULL COLLATE NOCASE REFERENCES scout_pulls (key)
) STRICT;
CREATE INDEX scout_pull_chats_by_pull ON scout_pull_chats (pull_key);
