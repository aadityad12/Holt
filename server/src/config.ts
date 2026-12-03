import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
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

/** Default Worker page origin for submitting or refreshing scout items. */
export const DEFAULT_SUBMIT_URL = "https://me.aadityad.dev";

/** An exact `https://` origin with no path, trailing slash, query, hash, or userinfo. */
export function isExactHttpsOrigin(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.origin === value &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    (url.pathname === "" || url.pathname === "/") &&
    url.search === "" &&
    url.hash === ""
  );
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

/** ntfy on the box listens here. The tailnet URL is only for the phone. */
export const DEFAULT_NTFY_BASE_URL = "http://127.0.0.1:2586";

/** An origin Holt may call: loopback http, or any https origin, with nothing else on it. */
export function isNtfyBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value || url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.search !== "" || url.hash !== "" || (url.pathname !== "" && url.pathname !== "/")) {
    return false;
  }
  if (url.protocol === "https:") {
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost")) return false;
    if (host.endsWith(".ts.net")) return true;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
    return true;
  }
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
}

const ntfySchema = z.strictObject({
  base_url: str()
    .refine(isNtfyBaseUrl, {
      error:
        "must be a loopback http origin (127.0.0.1 or [::1]) or an https host name, " +
        "with no path, user or query",
    })
    .default(DEFAULT_NTFY_BASE_URL),
  topic: str()
    .refine((value) => value === "" || /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value), {
      error: 'must be empty or a topic name of letters, digits, "_" and "-"',
    })
    .default(""),
});

/** GitHub `owner/repo`. Neither part may start with `-` or `.`, so `.` and `..` cannot appear. */
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const githubRepo = (): z.ZodString =>
  str().regex(GITHUB_REPO_PATTERN, { error: 'must be a GitHub repository as "owner/repo"' });

/**
 * A branch name that git accepts and that cannot be read as an option or a
 * refspec (it is passed to git as an argument).
 */
export function isSafeBranchName(value: string): boolean {
  // Matching control characters is the point of this pattern.
  // eslint-disable-next-line no-control-regex
  if (value === "" || /[\s\u0000-\u001f\u007f~^:?*[\\]|\.\.|@\{|\/\//.test(value)) {
    return false;
  }
  if (/^[-/+]|\/$|\.$/.test(value) || value === "@") {
    return false;
  }
  return value.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

const SYNC_INTERVAL_ERROR = "must be a whole number of seconds from 10 to 86400";

const scoutSchema = z.strictObject({
  data_repo: githubRepo().default("aadityad12/oss-scout-data"),
  data_branch: str()
    .refine(isSafeBranchName, { error: "must be a safe git branch name" })
    .default("claude/scout-data"),
  tool_repo: githubRepo().default("aadityad12/oss-scout"),
  sync_interval_seconds: z
    .number({ error: SYNC_INTERVAL_ERROR })
    .int({ error: SYNC_INTERVAL_ERROR })
    .min(10, { error: SYNC_INTERVAL_ERROR })
    .max(86_400, { error: SYNC_INTERVAL_ERROR })
    .default(120),
});

/** The actions `POST /api/actions` accepts unless the config says otherwise. */
export const DEFAULT_ENABLED_ACTIONS = ["later", "skip", "pair", "unpair"] as const;

const ENABLED_ERROR = "must be a list of action names";

const actionsSchema = z.strictObject({
  enabled: z
    .array(str().min(1, { error: "must not be empty" }), { error: ENABLED_ERROR })
    .default(() => [...DEFAULT_ENABLED_ACTIONS]),
});

export const configSchema = z
  .strictObject({
    public_origin: str().refine(isExactOrigin, {
      error:
        'must be the exact origin browsers use, such as "https://holt.example.ts.net" ' +
        "(https, no path, no trailing slash)",
    }),
    submit_url: str()
      .refine(isExactHttpsOrigin, {
        error:
          'must be an exact https origin, such as "https://me.aadityad.dev" ' +
          "(https, no path, no trailing slash)",
      })
      .default(DEFAULT_SUBMIT_URL),
    data_dir: absolutePath("data_dir").default("/var/lib/holt"),
    log_level: z
      .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(", ")}` })
      .default("info"),
    listen: listenSchema.prefault({}),
    owner: ownerSchema.prefault({}),
    ntfy: ntfySchema.prefault({}),
    scout: scoutSchema.prefault({}),
    actions: actionsSchema.prefault({}),
  })
  // Only identical strings are rejected here. Whether two different spellings
  // name one file depends on the filesystem (symlinks, and a `..` that follows
  // one), so `assertDistinctSocketFiles` (sockets.ts) decides that, the same
  // way for `holt-admin check` and for start-up. The server keeps a
  // `<socket>.lock` file next to each socket, so a socket may not be the other
  // one's lock file either.
  .superRefine((config, context) => {
    const web = config.listen.web_socket;
    const agent = config.listen.agent_socket;
    if (web === agent) {
      context.addIssue({
        code: "custom",
        path: ["listen", "agent_socket"],
        message: "must differ from listen.web_socket",
      });
      return;
    }
    if (agent === `${web}.lock`) {
      context.addIssue({
        code: "custom",
        path: ["listen", "agent_socket"],
        message: "must differ from the lock file of listen.web_socket (listen.web_socket + .lock)",
      });
    }
    if (web === `${agent}.lock`) {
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
