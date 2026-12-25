/**
 * Seed files give times relative to when the demo starts, so it never looks old:
 * `"2d 3h"` is two days and three hours ago, `"in 4h"` is four hours from now,
 * and `"now"` is the start itself.
 */

const UNIT_MS: Readonly<Record<string, number>> = {
  d: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
};

const PART = /(\d+)\s*([dhms])/g;
const WHOLE = /^(?:in\s+)?(?:\d+\s*[dhms]\s*)+$/;

/** The offset of `text` from now in milliseconds: negative for the past. Throws on anything else. */
export function offsetMs(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "now") return 0;
  if (!WHOLE.test(trimmed)) {
    throw new Error(`not a relative time: ${JSON.stringify(text)} (say "2d 3h" or "in 4h")`);
  }
  let total = 0;
  for (const [, count, unit] of trimmed.matchAll(PART)) {
    total += Number(count) * (UNIT_MS[unit!] ?? 0);
  }
  return trimmed.startsWith("in ") ? total : -total;
}

export interface Clock {
  /** When the demo started, in milliseconds. */
  readonly now: number;
  /** The time `text` names, in milliseconds. */
  ms(text: string): number;
  /** The time `text` names, as ISO 8601 with milliseconds (what Holt stores). */
  iso(text: string): string;
  /** The day `text` names, `YYYY-MM-DD` in UTC. */
  day(text: string): string;
}

export function createClock(now: number = Date.now()): Clock {
  const ms = (text: string): number => now + offsetMs(text);
  return {
    now,
    ms,
    iso: (text) => new Date(ms(text)).toISOString(),
    day: (text) => new Date(ms(text)).toISOString().slice(0, 10),
  };
}

/**
 * `value` with every string that starts with "@" read as a relative time and written as
 * ISO 8601: "@2d" is two days ago. For the loose data of the seed (the scout's dashboard).
 */
export function resolveTimes(value: unknown, clock: Clock): unknown {
  if (typeof value === "string") return value.startsWith("@") ? clock.iso(value.slice(1)) : value;
  if (Array.isArray(value)) return value.map((entry) => resolveTimes(entry, clock));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveTimes(entry, clock)]),
    );
  }
  return value;
}
