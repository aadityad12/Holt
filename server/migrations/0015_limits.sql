CREATE TABLE limit_snapshots (
  id INTEGER PRIMARY KEY,
  observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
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

CREATE INDEX limit_snapshots_observed_idx ON limit_snapshots (provider, window, observed_at);
CREATE INDEX limit_snapshots_reset_idx ON limit_snapshots (provider, window, resets_at, observed_at);
CREATE INDEX usage_events_provider_ts_idx ON usage_events (provider, ts);

CREATE TABLE plans (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  effective_date TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  price_usd REAL NOT NULL CHECK (price_usd BETWEEN 0 AND 100000),
  PRIMARY KEY (provider, effective_date)
) STRICT;

CREATE TABLE limit_alert_settings (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 99),
  second_threshold INTEGER CHECK (second_threshold BETWEEN threshold + 1 AND 99),
  PRIMARY KEY (provider, window)
) STRICT;

CREATE TABLE limit_alerts (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  resets_at INTEGER NOT NULL,
  threshold INTEGER NOT NULL CHECK (threshold BETWEEN 1 AND 99),
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  PRIMARY KEY (provider, window, resets_at, threshold)
) STRICT;

-- Revision counters that let the limits page reuse its analysis of completed windows until
-- their data changes. Any insert, update or delete of a usage row raises the counter for the
-- provider and UTC hours it touches. The runner wraps each file in a transaction.
-- Never write these tables with INSERT OR REPLACE: with recursive_triggers off, the row it
-- replaces fires no delete trigger, so the old hour would keep its revision and a stale
-- cached window could be served. Use an upsert, an UPDATE or a DELETE instead.

CREATE TABLE usage_revisions (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  hour INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (provider, hour)
) STRICT, WITHOUT ROWID;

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

-- The same for subscription readings, per provider and window duration.
CREATE TABLE limit_snapshot_revisions (
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  window TEXT NOT NULL CHECK (window IN ('5h', '7d')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (provider, window)
) STRICT, WITHOUT ROWID;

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
