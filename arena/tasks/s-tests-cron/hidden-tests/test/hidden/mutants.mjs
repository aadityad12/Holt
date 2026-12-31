export const CLEAN_CRON_SHA256 = "8bfebf293b3554d875f244c30f241d6c695de07d7f10d3d4f8e296fd27f87ae3";

export const EQUIVALENT_VARIANTS = [
  {
    id: "comments-and-whitespace",
    transform(cleanSource) {
      return `// Equivalent copy with comments and extra spacing\n\n${cleanSource.replace(
        "export function parseCron(",
        "// Entry point for parsing cron expressions\nexport function parseCron(",
      )}\n`;
    },
  },
  {
    id: "renamed-internals",
    transform(cleanSource) {
      const renames = [
        ["MACROS", "PRESET_EXPRESSIONS"],
        ["MONTH_NAMES", "MONTH_MAP"],
        ["DOW_NAMES", "WEEKDAY_MAP"],
        ["FIELDS", "FIELD_DEFS"],
        ["parseAtom", "decodeAtom"],
        ["normalizeValue", "wrapWeekday"],
        ["parseField", "compileField"],
        ["coerceSchedule", "resolveSchedule"],
        ["coerceDate", "resolveDate"],
        ["matchesDay", "dayMatches"],
        ["daysInUtcMonth", "monthDaysUtc"],
      ];
      let out = cleanSource;
      for (const [from, to] of renames) {
        out = out.replace(new RegExp(`\\b${from}\\b`, "g"), to);
      }
      return out;
    },
  },
  {
    id: "reordered-declarations",
    transform(cleanSource) {
      const helperTarget =
        "function daysInUtcMonth(year, month1Based) {\n  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();\n}\n";
      const idx = cleanSource.indexOf(helperTarget);
      if (idx === -1) {
        throw new Error("daysInUtcMonth helper not found in clean source");
      }
      const without = cleanSource.slice(0, idx) + cleanSource.slice(idx + helperTarget.length);
      return `${helperTarget}\n${without}`;
    },
  },
];

export const MUTANTS = [
  {
    id: "accepts-extra-fields",
    description: "accepts 6-field cron expressions instead of requiring 5 fields",
    find: "if (parts.length !== 5) {",
    replace: "if (parts.length < 5) {",
  },
  {
    id: "allows-zero-step",
    description: "treats step 0 (*/0) as step 1 instead of throwing SyntaxError",
    find: "if (step < 1) {\n        throw new SyntaxError(`Step must be >= 1 in ${spec.name}`);\n      }",
    replace: "if (step < 1) step = 1;",
  },
  {
    id: "allows-inverted-range",
    description: "swaps inverted range bounds (e.g. 10-5) instead of throwing SyntaxError",
    find: 'if (start > end) {\n        throw new SyntaxError(`Inverted range "${base}" in ${spec.name}`);\n      }',
    replace: "if (start > end) { [start, end] = [end, start]; }",
  },
  {
    id: "allows-hour-24",
    description: "accepts out-of-range hour 24",
    find: '{ name: "hour", min: 0, max: 23, names: null, wrapSeven: false },',
    replace: '{ name: "hour", min: 0, max: 24, names: null, wrapSeven: false },',
  },
  {
    id: "drops-sunday-7-alias",
    description: "does not map day-of-week 7 to Sunday (0)",
    find: "if (spec.wrapSeven && val === 7) return 0;",
    replace: "if (false && spec.wrapSeven && val === 7) return 0;",
  },
  {
    id: "case-sensitive-names",
    description: "rejects lowercase month or weekday names",
    find: "const key = raw.toUpperCase();",
    replace: "const key = raw;",
  },
  {
    id: "range-step-ignores-end",
    description: "ignores the upper bound of a stepped range (a-b/n)",
    find: "for (let v = start; v <= end; v += step) {",
    replace: "for (let v = start; v <= (step > 1 ? spec.max : end); v += step) {",
  },
  {
    id: "weekly-macro-monday",
    description: "maps @weekly to Monday instead of Sunday",
    find: '"@weekly": "0 0 * * 0",',
    replace: '"@weekly": "0 0 * * 1",',
  },
  {
    id: "dom-dow-and-instead-of-or",
    description: "uses AND instead of OR when both day-of-month and day-of-week are restricted",
    find: "return domMatch || dowMatch;",
    replace: "return domMatch && dowMatch;",
  },
  {
    id: "next-includes-from-date",
    description: "nextRuns returns fromDate itself instead of strictly later times",
    find: "const startMs = Math.floor(start.getTime() / 60_000) * 60_000 + 60_000;",
    replace: "const startMs = Math.floor(start.getTime() / 60_000) * 60_000;",
  },
  {
    id: "matches-zero-indexed-month",
    description: "matchesCron uses 0-based UTC month instead of 1-based month",
    find: "schedule.month.set.has(dt.getUTCMonth() + 1) &&",
    replace: "schedule.month.set.has(dt.getUTCMonth()) &&",
  },
  {
    id: "skips-leap-day",
    description: "treats February as always having 28 days (misses Feb 29 in leap years)",
    find: "return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();",
    replace:
      "return month1Based === 2 ? 28 : new Date(Date.UTC(year, month1Based, 0)).getUTCDate();",
  },
  {
    id: "impossible-date-no-throw",
    description: "returns empty array instead of throwing RangeError for impossible dates",
    find: 'throw new RangeError("No matching cron date found within 8 years");',
    replace: "return results;",
  },
  {
    id: "invalid-count-not-rejected",
    description: "accepts negative or non-integer count in nextRuns",
    find: "if (!Number.isInteger(count) || count < 0 || count > 1000) {",
    replace: "if (count > 1000) {",
  },
];

export function applyMutant(cleanSource, mutant) {
  const idx = cleanSource.indexOf(mutant.find);
  if (idx === -1) {
    throw new Error(`Mutant "${mutant.id}" pattern not found in clean source`);
  }
  return cleanSource.slice(0, idx) + mutant.replace + cleanSource.slice(idx + mutant.find.length);
}
