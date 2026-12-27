/**
 * The one redactor. The logger runs every logged object through it and the
 * audit log runs every `detail` through it, so a value that must never be
 * stored is removed in the same way in both places. Loaded credential values
 * are registered here and removed even when they do not look like a token.
 */

/** Keys whose values are replaced, at any depth, in objects and arrays (any letter case). */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  "token",
  "secret",
  "password",
  "code",
  "authorization",
  "cookie",
  "api_key",
  "apikey",
]);

/** What replaces a redacted value. Matches pino's own censor text. */
export const REDACTED = "[redacted]";

/**
 * Values that look like a credential, wherever they appear in a string:
 * GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and fine-grained
 * `github_pat_`), ntfy access tokens (`tk_`) and the per-session hook tokens
 * of the agent sessions (`hst_`). A match is replaced even inside a longer
 * string such as an error message or a URL.
 */
export const TOKEN_PATTERN =
  /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|tk_[A-Za-z0-9]{20,}|hst_[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}/g;

/**
 * Exact credential values to remove, longest first, so one value that contains
 * another is replaced as a whole. Filled when a credential is loaded.
 */
const exactSecrets: string[] = [];

/** Remembers one loaded credential so later log and error text loses it. */
export function rememberSecret(value: string): void {
  if (value.length === 0 || exactSecrets.includes(value)) {
    return;
  }
  exactSecrets.push(value);
  exactSecrets.sort((left, right) => right.length - left.length);
}

/** Removes a previously remembered secret value (e.g. a revoked session token). */
export function forgetSecret(value: string): void {
  const index = exactSecrets.indexOf(value);
  if (index !== -1) {
    exactSecrets.splice(index, 1);
  }
}

/** Replaces the remembered credential values. Tests use this to isolate themselves. */
export function setExactSecrets(values: readonly string[]): void {
  exactSecrets.length = 0;
  for (const value of values) {
    rememberSecret(value);
  }
}

/** `text` with every loaded secret and token-looking value replaced by "[redacted]". */
export function redactText(text: string): string {
  let result = text;
  for (const secret of exactSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result.replace(TOKEN_PATTERN, REDACTED);
}

/** Containers deeper than this are cut off instead of walked. */
const MAX_DEPTH = 32;
/** The most values one call may walk, so a huge or heavily shared object stays cheap. */
const MAX_NODES = 10_000;

interface WalkState {
  /** Objects on the path from the root to the current value, for cycle detection. */
  ancestors: Set<object>;
  nodes: number;
}

function walk(value: unknown, depth: number, state: WalkState): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  // Raw bytes can hold anything, including credentials, and are not useful in a log.
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[Binary ${value.byteLength} bytes]`;
  }
  if (state.ancestors.has(value)) {
    return "[Circular]";
  }
  state.nodes += 1;
  if (depth >= MAX_DEPTH || state.nodes > MAX_NODES) {
    return "[Truncated]";
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry: unknown) => walk(entry, depth + 1, state));
    }
    let json: { value: unknown } | undefined;
    try {
      const toJson = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        json = { value: (toJson as () => unknown).call(value) };
      }
    } catch {
      // A getter or a toJSON that throws must not break the caller.
      return "[Unreadable]";
    }
    if (json !== undefined) {
      // Dates, URLs and similar: walk what JSON.stringify would write.
      return walk(json.value, depth + 1, state);
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const safeKey = redactText(key);
      if (SECRET_KEYS.has(key.toLowerCase())) {
        copy[safeKey] = REDACTED;
        continue;
      }
      try {
        copy[safeKey] = walk((value as Record<string, unknown>)[key], depth + 1, state);
      } catch {
        copy[safeKey] = "[Unreadable]";
      }
    }
    return copy;
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Returns a copy of `value` in which:
 *  - every key named token, secret, password or code (any case) holds
 *    "[redacted]", at any depth and inside arrays;
 *  - every loaded credential value, and every token-looking substring of a
 *    string (see TOKEN_PATTERN), is "[redacted]";
 *  - cycles are "[Circular]" and buffers are replaced by their length.
 * The input is not changed.
 */
export function redact(value: unknown): unknown {
  return walk(value, 0, { ancestors: new Set(), nodes: 0 });
}
