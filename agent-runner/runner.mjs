#!/usr/bin/node
/**
 * The chat runner. Installed root-owned as /usr/local/libexec/holt/agent-chat-runner and
 * started as `agent` by agent-chat-broker (holt-chat.service), which holds Holt's pipes: Holt's
 * `agentctl chat-start` relays them to the broker over a private socket. The runner has Holt's
 * lines on its stdin and writes its events to its stdout.
 *
 * It drives the unmodified `claude` CLI in its streaming JSON mode (docs/decisions/chat-auth.md)
 * and holds no SDK, no credential and no dependency: Node's built-ins only. The first stdin line
 * is its startup config, `{"mode","command","args","env","provider?","model?","effort?"}`; no
 * prompt is ever an argument. Later lines are `user_message`, `permission_response`, `cancel`,
 * `initialize`, `set_model_choice`, and `shutdown`. Each stdout line is one normalized event
 * (shared/src/events.ts) or one internal control line (`permission_cancelled`, `assistant_delta`,
 * `models`, `model_applied`, `model_rejected`). An unknown event type is logged and skipped.
 *
 * A model or effort change is asked of the running CLI (`set_model`, `apply_flag_settings`). Only
 * a CLI that cannot do that is restarted with `--resume`, between turns, to keep the conversation.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const MODES = ["draft", "pair", "own"];
export const PROVIDERS = ["claude"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// The same pattern as CHAT_MODEL_RE (shared/src/events.ts): never a dash first, one known suffix.
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\[1m\])?$/;
export const RESUME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

const ENV_KEY = /^(?:OSS_[A-Z0-9_]+|HOLT_SESSION_ID|HOLT_SESSION_TOKEN)$/;
const COMMAND = /^(?:claude|\/[A-Za-z0-9_./-]*\/claude)$/;
const CAP = 65536;
const GRACE_MS = 500;
/** A control request the CLI has not answered by then counts as one it cannot do. */
const CONTROL_TIMEOUT_MS = 20_000;
const STDERR_KEEP = 1024;
// Flags that decide permissions, session identity or the I/O format: only this file may set them.
const OWNED =
  /^(?:-p|-r|-c|--print|--resume|--continue|--fork-session|--session-id|--include-partial-messages|--input-format|--output-format|--permission-mode|--permission-prompts|--permission-prompt-tool|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--allowed-?[tT]ools|--disallowed-?[tT]ools|--tools|--settings|--bare|--setting-sources)(?:=|$)/;

/** @param {any} choice @param {boolean} [requireModel] */
export function validateChoice(choice, requireModel = false) {
  if (typeof choice !== "object" || choice === null) return "choice is not an object";
  if (
    choice.provider !== undefined &&
    (typeof choice.provider !== "string" || !PROVIDERS.includes(choice.provider))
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

/** Why the config is refused, or undefined. @param {any} config */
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
  if (!Array.isArray(args) || args.length > 64 || args.some((a) => typeof a !== "string"))
    return "args must be a list of text";
  const bad = args.find((a) => OWNED.test(a) || /^-[^-]*[pr]/.test(a) || a === "bypassPermissions");
  if (bad !== undefined) return `the flag ${bad.slice(0, 40)} is not allowed in a chat`;
  const choiceWhy = validateChoice(config, false);
  if (choiceWhy !== undefined) return choiceWhy;
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!ENV_KEY.test(key) || typeof value !== "string" || value.length > 4096)
      return `the variable ${key.slice(0, 40)} is not allowed`;
  }
  if (process.env.HOLT_SESSION_ID && config.env?.HOLT_SESSION_ID !== process.env.HOLT_SESSION_ID)
    return "session id mismatch";
  return undefined;
}

/** The provider's arguments without `flag` and its value. @param {readonly string[]} args */
function withoutFlag(args, flag) {
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = /** @type {string} */ (args[i]);
    if (a === flag) i += 1;
    else if (!a.startsWith(`${flag}=`)) out.push(a);
  }
  return out;
}

/**
 * The claude arguments of a mode. Every mode asks the host (Holt, and through it the owner's
 * phone) for what its permission mode does not already allow, and nothing is ever answered
 * on the owner's behalf.
 *
 * `run.model` and `run.effort` default to the config's. Undefined keeps what the provider's
 * arguments say, null passes no flag at all, and a value replaces the provider's.
 * @param {any} config
 * @param {{ model?: string | null; effort?: string | null; resume?: string }} [run]
 */
export function buildArgs(config, run = {}) {
  const args = [
    "--print",
    "--input-format=stream-json",
    "--output-format=stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    config.mode === "draft" ? "acceptEdits" : "manual",
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    "stdio",
  ];
  if (config.mode === "own") args.push("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit");
  const model = "model" in run ? run.model : config.model;
  const effort = "effort" in run ? run.effort : config.effort;
  let extra = config.args ?? [];
  if (model !== undefined) extra = withoutFlag(extra, "--model");
  if (effort !== undefined) extra = withoutFlag(extra, "--effort");
  args.push(...extra);
  if (run.resume !== undefined && RESUME_ID_RE.test(run.resume)) args.push("--resume", run.resume);
  // `default` is the CLI's recommended model only when set on the running CLI; `--model default`
  // starts the account's launch model instead. The runner sends `set_model` for it.
  if (typeof model === "string" && model !== "default" && MODEL_RE.test(model))
    args.push("--model", model);
  if (typeof effort === "string" && EFFORTS.includes(effort)) args.push("--effort", effort);
  return args;
}

const cap = (text) => (text.length > CAP ? `${text.slice(0, CAP)}…` : text);
const plain = (value) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
const textOf = (content) =>
  Array.isArray(content)
    ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    : plain(content);
const lines = (text, mark) => (text ?? "").split("\n").map((l) => mark + l);

function diffOf(name, input) {
  if (!input || typeof input !== "object") return undefined;
  if (name === "Write" && typeof input?.content === "string")
    return cap(
      [`--- /dev/null`, `+++ ${input.file_path}`, ...lines(input.content, "+")].join("\n"),
    );
  const edits = name === "MultiEdit" ? input?.edits : name === "Edit" ? [input] : undefined;
  if (!Array.isArray(edits)) return undefined;
  const body = edits.flatMap((e) => [
    "@@",
    ...lines(e?.old_string, "-"),
    ...lines(e?.new_string, "+"),
  ]);
  return cap([`--- ${input.file_path}`, `+++ ${input.file_path}`, ...body].join("\n"));
}

function pathOf(input) {
  if (!input || typeof input !== "object") return undefined;
  for (const key of ["file_path", "path", "notebook_path"]) {
    if (typeof input[key] === "string" && input[key] !== "") return input[key];
  }
  return undefined;
}

function displayOf(name, input) {
  const shown = {};
  if (input && typeof input === "object" && typeof input.command === "string")
    shown.command = cap(input.command);
  const file = pathOf(input);
  if (file !== undefined) shown.file_path = cap(file);
  const diff = diffOf(name, input);
  if (diff !== undefined) shown.diff = diff;
  return shown;
}

/** Normalizes the `models` array from claude's `initialize` response. @param {unknown} rawModels */
export function parseCliModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  /** @type {object[]} */
  const out = [];
  for (const e of rawModels) {
    if (
      typeof e !== "object" ||
      e === null ||
      typeof e.value !== "string" ||
      !MODEL_RE.test(e.value)
    )
      continue;
    const display_name =
      typeof e.displayName === "string" && e.displayName.trim() !== ""
        ? e.displayName.trim().slice(0, 120)
        : e.value;
    const description =
      typeof e.description === "string" && e.description.trim() !== ""
        ? e.description.trim().slice(0, 300)
        : undefined;
    const resolved_model =
      typeof e.resolvedModel === "string" && MODEL_RE.test(e.resolvedModel)
        ? e.resolvedModel
        : undefined;
    const supported_efforts =
      e.supportsEffort === true && Array.isArray(e.supportedEffortLevels)
        ? e.supportedEffortLevels.filter(
            (/** @type {unknown} */ l) => typeof l === "string" && EFFORTS.includes(l),
          )
        : [];
    out.push({
      id: e.value,
      display_name,
      ...(description === undefined ? {} : { description }),
      ...(resolved_model === undefined ? {} : { resolved_model }),
      // Aliases (`opus`, `sonnet`) are the current models; a pinned `claude-…` id is an
      // older one, which the picker keeps under "More models".
      ...(e.overflow === true || e.value.startsWith("claude-") ? { overflow: true } : {}),
      supported_efforts,
    });
  }
  return out;
}

/**
 * Events for one JSON line of claude's output. `pending` holds permission requests by id.
 * `state` carries the model that is answering, the conversation's id and whether the owner
 * stopped the turn.
 * @param {any} msg @param {Map<string, any>} pending
 * @param {{ currentModel?: string; resumeId?: string; interrupted?: boolean }} [state]
 */
export function mapLine(msg, pending, state = {}) {
  // A subagent's own words and model are not the answer: only its tool calls are shown.
  const sub = typeof msg?.parent_tool_use_id === "string";
  if (msg?.type === "stream_event") {
    const ev = msg.event;
    if (sub) return [];
    if (ev?.type === "message_start" && MODEL_RE.test(ev.message?.model ?? ""))
      state.currentModel = ev.message.model;
    const delta = ev?.type === "content_block_delta" ? ev.delta : undefined;
    return delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== ""
      ? [{ type: "assistant_delta", text: delta.text }]
      : [];
  }
  const content = msg?.message?.content;
  if (msg?.type === "assistant" && Array.isArray(content)) {
    let model = state.currentModel;
    if (!sub && MODEL_RE.test(msg.message.model ?? "")) {
      model = msg.message.model;
      state.currentModel = model;
    }
    return content.flatMap(
      /** @returns {object[]} */ (b) => {
        if (b.type === "text" && b.text && !sub)
          return [{ type: "assistant_text", text: b.text, ...(model ? { model } : {}) }];
        if (b.type === "thinking" && b.thinking && !sub)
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
  if (msg?.type === "user") {
    // A string is the CLI echoing a command of its own (`Set model to …`): nothing to show.
    if (!Array.isArray(content)) return [];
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
    // A turn the owner stopped is not a failure.
    const stopped = state.interrupted || String(msg.terminal_reason).startsWith("aborted");
    state.interrupted = false;
    const failed =
      msg.is_error === true && !stopped
        ? [{ type: "error", message: cap(plain(msg.result ?? msg.subtype)) }]
        : [];
    const cost = typeof msg.total_cost_usd === "number" ? { cost: msg.total_cost_usd } : {};
    const model = state.currentModel;
    return [
      ...failed,
      { type: "status", state: "idle" },
      {
        type: "result",
        ...cost,
        duration: msg.duration_ms ?? 0,
        turns: msg.num_turns ?? 0,
        ...(model ? { model } : {}),
      },
    ];
  }
  if (msg?.type === "control_request" && msg.request?.subtype === "can_use_tool") {
    pending.set(msg.request_id, msg.request.input ?? {});
    return [
      {
        type: "permission_request",
        id: msg.request_id,
        tool: msg.request.tool_name,
        input_summary: cap(plain(msg.request.input)),
        ...displayOf(msg.request.tool_name, msg.request.input),
      },
      { type: "status", state: "waiting" },
    ];
  }
  // The CLI withdraws a request it no longer wants answered (the turn was interrupted, say).
  if (msg?.type === "control_cancel_request") {
    return typeof msg.request_id === "string" && pending.delete(msg.request_id)
      ? [{ type: "permission_cancelled", id: msg.request_id }]
      : [];
  }
  if (msg?.type === "system") {
    // Printed as each turn begins: from then on the conversation is on disk and can be resumed.
    if (msg.subtype === "init" && RESUME_ID_RE.test(msg.session_id ?? ""))
      state.resumeId = msg.session_id;
    return [];
  }
  // Answers to the runner's own requests are handled before this; a late one is nothing.
  if (msg?.type === "control_response") return [];
  return undefined; // not one we know
}

/** What claude is sent for a line from Holt, or undefined. */
export function toClaude(msg, pending, count) {
  if (msg?.type === "user_message" && typeof msg.text === "string")
    return { type: "user", message: { role: "user", content: msg.text } };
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
  const brokered = process.env.HOLT_CHAT_BROKER === "1";
  const pending = new Map();
  /** @type {{ currentModel?: string; resumeId?: string; interrupted?: boolean }} */
  const cli = {};
  /** The CLI's control requests still unanswered, by request id. */
  const controls = new Map();
  /** Holt's lines that wait for a model change to be done. */
  const held = [];
  /** @type {any} */
  let config;
  /** @type {import("node:child_process").ChildProcessWithoutNullStreams | undefined} */
  let child;
  /** A CLI being replaced, until it is gone. */
  let retiring;
  /** What the CLI runs with: a key left out keeps the provider's own argument. */
  let applied = {};
  /**
   * The model change under way, if any.
   * @type {{ next: any; previous: any; restart?: "wanted" | "new" | "back"; why?: string } | undefined}
   */
  let change;
  let sent = 0;
  let spawned = false;
  let workingBeforeSpawn = false;
  let turn = false;
  let stopping = false;

  const signal = (proc, name) => {
    try {
      if (brokered) proc.kill(name);
      else if (proc.pid) process.kill(-proc.pid, name);
    } catch {
      /* Process group is already gone. */
    }
  };
  /** Ends a CLI: its input first, then signals if it stays. */
  const end = (proc) => {
    proc.stdin.end();
    const timers = [
      setTimeout(() => signal(proc, "SIGTERM"), GRACE_MS),
      setTimeout(() => signal(proc, "SIGKILL"), GRACE_MS + 2000),
    ];
    proc.once("close", () => timers.forEach(clearTimeout));
  };
  const write = (message) => child?.stdin.write(`${JSON.stringify(message)}\n`);

  /** Sends the CLI a control request; `done` gets its response, or an error when none comes. */
  const ask = (request, done) => {
    sent += 1;
    const id = `holt-ctl-${sent}`;
    const timer = setTimeout(() => answered(id, { subtype: "error" }), CONTROL_TIMEOUT_MS);
    timer.unref();
    controls.set(id, { done, timer });
    write({ type: "control_request", request_id: id, request });
  };
  const answered = (id, response) => {
    const waiting = controls.get(id);
    if (waiting === undefined) return false;
    controls.delete(id);
    clearTimeout(waiting.timer);
    waiting.done(response);
    return true;
  };
  const forgetControls = () => {
    for (const { timer } of controls.values()) clearTimeout(timer);
    controls.clear();
  };

  /** The change is over: `ok` when the CLI now runs `next`, else it still runs `previous`. */
  const changed = (ok, why) => {
    if (change === undefined) return;
    const { next, previous } = change;
    change = undefined;
    applied = ok ? next : previous;
    emit({
      type: ok ? "model_applied" : "model_rejected",
      provider: "claude",
      model: applied.model ?? "default",
      effort: applied.effort ?? null,
      ...(ok ? {} : { message: compactTail(why || "the CLI refused it").slice(0, 300) }),
    });
    while (change === undefined && held.length > 0) handle(held.shift());
  };

  /** Restarts the CLI for the change, once no turn is on and nothing waits for the owner. */
  const restartWhenFree = () => {
    if (change?.restart !== "wanted" || turn || pending.size > 0 || child === undefined) return;
    change.restart = "new";
    replace(change.next);
  };
  const replace = (choice) => {
    const old = /** @type {NonNullable<typeof child>} */ (child);
    child = undefined;
    retiring = old;
    forgetControls();
    // The old CLI finishes writing the conversation before the new one reads it.
    old.once("close", () => {
      retiring = undefined;
      if (!stopping) launch(choice, true);
    });
    end(old);
  };

  /** Asks the running CLI to change; restarts it only if it cannot. */
  const switchTo = (next) => {
    change = { next, previous: applied };
    const fallBack = () => {
      if (change === undefined) return;
      change.restart = "wanted";
      restartWhenFree();
    };
    ask({ subtype: "set_model", model: next.model }, (model) => {
      // A model the CLI does not have stays refused: a restart would not find it either.
      if (model.error_code === "not_found") return changed(false, model.error);
      if (model.subtype !== "success") return fallBack();
      cli.currentModel = undefined;
      // The only setting ever sent: the effort, validated, or null for the model's own.
      ask({ subtype: "apply_flag_settings", settings: { effortLevel: next.effort } }, (effort) =>
        effort.subtype === "success" ? changed(true) : fallBack(),
      );
    });
  };

  /** Starts the CLI. `again` is a restart for a model change. */
  const launch = (choice, again = false) => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      LANG: "C.UTF-8",
      DISABLE_AUTOUPDATER: "1",
      ...config.env,
    };
    const run = cli.resumeId === undefined ? choice : { ...choice, resume: cli.resumeId };
    const next = spawn(config.command, buildArgs(config, run), {
      cwd: process.cwd(),
      env,
      detached: !brokered,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = next;
    next.on("error", (error) => {
      // A CLI being replaced that cannot be signalled must not end the chat.
      if (child !== next) return;
      die(
        `the claude CLI could not be started: ${/** @type {NodeJS.ErrnoException} */ (error).code ?? "error"}`,
      );
    });
    // Only a tail is kept, for a failed exit; Holt redacts it before it is stored or sent.
    let stderrTail = "";
    let stderrCut = false;
    next.stderr.setEncoding("utf8");
    next.stderr.on("data", (chunk) => {
      const all = stderrTail + chunk;
      stderrCut ||= all.length > STDERR_KEEP;
      stderrTail = all.slice(-STDERR_KEEP);
    });
    next.stdin.on("error", () => undefined);
    // Written first, so it is in force before the first message.
    if (choice.model === "default") ask({ subtype: "set_model", model: "default" }, () => {});
    next.once("spawn", () => {
      if (again) {
        // It counts as restarted only once it answers: one that cannot resume just exits.
        ask({ subtype: "initialize" }, (ready) => {
          if (ready.subtype !== "success") return void end(next);
          changed(change?.restart === "new", change?.why);
        });
        return;
      }
      spawned = true;
      emit({ type: "status", state: "idle" });
      if (workingBeforeSpawn) emit({ type: "status", state: "working" });
    });
    createInterface({ input: next.stdout, crlfDelay: Infinity }).on("line", (text) => {
      if (child !== next) return;
      let out;
      try {
        out = JSON.parse(text);
      } catch {
        return;
      }
      if (out?.type === "control_response" && answered(out.response?.request_id, out.response))
        return;
      // Every turn begins with this, also one the CLI starts by itself.
      if (out?.type === "system" && out.subtype === "init") turn = true;
      const events = mapLine(out, pending, cli);
      if (events === undefined)
        console.error(`skipped an event of type ${String(out?.type).slice(0, 40)}`);
      else events.forEach(emit);
      if (out?.type === "result") {
        turn = false;
        restartWhenFree();
      }
    });
    next.on("close", (code) => {
      if (child !== next) return;
      const detail = compactTail(stderrTail, stderrCut);
      // A restart that did not come up goes back to what worked before, once.
      if (change?.restart === "new") {
        change.restart = "back";
        change.why = detail;
        forgetControls();
        launch(change.previous, true);
        return;
      }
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
  };

  /** One line from Holt, after the config. */
  const handle = (msg) => {
    if (msg?.type === "set_model_choice") {
      const why = validateChoice(msg, true);
      if (change !== undefined) held.push(msg);
      else if (why !== undefined) {
        change = { next: applied, previous: applied };
        changed(false, why);
      } else switchTo({ model: msg.model, effort: msg.effort ?? null });
      return;
    }
    // A message sent during a change waits, so it runs with what the owner chose. Answers
    // and Stop never wait: a turn may be asking for them.
    if (change !== undefined && msg?.type === "user_message") {
      held.push(msg);
      return;
    }
    if (msg?.type === "initialize") {
      ask({ subtype: "initialize" }, (response) => {
        const models = parseCliModels(response.response?.models);
        if (models.length > 0) emit({ type: "models", provider: "claude", models });
      });
      return;
    }
    sent += 1;
    const out = toClaude(msg, pending, sent);
    if (out === undefined || child === undefined) return;
    if (msg.type === "cancel") cli.interrupted = turn;
    write(out);
    if (out.type === "control_request") return;
    if (msg.type === "user_message") turn = true;
    if (spawned) emit({ type: "status", state: "working" });
    else workingBeforeSpawn = true;
  };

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
    if (config !== undefined) {
      handle(msg);
      return;
    }
    const why = refusal(msg);
    if (why !== undefined) die(why);
    config = msg;
    applied = {
      ...(typeof msg.model === "string" ? { model: msg.model } : {}),
      ...(typeof msg.effort === "string" ? { effort: msg.effort } : {}),
    };
    launch(applied);
  });
  // Standalone, the CLI leads a group of its own (`detached`). Brokered, the broker made this
  // runner the leader of a group the CLI shares and ends it all; the runner signals the CLI only.
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const active = child ?? retiring;
    if (active === undefined) process.exit(0);
    end(active);
    setTimeout(() => process.exit(0), GRACE_MS + 3000);
  };
  input.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
