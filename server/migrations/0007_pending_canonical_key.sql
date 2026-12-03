-- One spelling of each pending action's item, so that `Owner/Repo#007` and
-- `owner/repo#7` are the same item. `key` stays as it was sent: Scout and the
-- run titles use it. The canonical form is `key` with ASCII letters in lower
-- case and no leading zeros in the number (see canonicalItemKey).
-- The runner wraps each file in a transaction, so do not add BEGIN or COMMIT.

ALTER TABLE pending_actions ADD COLUMN canonical_item_key TEXT;

-- lower() changes ASCII letters only. A number of zeros alone stays "0".
UPDATE pending_actions SET canonical_item_key =
  CASE
    WHEN instr(key, '#') = 0 THEN lower(key)
    ELSE lower(substr(key, 1, instr(key, '#'))) ||
      CASE
        WHEN ltrim(substr(key, instr(key, '#') + 1), '0') = ''
          THEN substr(key, instr(key, '#') + 1, 1)
        ELSE ltrim(substr(key, instr(key, '#') + 1), '0')
      END
  END;

-- Two spellings or actions of one item may both be unfinished. The older one
-- stays; the others are given up on, as the timeout would.
UPDATE pending_actions SET
  status = 'timed_out',
  finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  error = 'check GitHub',
  syncing = 0
WHERE status IN ('dispatched', 'running')
  AND EXISTS (
    SELECT 1 FROM pending_actions AS older
    WHERE older.canonical_item_key = pending_actions.canonical_item_key
      AND older.status IN ('dispatched', 'running')
      AND older.id < pending_actions.id
  );

CREATE UNIQUE INDEX idx_pending_actions_active_item
  ON pending_actions (canonical_item_key)
  WHERE status IN ('dispatched', 'running');

CREATE INDEX idx_pending_actions_timed_out_unclaimed
  ON pending_actions (canonical_item_key, action, id)
  WHERE status = 'timed_out' AND run_id IS NULL;
