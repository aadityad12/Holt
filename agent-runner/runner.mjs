#!/usr/bin/node
/**
 * The chat runner. Installed root-owned as /usr/local/libexec/holt/agent-chat-runner and
 * started as `agent` by agent-chat-broker (holt-chat.service), which holds Holt's pipes: Holt's
 * `agentctl chat-start` relays them to the broker over a private socket. The runner has Holt's
 * lines on its stdin and writes its events to its stdout.
 *
 * It drives the unmodified `claude` CLI in its streaming JSON mode (docs/decisions/chat-auth.md)
 * and holds no SDK, no credential and no dependency: Node's built-ins only. The first stdin line
 * is its startup config, `{"mode","command","args","env"}`; no prompt is ever an argument.
 * Later lines are `user_message`, `permission_response` and `cancel`. Each stdout line is one
 * normalized event (shared/src/events.ts). An event type it does not know is logged and skipped.
 * One more line is not an event of the chat: `permission_cancelled {id}`, printed when claude
 * withdraws a request for permission (`control_cancel_request`), so Holt closes it too.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const MODES = ["draft", "pair", "own"];
const ENV_KEY = /^(?:OSS_[A-Z0-9_]+|HOLT_SESSION_ID|HOLT_SESSION_TOKEN)$/;
const COMMAND = /^(?:claude|\/[A-Za-z0-9_./-]*\/claude)$/;
const CAP = 65536;
const GRACE_MS = 500;
// The last of claude's standard error that is kept, to say why it failed.
const STDERR_KEEP = 1024;
// Flags that decide permissions or the I/O format: only this file may set them.
const OWNED =
  /^(?:-p|--print|--input-format|--output-format|--permission-mode|--permission-prompts|--permission-prompt-tool|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--allowed-?[tT]ools|--disallowed-?[tT]ools|--tools|--settings|--bare|--setting-sources)(?:=|$)/;

/** Why the config is refused, or undefined. */
export function refusal(config) {
  if (typeof config !== "object" || config === null) return "the config is not an object";
  if (!MODES.includes(config.mode)) return "unknown mode";
  if (
    typeof config.command !== "string" ||
    !COMMAND.test(config.command) ||
    config.command.split("/").includes("..")
  )
    return "not the claude CLI";
  const args = config.args ?? [];
  if (!Array.isArray(args) || args.length > 64 || args.some((a) => typeof a !== "string")) {
    return "args must be a list of text";
  }
  const bad = args.find((a) => OWNED.test(a) || /^-[^-]*p/.test(a) || a === "bypassPermissions");
  if (bad !== undefined) return `the flag ${bad.slice(0, 40)} is not allowed in a chat`;
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!ENV_KEY.test(key) || typeof value !== "string" || value.length > 4096) {
      return `the variable ${key.slice(0, 40)} is not allowed`;
    }
  }
  if (process.env.HOLT_SESSION_ID && config.env?.HOLT_SESSION_ID !== process.env.HOLT_SESSION_ID)
    return "session id mismatch";
  return undefined;
}

/**
 * The claude arguments of a mode. Every mode asks the host (Holt, and through it the owner's
 * phone) for what its permission mode does not already allow, and nothing is ever answered
 * on the owner's behalf. `draft` accepts file edits and asks for the rest; `pair` and `own`
 * ask for everything; `own` also loses its write tools.
 */
export function buildArgs(config) {
  const args = [
    "--print",
    "--input-format=stream-json",
    "--output-format=stream-json",
    "--verbose",
  ];
  args.push("--permission-mode", config.mode === "draft" ? "acceptEdits" : "manual");
  args.push("--permission-prompts", "host", "--permission-prompt-tool", "stdio");
  if (config.mode === "own") args.push("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit");
  return [...args, ...(config.args ?? [])];
}

const cap = (text) => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
const plain = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
const textOf = (content) =>
  Array.isArray(content)
    ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    : plain(content);
const lines = (text, mark) => (text ?? "").split("\n").map((l) => mark + l);

/** A unified-diff-shaped text for the tools that edit; undefined for the others. */
function diffOf(name, input) {
  if (!input || typeof input !== "object") return undefined;
  if (name === "Write" && typeof input?.content === "string") {
    return cap(
      [`--- /dev/null`, `+++ ${input.file_path}`, ...lines(input.content, "+")].join("\n"),
    );
  }
  const edits = name === "MultiEdit" ? input?.edits : name === "Edit" ? [input] : undefined;
  if (!Array.isArray(edits)) return undefined;
  const body = edits.flatMap((e) => [
    "@@",
    ...lines(e?.old_string, "-"),
    ...lines(e?.new_string, "+"),
  ]);
  return cap([`--- ${input.file_path}`, `+++ ${input.file_path}`, ...body].join("\n"));
}

/** The path an edit, write or read is about, or undefined. */
function pathOf(input) {
  if (!input || typeof input !== "object") return undefined;
  for (const key of ["file_path", "path", "notebook_path"]) {
    if (typeof input[key] === "string" && input[key] !== "") return input[key];
  }
  return undefined;
}

/** What the owner is shown of a request: the command, the path and the diff, when there are any. */
function displayOf(name, input) {
  const shown = {};
  if (input && typeof input === "object" && typeof input.command === "string") {
    shown.command = cap(input.command);
  }
  const file = pathOf(input);
  if (file !== undefined) shown.file_path = cap(file);
  const diff = diffOf(name, input);
  if (diff !== undefined) shown.diff = diff;
  return shown;
}

/** Events for one JSON line of claude's output. `pending` holds permission requests by id. */
export function mapLine(msg, pending) {
  const content = msg?.message?.content;
  if (msg?.type === "assistant" && Array.isArray(content)) {
    return content.flatMap(
      /** @returns {object[]} */ (b) => {
        if (b.type === "text" && b.text) return [{ type: "assistant_text", text: b.text }];
        if (b.type === "thinking" && b.thinking)
          return [{ type: "assistant_thinking_summary", summary: b.thinking }];
        if (b.type !== "tool_use") return [];
        const diff = diffOf(b.name, b.input);
        const event = {
          type: "tool_use",
          id: b.id,
          name: b.name,
          input_summary: cap(plain(b.input)),
        };
        return [diff === undefined ? event : { ...event, diff }];
      },
    );
  }
  if (msg?.type === "user" && Array.isArray(content)) {
    return content
      .filter((b) => b.type === "tool_result")
      .map((b) => ({
        type: "tool_result",
        id: b.tool_use_id,
        ok: b.is_error !== true,
        output_summary: cap(textOf(b.content)),
      }));
  }
  if (msg?.type === "result") {
    pending.clear();
    const failed =
      msg.is_error === true
        ? [{ type: "error", message: cap(plain(msg.result ?? msg.subtype)) }]
        : [];
    const cost = typeof msg.total_cost_usd === "number" ? { cost: msg.total_cost_usd } : {};
    return [
      ...failed,
      { type: "status", state: "idle" },
      { type: "result", ...cost, duration: msg.duration_ms ?? 0, turns: msg.num_turns ?? 0 },
    ];
  }
  if (msg?.type === "control_request" && msg.request?.subtype === "can_use_tool") {
    pending.set(msg.request_id, msg.request.input ?? {});
    const ask = {
      type: "permission_request",
      id: msg.request_id,
      tool: msg.request.tool_name,
      input_summary: cap(plain(msg.request.input)),
      ...displayOf(msg.request.tool_name, msg.request.input),
    };
    return [ask, { type: "status", state: "waiting" }];
  }
  // claude withdrew a request it had asked (the turn was interrupted, or the tool call is no
  // longer wanted): no answer can reach it now, so Holt is told to close the request.
  if (msg?.type === "control_cancel_request") {
    if (typeof msg.request_id === "string" && pending.delete(msg.request_id)) {
      return [{ type: "permission_cancelled", id: msg.request_id }];
    }
    return [];
  }
  if (msg?.type === "system") return [];
  return undefined; // not one we know
}

/** What claude is sent for a line from Holt, or undefined. */
export function toClaude(msg, pending, count) {
  if (msg?.type === "user_message" && typeof msg.text === "string") {
    return { type: "user", message: { role: "user", content: msg.text } };
  }
  if (msg?.type === "cancel") {
    pending.clear();
    return {
      type: "control_request",
      request_id: `holt-cancel-${count}`,
      request: { subtype: "interrupt" },
    };
  }
  if (msg?.type === "permission_response" && pending.has(msg.id)) {
    const input = pending.get(msg.id);
    pending.delete(msg.id);
    const answer =
      msg.allow === true
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: String(msg.message ?? "Denied by the owner").slice(0, 500) };
    return {
      type: "control_response",
      response: { subtype: "success", request_id: msg.id, response: answer },
    };
  }
  return undefined;
}

/** One short line of plain text from the stderr tail; a cut start loses its partial first word. */
export const compactTail = (text, cut = false) =>
  (cut ? text.replace(/^\S+/, "") : text)
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .trim();

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const die = (message) => {
  emit({ type: "error", message });
  emit({ type: "status", state: "error" });
  process.exit(2);
};

function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let child;
  const brokered = process.env.HOLT_CHAT_BROKER === "1";
  let sent = 0;
  let spawned = false;
  let workingBeforeSpawn = false;
  const pending = new Map();
  input.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.type === "shutdown") {
      shutdown();
      return;
    }
    if (child === undefined) {
      const why = refusal(msg);
      if (why !== undefined) die(why);
      const env = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        LANG: "C.UTF-8",
        DISABLE_AUTOUPDATER: "1",
        ...msg.env,
      };
      child = spawn(msg.command, buildArgs(msg), {
        cwd: process.cwd(),
        env,
        detached: !brokered,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("error", (error) =>
        die(
          `the claude CLI could not be started: ${/** @type {NodeJS.ErrnoException} */ (error).code ?? "error"}`,
        ),
      );
      // Only a tail is kept, for a failed exit; Holt redacts it before it is stored or sent.
      let stderrTail = "";
      let stderrCut = false;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        const all = stderrTail + chunk;
        stderrCut ||= all.length > STDERR_KEEP;
        stderrTail = all.slice(-STDERR_KEEP);
      });
      child.once("spawn", () => {
        spawned = true;
        emit({ type: "status", state: "idle" });
        if (workingBeforeSpawn) emit({ type: "status", state: "working" });
      });
      child.stdin.on("error", () => undefined);
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (text) => {
        let out;
        try {
          out = JSON.parse(text);
        } catch {
          return;
        }
        const events = mapLine(out, pending);
        if (events === undefined)
          console.error(`skipped an event of type ${String(out?.type).slice(0, 40)}`);
        else events.forEach(emit);
      });
      child.on("close", (code) => {
        const detail = compactTail(stderrTail, stderrCut);
        emit(
          code === 0 || code === null
            ? { type: "status", state: "ended" }
            : {
                type: "error",
                message: `the claude CLI exited with status ${code}${detail === "" ? "" : `: ${detail}`}`,
              },
        );
        if (code !== 0 && code !== null) emit({ type: "status", state: "error" });
        input.close();
        process.exit(0);
      });
      return;
    }
    sent += 1;
    const out = toClaude(msg, pending, sent);
    if (out === undefined) return;
    child.stdin.write(`${JSON.stringify(out)}\n`);
    if (out.type !== "control_request") {
      if (spawned) emit({ type: "status", state: "working" });
      else workingBeforeSpawn = true;
    }
  });
  // Standalone, the CLI leads a group of its own (`detached`). Brokered, the broker made this
  // runner the leader of a group the CLI shares and ends it all; the runner signals the CLI only.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (child === undefined) process.exit(0);
    child.stdin.end();
    const signal = (name) => {
      try {
        if (brokered) child.kill(name);
        else if (child.pid) process.kill(-child.pid, name);
      } catch {
        /* Process group is already gone. */
      }
    };
    setTimeout(() => signal("SIGTERM"), GRACE_MS);
    setTimeout(() => signal("SIGKILL"), GRACE_MS + 2000);
    setTimeout(() => process.exit(0), GRACE_MS + 3000);
  };
  input.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
