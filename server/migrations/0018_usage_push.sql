-- Usage import from other devices (#36): a session scope, the scope and label a
-- pairing code grants, and one row of push statistics per device label.
-- Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- What a session may do. Every existing session keeps full rights. A 'usage:push'
-- session is accepted only by POST /api/usage/ingest (server/src/auth/rules.ts).
ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'
  CHECK (scope IN ('full', 'usage:push'));

-- The scope a code grants, and for a 'usage:push' code the device label chosen by
-- holt-admin, which wins over the label the device sends.
ALTER TABLE pairing_codes ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'
  CHECK (scope IN ('full', 'usage:push'));
ALTER TABLE pairing_codes ADD COLUMN device_label TEXT
  CHECK (device_label IS NULL OR length(device_label) BETWEEN 1 AND 40);

-- One row per device label that has pushed. The label is the `source` of the rows
-- it sent; nothing in this table comes from the request body.
CREATE TABLE usage_devices (
  label TEXT PRIMARY KEY CHECK (length(label) BETWEEN 1 AND 40),
  first_push_at TEXT NOT NULL,
  last_push_at TEXT NOT NULL,
  pushes INTEGER NOT NULL DEFAULT 0 CHECK (pushes >= 0),
  received INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0),
  inserted INTEGER NOT NULL DEFAULT 0 CHECK (inserted >= 0),
  updated INTEGER NOT NULL DEFAULT 0 CHECK (updated >= 0),
  duplicate INTEGER NOT NULL DEFAULT 0 CHECK (duplicate >= 0),
  rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected >= 0)
) STRICT, WITHOUT ROWID;

CREATE INDEX usage_events_source_idx ON usage_events (source);
