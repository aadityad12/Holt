ALTER TABLE pairing_codes ADD COLUMN redeemed_session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE pairing_codes ADD COLUMN cancelled_at TEXT;
