/**
 * Chat runner driver for the unmodified Antigravity CLI (`agy`) over ACP v1
 * (`agy acp --stdio --disable-telemetry`, JSON-RPC 2.0). Speaks Holt's runner
 * protocol with `AGY_CLI_DISABLE_AUTO_UPDATE=1`, `HOLT_GEMINI_FORCE_ASK=1`,
 * mode forced to `default`, fail-closed `askGuard` before every permission
 * decision, and `allow_once` only (never `allow_always`).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import { askReason, callReason, editRuns } from "./chat-commands.mjs";
import {
  askGuard,
  cap,
  effectiveLevel,
  EFFORTS,
  GRACE_MS,
  MODEL_RE,
  plain,
  readOnlyProblem,
  safeImagePaths,
  stderrTail,
  validateChoice,
} from "./chat-common.mjs";
import { classifyToolCall } from "./chat-gemini-tools.mjs";

export { classifyToolCall };
export const GEMINI_GUARD = "/usr/local/lib/holt/gemini/run-guard";
export const ACP_ARGS = ["acp", "--stdio", "--disable-telemetry"];
export const NOT_SIGNED_IN =
  "Antigravity (agy) is not signed in on this server. Sign in once as the agent user: `sudo -u agent -H /opt/holt/agent-cli/bin/agy login --no-browser`.";

const RPC_TIMEOUT_MS = 30_000;
const SESSION_ID_RE = /^holt-[0-9a-f]{8}$/;
const IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
function flattenOptions(options) {
  if (!Array.isArray(options)) return [];
  /** @type {any[]} */
  const out = [];
  for (const item of options) {
    if (Array.isArray(item?.options)) out.push(...item.options);
    else if (item && typeof item === "object") out.push(item);
  }
  return out;
}

/** Extracts normalized models, efforts, and ACP config IDs from `session/new` or updates. */
export function parseGeminiConfig(configOptions, legacyModels) {
  const list = Array.isArray(configOptions) ? configOptions : [];
  const findOpt = (category, ids) =>
    list.find(
      (o) =>
        o &&
        typeof o === "object" &&
        (o.category === category || (typeof o.id === "string" && ids.includes(o.id))),
    );
  const modelOpt = findOpt("model", ["model"]);
  const effortOpt = findOpt("thought_level", ["thought_level", "thinking_level", "effort"]);
  const modeOpt = findOpt("mode", ["mode"]);
  const supportedEfforts = flattenOptions(effortOpt?.options)
    .map((o) => (typeof o?.value === "string" ? o.value.toLowerCase() : ""))
    .filter((v, i, a) => EFFORTS.includes(v) && a.indexOf(v) === i);

  /** @type {any[]} */
  const rawModels = [];
  if (modelOpt) {
    for (const o of flattenOptions(modelOpt.options)) {
      if (typeof o?.value === "string" && MODEL_RE.test(o.value))
        rawModels.push({
          id: o.value,
          name: typeof o.name === "string" ? o.name : o.value,
          description: typeof o.description === "string" ? o.description : "",
        });
    }
  } else if (Array.isArray(legacyModels?.availableModels)) {
    for (const m of legacyModels.availableModels) {
      const id = m?.modelId ?? m?.id;
      if (typeof id === "string" && MODEL_RE.test(id))
        rawModels.push({
          id,
          name: typeof m.name === "string" ? m.name : id,
          description: typeof m.description === "string" ? m.description : "",
        });
    }
  }

  const currentModel =
    typeof modelOpt?.currentValue === "string"
      ? modelOpt.currentValue
      : typeof legacyModels?.currentModelId === "string"
        ? legacyModels.currentModelId
        : undefined;
  const rawCurrentEffort =
    typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue.toLowerCase() : "";
  const currentEffort = EFFORTS.includes(rawCurrentEffort) ? rawCurrentEffort : undefined;

  const legacyList = Array.isArray(legacyModels?.availableModels)
    ? legacyModels.availableModels
        .map((m) => m?.modelId ?? m?.id)
        .filter((id) => typeof id === "string")
    : [];
  const models = rawModels.slice(0, 64).map((m) => {
    const name = m.name.trim().slice(0, 120);
    const description = m.description.trim().slice(0, 300);
    let efforts = [...supportedEfforts];
    if (modelOpt && legacyList.length > 0) {
      const matched = supportedEfforts.filter((e) => legacyList.includes(`${m.id}-${e}`));
      if (matched.length > 0) efforts = matched;
      else if (legacyList.includes(m.id)) efforts = [];
    }
    return {
      id: m.id,
      display_name: name || m.id,
      ...(description ? { description } : {}),
      supported_efforts: efforts,
    };
  });

  return {
    models,
    supportedEfforts,
    currentModel,
    currentEffort,
    modelConfigId: typeof modelOpt?.id === "string" ? modelOpt.id : "model",
    effortConfigId: typeof effortOpt?.id === "string" ? effortOpt.id : undefined,
    modeConfigId: typeof modeOpt?.id === "string" ? modeOpt.id : undefined,
    modes: flattenOptions(modeOpt?.options)
      .map((o) => o?.value)
      .filter((v) => typeof v === "string"),
  };
}

function isAuthError(error) {
  const msg = plain(error?.message ?? "").toLowerCase();
  return error?.code === -32000 || /auth|sign in|login|unauthenticated|unauthorized/.test(msg);
}

export function extractTurnUsage(result) {
  const raw = result?.usage ?? result?._meta?.antigravity?.turnUsage ?? result?._meta?.usage;
  if (!raw || typeof raw !== "object") return undefined;
  const int = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
  const input = int(raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens);
  const cached = int(
    raw.cachedReadTokens ?? raw.cache_read_tokens ?? raw.cachedContentTokenCount ?? 0,
  );
  const outputRaw = int(
    raw.outputTokens ?? raw.output_tokens ?? raw.candidatesTokenCount ?? raw.completion_tokens,
  );
  const reasoning = int(
    raw.thoughtTokens ?? raw.reasoning_tokens ?? raw.thoughtsTokenCount ?? raw.thinkingTokens ?? 0,
  );
  const total = int(raw.totalTokens ?? raw.total_tokens ?? 0);
  // Antigravity's outputTokens includes thoughtTokens (totalTokens === input + cached + output).
  // Subtract reasoning so Holt's output + reasoning pricing does not double-count thinking tokens.
  const output =
    reasoning > 0 && total > 0 && input + cached + outputRaw === total && outputRaw >= reasoning
      ? outputRaw - reasoning
      : outputRaw;
  const webSearch = int(raw.webSearchRequests ?? raw.web_search_requests ?? 0);
  if (input + cached + output + reasoning + webSearch === 0) return undefined;
  return {
    input_tokens: input,
    cache_read_tokens: cached,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    output_tokens: output,
    reasoning_tokens: reasoning,
    web_search_requests: webSearch,
  };
}

/**
 * One `agy acp` process for a chat.
 * @param {any} config
 * @param {{ emit: (event: any) => void; gone: (end: { code?: number | null; message?: string }) => void; brokered: boolean; arena?: { answer: string; questions: (count: number) => void; stopped: () => void } }} host
 * @param {{ guard?: string }} [paths] Tests only.
 */
export function createGeminiDriver(config, host, paths = {}) {
  const guard = paths.guard ?? GEMINI_GUARD;
  const provider = typeof config.provider === "string" ? config.provider : "gemini";
  const cwd = process.cwd();
  const geminiHome = join(process.env.HOME ?? "/nonexistent", ".gemini");
  const waiting = new Map();
  const asked = new Map();
  const activeTools = new Map();
  const early = [];
  const runNonce = randomUUID().slice(0, 8);
  /** Whether an Arena run's agent was told that nobody approves: once is enough. */
  let told = false;
  let child;
  let tail = () => "";
  let nextId = 0;
  let ready = false;
  let stopping = false;
  let replayingHistory = false;
  let sessionId;
  /** @type {any} */
  let initialLegacyModels;
  /** @type {{ started: number; interrupt?: boolean; text: string; thought: string; turnSeq: number; turns: number; denyNotes: string[] } | undefined} */
  let turn;
  let turnCounter = 0;
  let level = effectiveLevel(config.permission, config);
  let parsedConfig = parseGeminiConfig([], undefined);
  let base = { model: undefined, effort: undefined };
  let choice = { model: "default", effort: null };

  const emit = (event) => {
    if (!stopping) host.emit(event);
  };
  const send = (message) => {
    if (child?.stdin.writable)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const rpc = (method, params, timeoutMs = RPC_TIMEOUT_MS) =>
    new Promise((resolvePromise, reject) => {
      nextId += 1;
      const id = nextId;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              waiting.delete(id);
              reject(new Error(`agy did not answer ${method}`));
            }, timeoutMs)
          : undefined;
      timer?.unref();
      waiting.set(id, { resolve: resolvePromise, reject, timer });
      send({ id, method, params });
    });
  const failAll = (error) => {
    for (const { reject, timer } of waiting.values()) {
      if (timer !== undefined) clearTimeout(timer);
      reject(error);
    }
    waiting.clear();
  };

  const currentModel = () => (choice.model === "default" ? base.model : choice.model);

  const defaultEntry = (models) => {
    const known = models.find((m) => m.id === base.model);
    return {
      id: "default",
      display_name: "Gemini default",
      description: "The model your Antigravity account is set to",
      ...(base.model !== undefined && MODEL_RE.test(base.model)
        ? { resolved_model: base.model }
        : {}),
      supported_efforts:
        known?.supported_efforts ??
        (parsedConfig.supportedEfforts.length > 0
          ? [...parsedConfig.supportedEfforts]
          : ["low", "medium", "high"]),
    };
  };

  const choiceProblem = (next) => {
    const invalid = validateChoice(next, true);
    if (invalid !== undefined) return invalid;
    if (next.model === "default" || parsedConfig.models.length === 0) return undefined;
    const known = parsedConfig.models.find((m) => m.id === next.model);
    if (known === undefined) return `Antigravity does not offer the model ${next.model}`;
    if (
      next.effort &&
      known.supported_efforts.length > 0 &&
      !known.supported_efforts.includes(next.effort)
    )
      return `${known.display_name} does not support the effort ${next.effort}`;
    return undefined;
  };

  const flushBuffers = () => {
    if (turn === undefined) return;
    if (turn.thought.trim() !== "") {
      emit({ type: "assistant_thinking_summary", summary: cap(turn.thought.trim()) });
      turn.thought = "";
    }
    if (turn.text !== "") {
      const model = currentModel();
      emit({
        type: "assistant_text",
        text: turn.text,
        ...(model && MODEL_RE.test(model) ? { model } : {}),
      });
      turn.text = "";
    }
  };

  const cancelAsked = () => {
    for (const [id, request] of asked) {
      send({ id: request.rpcId, result: { outcome: { outcome: "cancelled" } } });
      emit({ type: "permission_cancelled", id });
    }
    asked.clear();
  };

  const recordUsage = (result, seq) => {
    const holtId = config.env?.HOLT_SESSION_ID;
    if (typeof holtId !== "string" || !SESSION_ID_RE.test(holtId)) return;
    const usage = extractTurnUsage(result);
    const model = currentModel() ?? "gemini-default";
    if (usage === undefined || !MODEL_RE.test(model)) return;
    try {
      const dir = join(geminiHome, "holt-usage");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const record = {
        ts: Date.now(),
        provider: "gemini",
        model,
        native_session_id: sessionId ?? holtId,
        dedupe_id: `${sessionId ?? holtId}:${runNonce}:turn:${seq}`,
        service_tier: "standard",
        ...usage,
        cache_split_assumed: false,
        parser_version: 1,
      };
      appendFileSync(join(dir, `${holtId}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      /* Usage logging is best-effort and never breaks a chat turn. */
    }
  };

  const finishTurn = (status, result, errorMessage) => {
    const active = turn;
    if (active === undefined) return;
    flushBuffers();
    turn = undefined;
    cancelAsked();
    activeTools.clear();
    if (status === "cancelled") host.arena?.stopped();
    if (status === "failed")
      emit({ type: "error", message: cap(plain(errorMessage ?? "the turn failed")) });
    else if (result !== undefined) recordUsage(result, active.turnSeq);
    const model = currentModel();
    emit({ type: "status", state: "idle" });
    emit({
      type: "result",
      duration: Math.max(0, Date.now() - active.started),
      turns: active.turns,
      ...(model && MODEL_RE.test(model) ? { model } : {}),
    });
  };

  const buildPromptBlocks = (text, images) => {
    /** @type {any[]} */
    const blocks = [{ type: "text", text }];
    for (const imgPath of safeImagePaths(images, config.attachmentsDir)) {
      const mimeType = IMAGE_MIMES[extname(imgPath).toLowerCase()];
      if (mimeType === undefined) continue;
      try {
        blocks.push({ type: "image", mimeType, data: readFileSync(imgPath).toString("base64") });
      } catch {
        /* Skip unreadable image attachment. */
      }
    }
    return blocks;
  };

  const runPromptStep = (active, promptBlocks) => {
    rpc("session/prompt", { sessionId, prompt: promptBlocks }, 0).then(
      (result) => {
        if (turn !== active) return;
        const cancelled = result?.stopReason === "cancelled" || active.interrupt === true;
        if (!cancelled && active.denyNotes.length > 0) {
          flushBuffers();
          if (result !== undefined) recordUsage(result, active.turnSeq);
          const notes = active.denyNotes.splice(0);
          turnCounter += 1;
          active.turnSeq = turnCounter;
          active.turns += 1;
          const steerText = notes
            .map((note) =>
              host.arena ? note : `The owner refused that and said: ${note.slice(0, 500)}`,
            )
            .join("\n\n");
          runPromptStep(active, [{ type: "text", text: steerText }]);
          return;
        }
        finishTurn(cancelled ? "cancelled" : "completed", result);
      },
      (error) => {
        if (turn === active)
          finishTurn("failed", undefined, isAuthError(error) ? NOT_SIGNED_IN : error?.message);
      },
    );
  };

  const startTurn = (text, images) => {
    turnCounter += 1;
    const active = {
      started: Date.now(),
      text: "",
      thought: "",
      turnSeq: turnCounter,
      turns: 1,
      denyNotes: [],
    };
    turn = active;
    emit({ type: "status", state: "working" });
    runPromptStep(active, buildPromptBlocks(text, images));
  };

  const handleUpdate = (params) => {
    if (
      params?.sessionId !== undefined &&
      sessionId !== undefined &&
      params.sessionId !== sessionId
    )
      return;
    const update = params?.update;
    if (!update || typeof update !== "object") return;
    const kind = update.sessionUpdate ?? update.type;
    const textOf = (u) =>
      typeof u.content?.text === "string"
        ? u.content.text
        : typeof u.text === "string"
          ? u.text
          : typeof u.delta === "string"
            ? u.delta
            : "";
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      parsedConfig = parseGeminiConfig(update.configOptions, initialLegacyModels);
      if (parsedConfig.currentModel !== undefined) base.model = parsedConfig.currentModel;
      if (parsedConfig.currentEffort !== undefined) base.effort = parsedConfig.currentEffort;
      return;
    }
    if (replayingHistory) return;
    if (kind === "agent_message_chunk") {
      const chunk = textOf(update);
      if (chunk !== "" && turn !== undefined) {
        turn.text += chunk;
        emit({ type: "assistant_delta", text: chunk });
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      const chunk =
        typeof update.content?.text === "string"
          ? update.content.text
          : typeof update.text === "string"
            ? update.text
            : "";
      if (chunk !== "" && turn !== undefined) turn.thought += chunk;
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      if (id === undefined) return;
      const done = ["completed", "failed", "cancelled"].includes(update.status);
      const hasDetails =
        (update.rawInput &&
          typeof update.rawInput === "object" &&
          Object.keys(update.rawInput).length > 0) ||
        (Array.isArray(update.content) && update.content.length > 0) ||
        (Array.isArray(update.locations) && update.locations.length > 0);
      const existing = activeTools.get(id);
      if (existing === undefined) {
        const info = classifyToolCall(update, cwd);
        const defer = kind === "tool_call" && update.status === "pending" && !hasDetails && !done;
        activeTools.set(id, { info, emitted: !defer });
        if (!defer) {
          flushBuffers();
          emit({
            type: "tool_use",
            id,
            name: info.request.tool,
            input_summary: info.request.input_summary,
            ...("diff" in info.request && info.request.diff !== undefined
              ? { diff: info.request.diff }
              : {}),
          });
        }
      } else if (!existing.emitted && (hasDetails || done)) {
        const info = classifyToolCall(update, cwd);
        existing.info = info;
        existing.emitted = true;
        flushBuffers();
        emit({
          type: "tool_use",
          id,
          name: info.request.tool,
          input_summary: info.request.input_summary,
          ...("diff" in info.request && info.request.diff !== undefined
            ? { diff: info.request.diff }
            : {}),
        });
      }
      if (done) {
        const contentText = Array.isArray(update.content)
          ? update.content
              .map((c) =>
                typeof c?.content?.text === "string" ? c.content.text : plain(c?.text ?? ""),
              )
              .filter(Boolean)
              .join("\n")
          : "";
        const rawOut = update.rawOutput !== undefined ? plain(update.rawOutput) : contentText;
        emit({
          type: "tool_result",
          id,
          ok: update.status === "completed",
          output_summary: cap(update.status === "cancelled" ? "Not run: it was refused." : rawOut),
        });
        activeTools.delete(id);
      }
      return;
    }
  };

  const replyPermission = (rpcId, optionId) =>
    send({
      id: rpcId,
      result: {
        outcome:
          optionId !== undefined ? { outcome: "selected", optionId } : { outcome: "cancelled" },
      },
    });

  const permissionOptions = (options) => {
    const list = Array.isArray(options) ? options : [];
    const allow = list.find((o) => o?.kind === "allow_once");
    const reject =
      list.find((o) => o?.kind === "reject_once") ??
      list.find((o) => typeof o?.kind === "string" && o.kind.startsWith("reject"));
    return {
      allowOnceId: typeof allow?.optionId === "string" ? allow.optionId : undefined,
      rejectOnceId: typeof reject?.optionId === "string" ? reject.optionId : undefined,
    };
  };

  const approval = async (rpcId, params) => {
    const active = turn;
    const { allowOnceId, rejectOnceId } = permissionOptions(params?.options);
    const deny = () => replyPermission(rpcId, rejectOnceId);
    if (active === undefined || (params?.sessionId !== undefined && params.sessionId !== sessionId))
      return deny();
    const info = classifyToolCall(params?.toolCall, cwd);

    for (const event of info.events) {
      const verdict = await askGuard(guard, { hook_event_name: "PreToolUse", ...event });
      if (turn !== active || active.interrupt) return deny();
      if (!verdict.ok) {
        deny();
        const id = `guard-${randomUUID()}`;
        emit({
          type: "tool_use",
          id,
          name: "Holt guard",
          input_summary: info.request.input_summary,
        });
        emit({ type: "tool_result", id, ok: false, output_summary: verdict.why });
        if (host.arena !== undefined && !told) {
          active.denyNotes.push(`Holt's guard blocked that, so it was not run: ${verdict.why}`);
          told = true;
        }
        return;
      }
    }

    // A permission answer carries no text, so the scripted answer follows as the next prompt.
    const { questions, question } = params?.toolCall?.rawInput ?? {};
    const count = Array.isArray(questions) ? Math.min(questions.length, 20) : question ? 1 : 0;
    if (host.arena !== undefined && info.kind === "other" && count > 0) {
      host.arena.questions(count);
      active.denyNotes.push(host.arena.answer);
      return deny();
    }

    if (info.kind === "plan")
      return allowOnceId === undefined ? deny() : replyPermission(rpcId, allowOnceId);

    const pathsReason = (toolName) =>
      info.paths.length === 0
        ? "it names no file"
        : info.paths
            .map((p) => callReason(toolName, { file_path: p }, cwd))
            .find((reason) => reason !== undefined);

    if (level === "read") {
      const readAllowed =
        (info.kind === "read" && pathsReason(info.readTool ?? "Read") === undefined) ||
        (info.kind === "command" &&
          askReason(info.command, cwd, info.cmdCwd) === undefined &&
          readOnlyProblem(info.command) === undefined);
      return readAllowed && allowOnceId !== undefined
        ? replyPermission(rpcId, allowOnceId)
        : deny();
    }
    if (config.mode === "own" && info.kind === "edit") return deny();

    /** Why Full access asks the owner, or undefined when it does not. */
    const why =
      info.kind === "read"
        ? pathsReason(info.readTool ?? "Read")
        : info.kind === "edit"
          ? pathsReason(info.request.tool)
          : info.kind === "command"
            ? askReason(info.command, cwd, info.cmdCwd)
            : "Holt does not know this tool";
    const full = why === undefined;
    const edit =
      full &&
      (info.kind === "read" ||
        (info.kind === "edit" && config.mode === "draft") ||
        (info.kind === "command" && editRuns(info.command, cwd, config.mode, info.cmdCwd)));

    if (((full && level === "full") || (edit && level === "edit")) && allowOnceId !== undefined)
      return replyPermission(rpcId, allowOnceId);
    if (allowOnceId === undefined) return deny();

    const id = `gemini-${randomUUID()}`;
    asked.set(id, { rpcId, allowOnceId, rejectOnceId });
    const stops = full && level === "edit" && effectiveLevel("full", config) === "full";
    emit({
      type: "permission_request",
      id,
      ...info.request,
      ...(stops ? { full_runs: true } : {}),
      ...(host.arena ? { why } : {}),
    });
    emit({ type: "status", state: "waiting" });
  };

  const serverRequest = (rpcId, method, params) => {
    if (method === "session/request_permission") {
      approval(rpcId, params).catch(() =>
        replyPermission(rpcId, permissionOptions(params?.options).rejectOnceId),
      );
      return;
    }
    send({ id: rpcId, error: { code: -32601, message: "Holt does not do that" } });
  };

  const onLine = (text) => {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message?.method === "string") {
      if (message.id !== undefined) serverRequest(message.id, message.method, message.params);
      else if (message.method === "session/update") handleUpdate(message.params);
      return;
    }
    const answer = waiting.get(message?.id);
    if (answer === undefined) return;
    waiting.delete(message.id);
    if (answer.timer !== undefined) clearTimeout(answer.timer);
    if (message.error) {
      const err = new Error(plain(message.error.message ?? "agy refused"));
      /** @type {any} */ (err).code = message.error.code;
      answer.reject(err);
    } else answer.resolve(message.result);
  };

  const spawnServer = () => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      SHELL: "/bin/bash",
      LANG: "C.UTF-8",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      HOLT_GEMINI_FORCE_ASK: "1",
      ...config.env,
    };
    child = spawn(config.command, ACP_ARGS, {
      cwd,
      env,
      detached: !host.brokered,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const proc = child;
    tail = stderrTail(proc.stderr);
    proc.stdin.on("error", () => undefined);
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (child === proc && !stopping) onLine(line);
    });
    proc.on("error", (error) => {
      failAll(
        new Error(
          `the agy CLI could not be started: ${/** @type {NodeJS.ErrnoException} */ (error).code ?? "error"}`,
        ),
      );
    });
    proc.on("close", (code) => {
      const detail = tail();
      const message = `the agy CLI exited with status ${code}${detail === "" ? "" : `: ${detail}`}`;
      failAll(new Error(message));
      if (stopping || !ready) return;
      cancelAsked();
      host.gone({ code: code ?? 1, message });
    });
  };

  const applyChoiceRpc = async (next) => {
    const prevModel = currentModel();
    const targetModel = next.model === "default" ? base.model : next.model;
    let modelChanged = false;
    if (targetModel !== undefined && parsedConfig.modelConfigId !== undefined) {
      const res = await rpc("session/set_config_option", {
        sessionId,
        configId: parsedConfig.modelConfigId,
        value: targetModel,
      });
      modelChanged = true;
      if (Array.isArray(res?.configOptions))
        parsedConfig = parseGeminiConfig(res.configOptions, initialLegacyModels);
    }
    const knownTarget = parsedConfig.models.find((m) => m.id === targetModel);
    const fallbackEffort =
      base.effort !== undefined &&
      (knownTarget === undefined ||
        knownTarget.supported_efforts.length === 0 ||
        knownTarget.supported_efforts.includes(base.effort))
        ? base.effort
        : undefined;
    const targetEffort = next.effort ?? fallbackEffort;
    if (targetEffort !== undefined && parsedConfig.effortConfigId !== undefined) {
      try {
        const res = await rpc("session/set_config_option", {
          sessionId,
          configId: parsedConfig.effortConfigId,
          value: targetEffort,
        });
        if (Array.isArray(res?.configOptions))
          parsedConfig = parseGeminiConfig(res.configOptions, initialLegacyModels);
      } catch (error) {
        if (
          modelChanged &&
          prevModel !== undefined &&
          prevModel !== targetModel &&
          parsedConfig.modelConfigId !== undefined
        ) {
          const rollback = await rpc("session/set_config_option", {
            sessionId,
            configId: parsedConfig.modelConfigId,
            value: prevModel,
          }).catch(() => undefined);
          if (Array.isArray(rollback?.configOptions))
            parsedConfig = parseGeminiConfig(rollback.configOptions, initialLegacyModels);
        }
        throw error;
      }
    }
  };

  const begin = async (run) => {
    const allowed = await askGuard(guard, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "true" },
      cwd,
    });
    const refused = await askGuard(guard, {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push" },
      cwd,
    });
    if (!allowed.ok || refused.ok)
      throw new Error(
        `Gemini chat refused: Holt's guard is not working (${allowed.why}). deploy/provision.sh installs it.`,
      );
    spawnServer();
    const init = await rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "holt", version: "1.0.0" },
    });
    if (init?.protocolVersion !== 1)
      throw new Error("Gemini chat refused: agy acp did not negotiate ACP protocol version 1.");

    let resumed = false;
    let opened;
    let resolvedSessionId;
    if (run.resume !== undefined) {
      for (const method of ["session/resume", "session/load"]) {
        replayingHistory = true;
        try {
          opened = await rpc(method, { sessionId: run.resume, cwd, mcpServers: [] });
          resolvedSessionId =
            typeof opened?.sessionId === "string" && opened.sessionId !== ""
              ? opened.sessionId
              : run.resume;
          resumed = true;
          break;
        } catch {
          opened = undefined;
        } finally {
          replayingHistory = false;
        }
      }
    }
    if (opened === undefined) {
      try {
        opened = await rpc("session/new", { cwd, mcpServers: [] });
      } catch (error) {
        if (isAuthError(error)) throw new Error(NOT_SIGNED_IN, { cause: error });
        throw error;
      }
      resolvedSessionId =
        typeof opened?.sessionId === "string" && opened.sessionId !== ""
          ? opened.sessionId
          : undefined;
    }
    if (typeof resolvedSessionId !== "string" || resolvedSessionId === "")
      throw new Error("Gemini chat refused: agy acp did not return a session id.");
    sessionId = resolvedSessionId;
    initialLegacyModels = opened?.models;
    parsedConfig = parseGeminiConfig(opened?.configOptions, initialLegacyModels);
    base = { model: parsedConfig.currentModel, effort: parsedConfig.currentEffort };

    if (parsedConfig.modeConfigId !== undefined && parsedConfig.modes.includes("default")) {
      await rpc("session/set_config_option", {
        sessionId,
        configId: parsedConfig.modeConfigId,
        value: "default",
      });
    } else if (
      opened?.modes?.currentModeId !== undefined &&
      opened.modes.currentModeId !== "default"
    ) {
      await rpc("session/set_mode", { sessionId, modeId: "default" }).catch(() => undefined);
    }

    choice = {
      model: typeof run.model === "string" ? run.model : "default",
      effort: run.effort ?? null,
    };
    if (!host.arena && choiceProblem(choice) !== undefined) choice = { ...choice, effort: null };
    const problem = choiceProblem(choice);
    if (problem !== undefined) throw new Error(problem);
    if (choice.model !== "default" || choice.effort !== null) await applyChoiceRpc(choice);
    return { resumed };
  };

  const handle = (msg) => {
    if (msg?.type === "set_model_choice") {
      if (!ready) return void early.push(msg);
      const next = { model: msg.model, effort: msg.effort ?? null };
      const problem = choiceProblem(next);
      if (problem !== undefined)
        return void emit({
          type: "model_rejected",
          provider,
          model: currentModel() ?? "default",
          effort: choice.effort,
          message: problem.slice(0, 300),
        });
      applyChoiceRpc(next).then(
        () => {
          choice = next;
          emit({
            type: "model_applied",
            provider,
            model: currentModel() ?? "default",
            effort: choice.effort,
          });
        },
        (error) => {
          emit({
            type: "model_rejected",
            provider,
            model: currentModel() ?? "default",
            effort: choice.effort,
            message: plain(error?.message ?? "model change failed").slice(0, 300),
          });
        },
      );
      return;
    }
    if (msg?.type === "initialize") {
      if (parsedConfig.models.length > 0)
        emit({
          type: "models",
          provider,
          models: [defaultEntry(parsedConfig.models), ...parsedConfig.models].slice(0, 64),
        });
      return;
    }
    if (msg?.type === "user_message" && typeof msg.text === "string") {
      if (!ready) early.push(msg);
      else if (turn === undefined) startTurn(msg.text, msg.images);
      return;
    }
    if (msg?.type === "cancel") {
      if (turn === undefined) return;
      turn.interrupt = true;
      cancelAsked();
      if (sessionId !== undefined) send({ method: "session/cancel", params: { sessionId } });
      return;
    }
    if (msg?.type === "permission_response") {
      const request = asked.get(msg.id);
      if (request === undefined) return;
      asked.delete(msg.id);
      const note = typeof msg.message === "string" ? msg.message.trim() : "";
      const isSystemRefusal =
        note === "" ||
        /^(?:Nobody answered this request in time|This chat is Read only|Denied by the owner|Approval timed out|Too many requests are waiting for approval|Holt (?:could not record|has closed))/.test(
          note,
        );
      if (msg.allow !== true && !isSystemRefusal && turn !== undefined && !told) {
        turn.denyNotes.push(note);
        told = host.arena !== undefined;
      }
      replyPermission(
        request.rpcId,
        msg.allow === true ? request.allowOnceId : request.rejectOnceId,
      );
      if (asked.size === 0) emit({ type: "status", state: "working" });
    }
  };

  const setPermission = (next) => {
    level = effectiveLevel(next, config);
    if (level === "read" && asked.size > 0) {
      for (const [id, request] of asked) {
        replyPermission(request.rpcId, request.rejectOnceId);
        emit({ type: "permission_cancelled", id });
      }
      asked.clear();
      emit({ type: "status", state: "working" });
    }
    return { level, queued: false };
  };

  return {
    kind: /** @type {const} */ ("gemini"),
    handle,
    setPermission,
    get resumeId() {
      return sessionId;
    },
    /** @param {{ announce?: boolean; resume?: string | undefined; model?: string; effort?: string }} [run] */
    async start(run = {}) {
      const result = await begin(run);
      ready = true;
      if (run.announce === true) emit({ type: "status", state: "idle" });
      for (const msg of early.splice(0)) handle(msg);
      return result;
    },
    stop() {
      if (turn !== undefined && sessionId !== undefined)
        send({ method: "session/cancel", params: { sessionId } });
      stopping = true;
      failAll(new Error("the chat is ending"));
      const proc = child;
      if (proc === undefined || proc.exitCode !== null || proc.signalCode !== null)
        return Promise.resolve();
      return new Promise((resolveStop) => {
        const signal = (name) => {
          try {
            if (host.brokered) proc.kill(name);
            else if (proc.pid) process.kill(-proc.pid, name);
          } catch {
            /* Already gone. */
          }
        };
        const timers = [
          setTimeout(() => signal("SIGTERM"), GRACE_MS),
          setTimeout(() => signal("SIGKILL"), GRACE_MS + 2000),
          setTimeout(resolveStop, GRACE_MS + 3000),
        ];
        proc.once("close", () => {
          timers.forEach(clearTimeout);
          resolveStop();
        });
        proc.stdin.end();
      });
    },
  };
}
