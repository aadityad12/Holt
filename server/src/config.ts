import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { z } from "zod";
import { MAX_SOCKET_PATH_BYTES } from "./socket-path.js";

export const DEFAULT_CONFIG_PATH = "/etc/holt/config.toml";

/** Exit status for a bad config file (EX_CONFIG in sysexits.h). */
export const EXIT_CONFIG = 78;

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const DEV_TCP_PATTERN = /^127\.0\.0\.1:(\d{1,5})$/;

/** Every problem found in the config, one readable line each. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("; "));
    this.name = "ConfigError";
    this.problems = problems;
  }
}

function str(): z.ZodString {
  return z.string({
    error: (issue) => (issue.input === undefined ? "is required" : "must be a string"),
  });
}

function isExactOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value) {
    return false;
  }
  if (url.protocol === "https:") {
    return true;
  }
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

const absolutePath = (label: string): z.ZodString =>
  str().refine((value) => isAbsolute(value) && !value.includes("\0"), {
    error: `${label} must be an absolute path`,
  });

const socketPath = (): z.ZodString =>
  absolutePath("a socket path").refine(
    (value) => Buffer.byteLength(value) <= MAX_SOCKET_PATH_BYTES,
    { error: `must be at most ${MAX_SOCKET_PATH_BYTES} bytes (the Unix socket path limit)` },
  );

const listenSchema = z.strictObject({
  web_socket: socketPath().default("/run/holt/web.sock"),
  agent_socket: socketPath().default("/run/holt/agent.sock"),
  dev_tcp: str()
    .refine(
      (value) => {
        if (value === "") {
          return true;
        }
        const match = DEV_TCP_PATTERN.exec(value);
        const port = match?.[1] === undefined ? 0 : Number(match[1]);
        return port >= 1 && port <= 65535;
      },
      { error: 'must be empty or "127.0.0.1:<port>" (Holt never listens on other addresses)' },
    )
    .default(""),
});

const ownerSchema = z.strictObject({
  tailscale_login: str().default(""),
});

/** The lock file the server keeps next to a socket: `<name>.lock` in the same directory. */
function lockPathOf(socket: string): string {
  return join(dirname(socket), `${basename(socket)}.lock`);
}

export const configSchema = z
  .strictObject({
    public_origin: str().refine(isExactOrigin, {
      error:
        'must be the exact origin browsers use, such as "https://holt.example.ts.net" ' +
        "(https, no path, no trailing slash)",
    }),
    data_dir: absolutePath("data_dir").default("/var/lib/holt"),
    log_level: z
      .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(", ")}` })
      .default("info"),
    listen: listenSchema.prefault({}),
    owner: ownerSchema.prefault({}),
  })
  // Compare normalised paths, so /run/holt//web.sock and /run/holt/web.sock
  // (the same file) count as equal. The server also keeps a `<socket>.lock`
  // file next to each socket, so a socket may not be the other one's lock file
  // either. (Symlinked directories are caught when the server starts.)
  .superRefine((config, context) => {
    const web = resolve(config.listen.web_socket);
    const agent = resolve(config.listen.agent_socket);
    if (web === agent) {
      context.addIssue({
        code: "custom",
        path: ["listen", "agent_socket"],
        message: "must differ from listen.web_socket",
      });
      return;
    }
    if (agent === lockPathOf(web)) {
      context.addIssue({
        code: "custom",
        path: ["listen", "agent_socket"],
        message: "must differ from the lock file of listen.web_socket (listen.web_socket + .lock)",
      });
    }
    if (web === lockPathOf(agent)) {
      context.addIssue({
        code: "custom",
        path: ["listen", "web_socket"],
        message:
          "must differ from the lock file of listen.agent_socket (listen.agent_socket + .lock)",
      });
    }
  });

export type HoltConfig = z.infer<typeof configSchema>;

/**
 * Returns why `listen.dev_tcp` may not be used in this environment, or an empty
 * list when it may. A non-empty `dev_tcp` needs HOLT_DEV=1 and no production mode.
 */
export function devTcpProblems(devTcp: string, env: NodeJS.ProcessEnv): string[] {
  if (devTcp === "") {
    return [];
  }
  const problems: string[] = [];
  if (env["HOLT_DEV"] !== "1") {
    problems.push("listen.dev_tcp is refused unless HOLT_DEV=1 is set (development only)");
  }
  if (env["NODE_ENV"] === "production") {
    problems.push("listen.dev_tcp is refused when NODE_ENV=production");
  }
  return problems;
}

function formatZodProblems(error: z.ZodError): string[] {
  const problems: string[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        problems.push(`${[...issue.path, key].join(".")}: unknown key`);
      }
    } else {
      problems.push(`${issue.path.join(".") || "(file)"}: ${issue.message}`);
    }
  }
  return problems;
}

/** Parses and validates TOML text. Throws ConfigError listing every problem. */
export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): HoltConfig {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch (error) {
    if (error instanceof TomlError) {
      throw new ConfigError([`not valid TOML (line ${error.line}, column ${error.column})`]);
    }
    throw error;
  }

  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(formatZodProblems(result.error));
  }

  const problems = devTcpProblems(result.data.listen.dev_tcp, env);
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return result.data;
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env["HOLT_CONFIG"];
  return fromEnv === undefined || fromEnv === "" ? DEFAULT_CONFIG_PATH : fromEnv;
}

/** Reads and validates the config file named by $HOLT_CONFIG (default /etc/holt/config.toml). */
export function loadConfig(
  path: string = resolveConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): HoltConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new ConfigError([`cannot read ${path} (${code})`]);
  }
  return parseConfig(text, env);
}

/** One readable line per problem, for stderr. */
export function formatConfigProblems(error: ConfigError, source: string): string[] {
  return error.problems.map((problem) => `holt: config ${source}: ${problem}`);
}
