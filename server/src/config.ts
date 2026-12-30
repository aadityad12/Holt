import { readFileSync } from "node:fs";
import { isAbsolute, posix } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import {
  chatEffortSchema,
  DEFAULT_TASK_KINDS,
  isSafeModelName,
  PROVIDER_NAME_RE,
} from "@holt/shared";
import { evaluationName } from "./eval/fields.js";
import { z } from "zod";
import { ACT_CONTRACT } from "./dispatch/contract.js";
import { MAX_SOCKET_PATH_BYTES } from "./socket-path.js";

export const DEFAULT_CONFIG_PATH = "/etc/holt/config.toml";
export const LOCAL_BROWSER_HOSTNAME = "holt.internal";
export const LOCAL_BROWSER_PORT = 844;
export const LOCAL_BROWSER_HOST = `${LOCAL_BROWSER_HOSTNAME}:${LOCAL_BROWSER_PORT}`;
export const LOCAL_BROWSER_ORIGIN = `https://${LOCAL_BROWSER_HOST}`;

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
  str().refine((value) => value === "" || GITHUB_REPO_PATTERN.test(value), {
    error: 'must be a GitHub repository as "owner/repo"',
  });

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

/** Optional: with one of the first three empty, Holt runs without Scout (`scoutSource`). */
const scoutSchema = z.strictObject({
  data_repo: githubRepo().default(""),
  data_branch: str()
    .refine((value) => value === "" || isSafeBranchName(value), {
      error: "must be a safe git branch name",
    })
    .default(""),
  tool_repo: githubRepo().default(""),
  sync_interval_seconds: z
    .number({ error: SYNC_INTERVAL_ERROR })
    .int({ error: SYNC_INTERVAL_ERROR })
    .min(10, { error: SYNC_INTERVAL_ERROR })
    .max(86_400, { error: SYNC_INTERVAL_ERROR })
    .default(120),
});

/** The Scout settings when they are complete. */
export type ScoutSource = HoltConfig["scout"];

/** The `[scout]` keys that say where Scout is and are not set. */
export function missingScoutKeys(scout: HoltConfig["scout"]): string[] {
  return (["data_repo", "data_branch", "tool_repo"] as const).filter((key) => scout[key] === "");
}

/**
 * Where Scout is, or undefined when Holt runs without it. The sync, the
 * dispatches and the token probes are all given this one value, so a probe can
 * only ever check the repositories that are really used.
 */
export function scoutSource(scout: HoltConfig["scout"]): ScoutSource | undefined {
  return missingScoutKeys(scout).length === 0 ? scout : undefined;
}

/** What an action that needs Scout answers without it. */
export const SCOUT_NOT_CONNECTED_ERROR = "Scout is not connected (see [scout] in Holt's config)";

/**
 * The actions `POST /api/actions` accepts unless the config says otherwise.
 * The full `act.yml` contract: Holt can send every scout action, and a config
 * list that drops a name still refuses that name.
 */
export const DEFAULT_ENABLED_ACTIONS: readonly string[] = ACT_CONTRACT.actions;

const ENABLED_ERROR = "must be a list of action names";

const actionsSchema = z.strictObject({
  enabled: z
    .array(str().min(1, { error: "must not be empty" }), { error: ENABLED_ERROR })
    .default(() => [...DEFAULT_ENABLED_ACTIONS]),
});

function wholeNumber(label: string, min: number, max: number): z.ZodNumber {
  const message = `must be a whole number ${label} from ${min} to ${max}`;
  return z
    .number({ error: message })
    .int({ error: message })
    .min(min, { error: message })
    .max(max, { error: message });
}

/** Where exported session briefings live by default: outside `/srv/holt`, which the agent guard blocks. */
export const DEFAULT_BRIEFINGS_DIR = "/srv/agent/briefings";

/** Holt's own folders that `guard.py --profile agent` blocks the agent from reading. */
const GUARDED_HOLT_ROOTS = [
  "/srv/holt",
  "/var/lib/holt",
  "/etc/holt",
  "/run/holt",
  "/var/run/holt",
  "/run/credentials",
  "/var/run/credentials",
] as const;

function isInsideGuardedHoltRoot(value: string): boolean {
  const normalized = posix.normalize(value.replace(/^\/+/, "/"));
  return GUARDED_HOLT_ROOTS.some(
    (root) => normalized === root || normalized.startsWith(`${root}/`),
  );
}

const sessionsSchema = z.strictObject({
  /** Agent sessions that may be active at once. */
  max_sessions: wholeNumber("of sessions", 1, 32).default(3),
  /** No longer used, and accepted so that an older config still loads: see "Unattended work". */
  pair_unattended_stop_minutes: wholeNumber("of minutes", 1, 1440).optional(),
  /** How long a `pair` or `own` session waits for its first viewer. */
  pending_attach_timeout_seconds: wholeNumber("of seconds", 5, 3600).default(60),
  /** How long an agent's request for approval waits for the owner before the work pauses. */
  approval_timeout_minutes: wholeNumber("of minutes", 1, 1440).default(30),
  /** Where the briefings of started sessions are exported. Holt writes, agent reads. */
  briefings_dir: absolutePath("briefings_dir")
    .refine((value) => !isInsideGuardedHoltRoot(value), {
      error: `must not be inside Holt's guarded folders (the agent guard blocks reads there); use ${DEFAULT_BRIEFINGS_DIR}`,
    })
    .default(DEFAULT_BRIEFINGS_DIR),
  /** Redacted transcripts, gzip, mode 0600. Holt writes; agent cannot read this tree. */
  archive_dir: absolutePath("archive_dir").default("/var/lib/holt/archive"),
  /** Whether the agent of a chat may start helpers on any provider (chat/helpers.ts). */
  helpers: z.boolean().default(true),
  /** Whether the agents of one project may read and write to each other's chats (chat/peers.ts). */
  project_chats: z.boolean().default(true),
  poll_interval_ms: wholeNumber("of milliseconds", 250, 60_000).default(2000),
  own_check_interval_ms: wholeNumber("of milliseconds", 1000, 3_600_000).default(300_000),
});

/** The owner shell's socket folder. ownerctl, its unit and provision.sh have it built in. */
export const OWNER_SHELL_SOCKET_DIR = "/srv/holt/owner-tmux";

/** A Linux login name that is safe in a sudoers rule, a unit file and an argument. */
export const UNIX_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;

/** The users the owner shell may never run as: root, the service and the agents. */
export const REFUSED_OWNER_USERS: ReadonlySet<string> = new Set(["root", "holt", "agent"]);

const SESSION_AGE_ERROR = "must be a number of hours from 1 to 168";

/** The owner's own login user: a name safe in a sudoers rule, or empty for none. */
const ownerUserSchema = (): z.ZodString =>
  str()
    .refine((value) => value === "" || UNIX_USER_PATTERN.test(value), {
      error: 'must be a Linux user name: lower case letters, digits, "_" and "-"',
    })
    .refine((value) => !REFUSED_OWNER_USERS.has(value), {
      error: "must be your own login user, not root, holt or agent",
    });

const ownerShellSchema = z
  .strictObject({
    /** Off unless the owner turns it on on the box. */
    enabled: z.boolean({ error: "must be true or false" }).default(false),
    /** The owner's own login user. */
    unix_user: ownerUserSchema().default(""),
    /** A sign-in older than this may not open the shell. */
    max_session_age_hours: z
      .number({ error: SESSION_AGE_ERROR })
      .min(1, { error: SESSION_AGE_ERROR })
      .max(168, { error: SESSION_AGE_ERROR })
      .default(12),
    /**
     * Where the owner's tmux socket is. Only the installed path is accepted:
     * another one would not be the one ownerctl attaches to. It is outside
     * /home, which holt.service hides.
     */
    socket_dir: str()
      .refine((value) => value === OWNER_SHELL_SOCKET_DIR, {
        error: `must be ${OWNER_SHELL_SOCKET_DIR}, which ownerctl and its unit use`,
      })
      .default(OWNER_SHELL_SOCKET_DIR),
  })
  .refine((value) => !value.enabled || value.unix_user !== "", {
    path: ["unix_user"],
    error: "is required when the owner shell is enabled",
  });

/** The read-only oss-scout checkout that holds the text checker. */
export const DEFAULT_OSS_SCOUT_DIR = "/opt/oss-scout";
/** The installed bridge that Publish runs as the owner. */
export const DEFAULT_OWNERCTL_PATH = "/usr/local/libexec/holt/ownerctl";

const publishSchema = z.strictObject({
  /**
   * The owner's login user, whom `ownerctl publish` runs as. Empty: the user of
   * `[owner_shell]`, and with neither, Publish is not set up.
   */
  unix_user: ownerUserSchema().default(""),
  /** A sign-in older than this may not publish. Empty: the age of `[owner_shell]`. */
  max_session_age_hours: z
    .number({ error: SESSION_AGE_ERROR })
    .min(1, { error: SESSION_AGE_ERROR })
    .max(168, { error: SESSION_AGE_ERROR })
    .optional(),
  /** Where the text checker is. A checkout only root can change. */
  oss_scout_dir: absolutePath("oss_scout_dir").default(DEFAULT_OSS_SCOUT_DIR),
  /** The bridge that sudo lets holt run as the owner. */
  ownerctl_path: absolutePath("ownerctl_path").default(DEFAULT_OWNERCTL_PATH),
});

/** The owner user Publish runs as, or "" when none is configured. */
export function publishOwnerUser(config: Pick<HoltConfig, "publish" | "owner_shell">): string {
  return config.publish.unix_user !== "" ? config.publish.unix_user : config.owner_shell.unix_user;
}

/** How old a sign-in may be to publish, in hours. */
export function publishMaxSessionAgeHours(
  config: Pick<HoltConfig, "publish" | "owner_shell">,
): number {
  return config.publish.max_session_age_hours ?? config.owner_shell.max_session_age_hours;
}

const terminalSchema = z.strictObject({
  /** How much of each terminal's output is kept for a viewer that connects later. */
  ring_bytes: wholeNumber("of bytes", 65_536, 67_108_864).default(2 * 1024 * 1024),
});

const MAX_ARG_CHARS = 4096;
const MAX_PROVIDER_ARGS = 64;
const MAX_PROMPT_CHARS = 2000;

/** The one placeholder a prompt may hold. */
export const PROMPT_KEY_PLACEHOLDER = "{key}";

// Matching control characters is the point of these patterns.
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const providerArg = (): z.ZodString =>
  str()
    .min(1, { error: "must not be empty" })
    .max(MAX_ARG_CHARS, { error: `must be at most ${MAX_ARG_CHARS} characters` })
    .refine((value) => !value.includes("\0"), { error: "must not hold a NUL byte" })
    // tmux reads an argument that ends in ";" as the end of its command.
    .refine((value) => !value.endsWith(";"), { error: "must not end with a semicolon" });

/** The program of a provider: an absolute path, or a bare name found on the agent's PATH. */
const isProgram = (value: string | undefined): boolean =>
  value !== undefined &&
  !value.startsWith("-") &&
  !value.includes("=") &&
  (value.startsWith("/") || !value.includes("/"));

const providerModelSchema = z.strictObject({
  id: str().refine(isSafeModelName, { error: "must be a safe model name" }),
  display_name: str().min(1).max(120).optional(),
  description: str().max(300).optional(),
  supported_efforts: z.array(chatEffortSchema).default(() => []),
  overflow: z.boolean({ error: "must be true or false" }).default(false),
});

const providerSchema = z.strictObject({
  /** The program and its fixed arguments, run as an argument list and never by a shell. */
  argv: z
    .array(providerArg(), { error: "must be a list of arguments" })
    .min(1, { error: "must name the program to run" })
    .max(MAX_PROVIDER_ARGS, { error: `must be at most ${MAX_PROVIDER_ARGS} arguments` })
    .refine((value) => isProgram(value[0]), {
      error:
        "the program must be an absolute path or a bare name (not a relative path such as bin/claude, not starting with a dash)",
    }),
  /** The first message, with `{key}` for the item's key. Empty for none. */
  prompt: str()
    .max(MAX_PROMPT_CHARS, { error: `must be at most ${MAX_PROMPT_CHARS} characters` })
    .refine((value) => !HAS_CONTROL.test(value), { error: "must not hold control characters" })
    .refine((value) => !value.endsWith(";"), { error: "must not end with a semicolon" })
    .refine((value) => !value.startsWith("-"), {
      error: "must not start with a dash, which the program would read as an option",
    })
    .refine((value) => !/[{}]/.test(value.split(PROMPT_KEY_PLACEHOLDER).join("")), {
      error: `may hold no braces except the placeholder ${PROMPT_KEY_PLACEHOLDER}`,
    })
    .default(""),
  supports_read_only: z.boolean({ error: "must be true or false" }).default(false),
  /** Added to `argv` for an `own` session. */
  read_only_args: z
    .array(providerArg(), { error: "must be a list of arguments" })
    .max(MAX_PROVIDER_ARGS, { error: `must be at most ${MAX_PROVIDER_ARGS} arguments` })
    .default(() => []),
  /** Optional fallback model list for chat sessions when the CLI has not reported its own. */
  models: z.array(providerModelSchema).max(64).optional(),
  /** Optional default model name for chat sessions of this provider. */
  default_model: str().refine(isSafeModelName, { error: "must be a safe model name" }).optional(),
  /** Optional default effort level for chat sessions of this provider. */
  default_effort: chatEffortSchema.optional(),
});

const providersSchema = z.record(
  z.string().refine((name) => PROVIDER_NAME_RE.test(name), {
    error: 'a provider name is lower case letters, digits, "_" and "-", starting with a letter',
  }),
  providerSchema,
);

export type ProviderConfig = z.infer<typeof providerSchema>;

export const configSchema = z
  .strictObject({
    public_origin: str().refine(isExactOrigin, {
      error:
        'must be the exact origin browsers use, such as "https://holt.example.ts.net" ' +
        "(https, no path, no trailing slash)",
    }),
    /** The scout's web page. Empty: nothing links to it. */
    submit_url: str()
      .refine((value) => value === "" || isExactHttpsOrigin(value), {
        error:
          'must be an exact https origin, such as "https://scout.example.com" ' +
          "(https, no path, no trailing slash)",
      })
      .default(""),
    data_dir: absolutePath("data_dir").default("/var/lib/holt"),
    log_level: z
      .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(", ")}` })
      .default("info"),
    listen: listenSchema.prefault({}),
    owner: ownerSchema.prefault({}),
    ntfy: ntfySchema.prefault({}),
    scout: scoutSchema.prefault({}),
    actions: actionsSchema.prefault({}),
    sessions: sessionsSchema.prefault({}),
    terminal: terminalSchema.prefault({}),
    owner_shell: ownerShellSchema.prefault({}),
    publish: publishSchema.prefault({}),
    local_browser: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}),
    providers: providersSchema.default(() => ({})),
    evaluations: z
      .strictObject({
        task_kinds: z
          .array(evaluationName)
          .min(1)
          .max(50)
          .refine((values) => new Set(values).size === values.length, "task kinds must be unique")
          .default(() => [...DEFAULT_TASK_KINDS]),
      })
      .prefault({}),
  })
  // Only identical strings are rejected here. Whether two different spellings
  // name one file depends on the filesystem (symlinks, and a `..` that follows
  // one), so `assertDistinctSocketFiles` (sockets.ts) decides that, the same
  // way for `holt-admin check` and for start-up. The server keeps a
  // `<socket>.lock` file next to each socket, so a socket may not be the other
  // one's lock file either.
  .superRefine((config, context) => {
    if (config.local_browser.enabled && publishOwnerUser(config) === "") {
      context.addIssue({
        code: "custom",
        path: ["local_browser", "enabled"],
        message: "requires the owner login in publish.unix_user or owner_shell.unix_user",
      });
    }
    if (
      config.local_browser.enabled &&
      config.publish.unix_user !== "" &&
      config.owner_shell.unix_user !== "" &&
      config.publish.unix_user !== config.owner_shell.unix_user
    ) {
      context.addIssue({
        code: "custom",
        path: ["local_browser", "enabled"],
        message: "publish.unix_user and owner_shell.unix_user must agree when both are set",
      });
    }
    if (
      config.local_browser.enabled &&
      URL.parse(config.public_origin)?.hostname.replace(/\.$/, "") === LOCAL_BROWSER_HOSTNAME
    ) {
      context.addIssue({
        code: "custom",
        path: ["public_origin"],
        message: "must use a different hostname from the local browser",
      });
    }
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
