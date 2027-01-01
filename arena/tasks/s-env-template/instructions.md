# Env File Parser and Schema Validator

Implement a `.env` file parser, schema validator, and CLI in this Node 22 ESM project using only built-in Node modules (no dependencies, no network).

## Exports in `src/env.mjs`

### `parseEnv(text)`

Parses `.env`-formatted UTF-8 text and returns `{ values, errors }`:

- `values`: a plain object (`Record<string, string>`) mapping parsed variable names to string values.
- `errors`: an array of `{ line: number, message: string }` (1-based line numbers) for every malformed line.

Parsing rules:

1. Support both `\n` and `\r\n` line endings.
2. Ignore blank lines and lines whose first non-whitespace character is `#`.
3. A line may optionally start with `export` followed by one or more spaces or tabs (e.g. `export PORT=8080`).
4. Split on the first `=`. If a non-empty, non-comment line has no `=`, record a parse error for that line.
5. Trim whitespace around the key. Valid keys match `/^[A-Z_][A-Z0-9_]*$/`. Invalid keys record a parse error and are not added to `values`.
6. Value parsing (after trimming leading spaces/tabs after `=`):
   - **Single-quoted (`'...'`)**: everything up to the closing `'` on the same line is literal (no escape processing, `#` is kept literally). Trailing whitespace or a `# ...` comment after the closing `'` is allowed; any other trailing characters or a missing closing `'` record a parse error.
   - **Double-quoted (`"..."`)**: supports escape sequences `\n`, `\r`, `\t`, `\"`, and `\\`. Any other `\x` escape records a parse error. Trailing whitespace or a `# ...` comment after the closing `"` is allowed; any other trailing characters or a missing closing `"` record a parse error.
   - **Unquoted**: strip an inline `# ...` comment only when `#` is preceded by at least one space or tab (for example `FOO=bar # note` parses as `"bar"`, while `FOO=a#b` parses as `"a#b"`). Trim trailing spaces and tabs.
7. Duplicate keys: a later valid definition overwrites an earlier one.

### `validateEnv(values, schema, options = {})`

Validates a string key-value map (`values`) against `schema` (`Record<string, FieldSpec>`) and returns `{ ok, resolved, errors }`:

- `ok`: `boolean` (`errors.length === 0`).
- `resolved`: plain object of typed, validated values (only when valid for each key; omitted keys with a `default` get the default).
- `errors`: array of `{ key: string, message: string }`, sorted lexicographically by `key` (and preserving check order per key).

Each `FieldSpec` has:

- `type`: `"string" | "int" | "bool" | "enum"`
- `required?: boolean` (default `false`)
- `default?: string | number | boolean` (used only when the key is absent from `values`, i.e. `values[key] === undefined`)
- `min?: number`, `max?: number` (for `"int"` only, inclusive bounds)
- `values?: string[]` (for `"enum"` only, list of allowed string values)

Type rules:

- `"string"`: any string (if `required: true` and `values[key] === undefined`, record an error; an explicit empty string `""` is a valid string).
- `"int"`: must match `/^-?\d+$/` and parse to a safe integer (`Number.isSafeInteger`). Rejects floats (`"3.14"`), whitespace-padded strings (`" 5 "`), and trailing characters (`"10px"`). Enforce inclusive `min` and `max` if specified.
- `"bool"`: case-insensitive `"true"` or `"1"` -> `true`; `"false"` or `"0"` -> `false`. Reject everything else (e.g. `"yes"`, `"on"`, `""`).
- `"enum"`: exact match against `spec.values`.

Options:

- `strict?: boolean` (default `false`): when `true`, any key present in `values` that is not declared in `schema` produces an error `{ key, message }`.

## CLI in `src/cli.mjs`

Run via:

```bash
node src/cli.mjs --env <path> --schema <path> [--strict]
```

Behavior:

- Parses `--env <path>`, `--schema <path>`, and optional `--strict`.
- On missing required flags, unknown flags, unreadable `.env` file, or unreadable/invalid JSON schema file (must be a JSON object), print an error message to `stderr` and exit with code `2`.
- Read and parse the `.env` file, then validate against the schema.
- If there are parse errors or validation errors, print one human-readable error per line to `stderr` (including the 1-based line number for parse errors and the key name for validation errors), print nothing to `stdout`, and exit with code `1`.
- On success, print `resolved` as JSON (compact or formatted) with keys sorted lexicographically (UTF-16 code unit order) followed by a trailing newline to `stdout`, and exit with code `0`.

## Running the visible tests

```bash
node --test
```
