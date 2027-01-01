-- Pairing a device from a signed-in browser, and the state of the setup guide.
-- Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

-- When the box itself vouched for this sign-in: a code printed by holt-admin was
-- redeemed. A session paired from another browser copies that browser's value, so
-- it is never fresher than its issuer. The owner shell and Publish read this, not
-- created_at.
ALTER TABLE sessions ADD COLUMN verified_at TEXT;
UPDATE sessions SET verified_at = created_at WHERE verified_at IS NULL;

-- The session whose browser made the pairing code. NULL: paired on the box.
-- Rows of sessions are revoked, never deleted; deleting one would turn the
-- sessions it added into ones that look paired on the box.
ALTER TABLE sessions ADD COLUMN added_by INTEGER REFERENCES sessions(id) ON DELETE SET NULL;

-- What the new session inherits. Both NULL for a code printed by holt-admin.
ALTER TABLE pairing_codes ADD COLUMN verified_at TEXT;
ALTER TABLE pairing_codes
  ADD COLUMN created_by_session INTEGER REFERENCES sessions(id) ON DELETE CASCADE;

-- What became of a code, for the browser that shows it: the session it made, or
-- when it was called off.
ALTER TABLE pairing_codes
  ADD COLUMN redeemed_session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE pairing_codes ADD COLUMN cancelled_at TEXT;

CREATE INDEX pairing_codes_by_issuer ON pairing_codes (created_by_session)
  WHERE created_by_session IS NOT NULL;

-- One row at most: what the owner did with the setup guide.
CREATE TABLE setup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  dismissed_at TEXT,
  first_task_session_id TEXT
) STRICT;
