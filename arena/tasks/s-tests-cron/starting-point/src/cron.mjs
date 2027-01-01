const MACROS = Object.freeze({
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
});

const MONTH_NAMES = Object.freeze({
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
});

const DOW_NAMES = Object.freeze({
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
});

const FIELDS = [
  { name: "minute", min: 0, max: 59, names: null, wrapSeven: false },
  { name: "hour", min: 0, max: 23, names: null, wrapSeven: false },
  { name: "dayOfMonth", min: 1, max: 31, names: null, wrapSeven: false },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, wrapSeven: false },
  { name: "dayOfWeek", min: 0, max: 7, names: DOW_NAMES, wrapSeven: true },
];

function parseAtom(raw, spec) {
  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    if (num < spec.min || num > spec.max) {
      throw new SyntaxError(`Out of range value "${raw}" for ${spec.name}`);
    }
    return num;
  }
  if (spec.names !== null) {
    const key = raw.toUpperCase();
    if (Object.hasOwn(spec.names, key)) {
      return spec.names[key];
    }
  }
  throw new SyntaxError(`Invalid token "${raw}" for ${spec.name}`);
}

function normalizeValue(val, spec) {
  if (spec.wrapSeven && val === 7) return 0;
  return val;
}

function parseField(rawField, spec) {
  if (rawField.length === 0) {
    throw new SyntaxError(`Empty field for ${spec.name}`);
  }
  const values = new Set();
  const isWildcard = rawField === "*";

  for (const part of rawField.split(",")) {
    if (part.length === 0) {
      throw new SyntaxError(`Empty list item in ${spec.name}`);
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new SyntaxError(`Invalid step syntax "${part}" in ${spec.name}`);
    }
    const [base, stepRaw] = slashParts;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) {
        throw new SyntaxError(`Invalid step "${stepRaw}" in ${spec.name}`);
      }
      step = Number(stepRaw);
      if (step < 1) {
        throw new SyntaxError(`Step must be >= 1 in ${spec.name}`);
      }
    }

    let start;
    let end;
    if (base === "*") {
      start = spec.min;
      end = spec.wrapSeven ? 6 : spec.max;
    } else if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2 || !rangeParts[0] || !rangeParts[1]) {
        throw new SyntaxError(`Invalid range "${base}" in ${spec.name}`);
      }
      start = parseAtom(rangeParts[0], spec);
      end = parseAtom(rangeParts[1], spec);
      if (start > end) {
        throw new SyntaxError(`Inverted range "${base}" in ${spec.name}`);
      }
    } else {
      start = parseAtom(base, spec);
      end = stepRaw !== undefined ? (spec.wrapSeven ? 6 : spec.max) : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue(v, spec));
    }
  }

  return {
    values: [...values].sort((a, b) => a - b),
    set: values,
    wildcard: isWildcard,
  };
}

export function parseCron(expression) {
  if (typeof expression !== "string") {
    throw new SyntaxError("Cron expression must be a string");
  }
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    throw new SyntaxError("Cron expression must not be empty");
  }
  const expanded = Object.hasOwn(MACROS, trimmed.toLowerCase())
    ? MACROS[trimmed.toLowerCase()]
    : trimmed;

  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new SyntaxError(`Expected 5 cron fields, got ${parts.length}`);
  }

  const parsed = {};
  for (let i = 0; i < FIELDS.length; i += 1) {
    parsed[FIELDS[i].name] = parseField(parts[i], FIELDS[i]);
  }
  return parsed;
}

function coerceSchedule(exprOrParsed) {
  if (typeof exprOrParsed === "string") {
    return parseCron(exprOrParsed);
  }
  if (
    exprOrParsed !== null &&
    typeof exprOrParsed === "object" &&
    exprOrParsed.minute?.set instanceof Set &&
    exprOrParsed.hour?.set instanceof Set &&
    exprOrParsed.dayOfMonth?.set instanceof Set &&
    exprOrParsed.month?.set instanceof Set &&
    exprOrParsed.dayOfWeek?.set instanceof Set
  ) {
    return exprOrParsed;
  }
  throw new TypeError("Expected a cron string or parsed schedule");
}

function coerceDate(input) {
  const dt = input instanceof Date ? new Date(input.getTime()) : new Date(input);
  if (!Number.isFinite(dt.getTime())) {
    throw new TypeError(`Invalid date: ${String(input)}`);
  }
  return dt;
}

function matchesDay(schedule, dom, dow) {
  const domMatch = schedule.dayOfMonth.set.has(dom);
  const dowMatch = schedule.dayOfWeek.set.has(dow);
  if (!schedule.dayOfMonth.wildcard && !schedule.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function matchesCron(exprOrParsed, date) {
  const schedule = coerceSchedule(exprOrParsed);
  const dt = coerceDate(date);
  return (
    schedule.minute.set.has(dt.getUTCMinutes()) &&
    schedule.hour.set.has(dt.getUTCHours()) &&
    schedule.month.set.has(dt.getUTCMonth() + 1) &&
    matchesDay(schedule, dt.getUTCDate(), dt.getUTCDay())
  );
}

function daysInUtcMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function nextRuns(exprOrParsed, fromDate, count = 1) {
  const schedule = coerceSchedule(exprOrParsed);
  const start = coerceDate(fromDate);
  if (!Number.isInteger(count) || count < 0 || count > 1000) {
    throw new RangeError("count must be an integer between 0 and 1000");
  }
  if (count === 0) return [];

  const results = [];
  const startMs = Math.floor(start.getTime() / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMs);
  const maxYear = cursor.getUTCFullYear() + 8;

  while (results.length < count) {
    const year = cursor.getUTCFullYear();
    if (year > maxYear) {
      throw new RangeError("No matching cron date found within 8 years");
    }
    const month = cursor.getUTCMonth() + 1;
    if (!schedule.month.set.has(month)) {
      cursor.setUTCFullYear(year, month, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const dom = cursor.getUTCDate();
    const dow = cursor.getUTCDay();
    if (!matchesDay(schedule, dom, dow)) {
      const dim = daysInUtcMonth(year, month);
      if (dom < dim) {
        cursor.setUTCDate(dom + 1);
      } else {
        cursor.setUTCFullYear(year, month, 1);
      }
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const hour = cursor.getUTCHours();
    if (!schedule.hour.set.has(hour)) {
      cursor.setUTCHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = cursor.getUTCMinutes();
    if (!schedule.minute.set.has(minute)) {
      cursor.setUTCMinutes(minute + 1, 0, 0);
      continue;
    }

    results.push(new Date(cursor.getTime()));
    cursor.setUTCMinutes(minute + 1, 0, 0);
  }

  return results;
}
