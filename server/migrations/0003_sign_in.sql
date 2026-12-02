-- Sign-in: one-time pairing codes and the browser sessions they create.
-- Only SHA-256 digests (lowercase hex) of codes and session secrets are
-- stored, never the values. Times are UTC, ISO 8601 with milliseconds.
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

CREATE TABLE pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE
    CHECK (length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- set once, when the code creates a session
  used_at TEXT
) STRICT;

CREATE TABLE sessions (
  -- AUTOINCREMENT, so a revoked id is never given to a new session
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  secret_hash TEXT NOT NULL UNIQUE
    CHECK (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*'),
  device_label TEXT NOT NULL CHECK (length(device_label) BETWEEN 1 AND 64),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  -- the absolute end of the session; the idle limit is counted from last_seen_at
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
