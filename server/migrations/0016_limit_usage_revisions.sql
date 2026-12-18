-- Revision counters that let the limits page reuse its analysis of completed windows until
-- their data changes. Any insert, update or delete of a usage row raises the counter for the
-- provider and UTC hours it touches. The runner wraps each file in a transaction.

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
