# SemVer 2.0.0 Parser and Range Matcher

Implement a strict SemVer 2.0.0 version parser, comparator, range evaluator, and CLI in this Node 22 ESM project using only built-in Node modules (no dependencies, no network).

## Exports in `src/semver.mjs`

### `parseSemver(input)`

Parses a strict SemVer 2.0.0 string (`MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]`) and returns:

```js
{
  major: number,
  minor: number,
  patch: number,
  prerelease: Array<number | string>,
  build: string[],
}
```

or `null` if invalid.

Validation rules:

1. Input must be a string with no leading/trailing whitespace and no leading `v` or `=`.
2. `MAJOR`, `MINOR`, `PATCH` are non-negative base-10 integers with no leading zeros (`0` is valid; `01` is invalid).
3. Optional `-PRERELEASE`: dot-separated non-empty identifiers of `[0-9A-Za-z-]+`. All-digit identifiers are parsed as numbers and must not have leading zeros (`0` is valid, `01` is invalid). Identifiers containing non-digits remain strings.
4. Optional `+BUILD`: dot-separated non-empty identifiers of `[0-9A-Za-z-]+` (leading zeros are allowed in build metadata).

### `compareSemver(a, b)`

Accepts two valid SemVer strings (or parsed objects from `parseSemver`) and returns `-1`, `0`, or `1` according to SemVer 2.0.0 precedence:

1. Compare `major`, then `minor`, then `patch` numerically.
2. A version without `prerelease` has higher precedence than one with `prerelease` (`1.0.0 > 1.0.0-rc.1`).
3. Compare `prerelease` identifiers left-to-right:
   - Two numbers: compare numerically (`2 < 10`).
   - Two strings: compare lexicographically in ASCII / UTF-16 code unit order.
   - Number vs string: numbers always have lower precedence than strings (`1.0.0-1 < 1.0.0-alpha`).
   - If all compared identifiers are equal, the version with more identifiers has higher precedence (`1.0.0-alpha < 1.0.0-alpha.1`).
4. Build metadata (`+...`) is ignored when determining precedence (`1.0.0+a` equals `1.0.0+b`).
5. Throw a `TypeError` if either argument is not a valid SemVer string or parsed SemVer object.

### `satisfies(version, range)`

Returns `true` if `version` (string) is a valid SemVer 2.0.0 string and matches `range`, `false` if `version` is invalid or does not match. Throws a `SyntaxError` if `range` is invalid or empty.

Range grammar:

1. `||` separates union branches (OR). Each branch must be non-empty.
2. Within a branch, comparators are separated by whitespace (AND):
   - Hyphen range: `A - B` (with spaces around `-`), equivalent to `>=A <=B` where `A` and `B` are full SemVer strings.
   - Operator comparators: `=V`, `>V`, `>=V`, `<V`, `<=V`, or bare `V` (same as `=V`), where `V` is a full SemVer string with no space between the operator and `V`.
   - Tilde range `~MAJOR.MINOR.PATCH[-PRE]`: equivalent to `>=MAJOR.MINOR.PATCH[-PRE] <MAJOR.(MINOR+1).0`.
   - Caret range `^MAJOR.MINOR.PATCH[-PRE]`:
     - If `MAJOR > 0`: `>=V <(MAJOR+1).0.0`
     - If `MAJOR === 0 && MINOR > 0`: `>=V <0.(MINOR+1).0`
     - If `MAJOR === 0 && MINOR === 0`: `>=V <0.0.(PATCH+1)`
3. **Prerelease matching rule**: a candidate version with a prerelease tag satisfies an AND branch ONLY if:
   - it satisfies every primitive comparator in the branch, AND
   - at least one comparator in that same branch has a prerelease tag AND the exact same `[major, minor, patch]` tuple as the candidate version.

### `maxSatisfying(versions, range)`

Given an array of version strings and a range string:

- Validates `range` (throws `SyntaxError` on invalid range).
- Ignores invalid SemVer strings in `versions`.
- Returns the highest-precedence matching string from `versions` (if two matching strings have equal precedence, e.g. different build metadata, return the first one seen), or `null` if none match.

## CLI in `src/cli.mjs`

Run via:

```bash
node src/cli.mjs <range> <v1> [v2 ...]
```

Behavior:

- If fewer than 2 positional arguments are provided or `<range>` is invalid, print an error to `stderr` and exit with code `2`.
- If a version matches, print the winning version string followed by a newline to `stdout` and exit with code `0`.
- If no version matches, print `no match` to `stderr` and exit with code `1`.

## Running the visible tests

```bash
node --test
```
