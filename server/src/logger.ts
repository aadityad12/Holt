import pino, { type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "./config.js";

/** Keys whose values never reach the log, at any depth, in objects and arrays. */
const SECRET_KEYS: ReadonlySet<string> = new Set(["token", "secret", "password", "code"]);

/** What replaces a redacted value. Matches pino's own censor text. */
const REDACTED = "[Redacted]";

/**
 * pino redact paths for the two headers the issue names. They have no
 * wildcards, so they cannot traverse arbitrary values. Secret keys deeper in
 * a logged object are handled by `redactSecrets` below, which has no depth
 * limit (pino wildcards stop at a fixed depth).
 */
export const REDACT_PATHS: string[] = ["req.headers.cookie", "req.headers.authorization"];

/**
 * The request headers that are logged. Everything else is dropped, because a
 * header name we have not thought of (x-api-key, proxy-authorization,
 * sec-websocket-protocol, any custom token header) may carry a credential.
 */
export const LOGGED_HEADERS: readonly string[] = [
  "host",
  "user-agent",
  "content-type",
  "content-length",
  "origin",
  "referer",
];

/** Headers that are shown as "[Redacted]" when sent, so their presence stays visible. */
const REDACTED_HEADERS: readonly string[] = ["cookie", "authorization"];

/** Containers deeper than this are cut off instead of walked. */
const MAX_DEPTH = 32;
/** The most values one log call may walk, so a huge or heavily shared object stays cheap. */
const MAX_NODES = 10_000;

interface WalkState {
  /** Objects on the path from the root to the current value, for cycle detection. */
  ancestors: Set<object>;
  nodes: number;
}

function walk(value: unknown, depth: number, state: WalkState): unknown {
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
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      // Dates, URLs and similar: walk what JSON.stringify would write.
      return walk((toJson as () => unknown).call(value), depth + 1, state);
    }
    if (value instanceof Map || value instanceof Set) {
      return value;
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (SECRET_KEYS.has(key.toLowerCase())) {
        copy[key] = REDACTED;
        continue;
      }
      try {
        copy[key] = walk((value as Record<string, unknown>)[key], depth + 1, state);
      } catch {
        copy[key] = "[Unreadable]";
      }
    }
    return copy;
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Returns a copy of `value` in which every key named token, secret, password
 * or code (any case) holds "[Redacted]", at any depth and inside arrays.
 * Cycles become "[Circular]". Buffers are replaced by their length.
 */
export function redactSecrets(value: unknown): unknown {
  return walk(value, 0, { ancestors: new Set(), nodes: 0 });
}

interface LoggedRequest {
  method?: string;
  url?: string;
  host?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string; remotePort?: number };
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(", ") : value;
}

/** The request fields that reach the log. Query strings are dropped everywhere. */
function serializeRequest(request: LoggedRequest): Record<string, unknown> {
  const headers: Record<string, string> = {};
  for (const name of LOGGED_HEADERS) {
    const value = headerText(request.headers?.[name]);
    if (value !== undefined) {
      // A Referer can carry an OAuth `code` or a token in its query string.
      headers[name] = name === "referer" ? (value.split(/[?#]/, 1)[0] ?? "") : value;
    }
  }
  for (const name of REDACTED_HEADERS) {
    if (request.headers?.[name] !== undefined) {
      headers[name] = REDACTED;
    }
  }
  return {
    method: request.method,
    url: request.url?.split("?")[0],
    host: request.host,
    remoteAddress: request.socket?.remoteAddress,
    remotePort: request.socket?.remotePort,
    headers,
  };
}

function serializeResponse(reply: { statusCode?: number }): Record<string, unknown> {
  return { statusCode: reply.statusCode };
}

/** Error identifiers such as ENOENT, SQLITE_BUSY or FST_ERR_BAD_URL. */
const ERROR_IDENTIFIER = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * The std error fields plus any extra properties, redacted like any other
 * logged object, with two differences:
 *  - `rawPacket` (the bytes of a malformed HTTP request, attached by Node's
 *    parser) is dropped, because it can hold anything the client sent.
 *  - `code` is kept when it looks like an error identifier (ENOENT,
 *    SQLITE_BUSY). The issue asks to redact keys named `code` because OAuth
 *    codes use that name, but on an Error the field is the error identifier,
 *    and without it a failure cannot be diagnosed from the log. An OAuth code
 *    is opaque and lower or mixed case, and a value that does not look like an
 *    identifier is still redacted.
 */
function serializeError(error: unknown): unknown {
  const serialized = pino.stdSerializers.err(error as Error) as unknown;
  if (typeof serialized !== "object" || serialized === null) {
    return redactSecrets(serialized);
  }
  const fields = { ...(serialized as Record<string, unknown>) };
  delete fields["rawPacket"];
  const redacted = redactSecrets(fields) as Record<string, unknown>;
  const code = fields["code"];
  if (typeof code === "string" && ERROR_IDENTIFIER.test(code)) {
    redacted["code"] = code;
  }
  return redacted;
}

/** Keys that have their own serializer above. They are not walked a second time. */
const SERIALIZED_KEYS: ReadonlySet<string> = new Set(["req", "res", "err"]);

function redactLogObject(object: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(object)) {
    if (SERIALIZED_KEYS.has(key)) {
      copy[key] = object[key];
    } else if (SECRET_KEYS.has(key.toLowerCase())) {
      copy[key] = REDACTED;
    } else {
      copy[key] = redactSecrets(object[key]);
    }
  }
  return copy;
}

/** JSON logs for journald. Writes to stdout unless a stream is given (tests). */
export function createLogger(level: LogLevel, stream?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "holt" },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }), log: redactLogObject },
      redact: REDACT_PATHS,
      serializers: {
        req: serializeRequest,
        res: serializeResponse,
        err: serializeError,
      },
    },
    stream,
  );
}
