/** At most this many candidate objects are tried, so a reply full of braces stays cheap. */
const MAX_CANDIDATES = 64;

/** The index just past the `}` that closes the object opening at `start`, or -1. */
function closingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * The outermost JSON objects in a reply, left to right: a reply wrapped in prose or a code
 * fence still yields its object. An object nested in one already yielded is skipped, and
 * nothing is evaluated: each candidate only goes through `JSON.parse`.
 */
export function* jsonObjects(text: string): Generator<Record<string, unknown>> {
  let from = 0;
  for (let tried = 0; tried < MAX_CANDIDATES; tried += 1) {
    const start = text.indexOf("{", from);
    if (start === -1) return;
    const end = closingBrace(text, start);
    if (end === -1) {
      // An unclosed brace in prose before the answer: try the next one.
      from = start + 1;
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text.slice(start, end));
    } catch {
      from = start + 1;
      continue;
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      yield value as Record<string, unknown>;
    }
    from = end;
  }
}
