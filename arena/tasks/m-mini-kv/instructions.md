# Append-Only WAL Key-Value Store

Implement a persistent embedded key-value store (`src/wal.mjs`, `src/store.mjs`, and `src/cli.mjs`) in this Node 22 ESM project using only built-in Node modules (no dependencies, no network).

## Storage Format

A store lives in a directory `<dir>` containing up to two files:

- `<dir>/snapshot.json` (created by `compact()`)
- `<dir>/wal.jsonl` (append-only write-ahead log)

### WAL Record Format (`src/wal.mjs`)

Each record is one JSON line ending with `\n`:

```json
{ "seq": 1, "op": "set", "key": "foo", "value": "bar", "expires_at": null, "hash": "<16-char-hex>" }
```

Fields:

- `seq`: positive monotonically increasing integer (`1, 2, 3, ...`).
- `op`: `"set"` or `"del"`.
- `key`: non-empty string.
- `value`: any JSON-serializable value for `"set"`; `null` for `"del"`.
- `expires_at`: integer millisecond Unix timestamp or `null`.
- `hash`: first 16 lowercase hex characters of SHA-256 over the UTF-8 string:
  ```js
  `${seq}\0${op}\0${key}\0${JSON.stringify(value ?? null)}\0${expires_at ?? ""}`;
  ```

### Exports in `src/wal.mjs`

- `CorruptionError`: an `Error` subclass thrown when `snapshot.json` is corrupt or a non-final line of `wal.jsonl` is corrupt or fails checksum / sequence validation.
- `computeRecordHash(record)`: computes the 16-char hex hash described above for `{ seq, op, key, value, expires_at }`.
- `formatWalLine(record)`: returns the serialized JSON line with `hash` and trailing `\n`.
- `readWal(walPath)`: reads and validates `wal.jsonl` (creating nothing if the file does not exist, returning `{ records: [], truncated: false }`).
  - Ignores trailing empty lines after the final newline.
  - **Crash recovery**: if the **last** non-empty line in `wal.jsonl` is truncated, invalid JSON, fails schema validation, or has a hash mismatch, discard that final line, truncate `wal.jsonl` back to the end of the last valid line, and return `{ records, truncated: true }`.
  - **Mid-log corruption**: if any line **before** the last non-empty line is invalid JSON, malformed, has a hash mismatch, or has a non-increasing `seq` (`seq <= prevSeq`), throw `CorruptionError` without modifying the file.

## Exports in `src/store.mjs`

### `openStore(dir, options = {})`

Opens (or creates) a store in `dir` (creating `dir` with `recursive: true` if needed).

Options:

- `now?: () => number` (injectable millisecond clock, defaults to `Date.now`).

Recovery behavior on `openStore`:

1. If `snapshot.json` exists, parse and validate `{ seq: nonNegativeInt, entries: Record<string, { value: unknown, expires_at: number | null }> }`. Throw `CorruptionError` if corrupt.
2. Read `wal.jsonl` via `readWal`. Replay every record with `record.seq > snapshotSeq`. If any WAL record has `record.seq <= snapshotSeq`, skip it (already included in the snapshot).
3. Track the highest seen `seq` across both snapshot and WAL so future writes continue from `lastSeq + 1`.

Returned store object methods:

- `set(key, value, options = {})`:
  - `key` must be a non-empty string (throw `TypeError` otherwise).
  - `value` must not be `undefined` (throw `TypeError` otherwise).
  - `options.ttlMs`: optional positive finite number (`> 0`). Throw `RangeError` if `ttlMs` is provided and not a positive finite number. Sets `expires_at = Math.floor(now()) + Math.floor(ttlMs)`.
  - Appends a `"set"` WAL record (flushed to disk) and updates in-memory state. Returns `{ seq, expires_at }`.
- `get(key)`:
  - Returns the stored value if present and not expired (`expires_at === null || expires_at > now()`), otherwise returns `undefined`.
- `delete(key)`:
  - Returns `true` if the key currently existed and was not expired, `false` otherwise.
  - Always appends a `"del"` WAL record so deleted keys are not resurrected on reopen.
- `list(options = {})`:
  - Returns a lexicographically sorted array of all live (non-expired) keys.
  - If `options.prefix` is a string, returns only live keys starting with `options.prefix`.
- `compact()`:
  - Prunes expired keys using `now()`.
  - Atomically writes `<dir>/snapshot.json` (write to a temp file in `dir`, then rename to `snapshot.json`) containing `{ seq: lastSeq, entries }` for all live keys.
  - Truncates `<dir>/wal.jsonl` to empty.
  - Returns `{ seq: lastSeq, live_keys: number }`.
- `stats()`:
  - Returns `{ seq, live_keys, wal_records, recovered_truncated }` where:
    - `seq`: current highest sequence number (`0` if empty).
    - `live_keys`: count of currently non-expired keys.
    - `wal_records`: number of records currently in `wal.jsonl` (0 right after `compact()`).
    - `recovered_truncated`: boolean, `true` if `openStore` discarded a torn trailing WAL line during startup recovery.

## CLI in `src/cli.mjs`

Run via:

```bash
node src/cli.mjs --dir <path> <command> [args...]
```

Commands:

- `set <key> <jsonValue> [--ttl-ms <ms>]`: parses `<jsonValue>` as JSON, calls `store.set`, prints `{"ok":true,"seq":N,"expires_at":...}\n`, exit `0`.
- `get <key>`: if found, prints `{"found":true,"value":...}\n` and exits `0`; if missing/expired, prints `{"found":false}\n` and exits `1`.
- `del <key>`: prints `{"deleted":true|false}\n` and exits `0`.
- `list [--prefix <str>]`: prints `{"keys":[...]}\n` and exits `0`.
- `compact`: prints `{"seq":N,"live_keys":M}\n` and exits `0`.
- `stats`: prints JSON of `store.stats()` + `\n` and exits `0`.
- On `CorruptionError`: print error message to `stderr` and exit `1`.
- On invalid CLI arguments, invalid JSON value, or invalid `--ttl-ms`: print error message to `stderr` and exit `2`.

## Running the visible tests

```bash
node --test
```
