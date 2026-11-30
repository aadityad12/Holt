import { constants } from "node:os";
import { types } from "node:util";
import { errorCodes } from "fastify";
import pino, { type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "./config.js";
import { HTTP_PARSER_ERROR_CODES } from "./http-parser-codes.js";
import { sanitizeReferer, sanitizeUrlPath } from "./safe-url.js";
import { SQLITE_RESULT_CODES } from "./sqlite-codes.js";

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
    let json: { value: unknown } | undefined;
    try {
      const toJson = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") {
        json = { value: (toJson as () => unknown).call(value) };
      }
    } catch {
      // A getter or a toJSON that throws must not break the log call.
      return "[Unreadable]";
    }
    if (json !== undefined) {
      // Dates, URLs and similar: walk what JSON.stringify would write.
      return walk(json.value, depth + 1, state);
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

function headerText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string").join(", ");
  }
  return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * The request fields that reach the log. The URL is reduced to its path (no
 * userinfo, host, query string or fragment) and a Referer to origin and path.
 * Input that is not an object gives an empty record instead of an exception.
 */
function serializeRequest(input: unknown): Record<string, unknown> {
  const request = asRecord(input);
  const requestHeaders = asRecord(request["headers"]);
  const socket = asRecord(request["socket"]);
  const headers: Record<string, string> = {};
  for (const name of LOGGED_HEADERS) {
    const value = headerText(requestHeaders[name]);
    if (value === undefined) {
      continue;
    }
    if (name === "referer") {
      // A Referer can carry an OAuth `code` or a token, and userinfo.
      const safe = sanitizeReferer(value);
      if (safe !== undefined) {
        headers[name] = safe;
      }
    } else {
      headers[name] = value;
    }
  }
  for (const name of REDACTED_HEADERS) {
    if (requestHeaders[name] !== undefined) {
      headers[name] = REDACTED;
    }
  }
  const remotePort = socket["remotePort"];
  return {
    method: textOrUndefined(request["method"]),
    url: request["url"] === undefined ? undefined : sanitizeUrlPath(request["url"]),
    host: textOrUndefined(request["host"]),
    remoteAddress: textOrUndefined(socket["remoteAddress"]),
    remotePort: typeof remotePort === "number" ? remotePort : undefined,
    headers,
  };
}

function serializeResponse(input: unknown): Record<string, unknown> {
  const statusCode = asRecord(input)["statusCode"];
  return { statusCode: typeof statusCode === "number" ? statusCode : undefined };
}

/** The Node error codes, besides the errno names, that the server can meet. */
const NODE_ERROR_CODES = [
  "ERR_HTTP_HEADERS_SENT",
  "ERR_HTTP_INVALID_HEADER_VALUE",
  "ERR_HTTP_REQUEST_TIMEOUT",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_PREMATURE_CLOSE",
];

/**
 * Exact library identifiers that are safe to copy from a redacted code field.
 * Each comes from a fixed list: every error code Fastify exports, every SQLite
 * result code, every HTTP parser error, and the Node codes above. A value is
 * copied only when it equals one of them, never because of its prefix.
 */
const LIBRARY_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(errorCodes),
  ...SQLITE_RESULT_CODES,
  ...HTTP_PARSER_ERROR_CODES,
  ...NODE_ERROR_CODES,
]);

/** Only recognized system and library error identifiers may appear in diagnostics. */
export function knownErrorCode(code: unknown): string | undefined {
  if (typeof code !== "string") {
    return undefined;
  }
  if (Object.hasOwn(constants.errno, code) || LIBRARY_ERROR_CODES.has(code)) {
    return code;
  }
  return undefined;
}

/**
 * The std error fields plus any extra properties, redacted like any other
 * logged object, with two differences:
 *  - `rawPacket` (the bytes of a malformed HTTP request, attached by Node's
 *    parser) is dropped, because it can hold anything the client sent.
 *  - A key named `code` is always `[Redacted]`, on an Error too, because an
 *    opaque credential (an OAuth or pairing code) can be thrown under that
 *    name. For diagnosis, an Error whose `code` is a known identifier (see
 *    knownErrorCode) also gets a separate `errno_code` field. A plain object
 *    passed as `err` never does.
 */
function serializeError(error: unknown): unknown {
  const serialized = pino.stdSerializers.err(error as Error) as unknown;
  if (typeof serialized !== "object" || serialized === null) {
    return redactSecrets(serialized);
  }
  const fields = { ...(serialized as Record<string, unknown>) };
  delete fields["rawPacket"];
  const redacted = redactSecrets(fields) as Record<string, unknown>;
  if (types.isNativeError(error) || error instanceof Error) {
    const identifier = knownErrorCode((error as { code?: unknown }).code);
    if (identifier !== undefined) {
      redacted["errno_code"] = identifier;
    }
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
      try {
        copy[key] = redactSecrets(object[key]);
      } catch {
        copy[key] = "[Unreadable]";
      }
    }
  }
  return copy;
}

/** The pino symbol under which a logger keeps its serializers (Fastify reads it too). */
const SERIALIZERS = Symbol.for("pino.serializers");

/**
 * The only options a child logger may be created with. Every other pino child
 * option can change what reaches the log and is refused: `redact` replaces the
 * redact paths, `serializers` and `formatters` replace the serializers and
 * formatters that redact, `customLevels` changes how levels are written,
 * `msgPrefix` changes the message, and what a later pino release adds is
 * refused until it is reviewed here.
 *
 *  - `level`: a child may be quieter or louder. Fastify passes it for a route's
 *    `logLevel`.
 *  - `serializers`: Fastify passes the logger's own serializers back to it when
 *    it wraps the logger, and a route's `logSerializers` when it has any.
 *    Accepted only when every entry is the serializer the logger already has,
 *    which changes nothing. Anything else is refused.
 *  - `logger` and `genReqId`: Fastify sets both to `undefined` in that same
 *    call. Accepted only as `undefined`.
 */
const CHILD_OPTION_KEYS: ReadonlySet<string> = new Set([
  "level",
  "serializers",
  "logger",
  "genReqId",
]);

/**
 * Checks the options of a `child(bindings, options)` call and returns a fresh
 * object holding only what is safe to hand to pino. Throws a TypeError for
 * anything else. Each value is read once, so a getter cannot answer differently
 * for the check and for pino, and keys that are inherited or that are symbols
 * are refused too, because pino reads some options through the prototype chain.
 */
function safeChildOptions(parent: unknown, options: unknown): Record<string, unknown> | undefined {
  if (options === undefined || options === null) {
    return undefined;
  }
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("logger.child() options must be an object");
  }
  const prototype = Object.getPrototypeOf(options) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("logger.child() options must be a plain object");
  }
  const allowed = [...CHILD_OPTION_KEYS].join(", ");
  const safe: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !CHILD_OPTION_KEYS.has(key)) {
      throw new TypeError(
        `logger.child() option ${String(key)} is not allowed, because it can bypass log redaction (allowed: ${allowed})`,
      );
    }
    const value = (options as Record<string, unknown>)[key];
    if (key === "level") {
      if (value !== undefined) {
        safe[key] = value;
      }
    } else if (key === "serializers") {
      assertSameSerializers(parent, value);
    } else if (value !== undefined) {
      throw new TypeError(`logger.child() option ${key} must be undefined`);
    }
  }
  return safe;
}

/** Throws unless `given` holds only serializers that the logger already has, entry for entry. */
function assertSameSerializers(parent: unknown, given: unknown): void {
  if (typeof given !== "object" || given === null) {
    throw new TypeError("logger.child() option serializers must be an object");
  }
  const own = (parent as Record<symbol, unknown>)[SERIALIZERS];
  const current = typeof own === "object" && own !== null ? (own as Record<string, unknown>) : {};
  for (const key of Reflect.ownKeys(given)) {
    const value = (given as Record<string | symbol, unknown>)[key];
    if (
      typeof key !== "string" ||
      value === undefined ||
      !Object.hasOwn(current, key) ||
      current[key] !== value
    ) {
      throw new TypeError(
        `logger.child() option serializers.${String(key)} would replace a log serializer, which can bypass log redaction`,
      );
    }
  }
}

/**
 * pino's `formatters.log` runs on the fields of a log call, but not on
 * bindings. Bindings come in two ways, and each is redacted here:
 *  - `child(bindings, options)`: the bindings are redacted, and the options
 *    may only be ones that cannot affect redaction (see safeChildOptions).
 *  - `setBindings(bindings)`, which adds bindings to an existing logger.
 * The methods are replaced on the root logger. Every child is created with
 * `Object.create(parent)`, so it inherits them and chained children are covered.
 */
function redactBindings(logger: Logger): void {
  const target = logger as unknown as {
    child: (this: unknown, bindings: unknown, options?: unknown) => unknown;
    setBindings: (this: unknown, bindings: unknown) => unknown;
  };
  const baseChild = target.child;
  const baseSetBindings = target.setBindings;
  const safeBindings = (bindings: unknown): unknown =>
    typeof bindings === "object" && bindings !== null
      ? redactLogObject(bindings as Record<string, unknown>)
      : bindings;
  target.child = function redactedChild(this: unknown, bindings: unknown, options?: unknown) {
    return baseChild.call(this, safeBindings(bindings), safeChildOptions(this, options));
  };
  target.setBindings = function redactedSetBindings(this: unknown, bindings: unknown) {
    return baseSetBindings.call(this, safeBindings(bindings));
  };
}

/** JSON logs for journald. Writes to stdout unless a stream is given (tests). */
export function createLogger(level: LogLevel, stream?: DestinationStream): Logger {
  const logger = pino(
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
  redactBindings(logger);
  return logger;
}
