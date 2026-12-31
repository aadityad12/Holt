import assert from "node:assert/strict";
import test from "node:test";
import { matchesCron, nextRuns, parseCron } from "../src/cron.mjs";

test("parseCron validates field counts, bounds, steps, and ranges", () => {
  assert.throws(() => parseCron(""), SyntaxError);
  assert.throws(() => parseCron("* * * *"), SyntaxError);
  assert.throws(() => parseCron("0 0 * * * *"), SyntaxError);
  assert.throws(() => parseCron("*/0 * * * *"), SyntaxError);
  assert.throws(() => parseCron("10-5 * * * *"), SyntaxError);
  assert.throws(() => parseCron("0 24 * * *"), SyntaxError);
  assert.throws(() => parseCron("60 0 * * *"), SyntaxError);
  assert.throws(() => parseCron("0 0 0 * *"), SyntaxError);
  assert.throws(() => parseCron("0 0 32 * *"), SyntaxError);
});

test("parseCron handles case-insensitive names, Sunday 7 alias, stepped ranges, and macros", () => {
  const named = parseCron("0 9 * jan,DEC mon-fri");
  assert.deepEqual(named.month.values, [1, 12]);
  assert.deepEqual(named.dayOfWeek.values, [1, 2, 3, 4, 5]);

  const sunday7 = parseCron("0 0 * * 7");
  assert.deepEqual(sunday7.dayOfWeek.values, [0]);
  assert.equal(matchesCron(sunday7, "2026-01-04T00:00:00Z"), true); // Sunday

  const stepped = parseCron("1-10/3 * * * *");
  assert.deepEqual(stepped.minute.values, [1, 4, 7, 10]);

  const weekly = parseCron("@weekly");
  assert.deepEqual(weekly.minute.values, [0]);
  assert.deepEqual(weekly.hour.values, [0]);
  assert.deepEqual(weekly.dayOfWeek.values, [0]);
  assert.equal(matchesCron(weekly, "2026-01-04T00:00:00Z"), true); // Sunday
  assert.equal(matchesCron(weekly, "2026-01-05T00:00:00Z"), false); // Monday
});

test("matchesCron checks 1-based UTC months and DOM/DOW OR semantics", () => {
  // Month 1 = January (not February)
  assert.equal(matchesCron("30 14 15 1 *", "2026-01-15T14:30:00Z"), true);
  assert.equal(matchesCron("30 14 15 1 *", "2026-02-15T14:30:00Z"), false);

  // Both DOM (15) and DOW (1 = Monday) restricted -> matches either 15th OR Monday
  // 2026-01-15 is Thursday (DOM matches, DOW does not)
  assert.equal(matchesCron("0 12 15 * 1", "2026-01-15T12:00:00Z"), true);
  // 2026-01-12 is Monday (DOW matches, DOM does not)
  assert.equal(matchesCron("0 12 15 * 1", "2026-01-12T12:00:00Z"), true);
  // 2026-01-13 is Tuesday (neither matches)
  assert.equal(matchesCron("0 12 15 * 1", "2026-01-13T12:00:00Z"), false);
});

test("nextRuns returns strictly later UTC runs, handles leap day, and validates errors", () => {
  // Strictly after fromDate even when fromDate matches
  const runs = nextRuns("0 * * * *", "2026-01-01T10:00:00Z", 2);
  assert.deepEqual(
    runs.map((d) => d.toISOString()),
    ["2026-01-01T11:00:00.000Z", "2026-01-01T12:00:00.000Z"],
  );

  // Leap year Feb 29
  const leap = nextRuns("0 0 29 2 *", "2024-02-28T00:00:00Z", 2);
  assert.deepEqual(
    leap.map((d) => d.toISOString()),
    ["2024-02-29T00:00:00.000Z", "2028-02-29T00:00:00.000Z"],
  );

  // Count validation and impossible dates
  assert.deepEqual(nextRuns("* * * * *", "2026-01-01T00:00:00Z", 0), []);
  assert.throws(() => nextRuns("* * * * *", "2026-01-01T00:00:00Z", -1), RangeError);
  assert.throws(() => nextRuns("* * * * *", "2026-01-01T00:00:00Z", 1.5), RangeError);
  assert.throws(() => nextRuns("0 0 31 2 *", "2026-01-01T00:00:00Z", 1), RangeError);
});
