-- Allow 'gemini' alongside 'claude' and 'codex' in usage and subscription limit tables.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

DROP TRIGGER IF EXISTS usage_events_revision_insert;
DROP TRIGGER IF EXISTS usage_events_revision_update;
DROP TRIGGER IF EXISTS usage_events_revision_delete;

CREATE TABLE usage_events_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL CHECK (ts >= 0),
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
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
  parser_version INTEGER NOT NULL DEFAULT 1 CHECK (parser_version >= 1),
  app TEXT DEFAULT NULL
) STRICT;

INSERT INTO usage_events_next (
  id, ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier,
  input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
  output_tokens, reasoning_tokens, web_search_requests, cache_split_assumed, parser_version, app
)
SELECT
  id, ts, provider, model, session_id, source, native_session_id, dedupe_id, service_tier,
  input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
  output_tokens, reasoning_tokens, web_search_requests, cache_split_assumed, parser_version, app
FROM usage_events;

DROP TABLE usage_events;
ALTER TABLE usage_events_next RENAME TO usage_events;

CREATE UNIQUE INDEX usage_events_provider_dedupe_uidx ON usage_events (provider, dedupe_id);
CREATE INDEX usage_events_ts_idx ON usage_events (ts);
CREATE INDEX usage_events_session_id_idx ON usage_events (session_id);
CREATE INDEX usage_events_provider_ts_idx ON usage_events (provider, ts);
CREATE INDEX usage_events_source_idx ON usage_events (source);

CREATE TABLE usage_revisions_next (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  hour INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (provider, hour)
) STRICT, WITHOUT ROWID;

INSERT INTO usage_revisions_next (provider, hour, revision)
SELECT provider, hour, revision FROM usage_revisions;

DROP TABLE usage_revisions;
ALTER TABLE usage_revisions_next RENAME TO usage_revisions;

CREATE TRIGGER usage_events_revision_insert AFTER INSERT ON usage_events BEGIN
  INSERT INTO usage_revisions (provider, hour, revision) VALUES (NEW.provider, NEW.ts / 3600000, 1)
    ON CONFLICT (provider, hour) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER usage_events_revision_update AFTER UPDATE ON usage_events BEGIN
  INSERT INTO usage_revisions (provider, hour, revision) VALUES (OLD.provider, OLD.ts / 3600000, 1)
    ON CONFLICT (provider, hour) DO UPDATE SET revision = revision + 1;
  INSERT INTO usage_revisions (provider, hour, revision) VALUES (NEW.provider, NEW.ts / 3600000, 1)
    ON CONFLICT (provider, hour) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER usage_events_revision_delete AFTER DELETE ON usage_events BEGIN
  INSERT INTO usage_revisions (provider, hour, revision) VALUES (OLD.provider, OLD.ts / 3600000, 1)
    ON CONFLICT (provider, hour) DO UPDATE SET revision = revision + 1;
END;

DROP TRIGGER IF EXISTS limit_snapshots_revision_insert;
DROP TRIGGER IF EXISTS limit_snapshots_revision_update;
DROP TRIGGER IF EXISTS limit_snapshots_revision_delete;

CREATE TABLE limit_snapshots_next (
  id INTEGER PRIMARY KEY,
  observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 40),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  used_percent REAL NOT NULL CHECK (used_percent BETWEEN 0 AND 105),
  resets_at INTEGER NOT NULL CHECK (resets_at >= 0),
  window_minutes INTEGER NOT NULL CHECK (
    (window = '5h' AND window_minutes = 300) OR (window = '7d' AND window_minutes = 10080)
  ),
  plan_type TEXT CHECK (length(plan_type) <= 24),
  credits TEXT CHECK (length(CAST(credits AS BLOB)) <= 200 AND json_valid(credits)),
  reset_inferred INTEGER NOT NULL DEFAULT 0 CHECK (reset_inferred IN (0, 1)),
  UNIQUE (provider, window, resets_at, used_percent, observed_at)
) STRICT;

INSERT INTO limit_snapshots_next (
  id, observed_at, provider, source, window, used_percent, resets_at, window_minutes,
  plan_type, credits, reset_inferred
)
SELECT
  id, observed_at, provider, source, window, used_percent, resets_at, window_minutes,
  plan_type, credits, reset_inferred
FROM limit_snapshots;

DROP TABLE limit_snapshots;
ALTER TABLE limit_snapshots_next RENAME TO limit_snapshots;

CREATE INDEX limit_snapshots_observed_idx ON limit_snapshots (provider, window, observed_at);
CREATE INDEX limit_snapshots_reset_idx ON limit_snapshots (provider, window, resets_at, observed_at);

CREATE TABLE limit_snapshot_revisions_next (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (provider, window)
) STRICT, WITHOUT ROWID;

INSERT INTO limit_snapshot_revisions_next (provider, window, revision)
SELECT provider, window, revision FROM limit_snapshot_revisions;

DROP TABLE limit_snapshot_revisions;
ALTER TABLE limit_snapshot_revisions_next RENAME TO limit_snapshot_revisions;

CREATE TRIGGER limit_snapshots_revision_insert AFTER INSERT ON limit_snapshots BEGIN
  INSERT INTO limit_snapshot_revisions (provider, window, revision) VALUES (NEW.provider, NEW.window, 1)
    ON CONFLICT (provider, window) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER limit_snapshots_revision_update AFTER UPDATE ON limit_snapshots BEGIN
  INSERT INTO limit_snapshot_revisions (provider, window, revision) VALUES (OLD.provider, OLD.window, 1)
    ON CONFLICT (provider, window) DO UPDATE SET revision = revision + 1;
  INSERT INTO limit_snapshot_revisions (provider, window, revision) VALUES (NEW.provider, NEW.window, 1)
    ON CONFLICT (provider, window) DO UPDATE SET revision = revision + 1;
END;

CREATE TRIGGER limit_snapshots_revision_delete AFTER DELETE ON limit_snapshots BEGIN
  INSERT INTO limit_snapshot_revisions (provider, window, revision) VALUES (OLD.provider, OLD.window, 1)
    ON CONFLICT (provider, window) DO UPDATE SET revision = revision + 1;
END;

CREATE TABLE plans_next (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  effective_date TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  price_usd REAL NOT NULL CHECK (price_usd BETWEEN 0 AND 100000),
  PRIMARY KEY (provider, effective_date)
) STRICT;

INSERT INTO plans_next (provider, effective_date, name, price_usd)
SELECT provider, effective_date, name, price_usd FROM plans;

DROP TABLE plans;
ALTER TABLE plans_next RENAME TO plans;

CREATE TABLE limit_alert_settings_next (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 99),
  second_threshold INTEGER CHECK (second_threshold BETWEEN threshold + 1 AND 99),
  PRIMARY KEY (provider, window)
) STRICT;

INSERT INTO limit_alert_settings_next (provider, window, threshold, second_threshold)
SELECT provider, window, threshold, second_threshold FROM limit_alert_settings;

DROP TABLE limit_alert_settings;
ALTER TABLE limit_alert_settings_next RENAME TO limit_alert_settings;

CREATE TABLE limit_alerts_next (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  resets_at INTEGER NOT NULL,
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 99),
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  PRIMARY KEY (provider, window, resets_at, threshold)
) STRICT;

INSERT INTO limit_alerts_next (provider, window, resets_at, threshold, delivered)
SELECT provider, window, resets_at, threshold, delivered FROM limit_alerts;

DROP TABLE limit_alerts;
ALTER TABLE limit_alerts_next RENAME TO limit_alerts;
