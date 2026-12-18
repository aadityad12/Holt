-- Usage events and per-session read cursors for Claude Code and Codex logs.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL CHECK (ts >= 0),
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  model TEXT NOT NULL,
  session_id TEXT,
  source TEXT NOT NULL DEFAULT 'box',
  native_session_id TEXT NOT NULL,
  dedupe_id TEXT NOT NULL,
  service_tier TEXT NOT NULL DEFAULT 'standard',
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_5m_tokens >= 0),
  cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_1h_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  web_search_requests INTEGER NOT NULL DEFAULT 0 CHECK (web_search_requests >= 0),
  cache_split_assumed INTEGER NOT NULL DEFAULT 0 CHECK (cache_split_assumed IN (0, 1)),
  parser_version INTEGER NOT NULL DEFAULT 1 CHECK (parser_version >= 1)
) STRICT;

CREATE UNIQUE INDEX usage_events_provider_dedupe_uidx ON usage_events (provider, dedupe_id);
CREATE INDEX usage_events_ts_idx ON usage_events (ts);
CREATE INDEX usage_events_session_id_idx ON usage_events (session_id);

CREATE TABLE usage_cursors (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'unknown',
  cursor TEXT NOT NULL DEFAULT '',
  skipped_unparsed INTEGER NOT NULL DEFAULT 0 CHECK (skipped_unparsed >= 0),
  skipped_unknown_shape INTEGER NOT NULL DEFAULT 0 CHECK (skipped_unknown_shape >= 0),
  updated_at TEXT NOT NULL
) STRICT;
