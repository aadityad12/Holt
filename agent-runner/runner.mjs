#!/usr/bin/node
/**
 * The chat runner. Installed root-owned as /usr/local/libexec/holt/agent-chat-runner, with its
 * modules (chat-*.mjs) beside it, and started as `agent` by agent-chat-broker (holt-chat.service),
 * which holds Holt's pipes: Holt's `agentctl chat-start` relays them to the broker over a private
 * socket. The runner has Holt's lines on its stdin and writes its events to its stdout.
 *
 * It drives the unmodified `claude` CLI (chat-claude.mjs), `codex` CLI (chat-codex.mjs)
 * or `agy` CLI (chat-gemini.mjs) (docs/decisions/chat-auth.md, docs/decisions/gemini-provider.md)
 * and holds no SDK, no credential and no dependency: Node's built-ins only. The first stdin line is its startup config,
 * `{"mode","command","args","env","permission","provider?","model?","effort?","resume?","tools?","verify?"}`; no
 * prompt is ever an argument. Later lines are `user_message`, `permission_response`, `cancel`,
 * `initialize`, `set_model_choice`, `set_permission`, `holt_tool_result` and `shutdown`. Each stdout line is one normalized event
 * (shared/src/events.ts) or one internal control line (`permission_cancelled`, `assistant_delta`,
 * `models`, `model_applied`, `model_rejected`, `permission_applied`, `conversation`,
 * `conversation_resumed`, `holt_tool`).
 *
 * `conversation` names the CLI's own conversation once it holds what was said, so Holt can hand it
 * back as `resume` when a chat that ended is continued. `conversation_resumed` says, before the
 * first `idle`, whether the CLI picked it up; one that cannot starts afresh.
 * A `verify` run takes no turns. It checks the account and asks for the model list before idle.
 *
 * `permission` is the chat's level (`read`, `edit`, `full`); a missing or unknown one is `read`.
 * The runner says which level it holds as it starts, which is how Holt knows that it holds one.
 * `set_permission` never waits for a turn, a model change or a switch of provider.
 *
 * `tools` are Holt's own, as `{name, description, inputSchema}` (docs/decisions/helpers.md). A call
 * of one goes out as `holt_tool` and waits, for as long as it takes, for the `holt_tool_result`
 * with its id. Claude and Codex offer them to their agent; Gemini cannot yet.
 *
 * A `set_model_choice` of another provider carries that provider's `launch`. Its CLI is
 * started while the one that runs stays idle, and only once it answers is the old one ended:
 * a provider that cannot start leaves the chat as it was. One CLI takes turns at a time.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { argsProblem, createClaudeDriver } from "./chat-claude.mjs";
import {
  effectiveLevel,
  kindOf,
  MODES,
  plain,
  RESUME_ID_RE,
  toolsProblem,
  validateChoice,
  validAttachmentsDir,
} from "./chat-common.mjs";
import { createCodexDriver } from "./chat-codex.mjs";
import { createGeminiDriver } from "./chat-gemini.mjs";

export { buildArgs, mapLine, parseCliModels, toClaude } from "./chat-claude.mjs";
export { compactTail, EFFORTS, MODEL_RE, RESUME_ID_RE, validateChoice } from "./chat-common.mjs";

/** Shorter than Holt's wait for a change, so Holt and the runner never disagree on what runs. */
const SWITCH_LIMIT_MS = 75_000;
/** What a CLI says once it has taken the message, and with it all Holt told it. */
const TAKEN = ["assistant_text", "tool_use", "result"];
const ENV_KEY = /^(?:OSS_[A-Z0-9_]+|HOLT_SESSION_ID|HOLT_SESSION_TOKEN)$/;

/** Why the config is refused, or undefined. @param {any} config */
export function refusal(config) {
  if (typeof config !== "object" || config === null) return "the config is not an object";
  if (!MODES.includes(config.mode)) return "unknown mode";
  const kind = kindOf(config.command);
  if (kind === undefined) return "not the claude, codex or agy CLI";
  const args = config.args ?? [];
  if (!Array.isArray(args) || args.length > 64 || args.some((a) => typeof a !== "string"))
    return "args must be a list of text";
  if (kind === "codex") {
    // Nothing of a provider's arguments reaches Codex: the runner builds its whole command line.
    if (args.length > 0) return "a Codex chat takes no arguments";
    if (config.mode === "own") return "Codex chats are not available for own picks";
  } else if (kind === "gemini") {
    // Nothing of a provider's arguments reaches agy: the runner builds its whole command line.
    if (args.length > 0) return "a Gemini chat takes no arguments";
  } else {
    const why = argsProblem(args);
    if (why !== undefined) return why;
  }
  const choiceWhy = validateChoice(config, false);
  if (choiceWhy !== undefined) return choiceWhy;
  if (
    config.resume !== undefined &&
    (typeof config.resume !== "string" || !RESUME_ID_RE.test(config.resume))
  )
    return "bad conversation id";
  const toolsWhy = toolsProblem(config.tools);
  if (toolsWhy !== undefined) return toolsWhy;
  // A provider may have any name, but never another CLI's.
  if (["claude", "codex", "gemini"].includes(config.provider) && config.provider !== kind)
    return "unknown provider";
  // A chat in a project's folder keeps the project's mode, so any mode may be general.
  if (
    config.general === true &&
    Object.keys(config.env ?? {}).some((key) => key.startsWith("OSS_"))
  )
    return "general chats use session variables only";
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (!ENV_KEY.test(key) || typeof value !== "string" || value.length > 4096)
      return `the variable ${key.slice(0, 40)} is not allowed`;
  }
  if (process.env.HOLT_SESSION_ID && config.env?.HOLT_SESSION_ID !== process.env.HOLT_SESSION_ID)
    return "session id mismatch";
  return undefined;
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const die = (message) => {
  emit({ type: "error", message });
  emit({ type: "status", state: "error" });
  process.exit(2);
};

const providerOf = (config) =>
  typeof config.provider === "string" ? config.provider : kindOf(config.command);

function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const brokered = process.env.HOLT_CHAT_BROKER === "1";
  /** @type {any} */
  let config;
  /** @type {any} The driver of the CLI that takes the turns. */
  let driver;
  /** @type {any} The driver of a CLI being switched to. */
  let coming;
  /** Holt's lines that wait for a switch to be done. */
  const held = [];
  /** The conversation each provider had, to pick it up again. */
  const conversations = new Map();
  /** The conversation Holt was last told of. */
  let named;
  let stopping = false;
  /** @type {(() => void) | undefined} */
  let catalogReady;

  /** Ends the chat: every CLI first, so none outlives the runner. What one still says goes out. */
  const leave = async (code) => {
    await Promise.all([driver?.stop(), coming?.stop()]);
    input.close();
    process.exit(code);
  };

  /** A driver whose words and end count only while it is the one that takes the turns. */
  const make = (next) => {
    let made;
    const host = {
      brokered,
      emit: (event) => {
        if (made !== driver) return;
        emit(event);
        if (event.type === "models") catalogReady?.();
        const id = driver.resumeId;
        if (!TAKEN.includes(event.type) || id === named || !RESUME_ID_RE.test(id ?? "")) return;
        named = id;
        emit({ type: "conversation", provider: providerOf(config), id });
      },
      /** @param {{ code?: number | null; message?: string }} end */
      gone: ({ code, message }) => {
        if (made !== driver) return;
        if (message !== undefined) emit({ type: "error", message });
        const failed = message !== undefined;
        emit({ type: "status", state: failed ? "error" : "ended" });
        process.exit(failed && code === undefined ? 2 : 0);
      },
    };
    const kind = kindOf(next.command);
    made =
      kind === "codex"
        ? createCodexDriver(next, host)
        : kind === "gemini"
          ? createGeminiDriver(next, host)
          : createClaudeDriver(next, host);
    return made;
  };

  const rejected = (message) =>
    emit({ type: "model_rejected", message: plain(message).slice(0, 300) });

  /** Changes to another provider's CLI, between turns. The old one stays until the new one runs. */
  const switchProvider = async (msg) => {
    const next = {
      mode: config.mode,
      general: config.general,
      permission: config.permission,
      ...(config.attachmentsDir === undefined ? {} : { attachmentsDir: config.attachmentsDir }),
      ...(config.tools === undefined ? {} : { tools: config.tools }),
      env: config.env,
      provider: msg.provider,
      command: msg.launch?.command,
      args: msg.launch?.args,
      model: msg.model,
      ...(msg.effort === null || msg.effort === undefined ? {} : { effort: msg.effort }),
    };
    const why = validateChoice(msg, true) ?? refusal(next);
    if (why !== undefined) return void rejected(why);
    coming = make(next);
    try {
      let limit;
      const late = new Promise((_resolve, reject) => {
        limit = setTimeout(() => reject(new Error("it did not start in time")), SWITCH_LIMIT_MS);
      });
      const { resumed } = await Promise.race([
        coming.start({
          model: next.model,
          effort: next.effort,
          resume: conversations.get(next.provider),
        }),
        late,
      ]).finally(() => clearTimeout(limit));
      const old = driver;
      if (old.resumeId !== undefined) conversations.set(providerOf(config), old.resumeId);
      // The old one no longer speaks for the chat, and is gone before the new one is used.
      driver = coming;
      config = { ...next, permission: config.permission };
      await old.stop();
      coming = undefined;
      // The new one's model list first, so the note about the switch can name the model.
      driver.handle({ type: "initialize" });
      emit({
        type: "model_applied",
        provider: next.provider,
        model: next.model,
        effort: next.effort ?? null,
        resumed,
      });
    } catch (error) {
      // Stopped while it is still not the one that speaks.
      await coming?.stop();
      coming = undefined;
      rejected(/** @type {Error} */ (error).message);
    }
  };

  /** One line from Holt, after the config. */
  const handle = (msg) => {
    if (msg?.type === "set_permission") {
      // A provider that is being started gets it too, so the switch cannot bring the old one back.
      config.permission = effectiveLevel(msg.level, config);
      coming?.setPermission(config.permission);
      const { queued } = driver.setPermission(config.permission);
      emit({ type: "permission_applied", level: config.permission, queued });
      return;
    }
    // A message sent during a switch waits for the provider the owner chose.
    if (
      coming !== undefined &&
      ["user_message", "set_model_choice", "initialize"].includes(msg?.type)
    ) {
      held.push(msg);
      return;
    }
    if (
      msg?.type === "set_model_choice" &&
      typeof msg.provider === "string" &&
      msg.provider !== providerOf(config)
    ) {
      void switchProvider(msg).finally(() => {
        while (coming === undefined && held.length > 0) handle(held.shift());
      });
      return;
    }
    driver.handle(msg);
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
      if (config.verify !== true) handle(msg);
      return;
    }
    if (msg !== null && typeof msg === "object") {
      msg.general = process.env.HOLT_GENERAL_CHAT === "1";
      const attachmentsDir = validAttachmentsDir(
        process.env.HOLT_ATTACHMENTS_DIR,
        process.env.HOLT_SESSION_ID,
      );
      if (attachmentsDir !== undefined) msg.attachmentsDir = attachmentsDir;
      else delete msg.attachmentsDir;
    }
    const why = refusal(msg);
    if (why !== undefined) die(why);
    msg.permission = effectiveLevel(msg.permission, msg);
    config = msg;
    driver = make(msg);
    emit({ type: "permission_applied", level: msg.permission, queued: false });
    // Without announce, Claude waits for initialize and checks the account before resolving.
    const start =
      msg.verify === true
        ? {}
        : msg.resume === undefined
          ? { announce: true }
          : { resume: msg.resume };
    driver
      .start({
        ...start,
        ...(typeof msg.model === "string" ? { model: msg.model } : {}),
        ...(typeof msg.effort === "string" ? { effort: msg.effort } : {}),
      })
      .then(async ({ resumed }) => {
        if (stopping) return;
        if (msg.verify === true) {
          // Codex and Gemini answer from memory. Claude asks its CLI asynchronously.
          // A CLI without a catalog emits nothing, but its sign-in still worked.
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 1000);
            catalogReady = () => {
              clearTimeout(timer);
              resolve(undefined);
            };
            driver.handle({ type: "initialize" });
          });
          catalogReady = undefined;
        } else if (msg.resume !== undefined) {
          emit({ type: "conversation_resumed", resumed });
        } else return;
        if (!stopping) emit({ type: "status", state: "idle" });
      })
      .catch((error) => {
        if (stopping) return;
        emit({ type: "error", message: plain(error.message).slice(0, 2000) });
        emit({ type: "status", state: "error" });
        void leave(2);
      });
  });
  // Standalone, the CLI leads a group of its own (`detached`). Brokered, the broker made this
  // runner the leader of a group the CLI shares and ends it all; the runner signals the CLI only.
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void leave(0);
  };
  input.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
