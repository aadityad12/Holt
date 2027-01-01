/**
 * The chat runner's driver of the unmodified `claude` CLI in its streaming JSON
 * mode (docs/decisions/chat-auth.md).
 *
 * A model or effort change is asked of the running CLI (`set_model`, `apply_flag_settings`). Only
 * a CLI that cannot do that is restarted with `--resume`, between turns, to keep the conversation.
 *
 * The permission level is held in three places, so no single one has to be right: the CLI's own
 * permission mode (`set_permission_mode`, in force from the next tool call), a PreToolUse hook of
 * the control protocol, through which this driver sees every call before it runs, also one a rule
 * or a sub-agent of the repository would allow, and its answer to every request to approve.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { callReason, editRuns, mustAsk } from "./chat-commands.mjs";
import {
  askGuard,
  cap,
  compactTail,
  effectiveLevel,
  EFFORTS,
  GRACE_MS,
  GUARD,
  MODEL_RE,
  plain,
  READ_ONLY,
  readOnlyRefusal,
  RESUME_ID_RE,
  stderrTail,
  validateChoice,
  validAttachmentsDir,
} from "./chat-common.mjs";

export const NOT_SIGNED_IN =
  "Claude is not signed in on this server. Sign in once as the agent user: `sudo -u agent -i`, then `claude auth login`.";

/**
 * Whether the CLI's own words, from a failed turn or its stderr, say that it has no sign-in it can
 * use: `Not logged in · Please run /login` and `Invalid API key · …`.
 */
export const saysSignedOut = (text) =>
  /authentication_(?:failed|error)|invalid api key|please run \/login/i.test(plain(text));

/**
 * Whether the answer to `initialize` says that the CLI has nothing to sign in with. Only the kind
 * of sign-in is read. An API key or another cloud has no token either, and is one all the same.
 */
export const accountSignedOut = (account) =>
  account?.tokenSource === "none" &&
  (account.apiKeySource ?? "none") === "none" &&
  (account.apiProvider ?? "firstParty") === "firstParty";

/** A control request the CLI has not answered by then counts as one it cannot do. */
const CONTROL_TIMEOUT_MS = 20_000;
// Flags that decide permissions, session identity or the I/O format: only this file may set them.
export const OWNED =
  /^(?:-p|-r|-c|--print|--resume|--continue|--fork-session|--session-id|--include-partial-messages|--input-format|--output-format|--permission-mode|--permission-prompts|--permission-prompt-tool|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--allowed-?[tT]ools|--disallowed-?[tT]ools|--tools|--add-dir|--settings|--bare|--setting-sources)(?:=|$)/;

/** Why the arguments of `[providers.<name>]` may not go to claude, or undefined. */
export function argsProblem(args) {
  const bad = args.find((a) => OWNED.test(a) || /^-[^-]*[pr]/.test(a) || a === "bypassPermissions");
  return bad === undefined ? undefined : `the flag ${bad.slice(0, 40)} is not allowed in a chat`;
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

/** Holt's own tools reach the CLI as this MCP server. The driver is the server: nothing listens. */
const HOLT_SERVER = "holt";

/** Every tool call is put to the driver before it runs; `matcher` left out means all of them. */
const HOOKS = { PreToolUse: [{ hookCallbackIds: ["holt-level"], timeout: 60 }] };

/**
 * The folder is somebody else's repository, and what its files set up would run before any tool
 * call: hooks, MCP servers, helpers for a login, plugins, `env`. So the CLI reads settings, skills
 * and agents of the agent user only, and starts no MCP server that a file names. That leaves out
 * the folder's CLAUDE.md too, which the last flag brings back (with `MEMORY` set). Terminal
 * sessions get the same from deploy/files/agent-exec.
 */
const repositoryFlags = () => [
  "--setting-sources=user",
  "--strict-mcp-config",
  `--add-dir=${process.cwd()}`,
];
const MEMORY = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" };

/** The CLI's own mode: `pair` asks about each edit until the owner gives Full access. Never `bypassPermissions`, `auto` or `dontAsk`: every ask must reach Holt. */
export const permissionModeOf = (mode, level) =>
  (mode === "draft" && level !== "read") || (mode === "pair" && level === "full")
    ? "acceptEdits"
    : "manual";

/**
 * The claude arguments of a mode and a permission level. All of them ask the host (Holt, and
 * through it the owner's phone) for what the permission mode does not already allow. Which of
 * those the driver answers by itself is in `runsUnasked`.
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
    permissionModeOf(config.mode, effectiveLevel(config.permission, config)),
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    "stdio",
    ...repositoryFlags(),
  ];
  if (config.general === true) args.push("--disable-slash-commands");
  if (config.mode === "own") args.push("--disallowed-tools=Edit,Write,MultiEdit,NotebookEdit");
  const attachmentsDir = validAttachmentsDir(config.attachmentsDir);
  if (config.mode === "draft" && attachmentsDir !== undefined) {
    // Narrow read-only permission for this chat's private attachments folder only.
    // Double leading slash (`//`) is Claude Code's root-anchored absolute path pattern;
    // unlike `--add-dir`, it grants no write or edit access under `acceptEdits`.
    args.push("--allowedTools", `Read(/${attachmentsDir}/**)`);
  }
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
 * `state` carries the model that is answering, the conversation's id, whether the owner
 * stopped the turn and whether the CLI said in it that it is not signed in.
 * @param {any} msg @param {Map<string, any>} pending
 * @param {{ currentModel?: string; resumeId?: string; interrupted?: boolean; signedOut?: boolean }} [state]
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
    // Not the model's words but the CLI's, about a command Holt does not have. The turn's result
    // says it instead.
    if (msg.error === "authentication_failed") {
      state.signedOut = true;
      return [];
    }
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
    const why = plain(msg.result ?? msg.subtype);
    const signedOut = state.signedOut === true || saysSignedOut(why);
    state.signedOut = false;
    const failed =
      msg.is_error === true && !stopped
        ? [{ type: "error", message: signedOut ? NOT_SIGNED_IN : cap(why) }]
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

/**
 * One claude CLI for a chat. `host.emit` gets the runner's output lines; `host.gone`
 * is called when a CLI that had started ends by itself, or cannot be run at all.
 *
 * `start` with `announce` (the chat's first CLI) says `idle` as soon as the CLI
 * runs. Without it (a switch from another provider) it resolves once the CLI has
 * answered, and rejects with why it could not.
 * @param {any} config
 * @param {{ emit: (event: any) => void; gone: (end: { code?: number | null; message?: string }) => void; brokered: boolean; arena?: { answer: string; questions: (count: number) => void; stopped: () => void } }} host
 * @param {{ guard?: string }} [paths] Tests only.
 */
export function createClaudeDriver(config, host, paths = {}) {
  const { brokered } = host;
  const pending = new Map();
  /** The CLI's requests that wait for the owner or for the guard, by id. */
  const requests = new Map();
  /** Where the CLI runs each tool call of this turn, by the call's id: a `cd` of it lasts. */
  const folders = new Map();
  const tools = config.tools ?? [];
  const isHoltTool = (name) => tools.some((tool) => name === `mcp__${HOLT_SERVER}__${tool.name}`);
  /** Calls of Holt's tools that wait for their result, by Holt's id for them. */
  const toolCalls = new Map();
  /** The CLI was told of Holt's tools and has not answered yet. */
  let offering = false;
  let level = effectiveLevel(config.permission, config);
  /** Whether the CLI puts every tool call to this driver; undefined until it has said so. */
  let hooked;
  /** @type {{ currentModel?: string; resumeId?: string; interrupted?: boolean; signedOut?: boolean }} */
  const cli = {};
  /** The CLI's control requests still unanswered, by request id. */
  const controls = new Map();
  /** Holt's lines that wait for a model change to be done. */
  const held = [];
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
  /** The start of a switch that waits for the CLI to answer. */
  let starting;
  /** The CLI that is starting has no sign-in, so it is ended again. */
  let startSignedOut = false;
  const provider = typeof config.provider === "string" ? config.provider : "claude";
  const emit = (event) => host.emit(event);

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

  const reply = (id, response = {}) =>
    write({
      type: "control_response",
      response: { subtype: "success", request_id: id, response },
    });
  const refuse = (id, message) => reply(id, { behavior: "deny", message });

  /** Answers the CLI as the MCP server of Holt's tools. A call waits for Holt. */
  const serveTools = (id, message) => {
    const done = (result) =>
      reply(id, { mcp_response: { jsonrpc: "2.0", id: message?.id ?? 0, result } });
    if (message?.method === "initialize")
      return done({
        protocolVersion: message.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: HOLT_SERVER, version: "1.0.0" },
      });
    if (message?.method === "tools/list") return done({ tools });
    if (message?.method !== "tools/call") return done({});
    const answer = (text, ok) => done({ content: [{ type: "text", text }], isError: !ok });
    const { name, arguments: input } = message.params ?? {};
    if (!tools.some((tool) => tool.name === name)) return answer("There is no such tool.", false);
    const call = `tool-${randomUUID()}`;
    toolCalls.set(call, answer);
    emit({ type: "holt_tool", id: call, name, input: input ?? {} });
  };

  /** Without the hook nothing proves that a Read only chat stays one, so it ends. */
  const checkHook = () => {
    if (level !== "read" || hooked !== false) return;
    const message = "Claude did not take Holt's Read only checks, so the chat was refused.";
    if (starting === undefined) return void host.gone({ message });
    starting.reject(new Error(message));
    starting = undefined;
  };

  /** Whether the owner is asked about a request at the level in force. */
  const asksOwner = (request) => {
    if (level !== "read") return true;
    const dir = validAttachmentsDir(config.attachmentsDir);
    const file = request.input?.file_path;
    // The owner's own attachments, where the mode asks before it reads them.
    return (
      request.tool_name === "Read" &&
      dir !== undefined &&
      typeof file === "string" &&
      file.startsWith(`${dir}/`) &&
      !file.split("/").includes("..")
    );
  };

  /** Why Full access asks the owner about a request, or undefined when it does not. */
  const whyAsked = ({ tool_name: tool, input, blocked_path: held, tool_use_id: call }) =>
    callReason(tool, input, process.cwd(), folders.get(call)) ??
    // Claude may name the place it holds back on.
    (typeof held === "string" ? callReason("Read", { file_path: held }, process.cwd()) : undefined);
  const fullRuns = (request) => whyAsked(request) === undefined;

  /** Whether the level in force lets a request through without the owner. */
  const runsUnasked = (request) => {
    if (level === "full") return fullRuns(request);
    const { tool_name: tool, input, tool_use_id: call } = request;
    return (
      level === "edit" &&
      tool === "Bash" &&
      fullRuns(request) &&
      editRuns(input?.command, process.cwd(), config.mode, folders.get(call))
    );
  };

  /** Puts a request of the CLI to the owner, or answers it when the level already does. */
  const decide = async (out) => {
    const { request, request_id: id } = out;
    requests.set(id, request);
    let guardSaid;
    if (runsUnasked(request)) {
      const { ok, why } = await askGuard(paths.guard ?? GUARD, {
        hook_event_name: "PreToolUse",
        tool_name: request.tool_name,
        tool_input: request.input,
        cwd: folders.get(request.tool_use_id) ?? process.cwd(),
      });
      // Withdrawn, stopped or already refused while the guard looked.
      if (requests.get(id) !== request) return;
      if (!ok) guardSaid = why;
      if (ok && runsUnasked(request)) {
        requests.delete(id);
        reply(id, { behavior: "allow", updatedInput: request.input });
        return;
      }
    }
    if (!asksOwner(request)) {
      requests.delete(id);
      refuse(id, READ_ONLY);
      return;
    }
    const stops =
      level === "edit" && effectiveLevel("full", config) === "full" && fullRuns(request);
    mapLine(out, pending, cli)?.forEach((event) =>
      emit(
        event.type === "permission_request"
          ? {
              ...event,
              ...(stops ? { full_runs: true } : {}),
              ...(host.arena ? { why: guardSaid ?? whyAsked(request) } : {}),
            }
          : event,
      ),
    );
  };

  /** The change is over: `ok` when the CLI now runs `next`, else it still runs `previous`. */
  const changed = (ok, why) => {
    if (change === undefined) return;
    const { next, previous } = change;
    change = undefined;
    applied = ok ? next : previous;
    emit({
      type: ok ? "model_applied" : "model_rejected",
      provider,
      model: applied.model ?? "default",
      effort: applied.effort ?? null,
      ...(ok ? {} : { message: compactTail(why || "the CLI refused it").slice(0, 300) }),
    });
    releaseHeld();
  };
  const releaseHeld = () => {
    for (const msg of held.splice(0)) handle(msg);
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
    toolCalls.clear();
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
      // An Arena run compares recipes, so it is not told what the folder says.
      ...(host.arena === undefined ? MEMORY : {}),
      ...config.env,
    };
    const run = cli.resumeId === undefined ? choice : { ...choice, resume: cli.resumeId };
    const next = spawn(config.command, buildArgs({ ...config, permission: level }, run), {
      cwd: process.cwd(),
      env,
      detached: !brokered,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child = next;
    next.on("error", (error) => {
      // A CLI being replaced that cannot be signalled must not end the chat.
      if (child !== next) return;
      const message = `the claude CLI could not be started: ${/** @type {NodeJS.ErrnoException} */ (error).code ?? "error"}`;
      if (starting !== undefined) return void starting.reject(new Error(message));
      host.gone({ message });
    });
    const tail = stderrTail(next.stderr);
    next.stdin.on("error", () => undefined);
    // Written first, so both are in force before the first message.
    hooked = undefined;
    ask({ subtype: "initialize", hooks: HOOKS }, (ready) => {
      hooked = ready.subtype === "success";
      checkHook();
      if (level !== "read" || hooked) releaseHeld();
    });
    offering = tools.length > 0;
    if (offering) {
      // `alwaysLoad`: the agent sees them from the start, not only once it searches for tools.
      const servers = { [HOLT_SERVER]: { type: "sdk", name: HOLT_SERVER, alwaysLoad: true } };
      // A CLI that does not take them works on without them.
      ask({ subtype: "mcp_set_servers", servers }, () => {
        offering = false;
        if (level !== "read" || hooked !== false) releaseHeld();
      });
    }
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
      if (starting !== undefined) {
        ask({ subtype: "initialize" }, (ready) => {
          startSignedOut = accountSignedOut(ready.response?.account);
          if (ready.subtype !== "success" || startSignedOut) return void end(next);
          const resumed = run.resume !== undefined;
          starting?.resolve({ resumed });
          starting = undefined;
        });
        return;
      }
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
      if (out?.type === "control_request" && out.request?.subtype === "hook_callback") {
        const { tool_name: tool, tool_input: input, cwd: at } = out.request.input ?? {};
        const call = out.request.tool_use_id ?? out.request.input?.tool_use_id;
        if (typeof at === "string" && isAbsolute(at) && call !== undefined) folders.set(call, at);
        // Holt checks a call of its own tools itself, at every level. The CLI is made to ask, as
        // only its request says whether the tool is Holt's or another one of that name.
        const own = isHoltTool(tool);
        const why = level === "read" && !own ? readOnlyRefusal(tool, input) : undefined;
        const asks =
          own || (level === "full" && mustAsk(tool, input, process.cwd(), folders.get(call)));
        // No decision leaves the call to the CLI's own rules, as it was without this hook.
        const decision =
          why !== undefined
            ? { permissionDecision: "deny", permissionDecisionReason: why }
            : asks
              ? { permissionDecision: "ask", permissionDecisionReason: "Holt asks the owner" }
              : undefined;
        reply(
          out.request_id,
          decision && { hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } },
        );
        return;
      }
      if (
        out?.type === "control_request" &&
        out.request?.subtype === "mcp_message" &&
        out.request.server_name === HOLT_SERVER
      ) {
        serveTools(out.request_id, out.request.message);
        return;
      }
      if (
        host.arena &&
        out?.type === "control_request" &&
        out.request?.subtype === "can_use_tool" &&
        out.request.tool_name === "AskUserQuestion" &&
        Array.isArray(out.request.input?.questions)
      ) {
        const questions = out.request.input.questions.slice(0, 20);
        const answer = host.arena.answer;
        const answers = Object.fromEntries(
          questions
            .filter((item) => typeof item?.question === "string")
            .map((item) => [item.question, answer]),
        );
        write({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: out.request_id,
            response: { behavior: "allow", updatedInput: { ...out.request.input, answers } },
          },
        });
        host.arena.questions(Object.keys(answers).length);
        return;
      }
      if (
        host.arena &&
        out?.type === "result" &&
        String(out.terminal_reason).startsWith("aborted")
      ) {
        host.arena.stopped();
      }
      if (out?.type === "control_request" && out.request?.subtype === "can_use_tool") {
        const { tool_name: tool, mcp_server: server, input } = out.request;
        // `sdk`: the server this driver answers, never one that something else started.
        if (isHoltTool(tool) && server?.source === "sdk")
          reply(out.request_id, { behavior: "allow", updatedInput: input });
        else void decide(out);
        return;
      }
      if (out?.type === "control_cancel_request") requests.delete(out.request_id);
      if (out?.type === "result") {
        requests.clear();
        folders.clear();
        toolCalls.clear();
      }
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
      const detail = tail();
      // Then nothing of what it printed is repeated.
      const signedOut = startSignedOut || (code !== 0 && saysSignedOut(detail));
      startSignedOut = false;
      if (starting !== undefined) {
        const failed = starting;
        starting = undefined;
        forgetControls();
        return void failed.reject(
          new Error(
            signedOut
              ? NOT_SIGNED_IN
              : `the claude CLI did not start${detail === "" ? "" : `: ${detail}`}`,
          ),
        );
      }
      // A restart that did not come up goes back to what worked before, once.
      if (change?.restart === "new" && !stopping) {
        change.restart = "back";
        change.why = signedOut ? NOT_SIGNED_IN : detail;
        forgetControls();
        launch(change.previous, true);
        return;
      }
      host.gone({
        code,
        ...(code === 0 || code === null
          ? {}
          : {
              message: signedOut
                ? NOT_SIGNED_IN
                : `the claude CLI exited with status ${code}${detail === "" ? "" : `: ${detail}`}`,
            }),
      });
    });
  };

  /** One line from Holt. */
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
    // A Read only chat takes no message before its hook is in force, and one with tools of Holt's
    // none before the CLI has them.
    if (
      msg?.type === "user_message" &&
      (change !== undefined || offering || (level === "read" && hooked === undefined))
    ) {
      held.push(msg);
      return;
    }
    if (msg?.type === "holt_tool_result") {
      toolCalls.get(msg.id)?.(plain(msg.text), msg.ok === true);
      toolCalls.delete(msg.id);
      return;
    }
    if (msg?.type === "initialize") {
      ask({ subtype: "initialize" }, (response) => {
        const models = parseCliModels(response.response?.models);
        if (models.length > 0) emit({ type: "models", provider, models });
      });
      return;
    }
    sent += 1;
    const out = toClaude(msg, pending, sent);
    if (out === undefined || child === undefined) return;
    if (msg.type === "permission_response") requests.delete(msg.id);
    if (msg.type === "cancel") {
      cli.interrupted = turn;
      requests.clear();
    }
    write(out);
    if (out.type === "control_request") return;
    if (msg.type === "user_message") turn = true;
    if (msg.type === "permission_response" && pending.size > 0) return;
    if (spawned) emit({ type: "status", state: "working" });
    else workingBeforeSpawn = true;
  };

  /**
   * Changes the level, also in the middle of a turn: this driver's own answers change at once,
   * the CLI's mode with its next tool call. A request the new level does not allow is refused;
   * one that waits stays with the owner, so going up never answers it.
   * @param {string} next
   */
  const setPermission = (next) => {
    const before = permissionModeOf(config.mode, level);
    level = effectiveLevel(next, config);
    const mode = permissionModeOf(config.mode, level);
    for (const [id, request] of requests) {
      if (!pending.has(id) || asksOwner(request)) continue;
      requests.delete(id);
      pending.delete(id);
      refuse(id, READ_ONLY);
      emit({ type: "permission_cancelled", id });
      if (pending.size === 0) emit({ type: "status", state: "working" });
    }
    checkHook();
    if (mode !== before && child !== undefined)
      ask({ subtype: "set_permission_mode", mode }, (answer) => {
        // Down needs no yes of the CLI: the hook already holds. Up without it only asks more.
        if (answer.subtype !== "success" && mode === "acceptEdits" && level !== "read")
          emit({
            type: "error",
            message:
              "Claude did not take the new level for edits, so it still asks before each one.",
          });
      });
    restartWhenFree();
    return { level, queued: false };
  };

  return {
    kind: /** @type {const} */ ("claude"),
    handle,
    setPermission,
    get resumeId() {
      return cli.resumeId;
    },
    /** @param {{ announce?: boolean; resume?: string | undefined; model?: string; effort?: string }} [run] */
    start(run = {}) {
      applied = {
        ...(typeof run.model === "string" ? { model: run.model } : {}),
        ...(typeof run.effort === "string" ? { effort: run.effort } : {}),
      };
      if (run.resume !== undefined) cli.resumeId = run.resume;
      if (run.announce === true) {
        launch(applied);
        return Promise.resolve({ resumed: false });
      }
      const answered = new Promise((resolve, reject) => {
        starting = { resolve, reject };
      });
      launch(applied);
      return answered.catch((error) => {
        // A conversation that cannot be picked up again starts fresh, and Holt is told.
        if (run.resume === undefined || stopping || error.message === NOT_SIGNED_IN) throw error;
        cli.resumeId = undefined;
        const again = new Promise((resolve, reject) => {
          starting = { resolve, reject };
        });
        launch(applied);
        return again.then(() => ({ resumed: false }));
      });
    },
    /** Ends the CLI and resolves once it is gone. What it still says is passed on. */
    stop() {
      stopping = true;
      forgetControls();
      const active = child ?? retiring;
      if (active === undefined || active.exitCode !== null || active.signalCode !== null)
        return Promise.resolve();
      return new Promise((resolve) => {
        const limit = setTimeout(resolve, GRACE_MS + 3000);
        active.once("close", () => {
          clearTimeout(limit);
          resolve();
        });
        end(active);
      });
    },
  };
}
