/**
 * What the chat runner's parts share (runner.mjs, chat-claude.mjs, chat-codex.mjs, chat-gemini.mjs):
 * the allowlists of a model choice, the permission levels and small text helpers.
 * Installed root-owned beside the runner; Node's built-ins only.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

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
 * anything else the config says. `agy` is the official Antigravity CLI for Gemini.
 * @param {unknown} command @returns {"claude" | "codex" | "gemini" | undefined}
 */
export function kindOf(command) {
  if (typeof command !== "string" || command.split("/").includes("..")) return undefined;
  const found = command.match(/^(?:\/[A-Za-z0-9_./-]*\/)?(claude|codex|agy)$/);
  const bin = found?.[1];
  if (bin === "agy") return "gemini";
  return /** @type {"claude" | "codex" | undefined} */ (bin);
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

const TOOL_NAME_RE = /^[a-z][a-z_]{0,39}$/;

/** Why Holt's own tools for the agent cannot be offered, or undefined. @param {unknown} tools */
export function toolsProblem(tools) {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools) || tools.length === 0 || tools.length > 8) return "bad list of tools";
  const names = new Set();
  for (const tool of tools) {
    const schema = tool?.inputSchema;
    if (
      typeof tool?.name !== "string" ||
      !TOOL_NAME_RE.test(tool.name) ||
      names.has(tool.name) ||
      typeof tool.description !== "string" ||
      tool.description.length > 4000 ||
      typeof schema !== "object" ||
      schema === null ||
      Array.isArray(schema)
    )
      return "bad tool";
    names.add(tool.name);
  }
  return undefined;
}

export const cap = (text) => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
export const plain = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/** One diff text of a patch's changes, as the chat and the approval card show it. */
export function diffOfChanges(changes) {
  const parts = changes.map((change) => {
    const path = plain(change?.path);
    const body = plain(change?.diff ?? "").replace(/\n$/, "");
    const kind = change?.kind?.type;
    const marked = (mark) => body.split("\n").map((line) => mark + line);
    if (kind === "add") return ["--- /dev/null", `+++ ${path}`, ...marked("+")].join("\n");
    if (kind === "delete") return [`--- ${path}`, "+++ /dev/null", ...marked("-")].join("\n");
    const moved = change?.kind?.move_path;
    return [`--- ${path}`, `+++ ${moved ?? path}`, body].join("\n");
  });
  return cap(parts.join("\n"));
}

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
export function printed(command) {
  if (command === "pwd" || command === "git rev-parse --show-toplevel") return "${PWD}";
  const temporary = /^mktemp(?: -[dqu]*t [\w.-]+| -[dqu]+| \/(?:var\/)?tmp\/[\w.-]+)*$/.test(
    command,
  );
  return temporary ? "/tmp/mktemp" : undefined;
}

/**
 * `/bin/bash -c script` as the script, for the guard to judge and the owner to read. Only when
 * the quoting can be undone exactly; anything else stays as Codex has it.
 */
export function readableCommand(command) {
  const [start] = command.match(/^(?:\/usr)?(?:\/bin\/)?(?:bash|sh) -l?c (?=.)/s) ?? [];
  if (start === undefined) return command;
  // The parts of one word in which the outer shell fills nothing in.
  const parts = /'([^']*)'|"((?:[^"\\$`]|\\["\\$`])*)"|\\([^\n])|([A-Za-z0-9_@%+=:,./-]+)/gy;
  let read = start.length;
  let script = "";
  for (const [all, single, double, escaped, bare] of command.slice(read).matchAll(parts)) {
    read += all.length;
    script += single ?? double?.replace(/\\(.)/gs, "$1") ?? escaped ?? bare;
  }
  return read === command.length ? script : command;
}

/** The longest script that is read. A longer one is put to the owner. */
export const MAX_SCRIPT = 30_000;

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

export const list = (text) => new Set(text.trim().split(/\s+/));

/** Commands that only show something, whatever their arguments but the ones named below. */
export const LOOKS = list(
  "ls cat head tail grep egrep fgrep rg wc pwd echo printf which file stat du df diff cmp cut tr uniq nl basename dirname realpath readlink true false test [ sort find tree jq date column",
);
const LOOK_FLAGS_NOT =
  /^(?:-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fprint0|fls|o.*)|--(?:output|pre|compress-program|files0-from|ext-diff|textconv|open-files-in-pager|set|compile).*)$/;
export const GIT_LOOKS = list(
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
export function gitLooks([sub = "", ...rest]) {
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
export function onlyLooks({ words, targets, heredoc }) {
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

/**
 * Kills what the commands of a Codex chat left running. Codex 0.172.0 does not end a sandboxed
 * command on an interrupt or as it exits: the command sits in a group and pid namespace of its
 * own, out of reach of the broker's. Each one inherits `mark` in its environment.
 * @param {string} mark @param {number} [keepGroup] Processes of this group are spared.
 */
export function killStrays(mark, keepGroup) {
  const wanted = `HOLT_CHAT_MARK=${mark}`;
  let killed = 0;
  let pids;
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return 0;
  }
  for (const name of pids) {
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(wanted)) continue;
      if (keepGroup !== undefined && groupOf(pid) === keepGroup) continue;
      process.kill(pid, "SIGKILL");
      killed += 1;
    } catch {
      /* Gone already, or not ours to read. */
    }
  }
  return killed;
}

/** The process group of a process, from `/proc/<pid>/stat` (its name may hold spaces). */
export function groupOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
}
