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
