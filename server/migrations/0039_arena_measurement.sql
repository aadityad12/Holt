-- What a run left and scored, and Arena's own usage under its name.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

ALTER TABLE arena_runs ADD COLUMN cases_passed INTEGER CHECK (cases_passed >= 0);
ALTER TABLE arena_runs ADD COLUMN cases_total INTEGER CHECK (cases_total >= 1);
ALTER TABLE arena_runs ADD COLUMN files_changed INTEGER CHECK (files_changed >= 0);
ALTER TABLE arena_runs ADD COLUMN lines_added INTEGER CHECK (lines_added >= 0);
ALTER TABLE arena_runs ADD COLUMN lines_removed INTEGER CHECK (lines_removed >= 0);
ALTER TABLE arena_runs ADD COLUMN refusals INTEGER NOT NULL DEFAULT 0 CHECK (refusals >= 0);
-- The evidence itself is a private file under <data_dir>/arena/runs/.
ALTER TABLE arena_runs ADD COLUMN has_evidence INTEGER NOT NULL DEFAULT 0
  CHECK (has_evidence IN (0, 1));

-- The estimate the owner confirmed for a match that waits; null where it was unknown.
ALTER TABLE arena_waiting ADD COLUMN total_tokens INTEGER;
ALTER TABLE arena_waiting ADD COLUMN total_cost_usd REAL;

-- A limit reading that repeats the last one is not stored again for ten minutes. This says when
-- the newest repeat was seen, so that a run can tell "still the same" from "no reading".
CREATE TABLE limit_repeats (
  provider TEXT NOT NULL,
  window TEXT NOT NULL,
  snapshot_id INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (provider, window)
) STRICT, WITHOUT ROWID;

-- Usage of Arena runs was stored without its app, and was shown under other devices.
UPDATE usage_events SET app = 'arena'
  WHERE app IS NULL AND session_id IN (SELECT session_id FROM arena_runs);
