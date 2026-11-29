import pino, { type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "./config.js";

const SECRET_KEYS = ["token", "secret", "password", "code"] as const;

/**
 * pino redact paths. pino has no "any depth" wildcard, so each secret key is
 * covered at the top level and up to three levels down.
 */
export const REDACT_PATHS: string[] = [
  "req.headers.cookie",
  "req.headers.authorization",
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`]),
];

interface LoggedRequest {
  method?: string;
  url?: string;
  host?: string;
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string; remotePort?: number };
}

/**
 * The request fields that reach the log. The query string is dropped because
 * OAuth-style callbacks carry `code` and `token` there. Headers are kept so
 * that redaction of Cookie and Authorization is real and testable.
 */
function serializeRequest(request: LoggedRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: request.url?.split("?")[0],
    host: request.host,
    remoteAddress: request.socket?.remoteAddress,
    remotePort: request.socket?.remotePort,
    headers: request.headers,
  };
}

function serializeResponse(reply: { statusCode?: number }): Record<string, unknown> {
  return { statusCode: reply.statusCode };
}

/** JSON logs for journald. Writes to stdout unless a stream is given (tests). */
export function createLogger(level: LogLevel, stream?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "holt" },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: REDACT_PATHS,
      serializers: {
        req: serializeRequest,
        res: serializeResponse,
        err: pino.stdSerializers.err,
      },
    },
    stream,
  );
}
