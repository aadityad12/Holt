import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, type RawData } from "ws";

export interface BenchAuth {
  readonly baseUrl: string;
  readonly origin: string;
}

/** Keeps the session cookie out of object properties so it cannot be logged or serialized. */
const cookieJar = new WeakMap<BenchAuth, string>();

const COOKIE_NAME = "__Host-holt_session";

function normalizeCookieHeader(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("HOLT_COOKIE environment variable is required");
  }
  return trimmed.includes("=") ? trimmed : `${COOKIE_NAME}=${trimmed}`;
}

/** Scrubs any accidental occurrence of the session cookie from error text. */
function scrubCookie(auth: BenchAuth, text: string): string {
  const cookie = cookieJar.get(auth);
  if (cookie === undefined || cookie === "") {
    return text;
  }
  const secretPart = cookie.includes("=") ? cookie.slice(cookie.indexOf("=") + 1) : cookie;
  let scrubbed = text.replaceAll(cookie, "[redacted]");
  if (secretPart.length > 0) {
    scrubbed = scrubbed.replaceAll(secretPart, "[redacted]");
  }
  return scrubbed;
}

/** Reads `HOLT_URL` and `HOLT_COOKIE` from environment variables only. */
export function loadBenchAuth(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { url?: string } = {},
): BenchAuth {
  const rawUrl = (overrides.url ?? env["HOLT_URL"] ?? "").trim();
  if (rawUrl === "") {
    throw new Error("HOLT_URL environment variable (or --url) is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("HOLT_URL must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("HOLT_URL must use http:// or https://");
  }
  const cookieHeader = normalizeCookieHeader(env["HOLT_COOKIE"] ?? "");
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  const auth: BenchAuth = { baseUrl, origin: parsed.origin };
  cookieJar.set(auth, cookieHeader);
  return auth;
}

function authHeaders(auth: BenchAuth): Record<string, string> {
  const cookie = cookieJar.get(auth);
  if (cookie === undefined) {
    throw new Error("missing auth state");
  }
  return {
    cookie,
    origin: auth.origin,
  };
}

export async function httpJson<T>(
  auth: BenchAuth,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {
    ...authHeaders(auth),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  let response: Response;
  try {
    response = await fetch(`${auth.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // eslint-disable-next-line preserve-caught-error -- omit raw cause so cookie values cannot leak
    throw new Error(`${method} ${path} failed: ${scrubCookie(auth, message)}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${method} ${path} failed with HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

export interface TerminalWsConnection {
  readonly socket: WebSocket;
  sendBinary(data: Uint8Array): void;
  sendControl(message: Record<string, unknown>): void;
  close(code?: number, reason?: string): Promise<void>;
}

export interface ConnectWsOptions {
  timeoutMs?: number;
  onText?: (json: Record<string, unknown>, conn: TerminalWsConnection) => void;
  onBinary?: (data: Buffer, conn: TerminalWsConnection) => void;
  onClose?: (code: number, reason: string, conn: TerminalWsConnection) => void;
  onError?: (error: Error, conn: TerminalWsConnection) => void;
}

/** Converts RawData from `ws` to a single Buffer. */
export function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

/** Opens an authenticated WebSocket to `/ws/terminal/:sessionId`. */
export function connectTerminalWs(
  auth: BenchAuth,
  sessionId: string,
  options: ConnectWsOptions = {},
): Promise<TerminalWsConnection> {
  const wsBase = auth.baseUrl.replace(/^http/, "ws");
  const url = `${wsBase}/ws/terminal/${encodeURIComponent(sessionId)}`;
  const timeoutMs = options.timeoutMs ?? 10_000;

  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(url, { headers: authHeaders(auth) });
    const conn: TerminalWsConnection = {
      socket: ws,
      sendBinary: (data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(data, { binary: true });
        }
      },
      sendControl: (message) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(message));
        }
      },
      close: (code = 1000, reason = "done") =>
        new Promise<void>((resolveClose) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolveClose();
            return;
          }
          const closeTimer = setTimeout(() => {
            ws.terminate();
            resolveClose();
          }, 2000);
          ws.once("close", () => {
            clearTimeout(closeTimer);
            resolveClose();
          });
          try {
            ws.close(code, reason);
          } catch {
            clearTimeout(closeTimer);
            ws.terminate();
            resolveClose();
          }
        }),
    };
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        rejectConn(new Error(`WebSocket connect timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = rawDataToBuffer(data);
      if (isBinary) {
        options.onBinary?.(buf, conn);
      } else {
        try {
          const parsed = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
          options.onText?.(parsed, conn);
        } catch {
          // Ignore malformed control frame.
        }
      }
    });

    ws.once("unexpected-response", (req, res: IncomingMessage) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      res.destroy();
      req.destroy();
      if (!settled) {
        settled = true;
        rejectConn(new Error(`WebSocket upgrade failed with HTTP ${status}`));
      }
    });

    ws.on("error", (error) => {
      clearTimeout(timer);
      const scrubbed = new Error(`WebSocket error: ${scrubCookie(auth, error.message)}`);
      if (!settled) {
        settled = true;
        rejectConn(scrubbed);
      } else {
        options.onError?.(scrubbed, conn);
      }
    });

    ws.on("close", (code, reason) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectConn(new Error(`WebSocket closed before open (code ${code})`));
      } else {
        options.onClose?.(code, reason.toString("utf8"), conn);
      }
    });

    ws.once("open", () => {
      clearTimeout(timer);
      if (settled) {
        ws.terminate();
        return;
      }
      settled = true;
      resolveConn(conn);
    });
  });
}

/** Parses `--flag value` and `--flag=value` pairs; explicitly rejects `--cookie`. */
export function parseFlags(
  argv: readonly string[],
  allowed: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (name === "cookie") {
      throw new Error("--cookie is not supported; set the HOLT_COOKIE environment variable");
    }
    if (!allowed.has(name)) {
      throw new Error(`unknown option: --${name}`);
    }
    if (eq !== -1) {
      result[name] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`missing value for --${name}`);
      }
      result[name] = next;
      i += 1;
    }
  }
  return result;
}

export function positiveIntFlag(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`--${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`--${name} must be at least 1`);
  }
  return parsed;
}

export function nonNegativeIntFlag(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`--${name} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`--${name} must be >= 0`);
  }
  return parsed;
}

export function isMainModule(metaUrl: string): boolean {
  return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(metaUrl);
}
