/**
 * What the chat runner's parts share (runner.mjs, chat-claude.mjs, chat-codex.mjs):
 * the allowlists of a model choice, the permission levels and small text helpers.
 * Installed root-owned beside the runner; Node's built-ins only.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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
 * `full` asks only about what is really the owner's to decide (`callReason`). No level turns off
 * the guard, the sandbox or the ask for what leaves this server.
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

/** A shell of a script: the script itself, or one that `( )` or `$( )` opened inside it. */
/** @typedef {{ up?: Shell }} Shell */
/**
 * One simple command. `targets` are all files of its redirects and `writes` the ones it writes;
 * `end` is what stands after it (`&&`, `|`, `;` …). A variable in a word is always `${name}`, and
 * what a `$( )` prints is `$()`.
 * @typedef {{ words: string[]; targets: string[]; writes: string[]; vars: string[]; heredoc: boolean; end: string; shell: Shell }} Command
 */

/** What a command inside a `$( )` surely prints, when that is known: a place to work in. */
function printed(command) {
  if (command === "pwd" || command === "git rev-parse --show-toplevel") return "${PWD}";
  const temporary = /^mktemp(?: -[dqu]*t [\w.-]+| -[dqu]+| \/(?:var\/)?tmp\/[\w.-]+)*$/.test(
    command,
  );
  return temporary ? "/tmp/mktemp" : undefined;
}

/** The longest script that is read. A longer one is put to the owner. */
const MAX_SCRIPT = 30_000;

/**
 * The simple commands of a shell script, or undefined when it holds something this does not
 * read for sure. A caller must treat undefined as "do not decide this alone".
 * @param {string} text
 * @returns {Command[] | undefined}
 */
export function shellCommands(text) {
  if (text.length > MAX_SCRIPT || /[\0\r]/.test(text)) return undefined;
  /** @type {Command[]} */
  const out = [];
  const unsure = Symbol("unsure");
  const fail = () => {
    throw unsure;
  };
  let i = 0;

  /** `$name`, `${name}`, `${name%.c}`, `$?`, `$((…))` or `$(…)` at `i`; returns its text. */
  const dollar = (vars, shell) => {
    const rest = text.slice(i, i + 1000);
    const sum = rest.match(/^\$\(\((?:[\w\s+*/%<>=-]|\$\w+)*\)\)/);
    if (sum !== null) {
      i += sum[0].length;
      return "0";
    }
    if (rest.startsWith("$((") || rest.startsWith("$'") || rest.startsWith('$"')) fail();
    if (rest.startsWith("$(")) {
      i += 2;
      const from = out.length;
      script({ up: shell });
      vars.push("()");
      const said = out.length === from + 1 ? out[from]?.words.join(" ") : "";
      return printed(said ?? "") ?? "$()";
    }
    const found = rest.match(
      /^\$(?:([A-Za-z_][A-Za-z0-9_]*|[0-9?#@*!$-])|\{(#?)([A-Za-z_][A-Za-z0-9_]*)((?:\[[\w@*]+\])?(?:(?:[-+=?:#%/^,])[^{}$`'"\\]*)?)\})/,
    );
    if (found === null) {
      if (rest.startsWith("${")) fail();
      i += 1;
      return "$";
    }
    i += found[0].length;
    const name = /** @type {string} */ (found[1] ?? found[3]);
    vars.push(name);
    if (found[2] === "#") return "0";
    // Changed on the way, so what it is in the end is not known.
    return `\${${name}}${found[4] ? "$()" : ""}`;
  };

  /**
   * Commands up to the end, or up to the `)` that closes a `$(` or `<(`.
   * @param {Shell} shell
   */
  const script = (shell) => {
    const nested = shell.up !== undefined;
    /** The shells that a `(` opened here and that are not closed yet. */
    const open = [shell];
    const inner = () => /** @type {Shell} */ (open.at(-1));
    /** @returns {Command} */
    const fresh = () => ({
      words: [],
      targets: [],
      writes: [],
      vars: [],
      heredoc: false,
      end: "",
      shell: inner(),
    });
    let command = fresh();
    /** @type {string | undefined} */
    let word;
    let quoted = false;
    /** What the next word is: an argument, a redirect's file, or a heredoc's end mark. */
    let next = "word";
    /** Whether a `( )` stands where the command would. */
    let closed = false;
    /** @type {{ mark: string; literal: boolean; tabs: boolean }[]} */
    let docs = [];
    const endWord = () => {
      if (word === undefined) return;
      if (next === "word") command.words.push(word);
      else if (next === "target" || next === "source") {
        command.targets.push(word);
        if (next === "target") command.writes.push(word);
      } else docs.push({ mark: word, literal: quoted, tabs: next === "doc-" });
      word = undefined;
      quoted = false;
      next = "word";
    };
    const endCommand = (end = "") => {
      endWord();
      if (next !== "word") fail();
      command.end = end;
      if (command.words.length + command.targets.length > 0) out.push(command);
      else if (closed && end !== "&&" && end !== "|") {
        // What stands after a `( )` ends the command before it too.
        const last = out.filter((one) => one.shell === inner()).at(-1);
        if (last !== undefined) last.end = end;
      }
      closed = false;
      command = fresh();
    };
    while (i < text.length) {
      const c = /** @type {string} */ (text[i]);
      if (c === " " || c === "\t") {
        endWord();
        i += 1;
      } else if (c === "\n") {
        endCommand(";");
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
        const end = text.startsWith("||", i) ? "||" : c;
        endCommand(end);
        i += end.length;
      } else if (c === "&") {
        if (text[i + 1] === ">") {
          endWord();
          i += text[i + 2] === ">" ? 3 : 2;
          next = "target";
        } else {
          const end = text[i + 1] === "&" ? "&&" : "&";
          endCommand(end);
          i += end.length;
        }
      } else if (c === "(") {
        if (word !== undefined || command.words.length > 0) fail();
        open.push({ up: inner() });
        command = fresh();
        i += 1;
      } else if (c === ")") {
        endCommand();
        i += 1;
        if (open.length > 1) {
          open.pop();
          command = fresh();
          closed = true;
        } else if (nested) {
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
          if (text[i] === "$") word += dollar(command.vars, inner());
          else {
            if (text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) i += 1;
            word += text[i] ?? "";
            i += 1;
          }
        }
        i += 1;
      } else if (c === "$") word = (word ?? "") + dollar(command.vars, inner());
      else if (c === "<" || c === ">") {
        if (word !== undefined && /^[0-9]$/.test(word) && !quoted) word = undefined;
        endWord();
        if (next !== "word") fail();
        const op = /** @type {RegExpMatchArray} */ (
          text.slice(i).match(/^(?:<<<|<<-|<<|<&|<\(|<>|<|>>|>&|>\||>\(|>)/)
        )[0];
        i += op.length;
        if (op === "<(") {
          script({ up: inner() });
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
        } else next = op === "<" ? "source" : "target";
      } else {
        word = (word ?? "") + c;
        i += 1;
      }
    }
    if (nested || open.length > 1) fail();
    endCommand();
    if (docs.length > 0) fail();
  };

  try {
    script({});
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

/** Git without the options before its command that change nothing, or only name its folder. */
function gitArgs(args) {
  let at = 0;
  while (args[at] === "--no-pager" || args[at] === "--no-optional-locks" || args[at] === "-C")
    at += args[at] === "-C" ? 2 : 1;
  return args.slice(at);
}

/** Whether git, without those options, only shows something. */
function gitLooks([sub = "", ...rest]) {
  if (GIT_LOOKS.has(sub)) return true;
  const only = (pattern) => rest.every((word) => pattern.test(word));
  if (sub === "branch") return only(/^(?:-[avr]+|--show-current|--list|--all)$/);
  if (sub === "remote") return only(/^-v$/);
  if (sub === "stash" || sub === "worktree") return rest.length === 1 && rest[0] === "list";
  if (sub === "config")
    return (
      only(/^[^-]|^--(?:local|global)$|^-l$|^--(?:get|list)$/) &&
      rest.some((word) => /^(?:-l|--get|--list)$/.test(word))
    );
  return false;
}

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
  return commands.every(onlyLooks) ? undefined : READ_ONLY;
}

/** Whether one simple command only shows something. @param {Command} command */
function onlyLooks({ words, targets, heredoc }) {
  const [program, ...given] = words;
  if (program === undefined || heredoc || targets.some((t) => t !== "/dev/null")) return false;
  if (program === "cd" && given.length === 1) return true;
  const rest = program === "git" ? gitArgs(given) : given;
  if (program === "git" ? !gitLooks(rest) : !LOOKS.has(program)) return false;
  return !rest.some((word) => LOOK_FLAGS_NOT.test(word)) && !writesByFlag(program, rest);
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
  "node nodejs python python3 ruby perl php deno bun tsx ts-node bash sh zsh dash Rscript",
);
const SHELLS = list("bash sh zsh dash");
const PACKAGE_MANAGERS = list("npm pnpm yarn bun pip pip3 uv poetry cargo gem bundle composer");
/** Runners of a project's own tasks: a task named `release` may publish. */
const TASKS = list("just task rake gradle gradlew mvn mvnw nx turbo lerna invoke");
/** Test programs, compilers and tools on files: a word like `upload` among their arguments is a name. */
const TAKES_NAMES = list(
  "pytest vitest jest mocha ctest playwright rspec phpunit gcc g++ cc c++ clang clang++ rustc tsc eslint prettier ruff black mypy sed awk gawk mkdir rmdir touch rm mv cp ln chmod tee tar zip unzip patch gzip gunzip sleep wait kill set unset exit return ps man type test source .",
);
/** What signs in somewhere or sends from this machine, whatever its arguments. */
const REMOTE = list(
  "ssh scp sftp ftp lftp telnet nc ncat netcat socat mail mailx mutt sendmail msmtp ntfy rclone aws gcloud gsutil az kubectl helm terraform ansible ansible-playbook flyctl fly heroku vercel netlify wrangler firebase surge twine s3cmd hub glab http https xh httpie",
);
/** Other agents, which would run on the owner's account and past this chat's level. */
const LOGINS = list(
  "claude claude-code codex gemini gemini-cli ssh-add ssh-keygen ssh-agent gpg pass secret-tool op",
);
const ROOT = list("sudo sudoedit su doas pkexec run0");
/** What goes on after the chat, outside its folder. */
const MACHINE = list("crontab at batch systemctl systemd-run loginctl");
/** Programs whose arguments are the files they write or delete. */
const WRITERS = list(
  "rm rmdir unlink shred truncate touch mkdir mkfifo chmod chown chgrp tee mv gzip gunzip bzip2 bunzip2 xz unxz zstd",
);
const COPIERS = list("cp ln install rsync");
/** A program that is found behind one Holt does not know (`strace -f curl …`). */
const HIDDEN = new Set([
  ...REMOTE,
  ...LOGINS,
  ...ROOT,
  ...WRITERS,
  ...COPIERS,
  ...PACKAGE_MANAGERS,
  ...SHELLS,
  ...list("git gh curl wget dd sed tar find"),
]);

const SENDING =
  "publish|deploy|deployment|upload|push|send|post|tweet|toot|announce|notify|submit|yank|mail|email|webhook|login|logout";
const words = (names) => new RegExp(`(?:^|[^a-z])(?:un)?(?:${names})(?:$|[^a-z])`, "i");
/** What sends something out, or signs in somewhere, in the name of a program or a task. */
const SENDS = words(SENDING);
const SENDS_OR_RELEASES = words(`${SENDING}|release`);
const SENDS_FLAG = /^--(?:publish|push|upload|deploy|submit|send)$/;
const PUBLISHES =
  /^(?:publish|unpublish|login|logout|signin|adduser|token|owner|access|deprecate|dist-tags?|yank|release|register|star|trust)$/;
const INSTALLS =
  /^(?:install|i|ci|add|remove|rm|uninstall|update|up|upgrade|why|ls|list|view|info)$/;
/** `push_test`, `PushTests`, `test:upload`: a test of sending sends nothing. */
const TEST_NAME = /^(?:tests?|spec|bench|e2e)[:_-]|(?:_tests?|Tests?|_benchmark)$/;

const SECRET_PLACE =
  /\/proc(?:\/|$)(?!(?:cpuinfo|meminfo|loadavg|version|uptime|stat|filesystems|mounts)$)|\.ssh\b|\.aws\b|\.kube\b|\.docker\b|\.netrc|\.npmrc|\.pypirc|\.gnupg|\.config\/gh|credential|\bid_(?:rsa|dsa|ecdsa|ed25519)|\.sock\b|huggingface\/\w*token|\.claude\b|\.codex\b|\.mcp\.json|\/(?:etc|run|lib|srv)\/holt\b/i;
const SECRET_NAME =
  /(?:^|[^A-Za-z])[A-Z0-9_]*(?:API_?KEY|(?:AUTH|SESSION|OAUTH|ACCESS|REFRESH|GH|GITHUB|GITLAB|NPM|HOLT|CLAUDE|CODEX|HF)_TOKEN|SECRET_KEY|ACCESS_KEY|PASSWORD|PASSWD|CREDENTIALS)/;
/** What is hidden in a home and holds tools and caches. A login may be in anything else. */
const HOME_TOOLS =
  /^\.(?:cache|cargo|rustup|local\/(?:bin|lib)|npm|nvm|pyenv|rbenv|bun|deno|gradle\/caches|m2\/repository|ccache|conan2?|vcpkg|gitconfig)(?:\/|$)/;

/** Code inside a command: what talks to the network, sends, runs programs, reads and writes. */
const NETWORK =
  /https?:|\bfetch\b|\brequests?\b|axios|urllib|urlopen|http\.client|httpx|aiohttp|node:https?|require\(\s*["']https?/i;
const CODE_SENDS =
  /\.(?:post|put|patch|delete|request)\(|method["']?\s*[:=]\s*["'](?!GET|HEAD)|\bdata=|\bbody\s*:|authorization|cookie|smtplib|nodemailer|\bsocket\b|sendto\(|ftplib|paramiko|(?:node:|["'])(?:net|tls|dgram|dns|http2)["']/i;
const CODE_RUNS =
  /subprocess|os\.system|popen|child_process|exec(?:File)?(?:Sync)?\(|spawn|system\(/i;
const CODE_READS =
  /readFile|\bopen\(|\.read_(?:text|bytes)|os\.environ|process\.env|subprocess|child_process/;
const CODE_WRITES =
  /["'][wax]b?\+?["']|write|unlink|\brm|remove|rename|mkdir|truncate|copy|symlink|chmod|append|replace\(|>\s*["']?[~/]/i;
const ALL_VARIABLES =
  /os\.environ(?!\s*(?:\[|\.get\b|\.setdefault\b))|process\.env(?!\s*(?:\.|\[|\?\.))|\bENV\.(?:each|to_h|inspect)|%ENV|\bENVIRON\b(?!\s*\[)/;
/** Text that is turned into code or a command only when it runs. */
const DISGUISED =
  /\beval\b|base64\s+(?:-d|-D|--decode)|b64decode|\batob\b|fromCharCode|fromhex|unhexlify|xxd\s+-r|\$'|\$\{!|\\x[0-9a-f]{2}|\\[0-3][0-7]{2}/i;

const HARMFUL_VARS =
  /^(?:PATH|IFS|HOME|ENV|BASH_ENV|SHELLOPTS|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHON.*|PERL.*|RUBY.*|GIT_.*|npm_config_.*|.*_?PROXY)$/i;
/** Git settings that name a program to run, a login or another place to send to. */
const GIT_SETTINGS =
  /^(?:core\.(?:hookspath|sshcommand|fsmonitor|pager|editor|askpass)|alias\.|credential|filter\.|diff\..*\.(?:command|textconv)|url\.|remote\.|include|http\.)/i;
/** What decides what the agent and git may run here: hooks, settings and rules. */
const OWN_SETTINGS =
  /(?:^|\/)(?:\.claude|\.codex|\.mcp\.json|\.git\/(?:hooks|config|modules|info\/attributes))(?:\/|$)|(?:^|\/)\.git$/;

const SYSTEM_BIN = /^\/(?:usr\/)?(?:local\/)?bin\/([\w.+-]+)$/;
const TEMP = ["/tmp", "/var/tmp"];
/** What a word holds that is known only when it runs. */
const UNSET = /\$\{[^}]*\}|\$\(\)|\$$/;
/** A name that comes from the output of another command (`xargs`, `read`, `find -exec`). */
const GIVEN = "{}";

const WHY = {
  secret: "it may touch secrets, logins or Holt's own things",
  send: "it may send something out",
  write: "it may write outside this folder",
  settings: "it changes the settings that hold the agent",
  hidden: "it hides what it runs",
  program: "the program is not plain",
  long: "it is too long to read",
};

const below = (path, folder) => path === folder || path.startsWith(`${folder}/`);

/** Where a path really leads, through links, also when it is not there yet. */
function real(path) {
  if (path.length > 4096) return undefined;
  for (let at = path; at !== "/"; at = dirname(at)) {
    try {
      return join(realpathSync(at), path.slice(at.length));
    } catch {
      try {
        // A link to nothing: writing to it makes a file somewhere else.
        if (lstatSync(at).isSymbolicLink()) return undefined;
      } catch {
        /* Not there: what holds it decides. */
      }
    }
  }
  return path;
}

const inFolder = (path, cwd) => {
  const at = real(path);
  return below(path, cwd) && at !== undefined && below(at, real(cwd) ?? cwd);
};

/** Whether a program may write to `path` unasked: in the chat's folder or a temporary one. */
function mayWrite(path, cwd) {
  if (/^\/dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+)$/.test(path)) return true;
  const at = real(path);
  if (at === undefined) return false;
  return below(at, real(cwd) ?? cwd) || TEMP.some((folder) => at.startsWith(`${folder}/`));
}

/** Whether a command may work in a folder: it writes there without naming a file. */
const mayWork = (folder, cwd) => mayWrite(join(folder, "x"), cwd);

/** Whether a file in the chat's folder decides what the agent and git may run there. */
const ownSettings = (path, cwd) =>
  [path, real(path) ?? path].some(
    (at) => below(at, cwd) && OWN_SETTINGS.test(at.slice(cwd.length)),
  );

const home = () => process.env.HOME || "/nonexistent";
const holdsHome = (path) => below(home(), path === "/" ? "" : path);

/** Whether a place outside the chat's folder may hold a secret or a login. */
function secretPlace(path, cwd) {
  if (inFolder(path, cwd)) return false;
  return [path, real(path) ?? path].some((at) => {
    if (SECRET_PLACE.test(at)) return true;
    const inHome = below(at, home())
      ? at.slice(home().length + 1)
      : at.match(/^\/(?:home\/[^/]+|root)\/(.*)/)?.[1];
    return /^[.{]/.test(inHome ?? "") && !HOME_TOOLS.test(inHome ?? "");
  });
}

/** Whether text that is not read word by word names a secret. */
const secretText = (text) =>
  SECRET_PLACE.test(text) ||
  SECRET_NAME.test(text) ||
  [...text.matchAll(/~\/(\.[\w./-]*)/g)].some(([, name]) => !HOME_TOOLS.test(name ?? ""));

/**
 * A script that is being read: the chat's folder, the folders a command may run in now
 * (undefined: one that is not known) and what its variables may hold.
 * @typedef {{ cwd: string; now: (string | undefined)[]; values: Map<string, string[]>; outside: boolean; aboveHome: boolean; nesting: number }} Reading
 */

/**
 * What a word may be once its variables are filled in. One that is not known stays as it is, and
 * so does one that would make too many words or a very long one.
 * @returns {string[]}
 */
function filled(word, values, seen = /** @type {string[]} */ ([])) {
  /** @type {string[]} */
  let out = [""];
  for (const part of word.split(/(\$\{[^}]*\})/)) {
    const name = part.match(/^\$\{([^}]*)\}$/)?.[1];
    const known = name === undefined || seen.includes(name) ? undefined : values.get(name);
    const options =
      known === undefined || seen.length > 8
        ? [part]
        : [...new Set(known.flatMap((value) => filled(value, values, [...seen, name])))];
    const fits = out.length * options.length <= 64 && (out[0]?.length ?? 0) <= 10_000;
    out = out.flatMap((head) => (fits ? options : [part]).map((option) => head + option));
  }
  return seen.length > 0 ? out : out.flatMap((one) => braces(one));
}

/** Each word that `{a,b}` in a word makes. Throws for too many: `askReason` then asks. */
function braces(word) {
  const done = [];
  for (let open = [word]; open.length > 0;) {
    const next = /** @type {string} */ (open.pop());
    const [whole, inner] = next.match(/(?<!\$)\{([^{}\s]*,[^{}\s]*)\}/) ?? [];
    if (whole === undefined) done.push(next);
    else
      open.push(
        .../** @type {string} */ (inner).split(",").map((one) => next.replace(whole, () => one)),
      );
    if (done.length + open.length > 256) throw new RangeError("too many words");
  }
  return done;
}

/** Each way the words of a command may be filled in, or undefined for too many. */
function variants(words, values) {
  /** @type {string[][]} */
  let out = [[]];
  for (const word of words) {
    const options = filled(word, values);
    if (out.length * options.length > 256) return undefined;
    out = out.flatMap((done) => options.map((option) => [...done, option]));
  }
  return out;
}

/** The places a word names: the word itself and each path inside it (`--file=/x`, `-I/x`). */
function placesOf(word, now) {
  if (/^(?:https?|git|ssh):\/\//.test(word)) return [];
  const inside = [
    ...word.matchAll(/(?:(?<=^|[=:,@\s"'(<])|(?<=^-[A-Za-z]))(?:~|\/)[^\s"'`;:,)]*/g),
  ].map(([path]) => path);
  return [...new Set([...(word.startsWith("-") ? [] : [word]), ...inside])].flatMap((path) =>
    located(path, now),
  );
}

/** A path as each folder a command may run in makes it; undefined when that is not known. */
function located(path, now) {
  if (path === "~" || path.startsWith("~/")) return [resolve(home(), `.${path.slice(1)}`)];
  if (path.startsWith("~")) return [`/home/${path.slice(1)}`];
  if (path.startsWith("/")) return [resolve(path)];
  return now.map((folder) => (folder === undefined ? undefined : resolve(folder, path)));
}

/** Whether a word names a secret, a login or one of Holt's own files. */
function secretWord(word, reading) {
  if ([...word.matchAll(/\$\{([^}]*)\}/g)].some(([, name]) => SECRET_NAME.test(name ?? "")))
    return true;
  if ((UNSET.test(word) || reading.now.includes(undefined)) && SECRET_PLACE.test(word)) return true;
  return placesOf(word, reading.now).some(
    (path) => path !== undefined && secretPlace(path, reading.cwd),
  );
}

/** Why a file that a command writes or deletes is the owner's to allow, or undefined. */
function writeReason(word, reading) {
  if (word === GIVEN || word.startsWith(`${GIVEN}/`))
    return reading.outside ? WHY.write : undefined;
  const at = word.search(UNSET);
  if (at === 0 || (at > 0 && word.slice(at).includes(".."))) return WHY.write;
  for (const path of located(at === -1 ? word : `${word.slice(0, at)}x`, reading.now)) {
    if (path === undefined || !mayWrite(path, reading.cwd)) return WHY.write;
    if (ownSettings(path, reading.cwd)) return WHY.settings;
  }
  return undefined;
}

const firstOf = (items, reason) => {
  for (const item of items) {
    const why = reason(item);
    if (why !== undefined) return why;
  }
  return undefined;
};

/** The values of the flags that name where a program writes or works: `-o x`, `--prefix=x`. */
function outputs(args) {
  const flag =
    /^(?:-[oC]|--(?:out(?:put|file|dir|-dir|-file)?|output-(?:dir|file|path)|directory|prefix|install-prefix|install-dir|target-dir|target-directory|dest|destination|root|dir)|DESTDIR|PREFIX|prefix)(?:=(.*))?$/i;
  return args.flatMap((word, at) => {
    const found = word.match(flag);
    if (found !== null) return found[1] ?? args[at + 1] ?? [];
    return word.match(/^-[oC]([~/.].*)$/)?.[1] ?? [];
  });
}

/** Takes `timeout 5`, `npx`, `pnpm exec`, `X=1` and the like off. */
function unwrapped(words) {
  let rest = words;
  let given = false;
  for (;;) {
    while (KEYWORDS.has(rest[0] ?? "") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? ""))
      rest = rest.slice(1);
    const [first = "", second = ""] = rest;
    let at;
    if (first === "nohup" || first === "command" || first === "exec" || first === "setsid") at = 1;
    else if (["timeout", "nice", "xargs", "env", "stdbuf", "ionice"].includes(first)) {
      at = 1;
      while (/^(?:-.*|\d+(?:\.\d+)?[smhd]?)$/.test(rest[at] ?? ""))
        at += /^-[IdnPLsaEkucioe]$/.test(rest[at] ?? "") ? 2 : 1;
      given ||= first === "xargs";
      if (first === "xargs" && at >= rest.length) return ["echo"];
    } else if (first === "npx" || first === "pnpx" || first === "bunx" || first === "uvx") {
      at = /^(?:-y|--yes|--no-install|--no)$/.test(second) ? 2 : 1;
    } else if (
      (second === "exec" && /^(?:p?npm|yarn|bundle)$/.test(first)) ||
      (second === "dlx" && /^(?:pnpm|yarn)$/.test(first)) ||
      (second === "run" && /^(?:uv|poetry)$/.test(first))
    ) {
      at = rest[2] === "--" ? 3 : 2;
    }
    if (at === undefined) return given ? [...rest, GIVEN] : rest;
    // Only `env` shows something without a command behind it.
    if (at >= rest.length) return first === "env" ? ["printenv"] : [];
    rest = rest.slice(at);
  }
}

/**
 * Why Full access asks the owner about a command, or undefined when it just runs. It asks when
 * the command sends or publishes something, touches a secret, a login or Holt's own files, or
 * writes or deletes outside the chat's folder and the temporary folders. It reads the command
 * only. What a program does when it runs is not seen here, whether Holt knows the program or
 * not: the guard, the `agent` user and Codex's sandbox hold that, as they do at every level.
 * @param {unknown} command @param {string} cwd The chat's folder.
 * @param {string} [start] Where the command runs.
 * @returns {string | undefined}
 */
export function askReason(command, cwd, start = cwd) {
  if (typeof command !== "string" || command.trim() === "") return "there is no command to read";
  const numbers = ["$", "?", "#", "!", "RANDOM", "SECONDS"];
  try {
    return scriptReason(command, {
      cwd: resolve(cwd),
      now: [resolve(start)],
      values: new Map([
        ["HOME", [home()]],
        ["TMPDIR", ["/tmp"]],
        ...numbers.map((name) => /** @type {[string, string[]]} */ ([name, ["0"]])),
      ]),
      outside: false,
      aboveHome: false,
      nesting: 0,
    });
  } catch {
    // A script made to break the reading of it is not one to run unasked.
    return WHY.hidden;
  }
}

/** @param {string} text @param {Reading} reading @returns {string | undefined} */
function scriptReason(text, reading) {
  if (reading.nesting > 3) return WHY.hidden;
  const parsed = shellCommands(text);
  if (parsed === undefined) {
    const why = textReason(text);
    if (why !== undefined) return why;
  }
  const commands = parsed ?? roughCommands(text);
  const size = commands.reduce((sum, one) => sum + one.words.length + one.targets.length, 0);
  if (commands.length > 500 || size > 5000) return WHY.long;
  const values = new Map([...reading.values].map(([name, list]) => [name, [...list]]));
  const add = (name, value) => {
    const list = values.get(name) ?? [];
    if (!list.includes(value)) values.set(name, [...list, value]);
  };
  for (const { words } of commands) {
    const rest = words.slice(words.findIndex((word) => !KEYWORDS.has(word)));
    if (rest[0] === "for" && rest[2] === "in") rest.slice(3).forEach((v) => add(rest[1], v));
    else if (rest[0] === "read" || rest[0] === "mapfile" || rest[0] === "readarray")
      rest.slice(1).forEach((name) => add(name, GIVEN));
    else
      for (const word of rest) {
        const found = word.match(/^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s);
        if (found !== null) add(found[1], found[2]);
        else if (!/^(?:export|local|readonly|declare|typeset|env|-.*)$/.test(word)) break;
      }
  }
  /** @type {Map<Shell, { now: (string | undefined)[]; all: (string | undefined)[] }>} */
  const shells = new Map();
  const foldersOf = (shell) => {
    let folders = shells.get(shell);
    if (folders === undefined) {
      const { now } = shell.up === undefined ? reading : foldersOf(shell.up);
      folders = { now, all: now };
      shells.set(shell, folders);
    }
    return folders;
  };
  if (!reading.now.includes(undefined))
    values.set("PWD", /** @type {string[]} */ ([...reading.now]));
  /** @type {Reading} */
  const here = { ...reading, values };
  // Names that come from `find` or a pipe are judged by the places the whole script names.
  for (const { words, targets } of commands)
    for (const word of [...words, ...targets].flatMap((one) => filled(one, values)))
      for (const path of placesOf(word, reading.now)) {
        if (path === undefined || UNSET.test(word) || !existsSync(path)) continue;
        here.outside ||= !mayWrite(path, reading.cwd) && !SYSTEM_BIN.test(path);
        here.aboveHome ||= holdsHome(path);
      }
  const been = new Set(reading.now);
  for (const command of commands) {
    const folders = foldersOf(command.shell);
    here.now = folders.now;
    folders.now.forEach((folder) => been.add(folder));
    // `x=$(pwd)` may be from any folder before this one.
    if (been.has(undefined)) values.delete("PWD");
    else values.set("PWD", /** @type {string[]} */ ([...been]));
    const ways = variants(command.words, values);
    if (ways === undefined) return WHY.hidden;
    for (const words of ways) {
      const why = commandReason(words, command, text, here);
      if (why !== undefined) return why;
    }
    for (const word of command.targets.flatMap((one) => filled(one, values)))
      if (secretWord(word, here)) return WHY.secret;
    const why = firstOf(
      command.writes.flatMap((one) => filled(one, values)),
      (word) => writeReason(word, here),
    );
    if (why !== undefined) return why;
    follow(command, ways, folders);
  }
  return undefined;
}

/**
 * Keeps the folders the next command may run in. After `cd x &&` it is `x`; after `cd x;` it may
 * still be the one before, for `cd` can fail.
 */
function follow(command, ways, folders) {
  const strip = (words) => words.slice(words.findIndex((word) => !KEYWORDS.has(word)));
  const moves = ways.map(strip).filter(([first]) => /^(?:cd|pushd|popd)$/.test(first ?? ""));
  if (moves.length > 0) {
    const next = moves.flatMap(([, ...args]) => {
      const to = args.filter((word) => !/^-[LPe]+$/.test(word));
      if (to.length === 0) return [home()];
      if (to.length > 1 || /^[-+]/.test(to[0] ?? "") || UNSET.test(to[0] ?? "")) return [undefined];
      return located(to[0], folders.now);
    });
    folders.all = [...new Set([...folders.all, ...next])];
    if (folders.all.length > 32) folders.all = [undefined];
    folders.now = command.end === "&&" && !command.words.includes("!") ? next : folders.all;
  } else if (command.end !== "&&" && command.end !== "|") folders.now = folders.all;
}

/** Why a script that cannot be read word by word is asked about: only for what its text says. */
function textReason(text) {
  if (text.length > MAX_SCRIPT) return WHY.long;
  // Read as written, and as the shell would join it (`g'i't pu\sh`).
  for (const said of [text, text.replace(/\\\n|[\\'"]/g, "")]) {
    if (secretText(said)) return WHY.secret;
    if (SENDS.test(said.replace(/\.push\(/g, ""))) return WHY.send;
    if (ALL_VARIABLES.test(said)) return WHY.secret;
    if (DISGUISED.test(said)) return WHY.hidden;
  }
  return undefined;
}

/** The commands of such a script as far as they can be told: cut wherever one may begin. */
function roughCommands(text) {
  const shell = {};
  /** What the substitutions run: read as commands of their own. @type {string[]} */
  const inner = [];
  let rest = text
    .replace(/\\\n|[\\'"]/g, "")
    .replace(/\$\{#?(\w+)([^{}]*)\}/g, (_, name, op) => `\${${name}}${op === "" ? "" : "${~}"}`)
    .replace(/\$(\w+)/g, "$${$1}");
  for (let before = ""; before !== rest && inner.length < 100;) {
    before = rest;
    rest = rest.replace(/\$\(([^()]*)\)|`([^`]*)`/g, (_, one, other) => {
      inner.push(one ?? other);
      return printed((one ?? other).trim()) ?? "${~}";
    });
  }
  return [rest, ...inner]
    .join("\n")
    .replace(/(?<=^|\s)\{(?=\s)|(?<=[\s;])\}/g, "\n")
    .split(/[;&|\n`()]/)
    .flatMap((part) => {
      /** @type {string[]} */
      const writes = [];
      const rest = part.replace(/\d?>>?\s*(\S*)/g, (_, file) => {
        if (file !== "") writes.push(file);
        return " ";
      });
      const words = rest.replace(/</g, " ").split(/\s+/).filter(Boolean);
      if (words.length + writes.length === 0) return [];
      return [{ words, targets: writes, writes, vars: [], heredoc: false, end: "", shell }];
    });
}

/** @param {string[]} words @param {Command} command @param {string} text @param {Reading} reading */
function commandReason(words, command, text, reading) {
  if (words.some((word) => secretWord(word, reading))) return WHY.secret;
  const rest = words.slice(words.findIndex((word) => !KEYWORDS.has(word)));
  if (words.length === 0 || /^(?:for|read|mapfile|readarray|cd|pushd|popd)$/.test(rest[0] ?? ""))
    return undefined;
  if (/^(?:set|export|declare|typeset)$/.test(rest[0] ?? ""))
    return rest.slice(1).every((word) => /^-[px]+$/.test(word)) ? WHY.secret : undefined;
  if (/^(?:local|readonly)$/.test(rest[0] ?? "")) return undefined;
  const run = unwrapped(rest);
  if (run.length === 0) return undefined;
  const away = reading.now.some((folder) => folder !== undefined && !mayWork(folder, reading.cwd));
  if (away && !onlyLooks({ ...command, words: run })) return WHY.write;
  return programReason(run, command, text, reading);
}

/** @param {string[]} run @param {Command} command @param {string} text @param {Reading} reading @returns {string | undefined} */
function programReason(run, command, text, reading) {
  const [first, ...args] = /** @type {[string, ...string[]]} */ (run);
  if (UNSET.test(first) || first === GIVEN) return WHY.program;
  const local = first.includes("/") && !SYSTEM_BIN.test(first);
  const program = basename(first).replace(/(.)@[\w.^~-]+$/, "$1");
  const plain = args.filter((word) => !word.startsWith("-"));
  const writes = (files) => firstOf(files, (word) => writeReason(word, reading));
  const inner = (script) => scriptReason(script, { ...reading, nesting: reading.nesting + 1 });
  if (LOGINS.has(program)) return WHY.secret;
  if (ROOT.has(program)) return "it asks for more rights";
  if (MACHINE.has(program)) return "it changes this machine";
  if (REMOTE.has(program) && args.length > 0) return WHY.send;
  if (program === "printenv" || program === "compgen")
    return plain.length === 0 || plain.some((name) => SECRET_NAME.test(name))
      ? WHY.secret
      : undefined;
  // Bare `ps e` shows what other programs were given.
  if (program === "ps" && /^[a-z]*e[a-z]*$/.test(args[0] ?? "")) return WHY.secret;
  if (
    reading.aboveHome &&
    (["rg", "ugrep", "ag", "ack", "tar", "zip", "rsync", "ln"].includes(program) ||
      args.some((word) => /^-[A-Za-z]*[rRa][A-Za-z]*$|^--(?:recursive|archive)$/.test(word)) ||
      args.includes(GIVEN)) &&
    !/^(?:ls|du|rm|find|echo|git)$/.test(program)
  )
    return WHY.secret;
  if (program === "eval") return inner(args.join(" "));
  if (program === "trap") return inner(args[0] ?? "");
  // `bash <(curl …)` runs what comes back, as `curl … | sh` does.
  if ((SHELLS.has(program) || program === "source" || program === ".") && plain[0] === "$()")
    return WHY.hidden;
  if (program === "alias") return firstOf(args, (word) => inner(word.replace(/^[^=]*=?/, "")));
  if (program === "openssl" && args[0] === "s_client") return WHY.send;
  if (program === "find") return findReason(args, command, text, reading);
  if (program === "git") return gitReason(args, reading, inner);
  if (program === "gh") return ghReason(args) ?? writes(outputs(args));
  if (program === "curl" || program === "wget") {
    if (command.heredoc || !onlyFetches(program, args)) return WHY.send;
    return writes([
      ...outputs(args),
      ...args.flatMap((word, at) => (/^-[A-Za-z]*[oOP]$/.test(word) ? (args[at + 1] ?? []) : [])),
    ]);
  }
  if (WRITERS.has(program)) return writes(plain);
  if (COPIERS.has(program)) {
    if (program === "rsync" && args.some((word) => /^[\w.@-]+:/.test(word))) return WHY.send;
    const into = args.flatMap((word, at) => (word === "-t" ? (args[at + 1] ?? []) : []));
    return writes([...outputs(args), ...into, ...(plain.length > 1 ? plain.slice(-1) : [])]);
  }
  if (program === "dd") return writes(args.flatMap((word) => word.match(/^of=(.*)/)?.[1] ?? []));
  if (program === "tar") {
    const [flags = "", ...rest] = args;
    if (!/^-?[a-zA-Z]*[cru]/.test(flags) && !args.some((w) => /^--(?:create|append)$/.test(w)))
      return writes(outputs(args));
    return writes(
      /f$/.test(flags) ? rest.slice(0, 1) : rest.filter((_, at) => rest[at - 1] === "-f"),
    );
  }
  if (program === "unzip") return writes(args.filter((_, at) => args[at - 1] === "-d"));
  if (program === "zip") return writes(plain.slice(0, 1));
  if (program === "patch")
    return writes([...plain, ...args.flatMap((w) => w.match(/^-[do](.+)/)?.[1] ?? [])]);
  if (program === "sed") {
    if (args.some((word) => /(?:^|[^\w])w\s+[~/]/.test(word))) return WHY.write;
    // `/start/,/end/d` names no place on this machine.
    const files = plain.filter((word) => existsSync(`/${word.split("/")[1]}`) || word[0] !== "/");
    return args.some((word) => /^-[a-zA-Z]*i|^--in-place/.test(word)) ? writes(files) : undefined;
  }
  if (program === "awk" || program === "gawk") return codeReason(args.join(" "), reading);
  if (program === "jq" && args.some((word) => /\benv\b|\$ENV/.test(word))) return WHY.secret;
  if (program === "sort" || program === "tree") return writes(outputs(args));
  if (LOOKS.has(program)) return undefined;
  if (INTERPRETERS.has(program))
    return interpreterReason(program, args, command, text, reading, inner);
  if (local || !TAKES_NAMES.has(program)) {
    const name = basename(first).replace(/\.\w+$/, "");
    if (SENDS_OR_RELEASES.test(name) && name !== "lsb_release" && !TEST_NAME.test(name))
      return WHY.send;
    if (!TEST_NAME.test(name) && taskSends(program, args)) return WHY.send;
  }
  const known = TAKES_NAMES.has(program) || PACKAGE_MANAGERS.has(program);
  const at = known ? -1 : args.findIndex((word) => HIDDEN.has(basename(word)));
  if (at !== -1 && at + 1 < args.length) {
    const why = programReason(args.slice(at), command, text, reading);
    if (why !== undefined) return why;
  }
  return writes(outputs(args));
}

/** Whether the arguments of a program name a task that sends. */
function taskSends(program, args) {
  const task = args.find((word) => !word.startsWith("-")) ?? "";
  const manager = PACKAGE_MANAGERS.has(program);
  if (
    manager &&
    (task === GIVEN || PUBLISHES.test(task) || args.some((word) => /_auth/i.test(word)))
  )
    return true;
  if (manager && INSTALLS.test(task)) return false;
  const tests =
    /^(?:test|t|nextest|bench)$/.test(task) ||
    (program === "cargo" && /^(?:run|r|build|b|doc)$/.test(task));
  const sends = (manager && program !== "cargo") || TASKS.has(program) ? SENDS_OR_RELEASES : SENDS;
  return args.some(
    (word) =>
      SENDS_FLAG.test(word) ||
      // With a slash, a dot, a space or a value it is a file, a text or a setting.
      (!tests && !/^-|[/.=\s]/.test(word) && sends.test(word) && !TEST_NAME.test(word)),
  );
}

/** What `node`, `python` or `bash` is given to run. */
function interpreterReason(program, args, command, text, reading, inner) {
  const at = args.findIndex((word) =>
    SHELLS.has(program)
      ? /^-[a-z]*c$/.test(word)
      : /^(?:-[A-Za-z]*[cep]|--eval|--print|-r|eval)$/.test(word),
  );
  if (SHELLS.has(program)) {
    if (at !== -1) return inner(args[at + 1] ?? "");
    if (command.heredoc) return textReason(text) ?? WHY.hidden;
  }
  if (program.startsWith("python") && args[0] === "-m" && args.length > 1) {
    if (args[1] === "venv")
      return firstOf(args.slice(2), (word) => word[0] !== "-" && writeReason(word, reading));
    return programReason(args.slice(1), command, text, reading);
  }
  const script = args.findIndex((word) => !word.startsWith("-"));
  if (at !== -1 || command.heredoc || script === -1) {
    if (SHELLS.has(program)) return "it runs code that is not shown";
    const why = codeReason(at === -1 ? text : args.join(" "), reading);
    if (why !== undefined) return why;
    // `perl -pi -e … file` writes the files it is given.
    const inPlace = args.some((word) => /^-[a-z]*i/.test(word));
    return /^(?:perl|ruby)$/.test(program) && inPlace
      ? firstOf(args.slice(at + 2), (word) => writeReason(word, reading))
      : undefined;
  }
  const name = basename(args[script] ?? "").replace(/\.\w+$/, "");
  if (SENDS_OR_RELEASES.test(name) && !TEST_NAME.test(name)) return WHY.send;
  if (!TEST_NAME.test(name) && taskSends(program, args.slice(script + 1))) return WHY.send;
  return firstOf(outputs(args.slice(script + 1)), (word) => writeReason(word, reading));
}

/** Code given in the command itself. @param {string} text @param {Reading} reading */
function codeReason(text, reading) {
  const code = text.split(`${reading.cwd}/`).join("./");
  if (secretText(code) || ALL_VARIABLES.test(code)) return WHY.secret;
  if (CODE_SENDS.test(code) && NETWORK.test(code)) return WHY.send;
  if (/smtplib|nodemailer|\bsocket\b|["'](?:node:)?(?:net|tls|dgram|dns)["']/.test(code))
    return WHY.send;
  if (NETWORK.test(code) && CODE_READS.test(code)) return WHY.send;
  if (
    CODE_RUNS.test(code) &&
    (SENDS.test(code.replace(/\.push\(/g, "")) || /\b(?:gh|ssh|scp|curl|wget|nc)\b/.test(code))
  )
    return WHY.send;
  if (/b64decode|\batob\b|fromCharCode|fromhex|unhexlify/.test(code)) return WHY.hidden;
  if (!CODE_WRITES.test(code)) return undefined;
  if (/homedir\(|Path\.home|expanduser/.test(code)) return WHY.write;
  return code
    .split(/[\s"'`(),;<>[\]{}]+/)
    .filter((word) => /^(?:~|\/|\.\.)/.test(word) && existsSync(`/${word.split("/")[1]}`))
    .some((word) => writeReason(word, reading) !== undefined)
    ? WHY.write
    : undefined;
}

/** `find`: what it deletes, and what it runs for each file. */
function findReason(args, command, text, reading) {
  const end = args.findIndex((word) => /^[-(!\\]/.test(word));
  const roots = end === -1 ? args : args.slice(0, end);
  const from = roots.length === 0 ? ["."] : roots;
  if (args.includes("-delete")) {
    const why = firstOf(from, (word) => writeReason(word, reading));
    if (why !== undefined) return why;
  }
  const files = args.filter((_, at) => /^-(?:fprint0?|fprintf|fls)$/.test(args[at - 1] ?? ""));
  for (const [at, word] of args.entries()) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(word)) continue;
    const run = args.slice(at + 1);
    const stop = run.findIndex((one) => one === ";" || one === "+");
    for (const root of from) {
      const one = (stop === -1 ? run : run.slice(0, stop)).map((w) => w.split(GIVEN).join(root));
      const why =
        reading.aboveHome && located(root, reading.now).some((path) => path && holdsHome(path))
          ? WHY.secret
          : one.length > 0
            ? programReason(unwrapped(one), command, text, reading)
            : undefined;
      if (why !== undefined) return why;
    }
  }
  return firstOf(files, (word) => writeReason(word, reading));
}

const GIT_KNOWN = new Set([
  ...GIT_LOOKS,
  ...list(
    "add commit checkout switch restore stash merge rebase cherry-pick reset revert fetch pull clone tag branch clean mv rm init worktree apply am format-patch bisect reflog config remote submodule subtree lfs svn p4 notes sparse-checkout gc prune fsck maintenance name-rev symbolic-ref update-index update-ref var archive bundle range-diff difftool mergetool for-each-ref count-objects check-ignore check-attr hash-object ls-remote whatchanged write-tree read-tree commit-tree diff-tree diff-index diff-files interpret-trailers rerere repack blame version help grep absorb",
  ),
]);

function gitReason(args, reading, inner) {
  let at = 0;
  let { now } = reading;
  while (args[at]?.startsWith("-")) {
    const [flag = "", value] = /** @type {string} */ (args[at]).split(/=(.*)/s);
    const takes = /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(flag) && value === undefined;
    const given = value ?? args[at + 1] ?? "";
    if (flag === "-C") now = UNSET.test(given) ? [undefined] : located(given, now);
    if (/^--(?:git-dir|work-tree)$/.test(flag)) now = [...now, ...located(given, now)];
    at += takes ? 2 : 1;
  }
  const [sub = "", ...rest] = args.slice(at);
  if (sub === "") return undefined;
  const there = { ...reading, now };
  if (sub === "remote" && /^(?:add|set-url|rename)$/.test(rest[0] ?? "")) return WHY.send;
  if (/^(?:subtree|lfs|svn|p4)$/.test(sub) && rest.some((w) => SENDS.test(w) || w === "dcommit"))
    return WHY.send;
  if (UNSET.test(sub) || !GIT_KNOWN.has(sub)) return WHY.send;
  if (gitLooks([sub, ...rest])) return writesOf(rest, there);
  const away = now.some((folder) => folder !== undefined && !mayWork(folder, reading.cwd));
  if (away && sub !== "clone" && sub !== "init") return WHY.write;
  if (sub === "config") {
    if (rest.some((word) => /^--(?:global|system|file)|^-f/.test(word))) return WHY.write;
    if (rest.some((word) => GIT_SETTINGS.test(word) || /^(?:-e|--edit)$/.test(word)))
      return WHY.settings;
  }
  if (/^(?:submodule|bisect|rebase)$/.test(sub)) {
    const from = rest.findIndex((word) => /^(?:foreach|run|-x|--exec(?:=.*)?)$/.test(word));
    if (from !== -1) {
      const run = [rest[from]?.match(/^--exec=(.*)/s)?.[1] ?? "", ...rest.slice(from + 1)];
      const why = inner(run.filter((word) => !word.startsWith("-") || run.length < 3).join(" "));
      if (why !== undefined) return why;
    }
  }
  const plain = rest.filter((word) => !word.startsWith("-"));
  const made = { clone: plain.slice(1, 2), init: plain, worktree: plain.slice(1, 2) }[sub] ?? [];
  if (sub === "clone" && plain.length < 2 && away) return WHY.write;
  return writesOf(rest, there) ?? firstOf(made, (word) => writeReason(word, there));
}

const writesOf = (args, reading) => firstOf(outputs(args), (word) => writeReason(word, reading));

/** `gh`: only what reads GitHub. The guard refuses the writes whatever the owner says. */
function ghReason(args) {
  const rest = args.filter(
    (word, at) => !/^(?:-R|--repo)/.test(word) && !/^(?:-R|--repo)$/.test(args[at - 1] ?? ""),
  );
  if (rest.length === 0 || /^--(?:version|help)$/.test(rest[0] ?? "")) return undefined;
  if (rest.some((word) => UNSET.test(word) || word === GIVEN)) return WHY.send;
  if (rest[0] === "api") {
    const method = rest.join(" ").match(/(?:^| )(?:-X|--method)[ =]?(\w+)/)?.[1];
    if (method !== undefined && !/^(?:GET|HEAD)$/i.test(method)) return WHY.send;
    if (rest.some((word) => word === "graphql" || /^--input/.test(word))) return WHY.send;
    return method === undefined && rest.some((w) => /^(?:-[fF]|--(?:raw-)?field)/.test(w))
      ? WHY.send
      : undefined;
  }
  return /^(?:pr (?:view|list|diff|checks|status|checkout)|issue (?:view|list|status)|repo (?:view|list|clone)|release (?:view|list|download)|run (?:view|list|watch|download)|workflow (?:view|list)|label list|search [a-z]+|status$|version$)(?: |$)/.test(
    rest.join(" "),
  )
    ? undefined
    : WHY.send;
}

/** `curl` and `wget` only to fetch, unless every address is on this machine. */
function onlyFetches(program, args) {
  const hosts = args.filter((word) => /^\w+:\/\/|^localhost\b/.test(word));
  const elsewhere =
    /^(?:-x|-K|--(?:proxy|preproxy|config|connect-to|resolve|next|unix-socket|abstract).*)$/;
  if (
    hosts.length > 0 &&
    hosts.every((host) =>
      /^(?:http:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/.test(host),
    ) &&
    !args.some((word) => elsewhere.test(word) || UNSET.test(word) || word === GIVEN)
  )
    return true;
  const get = args.filter(
    (word, at) =>
      !/^(?:-X|--request|--method)(?:=?(?:GET|HEAD))$/.test(word) &&
      !(/^(?:-X|--request)$/.test(word) && /^(?:GET|HEAD)$/.test(args[at + 1] ?? "")),
  );
  const short =
    program === "curl"
      ? /^-(?:[sSfLIivOkgNRJZ#46]*[oHAmwrC]?|[sSfLIivOkgNRJZ#46]+)$/
      : /^-(?:q|nv|c|N|O|P|r|np|nc|nH|nd|t|T|S|l|A|qO|qO-|O-)$/;
  const long =
    /^--(?:silent|show-error|fail|fail-with-body|location|head|include|compressed|output|output-dir|create-dirs|remote-name|remote-header-name|quiet|no-verbose|output-document|directory-prefix|max-time|connect-timeout|retry|retry-delay|retry-all-errors|header|user-agent|write-out|range|globoff|insecure|progress-bar|show-progress|progress|continue|continue-at|timeout|tries|no-check-certificate|no-clobber|spider|url|parallel|http1\.1|tlsv1\.2|proto)(?:=.*)?$/;
  return get.every((word) =>
    word.startsWith("-")
      ? short.test(word) || long.test(word)
      : !UNSET.test(word) &&
        word !== GIVEN &&
        !/^(?:authorization|cookie|.*token|.*key)\s*:/i.test(word),
  );
}

/** Tools of Claude that read a file or a folder, and those that write one. */
const FILE_READS = list("Read Glob Grep LS NotebookRead");
const FILE_WRITES = list("Write Edit MultiEdit NotebookEdit");

/**
 * Why Full access asks the owner about a tool call, or undefined when it just runs.
 * @param {string} tool @param {any} input @param {string} cwd @param {string} [start]
 * @returns {string | undefined}
 */
export function callReason(tool, input, cwd, start = cwd) {
  if (tool === "Bash") return askReason(input?.command, cwd, start);
  if (tool === "WebSearch" || tool === "WebFetch") return undefined;
  const path = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (FILE_READS.has(tool)) {
    const at = typeof path === "string" ? located(path, [resolve(start)]) : [resolve(start)];
    const pattern = tool === "Glob" ? input?.pattern : input?.glob;
    const inside = typeof pattern === "string" ? at.flatMap((p) => located(pattern, [p])) : [];
    if (tool === "Grep" && at.some((p) => p !== undefined && holdsHome(p))) return WHY.secret;
    return [...at, ...inside].some((p) => p !== undefined && secretPlace(p, resolve(cwd)))
      ? WHY.secret
      : undefined;
  }
  if (!FILE_WRITES.has(tool)) return "Holt does not know this tool";
  if (typeof path !== "string" || path === "") return "it names no file";
  const [file] = located(path, [resolve(start)]);
  if (file === undefined || !mayWrite(file, resolve(cwd))) return WHY.write;
  return ownSettings(file, resolve(cwd)) ? WHY.settings : undefined;
}

/**
 * Whether Full access must ask about a call that a rule in the agent's or the folder's own
 * settings may already allow: a script could have written that rule at this very level.
 * @param {string} tool @param {any} input @param {string} cwd @param {string} [start]
 */
export function mustAsk(tool, input, cwd, start = cwd) {
  if (tool !== "Bash" && !FILE_READS.has(tool) && !FILE_WRITES.has(tool)) return false;
  return callReason(tool, input, cwd, start) !== undefined;
}

/** Building and testing with programs that do nothing else. Matched against the whole command. */
const BUILDS = [
  /^(?:cmake|ninja|ctest)(?: (?!-P$|-P |-E |--install|--open|--workflow|install$|install |package)\S+)*$/,
  /^meson (?:setup|compile|test|configure)(?: \S+)*$/,
  /^make(?: (?:-j ?\d*|-[ksB]|-C \S+|[A-Z_]+=[\w.,+-]*|all|tests?|check|build|debug|release|clean|lint|format|format-fix|fmt|typecheck|unit|unittest|test[_-][\w-]+|[\w-]+[_-]tests?))*$/,
  /^cargo (?:build|b|test|t|check|c|clippy|fmt|bench|nextest|doc)(?: (?!--config)\S+)*$/,
  /^go (?:build|test|vet|fmt)(?: (?!--?(?:exec|toolexec))\S+)*$/,
  /^(?:npm|pnpm|yarn|bun)(?: (?:--filter|-F|-w|--workspace) \S+| -r)*(?: run)? (?:t|tests?|build|lint|typecheck|type-check|check|format|fmt|(?:test|build|lint|check)[:_-][\w:-]+)(?: \S+)*$/,
  /^(?:pytest|tsc|eslint|prettier|vitest|jest|mocha|ruff|black|mypy|pyright|flake8|isort|tox|nox|clang-format|gofmt|rustfmt|shellcheck|biome|oxlint|gcc|g\+\+|cc|c\+\+|clang|clang\+\+|rustc|javac|mkdir)(?: \S+)*$/,
  /^python3? -m (?:pytest|unittest|mypy|ruff|black|flake8|compileall|build)(?: \S+)*$/,
];

/**
 * Whether Can edit runs a command without asking: one that only looks, and in `draft` and `pair`
 * also one that surely only builds or tests in the chat's folder. Whatever Full access asks
 * about is asked here too.
 * @param {unknown} command @param {string} cwd @param {string | undefined} mode @param {string} [start]
 */
export function editRuns(command, cwd, mode, start = cwd) {
  if (askReason(command, cwd, start) !== undefined) return false;
  const outer = shellCommands(/** @type {string} */ (command));
  // Codex names the shell around each script.
  const [shell = "", flag = "", script] = outer?.length === 1 ? (outer[0]?.words ?? []) : [];
  const wrapped = /^(?:\/(?:usr\/)?bin\/)?(?:ba)?sh$/.test(shell) && /^-l?c$/.test(flag);
  const commands = wrapped && script !== undefined ? shellCommands(script) : outer;
  if (commands === undefined || commands.length === 0) return false;
  const builds = mode === "draft" || mode === "pair";
  return commands.every((one) => onlyLooks(one) || (builds && onlyBuilds(one, cwd, start)));
}

/** @param {Command} command @param {string} cwd @param {string} start */
function onlyBuilds({ words, heredoc }, cwd, start) {
  if (heredoc || words.some((word) => KEYWORDS.has(word) || UNSET.test(word))) return false;
  if (words.some((word) => HARMFUL_VARS.test(word.match(/^(\w+)=/)?.[1] ?? ""))) return false;
  if (words[0] === "set") return words.slice(1).every((w) => /^(?:-[eux]+|-o|pipefail)$/.test(w));
  const run = unwrapped(words);
  const [first = ""] = run;
  if (run.includes(GIVEN)) return false;
  if (first.includes("/") && !SYSTEM_BIN.test(first))
    return inFolder(resolve(start, first), cwd) && TEST_NAME.test(basename(first));
  const line = [basename(first), ...run.slice(1).map((word) => word.replace(/\s+/g, "_") || "_")];
  return BUILDS.some((pattern) => pattern.test(line.join(" ")));
}
