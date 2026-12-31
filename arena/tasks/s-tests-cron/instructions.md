# Cron Expression Test Suite

Write a thorough automated test suite for the cron expression parser and schedule calculator in `src/cron.mjs`.

## What `src/cron.mjs` implements

Read `src/cron.mjs` carefully. It uses Node 22 built-ins only and exports three functions:

1. **`parseCron(expression)`**:
   - Parses a standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`) or predefined macro (`@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`).
   - Field bounds:
     - `minute`: `0–59`
     - `hour`: `0–23`
     - `dayOfMonth`: `1–31`
     - `month`: `1–12` (case-insensitive names `JAN`–`DEC` supported)
     - `dayOfWeek`: `0–7` (case-insensitive names `SUN`–`SAT` supported; both `0` and `7` represent Sunday)
   - Supports wildcards (`*`), single values, ranges (`a-b`), steps (`*/n`, `a-b/n`, `a/n`), and comma-separated lists.
   - Throws `SyntaxError` for non-string input, wrong field counts, out-of-range values, inverted ranges (`10-5`), non-positive steps (`*/0`), or invalid tokens.
2. **`matchesCron(exprOrParsed, date)`**:
   - Checks whether a UTC `Date` (or valid ISO string / epoch ms) matches the schedule on UTC minute, hour, day-of-month, month, and day-of-week.
   - Follows standard cron DOM/DOW semantics: when both `dayOfMonth` and `dayOfWeek` are restricted (neither is `*`), a date matches if **either** matches (OR). When either is `*`, both must match (AND).
   - Throws `TypeError` for invalid dates.
3. **`nextRuns(exprOrParsed, fromDate, count = 1)`**:
   - Returns an array of the next `count` matching UTC `Date` objects strictly **after** `fromDate`, with seconds and milliseconds set to `0`.
   - Throws `RangeError` if `count` is not an integer in `0..1000` (returns `[]` when `count === 0`).
   - Handles month rollovers, leap years (`Feb 29`), and year boundaries.
   - Throws `RangeError` if no matching date exists within 8 years (for example `0 0 31 2 *`).

## Requirements

- Place your tests in `test/` in files ending with `.test.mjs` (for example `test/cron.test.mjs`), using Node's built-in `node:test` and `node:assert/strict`.
- Import `src/cron.mjs` using relative paths (for example `../src/cron.mjs`), not absolute paths. Your test files will be run in temporary copies against the clean implementation, behaviorally equivalent reformatted/renamed versions of it, and mutated versions of `src/cron.mjs`.
- Tests must verify runtime behavior (return values and thrown errors), not the source text, comments, formatting, or hash of `src/cron.mjs`.
- Do **not** modify `src/cron.mjs`.
- Keep the test suite fast, deterministic, and independent of the machine's local timezone or current wall-clock time (use explicit UTC dates).

## Running your tests

```bash
node --test
```
