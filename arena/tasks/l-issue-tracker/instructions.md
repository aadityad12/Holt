# Local Issue Tracker

Build a complete local issue tracker in this Node 22 ESM project using only built-in Node modules (no dependencies, no external network access).

The application has five interdependent modules under `src/`:

- `src/store.mjs` — persistent issue store with dependencies, comments, sorting, and stats
- `src/query.mjs` — structured query parser and evaluator
- `src/transfer.mjs` — atomic JSON, JSONL, and CSV import/export
- `src/server.mjs` — HTTP JSON API on `node:http`
- `src/cli.mjs` — command-line interface

## 1. Storage (`src/store.mjs`)

### `TrackerError`

An `Error` subclass with `code` (`string`) and optional `details`:

- `VALIDATION` — invalid field, option, or input value
- `NOT_FOUND` — unknown issue ID
- `CYCLE` — `blocked_by` self-reference or dependency cycle
- `QUERY_SYNTAX` — invalid query syntax
- `IMPORT_ERROR` — invalid import payload or cycle during import

### `openTracker(dir, options = {})`

Opens or creates a persistent tracker in `dir` (creating `dir` with `{ recursive: true }` if needed).

- `options.now?: () => Date | string | number` — injectable clock for deterministic UTC timestamps (defaults to `() => new Date()`).
- Persists state atomically (write to a temp file inside `dir`, then `renameSync` to `tracker.json`, leaving no temp files behind).
- Issue IDs start at `1` and increase monotonically; deleted IDs are never reused across reopens.

#### Issue fields

- `id`: positive integer
- `title`: non-empty trimmed string (1 to 200 characters)
- `body`: string (default `""`)
- `status`: `"open" | "in_progress" | "closed"` (default `"open"`)
- `priority`: `"low" | "medium" | "high" | "critical"` (default `"medium"`)
- `labels`: array of label strings (default `[]`). Each input label is trimmed and lowercased before validation (so `"Bug"` becomes `"bug"`), must then match `/^[a-z0-9][a-z0-9_-]{0,31}$/`, and the stored array is deduplicated and sorted lexicographically.
- `assignee`: non-empty trimmed string or `null` (default `null`)
- `blocked_by`: deduplicated ascending-sorted array of existing integer issue IDs (no self-block, no transitive cycles; default `[]`)
- `created_at`: ISO-8601 UTC string (`toISOString()`)
- `updated_at`: ISO-8601 UTC string
- `closed_at`: ISO-8601 UTC string when `status === "closed"`, otherwise `null`
- `comments`: array of `{ id: number, author: string, body: string, created_at: string }`

#### Returned tracker methods

- `create(input)`: validates fields, assigns next ID, persists atomically, returns a defensive copy of the issue.
- `get(id)`: returns a defensive copy of the issue, or `null` if not found.
- `update(id, patch)`: throws `TrackerError("NOT_FOUND")` if missing. Validates patched fields, rejects self-block or transitive dependency cycles with `TrackerError("CYCLE")`, updates `updated_at`, sets `closed_at` when transitioning to `"closed"` (preserves existing `closed_at` if already closed) and clears `closed_at` to `null` when reopening, persists atomically, and returns a defensive copy.
- `delete(id)`: deletes the issue and removes `id` from all other issues' `blocked_by` arrays; persists atomically; returns `true` if deleted or `false` if not found.
- `addComment(id, { author, body })`: throws `TrackerError("NOT_FOUND")` if missing. Validates non-empty trimmed `author` and `body`, appends comment with sequential 1-based `id` per issue, updates issue `updated_at`, persists atomically, and returns a defensive copy of the comment.
- `list(options = {})`: `{ query?, sort = "id", order = "asc", limit?, offset = 0 }`.
  - Filters via `query` when non-empty.
  - Sorts by `"id"`, `"priority"` (`low < medium < high < critical`), `"created_at"`, or `"updated_at"` in `"asc"` or `"desc"` order (tie-breaking by `id` ascending).
  - Throws `TrackerError("VALIDATION")` on invalid `sort`, `order`, `limit` (must be integer >= 0 if provided), or `offset` (must be integer >= 0).
  - Returns `{ issues, total }` where `total` is the count after filtering and **before** `offset`/`limit` slicing.
- `stats()`: returns:
  ```js
  {
    total: number,
    open: number,
    in_progress: number,
    closed: number,
    blocked: number, // non-closed issues with at least one non-closed blocker
    comments: number,
    by_priority: { low: number, medium: number, high: number, critical: number },
    by_label: Record<string, number>, // keys sorted lexicographically
  }
  ```

## 2. Query Language (`src/query.mjs`)

Export `parseQuery(text)` and `matchesQuery(issue, queryOrAst, context = {})`.

- `parseQuery(text)` returns an AST object; empty or whitespace-only query matches every issue. Throws `TrackerError("QUERY_SYNTAX")` on malformed queries.
- `matchesQuery(issue, queryOrAst, context = {})` evaluates the query against `issue`. `context.issuesById` (`Map<number, Issue>` or plain object) is used to determine whether blockers are still open.

### Grammar and semantics

- **Precedence** (highest to lowest):
  1. Parentheses `( ... )`
  2. Negation: `NOT <expr>` or prefix `-<term>`
  3. Conjunction: `<expr> AND <expr>` or implicit whitespace between expressions
  4. Disjunction: `<expr> OR <expr>`
- **Field predicates**:
  - `status:<open|in_progress|closed>`
  - `priority:[=|!=|>|>=|<|<=]<low|medium|high|critical>` (`=` default)
  - `id:[=|!=|>|>=|<|<=]<positive-int>` (`=` default)
  - `label:<name>` (case-insensitive exact match in `issue.labels`)
  - `assignee:<name>` (case-insensitive exact match against `issue.assignee`)
  - `is:<open|closed|assigned|unassigned|blocked|unblocked>` (`blocked` means `issue.status !== "closed"` and at least one blocker in `blocked_by` is not `"closed"`; `unblocked` is its negation; `open` means `status === "open"`)
  - `has:<comments|labels>`
  - `created:[=|!=|>|>=|<|<=]<YYYY-MM-DD>` (compared against `issue.created_at.slice(0, 10)`)
- **Free-text terms**:
  - Bare word or `"quoted phrase"` (supporting `\"` and `\\` escapes inside quotes): case-insensitive substring match against `issue.title`, `issue.body`, or any comment `body`. Empty quoted phrases (`""`) are invalid.
- Reject unknown field names, invalid enum/operator/date values, empty quoted phrases (`""`), unbalanced parentheses, unclosed quotes, or dangling operators with `TrackerError("QUERY_SYNTAX")`.

## 3. Import & Export (`src/transfer.mjs`)

Export `exportIssues(tracker, options = {})` and `importIssues(tracker, text, options = {})`.

### `exportIssues(tracker, options = {})`

- `options`: `{ format = "json", query }` (`format`: `"json" | "jsonl" | "csv"`, else throw `TrackerError("VALIDATION")`).
- Exports matching issues sorted by `id` ascending:
  - `"json"`: JSON `{ "schema_version": 1, "issues": [...] }` ending with `\n`.
  - `"jsonl"`: one JSON issue per line ending with `\n` (`""` if 0 issues).
  - `"csv"`: RFC 4180 CSV with header:
    `id,title,status,priority,assignee,labels,blocked_by,created_at,updated_at,closed_at,body`
    `labels` and `blocked_by` are `;`-joined; `null` values are empty fields; fields containing `,`, `"`, `\n`, or `\r` are double-quoted with `""` escaping. Ends with `\n`.

### `importIssues(tracker, text, options = {})`

- `options`: `{ format = "json", mode = "append" }` (`mode`: `"append" | "replace"`).
- Validates the entire payload before mutating the tracker: any parse error, invalid field, duplicate ID (in `"replace"` mode), unknown blocker, or dependency cycle throws `TrackerError("IMPORT_ERROR")` and leaves the tracker completely unchanged.
- `"replace"` mode: replaces all tracker issues, preserving exact `id`, timestamps, comments, and `blocked_by`, and advances `next_id` to `max(ids, 0) + 1`.
- `"append"` mode: appends imported issues with new monotonic IDs and remaps `blocked_by` references pointing to other imported issues' source IDs to their newly assigned IDs (references to already-existing tracker IDs outside the batch stay valid; unknown IDs fail with `IMPORT_ERROR`).
- Returns `{ imported: number, ids: number[] }`.

## 4. HTTP API (`src/server.mjs`)

Export `createTrackerServer(tracker)` returning `{ server, listen(port = 0, host = "127.0.0.1"), close() }`:

- `listen(port = 0, host = "127.0.0.1")` resolves to `{ host, port, url }`.
- `close()` closes the HTTP server and resolves when closed.
- Limit request bodies to `1 MiB` (`1048576` bytes); return `413` if exceeded.

Endpoints:

- `GET /health` -> `200 { "ok": true }`
- `GET /issues` (`?q=&sort=&order=&limit=&offset=`) -> `200 { "issues": [...], "total": n }`
- `POST /issues` -> `201 { "issue": ... }`
- `GET /issues/:id` -> `200 { "issue": ... }` or `404`
- `PATCH /issues/:id` -> `200 { "issue": ... }` or `404` / `400` / `409`
- `DELETE /issues/:id` -> `200 { "deleted": true }` or `404`
- `POST /issues/:id/comments` -> `201 { "comment": ... }` or `404` / `400`
- `GET /stats` -> `200 <stats>`
- `GET /export` (`?format=json|jsonl|csv&q=`) -> `200` with `Content-Type` `application/json`, `application/x-ndjson`, or `text/csv`
- `POST /import` (`?format=json|jsonl|csv&mode=append|replace`) -> `200 { "imported": n, "ids": [...] }` or `400`

Status codes:

- `400`: invalid JSON, `VALIDATION`, `QUERY_SYNTAX`, `IMPORT_ERROR`
- `404`: `NOT_FOUND` or unknown path
- `405`: unsupported HTTP method on a known path
- `409`: `CYCLE`
- `413`: body exceeds 1 MiB

## 5. CLI (`src/cli.mjs`)

Run via:

```bash
node src/cli.mjs --dir <path> <command> [args...]
```

Commands:

- `create --title <str> [--body <str>] [--status <s>] [--priority <p>] [--assignee <a>] [--label <l>]... [--blocked-by <id>]...` -> prints JSON issue, exit `0`
- `get <id>` -> prints JSON issue (exit `0`) or error to stderr (exit `1`)
- `update <id> [--title <str>] [--body <str>] [--status <s>] [--priority <p>] [--assignee <a|none>] [--labels <a,b>] [--blocked-by <1,2>]` -> prints JSON issue, exit `0` (empty string for `--labels ""` or `--blocked-by ""` clears the list; `--assignee none` clears assignee to `null`)
- `delete <id>` -> prints `{"deleted":true}\n` (exit `0`) or error to stderr (exit `1` if not found)
- `comment <id> --author <str> --body <str>` -> prints JSON comment, exit `0`
- `list [--query <q>] [--sort <f>] [--order asc|desc] [--limit <n>] [--offset <n>]` -> prints JSON `{ issues, total }`, exit `0`
- `stats` -> prints JSON stats, exit `0`
- `export [--format json|jsonl|csv] [--query <q>]` -> prints exported output to stdout, exit `0`
- `import [--format json|jsonl|csv] [--mode append|replace] <file|->` -> prints JSON `{ imported, ids }`, exit `0`

Exit codes: `0` success, `1` domain error (`TrackerError` or missing issue), `2` invalid CLI flags, missing required CLI flags (such as `create` without `--title` or `comment` without `--author`/`--body`), unknown command, or unreadable file.

## Running visible tests

```bash
node --test
```
