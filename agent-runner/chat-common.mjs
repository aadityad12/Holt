/**
 * What the chat runner's parts share (runner.mjs, chat-claude.mjs, chat-codex.mjs):
 * the allowlists of a model choice, the permission levels and small text helpers.
 * Installed root-owned beside the runner; Node's built-ins only.
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export const MODES = ["draft", "pair", "own"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// The same pattern as CHAT_MODEL_RE (shared/src/events.ts): never a dash first, one known suffix.
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?$/;
export const RESUME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
/** A provider's name in Holt's config. It is only ever echoed back. */
export const PROVIDER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

export const CAP = 65536;
export const GRACE_MS = 500;
export const STDERR_KEEP = 1024;

/**
 * The tool of a chat in a project that has other chats. Holt answers it over the runner's own
 * pipe, so whose chat asks is never something the agent says.
 */
export const CHATS_TOOL = {
  name: "project_chats",
  description:
    "The owner's other chats in this project. Without arguments: what each one works on now. With `chat` (its id) and `text`: writes to that chat's agent; the owner sees it in both chats.",
  inputSchema: {
    type: "object",
    properties: { chat: { type: "string" }, text: { type: "string" } },
    additionalProperties: false,
  },
};

const ATTACHMENTS_DIR_RE = /^\/[A-Za-z0-9_./-]{1,255}\/holt-[0-9a-f]{8}$/;
const RASTER_ATTACHMENT_RE = /^att_[0-9a-f]{24}\.(?:png|jpg|gif|webp)$/;

/**
 * Checks the broker-supplied per-chat attachments folder path. No `..`, no glob characters,
 * and it must end in the session's id when one is given.
 * @param {unknown} dir @param {unknown} [sessionId] @returns {string | undefined}
 */
export function validAttachmentsDir(dir, sessionId) {
  if (typeof dir !== "string" || !ATTACHMENTS_DIR_RE.test(dir) || dir.split("/").includes(".."))
    return undefined;
  if (typeof sessionId === "string" && sessionId !== "" && !dir.endsWith(`/${sessionId}`))
    return undefined;
  return dir;
}

/**
 * Filters native image paths to checked raster attachments inside this chat's folder.
 * @param {unknown} images @param {unknown} attachmentsDir @returns {string[]}
 */
export function safeImagePaths(images, attachmentsDir) {
  if (!Array.isArray(images) || validAttachmentsDir(attachmentsDir) === undefined) return [];
  const prefix = `${/** @type {string} */ (attachmentsDir)}/`;
  /** @type {string[]} */
  const out = [];
  for (const path of images.slice(0, 10)) {
    if (typeof path !== "string" || !path.startsWith(prefix)) continue;
    const base = path.slice(prefix.length);
    if (RASTER_ATTACHMENT_RE.test(base)) out.push(path);
  }
  return out;
}

/**
 * Which CLI a command is, or undefined. The command's own name decides, never
 * anything else the config says.
 * @param {unknown} command @returns {"claude" | "codex" | undefined}
 */
export function kindOf(command) {
  if (typeof command !== "string" || command.split("/").includes("..")) return undefined;
  const found = command.match(/^(?:\/[A-Za-z0-9_./-]*\/)?(claude|codex)$/);
  return /** @type {"claude" | "codex" | undefined} */ (found?.[1]);
}

/** @param {any} choice @param {boolean} [requireModel] */
export function validateChoice(choice, requireModel = false) {
  if (typeof choice !== "object" || choice === null) return "choice is not an object";
  if (
    choice.provider !== undefined &&
    (typeof choice.provider !== "string" || !PROVIDER_RE.test(choice.provider))
  ) {
    return "unknown provider";
  }
  if (choice.model === undefined || choice.model === null) {
    if (requireModel) return "invalid model";
  } else if (typeof choice.model !== "string" || !MODEL_RE.test(choice.model)) {
    return "invalid model";
  }
  if (
    choice.effort !== undefined &&
    choice.effort !== null &&
    (typeof choice.effort !== "string" || !EFFORTS.includes(choice.effort))
  ) {
    return "invalid effort";
  }
  return undefined;
}

export const cap = (text) => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
export const plain = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/** One short line of plain text from the stderr tail; a cut start loses its partial first word. */
export const compactTail = (text, cut = false) =>
  (cut ? text.replace(/^\S+/, "") : text)
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .trim();

/** Keeps the last of a child's stderr, for a failed exit. Holt redacts it before it is kept. */
export function stderrTail(stream) {
  let tail = "";
  let cut = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const all = tail + chunk;
    cut ||= all.length > STDERR_KEEP;
    tail = all.slice(-STDERR_KEEP);
  });
  return () => compactTail(tail, cut);
}

/**
 * The permission levels of a chat (docs/threat-model.md, section 6), the strictest first.
 * `edit` is what a chat could do before there were levels. No level turns off the guard, the
 * sandbox or the ask for what leaves this server.
 */
export const LEVELS = ["read", "edit", "full"];

/**
 * The level a chat really runs with. Anything unknown is Read only, and only `draft` and `pair`
 * may have Full access: in `own` mode the agent may not write code.
 * @param {unknown} wanted @param {{ mode?: string }} config
 */
export function effectiveLevel(wanted, config) {
  if (typeof wanted !== "string" || !LEVELS.includes(wanted)) return "read";
  if (wanted === "full" && config.mode !== "draft" && config.mode !== "pair") return "edit";
  return wanted;
}

export const READ_ONLY =
  "This chat is Read only, so that was not done. You may read and search in this folder. Tell the owner what you would change; only they can switch the chat to another permission level.";

/** The guard as the runner itself asks it (deploy/files/holt-codex-guard). */
export const GUARD = "/usr/local/lib/holt/codex/run-guard";
const GUARD_TIMEOUT_MS = 30_000;

/** Whether the guard lets an event through. Anything but a clean yes is no. */
export function askGuard(guard, event) {
  return new Promise((resolve) => {
    let said = "";
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok, why: why.replace(/\s+/g, " ").trim().slice(0, 600) });
    };
    const child = spawn(guard, [], { stdio: ["pipe", "ignore", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false, "Holt guard: it did not answer");
    }, GUARD_TIMEOUT_MS);
    child.on("error", () => finish(false, "Holt guard: it could not be run"));
    child.stderr.on("data", (chunk) => {
      said = (said + chunk).slice(-2000);
    });
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => finish(code === 0, said || "Holt guard: refused"));
    child.stdin.end(JSON.stringify(event));
  });
}

/**
 * The simple commands of a shell script, or undefined when it holds something this does not
 * read for sure. A caller must treat undefined as "do not decide this alone".
 * @param {string} text
 * @returns {{ words: string[]; targets: string[]; vars: string[]; heredoc: boolean }[] | undefined}
 */
export function shellCommands(text) {
  if (text.length > 10_000 || /[\0\r]/.test(text)) return undefined;
  /** @type {{ words: string[]; targets: string[]; vars: string[]; heredoc: boolean }[]} */
  const out = [];
  const unsure = Symbol("unsure");
  const fail = () => {
    throw unsure;
  };
  let i = 0;

  /** `$name`, `${name}`, `$?` or `$(…)` at `i`; returns its text. */
  const dollar = (vars) => {
    const rest = text.slice(i);
    if (rest.startsWith("$((") || rest.startsWith("$'") || rest.startsWith('$"')) fail();
    if (rest.startsWith("$(")) {
      i += 2;
      script(true);
      vars.push("()");
      return "$()";
    }
    const found = rest.match(
      /^\$(?:([A-Za-z_][A-Za-z0-9_]*|[0-9?#@*!$-])|\{([A-Za-z_][A-Za-z0-9_]*)\})/,
    );
    if (found === null) {
      if (rest.startsWith("${")) fail();
      i += 1;
      return "$";
    }
    i += found[0].length;
    vars.push(/** @type {string} */ (found[1] ?? found[2]));
    return found[0];
  };

  /** Commands up to the end, or up to the `)` that closes a `$(` or `<(`. */
  const script = (nested) => {
    const fresh = () => ({ words: [], targets: [], vars: [], heredoc: false });
    /** @type {{ words: string[]; targets: string[]; vars: string[]; heredoc: boolean }} */
    let command = fresh();
    /** @type {string | undefined} */
    let word;
    let quoted = false;
    /** What the next word is: an argument, a redirect's file, or a heredoc's end mark. */
    let next = "word";
    let depth = 0;
    /** @type {{ mark: string; literal: boolean; tabs: boolean }[]} */
    let docs = [];
    const endWord = () => {
      if (word === undefined) return;
      if (next === "word") command.words.push(word);
      else if (next === "target") command.targets.push(word);
      else docs.push({ mark: word, literal: quoted, tabs: next === "doc-" });
      word = undefined;
      quoted = false;
      next = "word";
    };
    const endCommand = () => {
      endWord();
      if (next !== "word") fail();
      if (command.words.length + command.targets.length > 0) out.push(command);
      command = fresh();
    };
    while (i < text.length) {
      const c = /** @type {string} */ (text[i]);
      if (c === " " || c === "\t") {
        endWord();
        i += 1;
      } else if (c === "\n") {
        endCommand();
        i += 1;
        for (const doc of docs) {
          for (;;) {
            if (i >= text.length) fail();
            const stop = text.indexOf("\n", i);
            const line = text.slice(i, stop === -1 ? text.length : stop);
            i = stop === -1 ? text.length : stop + 1;
            if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.mark) break;
            if (!doc.literal && /[$`]/.test(line)) fail();
          }
        }
        docs = [];
      } else if (c === ";" || c === "|") {
        endCommand();
        i += 1;
      } else if (c === "&") {
        if (text[i + 1] === ">") {
          endWord();
          i += text[i + 2] === ">" ? 3 : 2;
          next = "target";
        } else {
          endCommand();
          i += 1;
        }
      } else if (c === "(") {
        if (word !== undefined || command.words.length > 0) fail();
        depth += 1;
        i += 1;
      } else if (c === ")") {
        endCommand();
        i += 1;
        if (depth > 0) depth -= 1;
        else if (nested) {
          if (docs.length > 0) fail();
          return;
        } else fail();
      } else if (c === "#" && word === undefined) {
        while (i < text.length && text[i] !== "\n") i += 1;
      } else if (c === "`") fail();
      else if (c === "\\") {
        if (i + 1 >= text.length) fail();
        if (text[i + 1] !== "\n") {
          word = (word ?? "") + text[i + 1];
          quoted = true;
        }
        i += 2;
      } else if (c === "'") {
        const stop = text.indexOf("'", i + 1);
        if (stop === -1) fail();
        word = (word ?? "") + text.slice(i + 1, stop);
        quoted = true;
        i = stop + 1;
      } else if (c === '"') {
        word ??= "";
        quoted = true;
        i += 1;
        while (text[i] !== '"') {
          if (i >= text.length || text[i] === "`") fail();
          if (text[i] === "$") word += dollar(command.vars);
          else {
            if (text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) i += 1;
            word += text[i] ?? "";
            i += 1;
          }
        }
        i += 1;
      } else if (c === "$") word = (word ?? "") + dollar(command.vars);
      else if (c === "<" || c === ">") {
        if (word !== undefined && /^[0-9]$/.test(word) && !quoted) word = undefined;
        endWord();
        if (next !== "word") fail();
        const op = /** @type {RegExpMatchArray} */ (
          text.slice(i).match(/^(?:<<<|<<-|<<|<&|<\(|<>|<|>>|>&|>\||>\(|>)/)
        )[0];
        i += op.length;
        if (op === "<(") {
          script(true);
          command.vars.push("()");
          word = "$()";
        } else if (op === ">(") fail();
        else if (op === "<<" || op === "<<-") {
          command.heredoc = true;
          next = op === "<<" ? "doc" : "doc-";
        } else if (op === "<<<") command.heredoc = true;
        else if (op === "<&" || op === ">&") {
          const fd = text.slice(i).match(/^[0-9-](?=[\s;|&)]|$)/);
          if (fd === null) fail();
          else i += 1;
        } else next = "target";
      } else {
        word = (word ?? "") + c;
        i += 1;
      }
    }
    if (nested || depth > 0) fail();
    endCommand();
    if (docs.length > 0) fail();
  };

  try {
    script(false);
  } catch (error) {
    if (error === unsure) return undefined;
    throw error;
  }
  return out;
}

const list = (text) => new Set(text.trim().split(/\s+/));

/** Commands that only show something, whatever their arguments but the ones named below. */
const LOOKS = list(
  "ls cat head tail grep egrep fgrep rg wc pwd echo printf which file stat du df diff cmp cut tr uniq nl basename dirname realpath readlink true false test [ sort find tree jq date column",
);
const LOOK_FLAGS_NOT =
  /^(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fprint0|fls|o.*)|--(?:output|pre|compress-program|files0-from|ext-diff|textconv|open-files-in-pager|set|compile).*)$/;
const GIT_LOOKS = list(
  "status log diff show blame grep ls-files ls-tree rev-parse rev-list describe shortlog cat-file show-ref merge-base",
);

/** Short flags and second files that make a command that only looks write or run something. */
function writesByFlag(program, rest) {
  const short = (letters) => rest.some((word) => new RegExp(`^-[A-Za-z]*[${letters}]`).test(word));
  if (program === "git") return short("O");
  if (program === "sort") return short("o");
  if (program === "file") return short("C");
  if (program === "date") return rest.some((word) => !word.startsWith("+") && word !== "-u");
  // Its second file is the one it writes.
  if (program === "uniq") return rest.filter((word) => !/^[-+]/.test(word)).length > 1;
  return false;
}

/**
 * Why a command may not run in a Read only chat, or undefined. This never allows anything by
 * itself: Claude's own check of read-only commands still decides what passes here.
 * @param {string} command
 */
export function readOnlyProblem(command) {
  const commands = shellCommands(command);
  if (commands === undefined || commands.length === 0) return READ_ONLY;
  for (const { words, targets, heredoc } of commands) {
    const [program, ...rest] = words;
    if (program === undefined || heredoc || targets.some((t) => t !== "/dev/null"))
      return READ_ONLY;
    if (program === "cd" && rest.length === 1) continue;
    if (program === "git" ? !GIT_LOOKS.has(rest[0] ?? "") : !LOOKS.has(program)) return READ_ONLY;
    if (rest.some((word) => LOOK_FLAGS_NOT.test(word))) return READ_ONLY;
    if (writesByFlag(program, rest)) return READ_ONLY;
  }
  return undefined;
}

/** Tools of Claude that read, plan or hand on work whose own calls are checked again. */
const READ_TOOLS = list(
  "Read Glob Grep LS NotebookRead TodoWrite TodoRead ToolSearch Agent Task TaskCreate TaskGet TaskList TaskUpdate TaskOutput TaskStop BashOutput KillShell",
);

/** Why a tool call of Claude is refused in a Read only chat, or undefined. */
export function readOnlyRefusal(tool, input) {
  if (tool === "Bash" && typeof input?.command === "string") return readOnlyProblem(input.command);
  // A helper with a checkout of its own would make one.
  if (input?.isolation !== undefined) return READ_ONLY;
  return READ_TOOLS.has(tool) ? undefined : READ_ONLY;
}

const KEYWORDS = list("if then elif else fi do done while until ! { } time");
const INTERPRETERS = list(
  "node nodejs python python3 ruby perl php deno bun tsx ts-node bash sh Rscript",
);
const PACKAGE_MANAGERS = list("npm pnpm yarn bun pip pip3 uv poetry cargo gem bundle composer");
/** Programs an ordinary piece of work runs. Anything else is asked about. */
const ORDINARY = new Set([
  ...LOOKS,
  ...INTERPRETERS,
  ...PACKAGE_MANAGERS,
  ...list(
    "cd git mkdir rmdir touch rm mv cp ln chmod sed awk gawk tee sleep wait exit return break continue unset ps seq yes tar gzip gunzip zip unzip patch curl wget",
  ),
  ...list(
    "go gofmt rustc rustfmt make cmake ninja gcc g++ clang clang-format javac java mvn gradle dotnet swift sqlite3 ffmpeg convert pandoc",
  ),
  ...list(
    "tsc eslint prettier vitest jest mocha playwright vite webpack rollup esbuild turbo nx next astro biome oxlint pytest ruff black mypy pyright flake8 isort tox nox shellcheck rspec rubocop phpunit pre-commit",
  ),
]);
const GIT_ORDINARY = new Set([
  ...GIT_LOOKS,
  ...list(
    "add commit checkout switch restore stash merge rebase cherry-pick reset revert fetch pull clone tag branch clean mv rm init worktree apply am format-patch bisect reflog",
  ),
]);
/** What sends something out, or signs in somewhere, in the name of a command or a script. */
const SENDS =
  /(?:^|[^a-z])(?:un)?(?:publish|deploy|deployment|release|upload|push|send|post|tweet|toot|announce|notify|submit|yank|login|logout|adduser|token|owner|access|deprecate|dist-tags?|mail|email|webhook)(?:$|[^a-z])/i;
/** Code given in the command itself that talks to the network. */
const NETWORK =
  /https?:|\bfetch\b|\brequests?\b|axios|urllib|urlopen|http\.client|httpx|aiohttp|smtplib|nodemailer|socket|node:(?:http|https|http2|net|tls|dgram|dns)|require\(\s*["'](?:http|https|http2|net|tls|dgram|dns)|child_process|subprocess|os\.system|popen/i;
const PRIVATE =
  /HOLT_|CLAUDE_|CODEX_|API_KEY|AUTH_TOKEN|OPENAI_|printenv|\/proc\/|\.ssh\b|\.aws\b|\.netrc|\.npmrc|\.pypirc|\.gnupg|\.config\/gh|credential|\.sock\b|\.claude\b|\.codex\b|\.mcp\.json/i;
const HARMFUL_VARS =
  /^(?:PATH|IFS|HOME|ENV|BASH_ENV|SHELLOPTS|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHON.*|PERL.*|RUBY.*|GIT_.*|npm_config_.*|.*_?PROXY)$/i;

const SYSTEM_BIN = /^\/(?:usr\/)?(?:local\/)?bin\/([\w.+-]+)$/;

/** Whether a word names a place outside `cwd`. Doubt counts as yes. */
function leaves(word, cwd) {
  if (/(?:^|[=:,\s"'(])~/.test(word)) return true;
  if (/(?:^|[^\w.])\.\.(?:$|[^\w.])/.test(word)) return true;
  for (const found of word.matchAll(
    /(?:(?<![\w.:/)\]}*-])|(?<=^-[A-Za-z]))\/([\w.@+-]*)[^\s"'`;:,)]*/g,
  )) {
    const path = resolve(found[0]);
    if (/^\/dev\/(?:null|stdin|stdout|stderr)$/.test(path)) continue;
    if (path === cwd || path.startsWith(`${cwd}/`)) continue;
    // A pattern like `/start/,/end/p` names no place on this machine.
    if (found[1] === "" ? word === "/" : existsSync(`/${found[1]}`)) return true;
  }
  if (word === "" || word.startsWith("-") || word.length > 1024) return false;
  // A link in the folder may lead out of it, also to a file that is not there yet.
  for (let path = resolve(cwd, word); path !== "/"; path = dirname(path)) {
    try {
      const real = realpathSync(path);
      const root = realpathSync(cwd);
      return real !== root && !real.startsWith(`${root}/`);
    } catch {
      /* Not there: what holds it decides. */
    }
  }
  return false;
}

/** `curl` and `wget` only to fetch one plain address. */
function onlyFetches(program, rest) {
  const short = program === "curl" ? /^-[sSfLIivOo#]+$/ : /^-(?:q|nv|c|N|O|qO|qO-|O-)$/;
  const long =
    /^--(?:silent|show-error|fail|location|head|include|compressed|output|remote-name|quiet|no-verbose|output-document)(?:=.*)?$/;
  return rest.every((word) => (word.startsWith("-") ? short.test(word) || long.test(word) : true));
}

/** Takes `timeout 5`, `npx`, `pnpm exec` and the like off, or returns undefined when unsure. */
function unwrapped(words) {
  let rest = words;
  for (;;) {
    while (rest.length > 0 && KEYWORDS.has(/** @type {string} */ (rest[0]))) rest = rest.slice(1);
    const [first, second] = rest;
    let at;
    if (first === "nohup" || first === "command" || first === "exec") at = 1;
    else if (first === "timeout" || first === "nice" || first === "xargs") {
      at = 1;
      while (/^(?:-.*|\d+(?:\.\d+)?[smhd]?|\{\})$/.test(rest[at] ?? "")) at += 1;
      if (first === "xargs" && at >= rest.length) return ["echo"];
    } else if (first === "env") {
      at = 1;
      if ((rest[at] ?? "-").startsWith("-")) return undefined;
    } else if (first === "npx" || first === "pnpx" || first === "bunx" || first === "uvx") {
      at = rest[1] === "-y" || rest[1] === "--yes" || rest[1] === "--no-install" ? 2 : 1;
    } else if (
      (second === "exec" && /^(?:p?npm|yarn|bundle)$/.test(first ?? "")) ||
      (second === "dlx" && /^(?:pnpm|yarn)$/.test(first ?? "")) ||
      (second === "run" && /^(?:uv|poetry)$/.test(first ?? ""))
    ) {
      at = rest[2] === "--" ? 3 : 2;
    }
    if (at === undefined) return rest;
    if (at >= rest.length) return undefined;
    rest = rest.slice(at);
  }
}

/**
 * Why Full access still asks the owner about a command, or undefined for ordinary work in the
 * chat's folder. It reads the command only: what a script does when it runs is not seen here,
 * and is held by the guard, the sandbox and the `agent` user as it is at every level. In doubt
 * it asks, so a mistake costs a question and never a yes.
 * @param {unknown} command @param {string} cwd @param {number} [nesting]
 * @returns {string | undefined}
 */
export function askReason(command, cwd, nesting = 0) {
  if (typeof command !== "string" || command.trim() === "") return "there is no command to read";
  if (PRIVATE.test(command)) return "it may touch secrets or Holt's own things";
  const commands = shellCommands(command);
  if (commands === undefined || nesting > 2) return "it is hard to read";
  const known = new Set(["()", "?", "#", "@", "*", "PWD"]);
  for (const { words } of commands) {
    const at = KEYWORDS.has(words[0] ?? "") ? 1 : 0;
    if (words[at] === "for" && words[at + 1] !== undefined) known.add(words[at + 1]);
    if (words[at] === "read") words.slice(at + 1).forEach((name) => known.add(name));
    for (const word of words) {
      const name = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
      if (name !== undefined) known.add(name);
    }
  }
  for (const { words, targets, vars, heredoc } of commands) {
    if (vars.some((name) => !known.has(name))) return "it uses a variable that is not set in it";
    if (
      [...words, ...targets].some(
        (word, at) => !(at === 0 && SYSTEM_BIN.test(word)) && leaves(word, cwd),
      )
    )
      return "it names a place outside this folder";
    if (
      targets.some(
        (word) => /[$*?[]/.test(word) || /(?:^|\/)\.(?:git|claude|codex)(?:\/|$)/.test(word),
      )
    )
      return "it writes to a place that is not plain";
    let rest = words;
    if (KEYWORDS.has(rest[0] ?? "")) rest = rest.slice(1);
    if (["for", "read", "export"].includes(rest[0] ?? "")) {
      if (rest.length < 2 || rest.some((w) => w.startsWith("-") && w !== "-r"))
        return "it is hard to read";
      if (rest.some((w) => HARMFUL_VARS.test(w.split("=")[0] ?? "")))
        return "it changes how commands run";
      continue;
    }
    if (rest[0] === "set") {
      if (rest.length < 2 || rest.slice(1).some((w) => !/^(?:[-+][euxo]+|pipefail)$/.test(w)))
        return "it is hard to read";
      continue;
    }
    if (rest[0] === "env") rest = rest.slice(1);
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? "")) {
      if (HARMFUL_VARS.test(/** @type {string} */ (rest[0]).split("=")[0] ?? ""))
        return "it changes how commands run";
      rest = rest.slice(1);
    }
    if (rest.length === 0) {
      if (words[0] === "env") return "it shows the environment";
      continue;
    }
    const run = unwrapped(rest);
    if (run === undefined) return "it is hard to read";
    if (run.length === 0) continue;
    const [first, ...args] = /** @type {[string, ...string[]]} */ (run);
    const system = first.match(SYSTEM_BIN)?.[1];
    const local = system === undefined && first.includes("/");
    const program = system ?? (local ? basename(first) : first.replace(/(.)@[\w.^~-]+$/, "$1"));
    if (first.includes("$")) return "the program is not plain";
    if (SENDS.test(local ? first : program)) return "it may send something out";
    if (!local && !ORDINARY.has(program))
      return `Holt does not know what ${program.slice(0, 40)} does`;
    if (local) {
      if (args.some((word) => SENDS.test(word))) return "it may send something out";
      continue;
    }
    if (program === "cd" && (args.length !== 1 || args[0] === "-"))
      return "it names a place outside this folder";
    if (program === "git") {
      if (!GIT_ORDINARY.has(args[0] ?? "")) return "that git command is not everyday work";
      if (
        args.some((word) => /^(?:--upload-pack|--receive-pack|--exec|-u.+|-x.*|ext::)/.test(word))
      )
        return "it changes how commands run";
      continue;
    }
    if (program === "curl" || program === "wget") {
      if (vars.length > 0 || heredoc || !onlyFetches(program, args))
        return "it may send something out";
      continue;
    }
    if (program === "find" && args.some((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word)))
      return "it runs another command for each file";
    if (["awk", "gawk", "sed"].includes(program) && /system|getline|\|/.test(args.join(" ")))
      return "it may run another command";
    if (LOOKS.has(program)) continue;
    // A hook or a setting there runs with the next git command.
    if (args.some((word) => /(?:^|[/=])\.git(?:\/|$)/.test(word)))
      return "it changes git's own files";
    if (INTERPRETERS.has(program)) {
      const inline = args.findIndex((word) => /^(?:-l?c|-[ep]|-pe|--eval|--print|-r)$/.test(word));
      if (program === "bash" || program === "sh") {
        if (inline !== -1) {
          const why = askReason(args[inline + 1], cwd, nesting + 1);
          if (why !== undefined) return why;
          continue;
        }
        if (heredoc) return "it is hard to read";
      }
      if ((inline !== -1 || heredoc) && (NETWORK.test(command) || leavesInText(command, cwd)))
        return "its code may reach outside this folder";
      if (inline === -1 && !heredoc && !args.some((word) => !word.startsWith("-")))
        return "it runs code that is not shown";
      if (inline === -1 && args.some((word) => SENDS.test(word)))
        return "it may send something out";
      continue;
    }
    // A test or source file may be called anything; a script or a task that sends may not.
    if (
      args.some(
        (word) =>
          word !== "--release" && !/[/.]/.test(word.replace(/^\.+/, "")) && SENDS.test(word),
      )
    )
      return "it may send something out";
  }
  return undefined;
}

/**
 * Whether Full access must ask about a call that a rule in the agent's or the folder's own
 * settings may already allow: a script could have written that rule at this very level.
 * @param {string} tool @param {any} input @param {string} cwd
 */
export function mustAsk(tool, input, cwd) {
  if (tool === "Bash") {
    if (readOnlyRefusal(tool, input) !== undefined)
      return askReason(input?.command, cwd) !== undefined;
    // What only shows something is asked about when it looks outside the folder.
    return (shellCommands(input.command) ?? []).some(({ words }) =>
      words.some((w) => leaves(w, cwd)),
    );
  }
  if (!["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) return false;
  const path = input?.file_path ?? input?.notebook_path;
  if (typeof path !== "string") return true;
  return /(?:^|\/)\.(?:claude|git)(?:\/|$)/.test(path) || !resolve(cwd, path).startsWith(`${cwd}/`);
}

/** The same check as `leaves` for code inside a command, which is one long text. */
function leavesInText(text, cwd) {
  return text
    .split(/[\s"'`(),;]+/)
    .some((word) => /^(?:\/|~|\.\.)/.test(word) && leaves(word, cwd));
}
