# Structured JSONL Request-Log Rollup

Implement a JSONL request-log parser, rollup aggregator, report formatter, and CLI in this Node 22 ESM project using only built-in Node modules (no dependencies, no network).

## Exports in `src/rollup.mjs`

### `aggregateLogs(jsonlText, options = {})`

Parses newline-delimited JSON request logs (`\n` or `\r\n`) and returns:

```js
{
  total_requests: number,
  total_errors: number,
  skipped_lines: number,
  routes: [
    {
      route: string,
      count: number,
      errors: number,
      error_rate: number,
      p50_ms: number,
      p95_ms: number,
      p99_ms: number,
      total_bytes: number,
    },
  ],
}
```

Line validation rules:

1. Blank or whitespace-only lines are ignored (not counted in `skipped_lines`).
2. Any non-blank line that is not a JSON object, or fails schema validation, increments `skipped_lines` and is skipped (never throws).
3. Valid record fields:
   - `ts`: ISO-8601 timestamp string parseable by `Date.parse` (must be finite).
   - `service`: non-empty string.
   - `route`: non-empty string.
   - `status`: integer from `100` to `599` inclusive.
   - `duration_ms`: finite number `>= 0`.
   - `bytes`: optional non-negative integer (if omitted or `undefined`, treated as `0`; if present and invalid such as negative or float or string, the line is skipped).

Filtering options (`options`):

- `since?: string`: inclusive lower bound ISO-8601 timestamp (`recordTime >= sinceTime`). Throw `RangeError` if `since` is not a valid timestamp.
- `until?: string`: exclusive upper bound ISO-8601 timestamp (`recordTime < untilTime`). Throw `RangeError` if `until` is not a valid timestamp.
- `service?: string`: if provided, keep only records whose `service === options.service`.
- Note: records filtered out by `since`, `until`, or `service` are valid records and do NOT increment `skipped_lines`.

Aggregation rules:

- A request counts as an error when `status >= 500`.
- Group kept records by `route` and sort `routes` lexicographically by `route` (ASCII / UTF-16 code unit order).
- `error_rate`: `Number((errors / count).toFixed(4))`.
- Nearest-rank percentiles (`p50_ms`, `p95_ms`, `p99_ms`): sort the route's `duration_ms` ascending and take `sorted[Math.ceil((p / 100) * n) - 1]`.
- `total_bytes`: sum of `bytes` (default `0`) for the route.

### `formatMarkdown(report)`

Formats the return value of `aggregateLogs` as a Markdown table. The first two lines are exactly:

```text
| Route | Count | Errors | Error Rate | p50 (ms) | p95 (ms) | p99 (ms) | Bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
```

followed by one row per route in the same style, with one space on each side of every cell and no extra padding. `Error Rate` is a percentage with 2 decimals, so `0.125` becomes `12.50%`. For example:

```text
| /items | 8 | 1 | 12.50% | 20 | 95 | 95 | 4096 |
```

The output ends with a newline. If `report.routes` is empty, return the first two lines followed by a newline.

## CLI in `src/cli.mjs`

Run via:

```bash
node src/cli.mjs <file|-> [--since ISO] [--until ISO] [--service NAME] [--format json|markdown]
```

Behavior:

- `<file>` is a path to a JSONL file, or `-` to read from `stdin`.
- `--format` defaults to `"json"`.
- On missing `<file>`, unknown flags, invalid `--format`, invalid `--since`/`--until` timestamp, or unreadable file, print an error to `stderr` and exit with code `2`.
- On success, print either JSON (`JSON.stringify(report) + "\n"`) or `formatMarkdown(report)` to `stdout` and exit with code `0`.

## Running the visible tests

```bash
node --test
```
