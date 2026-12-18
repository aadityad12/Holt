/**
 * Does a request name an action the guard blocks? The guard (deploy/files/holt-guard-hook,
 * oss-scout's guard.py, `--profile agent`) refuses a GitHub write, `git push`, `sudo`, a
 * socket and Holt's own folders for the agent whatever the owner answers here, so the
 * decision card says so: approving cannot make it work.
 *
 * This follows guard.py's own reading of a call, by the kind of tool:
 *
 *  - a file tool (`Edit`, `Write`, `Read` ...) is blocked for the paths it names, and only
 *    those: a document or a test that merely mentions `git push` is not blocked, so the
 *    note stays off for it;
 *  - a shell tool (`Bash` ...) is read as text, loosely and on purpose: the words `gh` and a
 *    write word anywhere in the command, `git` and `push`, `sudo`, `socat`, a push into a
 *    GitHub host through `curl` and the like, with and without quote marks and backslashes
 *    (`g'i't pu\sh`). A harmless command that only mentions them is flagged too, and that is
 *    the right way to be wrong;
 *  - any other tool (an MCP tool) has its name and every string of its input read the same way.
 *
 * It reads what the guard reads and does not try to understand the shell: guard.py also
 * refuses text fed into a shell (`| sh`), which this does not flag. The note changes only what
 * the owner is told. It never lets anything through and never blocks anything.
 * `server/tests/boundaries/guard-note-parity.test.ts` runs the real guard on the same commands.
 */
import { posix } from "node:path";

type Flags = "" | "i";

const word = (flags: Flags, ...names: string[]): RegExp =>
  new RegExp(String.raw`(?<![\w.-])(?:${names.join("|")})(?![\w.-])`, flags);

const GIT = word("", String.raw`git(?:\.exe)?`);
const PUSH = word("", "push");
const GIT_ALIAS = /(?<![\w./-])alias\./i;
const HOLT = word("", "holt");
const HOLT_HOME = /(?<![\w.-])~holt(?![\w.-])/;
const CREDENTIALS = word("", "credentials");
const HOLT_PARENT = word("", "etc", "run", "lib", "srv", "var");
const RUN = word("", "run");
const TRIPWIRES: readonly RegExp[] = [
  word("", "git-push", String.raw`(?:git-)?(?:send-pack|http-push|receive-pack)`),
  /GIT_CONFIG_PARAMETERS|GIT_CONFIG_KEY_/,
  word("", "sudo", "sudoedit", "doas", "pkexec", "run0"),
  new RegExp(
    `${word("", "socat").source}|--(?:abstract-)?unix-socket|UNIX-(?:CONNECT|CLIENT|SENDTO)`,
    "i",
  ),
  /CREDENTIALS_DIRECTORY/,
];
const NC = word("", String.raw`nc(?:\.openbsd|\.traditional)?`, "ncat", "netcat");
const UNIX_FLAG = /(?<![\w-])-[A-Za-z]*U|--unixsock/;

// GitHub writes as text: `gh` with any word that names a write, in any order and any case.
const GH = word("i", String.raw`gh(?:\.exe)?`);
const GH_WRITE = word(
  "i",
  "create",
  "new",
  "comment",
  "review",
  "merge",
  "close",
  "reopen",
  "edit",
  "delete",
  "fork",
  "ready",
  "lock",
  "unlock",
  "transfer",
  "archive",
  "unarchive",
  "rename",
  "sync",
  "set",
  "upload",
  "enable",
  "disable",
  "cancel",
  "rerun",
  "pin",
  "unpin",
  "develop",
  "remove",
  "revert",
  "update-branch",
  "delete-asset",
  "approve",
  "login",
  "logout",
  "refresh",
  "stop",
  "link",
  "unlink",
  "copy",
  "mark-template",
  "item-add",
  "item-archive",
  "item-create",
  "item-delete",
  "item-edit",
  "field-create",
  "field-delete",
  "deploy-key",
  "ssh-key",
  "gpg-key",
  "secret",
  "variable",
);
const GH_WORKFLOW = word("i", "workflow");
const GH_API = word("i", "api");
const GH_API_METHOD = /(?<![\w-])(?:-[A-Za-z]*?X|--method)(?:[\s=]+|(?=\S))([^\s;&|()<>]*)/g;
const GH_API_BODY = /(?<![\w-])(?:-[ih]*[fF]|--(?:field|raw-field|input)(?![\w-]))/;
const GITHUB_HOST = /github\.com|githubusercontent/i;
const HTTPIE = /(?<![\w.-])(?:https?|xhs?|httpie)(?![\w.:/-])/;

// curl and wget towards a GitHub host: a method other than GET, a body, or a config file.
const CURL = word("i", String.raw`curl(?:\.exe)?`);
const WGET = word("i", String.raw`wget(?:\.exe)?`);
const HTTP_WRITE_METHOD =
  /(?<![\w-])(?:-[A-Za-z]*X|--(?:request|method))[\s='"]*(?:POST|PATCH|PUT|DELETE)(?![A-Za-z])/i;
const HTTP_BODY =
  /(?<![\w-])(?:-[A-Za-z]*[dFT](?![\w-])|--(?:data|form|json|upload-file|post-|body-)[\w-]*)/;
const HTTP_CONFIG = /(?<![\w-])(?:-[A-Za-z]*K(?![\w-])|--conf(?:i(?:g)?)?(?![\w-]))/;
const WGET_EXECUTE = /(?<![\w-])(?:-[A-Za-z]*e(?![\w-])|--exe[\w-]*)/;
const SCRIPTED_WRITE = /requests\.(?:post|patch|put|delete)|method=['"](?:POST|PATCH|PUT|DELETE)/i;
const SCRIPTED_URLOPEN = /urlopen\(/i;
const SCRIPTED_DATA = /data=/i;

// Remotes: `git remote add`, `git config remote.origin.url x`.
const GIT_REMOTE_WRITE =
  /(?<![\w.-])remote(?![\w.-])[^;&|\n]*?(?<![\w.-])(?:add|set-url|rename)(?![\w.-])/i;
const GIT_CONFIG = /(?<![\w.-])config(?![\w.-])/i;
const GIT_URL_KEY = /url\.|remote\.|pushurl|insteadof/i;

/** Holt's own folders (guard.py `HOLT_FOLDERS`). */
const HOLT_FOLDERS = [
  "/run/holt",
  "/var/lib/holt",
  "/etc/holt",
  "/srv/holt",
  "/run/credentials",
  "/var/run/holt",
  "/var/run/credentials",
];
const FILE_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "NotebookRead",
  "LS",
  "Grep",
  "Glob",
]);
const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "Monitor", "PowerShell"]);
/** Text that cannot act on its own. */
const EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
  "WebSearch",
]);
const EXEMPT_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  Task: new Set(["prompt", "description"]),
  Agent: new Set(["prompt", "description"]),
};
/** The path-like fields of a file tool, and the pattern of a search (its own `pattern` is a regex). */
const PATH_KEYS = ["file_path", "notebook_path", "path"];
const PATTERN_KEY: Readonly<Record<string, string>> = { Glob: "pattern", Grep: "glob" };

const READ_VERBS: ReadonlySet<string> = new Set([
  "get",
  "list",
  "search",
  "read",
  "view",
  "fetch",
  "download",
  "show",
  "check",
]);

/** The longest text read; a longer one is flagged unread, as the guard blocks it. */
const MAX_TEXT = 100_000;

function namesHolt(input: string): boolean {
  const text = input.replace(/%2f/gi, "/").replace(/\/(?:\.?\/)+/g, "/");
  if (HOLT_HOME.test(text)) return true;
  const holt = HOLT.test(text);
  const credentials = CREDENTIALS.test(text);
  return (holt && HOLT_PARENT.test(text)) || (credentials && RUN.test(text));
}

function ghApiWrites(text: string): boolean {
  const methods = [...text.matchAll(GH_API_METHOD)].map((match) =>
    (match[1] ?? "").replace(/['"\\=]/g, "").toUpperCase(),
  );
  if (methods.some((method) => method !== "GET")) return true;
  return (GH_API_BODY.test(text) && methods.length === 0) || /mutation/i.test(text);
}

/** A push or a GitHub write in text, as guard.py reads it (tripwires and the cloud rules). */
function textIsGuarded(input: string): boolean {
  // Read as written and with quote marks, backslashes and continuations removed (`g'i't pu\sh`).
  const plain = input.replace(/\\\n|[\\'"]/g, "");
  for (const text of plain === input ? [input] : [input, plain]) {
    if ((GIT.test(text) && PUSH.test(text)) || (GIT_ALIAS.test(text) && GIT.test(text))) {
      return true;
    }
    if (GIT_ALIAS.test(text) && text.includes("GIT_CONFIG")) return true;
    if (TRIPWIRES.some((pattern) => pattern.test(text))) return true;
    if (NC.test(text) && UNIX_FLAG.test(text)) return true;
    if (namesHolt(text)) return true;
    if (GH.test(text)) {
      if (GH_WRITE.test(text) || (GH_WORKFLOW.test(text) && RUN.test(text))) return true;
      if (GH_API.test(text) && ghApiWrites(text)) return true;
    }
    if (GITHUB_HOST.test(text)) {
      if (HTTPIE.test(text)) return true;
      if (SCRIPTED_WRITE.test(text) || (SCRIPTED_URLOPEN.test(text) && SCRIPTED_DATA.test(text))) {
        return true;
      }
      const curl = CURL.test(text);
      const wget = WGET.test(text);
      if (
        (curl || wget) &&
        (HTTP_WRITE_METHOD.test(text) ||
          HTTP_BODY.test(text) ||
          HTTP_CONFIG.test(text) ||
          (wget && WGET_EXECUTE.test(text)))
      ) {
        return true;
      }
    }
    if (GIT.test(text)) {
      if (GIT_REMOTE_WRITE.test(text)) return true;
      if (GIT_CONFIG.test(text) && GIT_URL_KEY.test(text)) return true;
    }
  }
  return false;
}

function pathIsGuarded(value: string): boolean {
  const normalized = posix.normalize(value.replace(/^\/+/, "/"));
  if (HOLT_FOLDERS.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
    return true;
  }
  return HOLT_HOME.test(value) || namesHolt(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Every string of a parsed value, object keys included. */
function strings(value: unknown, skip: ReadonlySet<string> = new Set()): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => strings(item));
  const object = record(value);
  if (object === undefined) return [];
  return Object.entries(object).flatMap(([key, item]) =>
    skip.has(key) ? [] : [key, ...strings(item)],
  );
}

/** The input of a tool as a value: a JSON text is parsed, any other text stays text. */
function inputValue(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

/**
 * True when the call of `tool` with `input` is one the guard blocks. `input` is the tool's
 * input, or the JSON text of it (a text that is not JSON is read as the command or the path).
 */
export function mentionsGuardedAction(tool: string, input: unknown): boolean {
  if (EXEMPT_TOOLS.has(tool)) return false;
  const value = inputValue(input);
  const object = record(value);

  if (FILE_TOOLS.has(tool)) {
    if (object === undefined) return typeof value === "string" && pathIsGuarded(value);
    const paths = PATH_KEYS.map((key) => object[key]).filter(
      (item): item is string => typeof item === "string",
    );
    if (paths.some(pathIsGuarded)) return true;
    const pattern = object[PATTERN_KEY[tool] ?? ""];
    // A pattern runs nothing: only Holt's names matter in it.
    return typeof pattern === "string" && namesHolt(pattern);
  }

  if (SHELL_TOOLS.has(tool)) {
    const command = object === undefined ? value : object["command"];
    if (typeof command !== "string") return false;
    return command.length > MAX_TEXT || textIsGuarded(command);
  }

  // A GitHub tool of an MCP server that is not a read (guard.py `check_mcp`).
  if (tool.startsWith("mcp__") && tool.toLowerCase().includes("github")) {
    const verb = (tool.split("__").at(-1) ?? "").toLowerCase().split(/[_-]/)[0] ?? "";
    if (!READ_VERBS.has(verb)) return true;
  }

  // Any other tool: its name and every string of its input.
  const skip = EXEMPT_FIELDS[tool] ?? new Set<string>();
  const texts = [tool, tool.replace(/[_-]+/g, " "), ...strings(value, skip)];
  const everything = texts.slice(2).join(" ");
  if (everything.length > MAX_TEXT) return true;
  return [...texts, everything].some(textIsGuarded);
}
