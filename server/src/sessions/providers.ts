/**
 * The providers of the config (`[providers.<name>]`) as sessions use them: the
 * flags that would let an agent skip its own permission prompts, and the
 * command a session runs.
 */
import { basename } from "node:path";
import {
  isSafeIssueKey,
  type ChatEffort,
  type ChatModelOption,
  type SessionMode,
  type SessionProviderDto,
} from "@holt/shared";
import { PROMPT_KEY_PLACEHOLDER, type HoltConfig } from "../config.js";

/** Flags that turn an agent's permission prompts off or hand it a one-shot run. */
const DENIED_FLAGS: ReadonlySet<string> = new Set([
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--settings",
  "-p",
  "--print",
  "--yolo",
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  // Claude Code: tools it may use without asking.
  "--allowedTools",
  "--allowed-tools",
  // Codex: a profile of the user's own config can set any policy.
  "--profile",
  // Antigravity (`agy`): interactive / remote modes that bypass chat prompts.
  "-i",
  "--prompt-interactive",
  "--remote-control",
]);

/** A Codex `-c key=value` that sets how it asks or what it may touch. */
const CODEX_POLICY_SETTING = /(?:approval_policy|sandbox_mode)/;

const PERMISSION_MODE_FLAG = "--permission-mode";
/** The values of `--permission-mode` that stop the agent asking. */
const DENIED_PERMISSION_MODES: ReadonlySet<string> = new Set([
  "bypassPermissions",
  "acceptEdits",
  "auto",
  "dontAsk",
]);

/** The values of Antigravity's `--mode` that stop the agent asking. */
const DENIED_AGY_MODES: ReadonlySet<string> = new Set(["auto", "accept-edits"]);

/**
 * The denied flags in `argv`, each once, as written. `--permission-mode` is
 * denied for four of its values, as two arguments or as one with `=`. A flag is
 * split from its value at the first `=` only, so a value that holds more of them
 * (`--config=foo={approval_policy="never"}`) is kept whole.
 */
export function deniedFlags(argv: readonly string[]): string[] {
  const found = new Set<string>();
  argv.forEach((arg, index) => {
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    const value = inline ?? argv[index + 1];
    if (DENIED_FLAGS.has(flag) || /^-[^-]*p/.test(arg)) {
      found.add(arg);
    } else if (
      flag === PERMISSION_MODE_FLAG &&
      value !== undefined &&
      DENIED_PERMISSION_MODES.has(value)
    ) {
      found.add(inline === undefined ? `${arg} ${value}` : arg);
    } else if (flag === "--mode" && value !== undefined && DENIED_AGY_MODES.has(value)) {
      found.add(inline === undefined ? `${arg} ${value}` : arg);
    } else if (
      ((flag === "-a" || flag === "--ask-for-approval") && value === "never") ||
      /^-a=?never$/.test(arg)
    ) {
      found.add(arg);
    } else if (
      ((flag === "-s" || flag === "--sandbox") && value === "danger-full-access") ||
      /^-s=?danger-full-access$/.test(arg)
    ) {
      found.add(arg);
    } else if (
      ((flag === "-c" || flag === "--config") &&
        value !== undefined &&
        CODEX_POLICY_SETTING.test(value)) ||
      // The value stuck to the flag: `-capproval_policy=never`.
      (/^-c[^-]/.test(arg) && CODEX_POLICY_SETTING.test(arg))
    ) {
      found.add(arg);
    } else if (index > 0 && (arg === "exec" || arg === "e")) {
      // Codex's one-shot run (`e` is its alias), which asks for nothing. It may
      // come after global flags, such as `codex --model o3 e`.
      found.add(arg);
    }
  });
  return [...found];
}

export interface Provider {
  name: string;
  argv: readonly string[];
  prompt: string;
  supportsReadOnly: boolean;
  readOnlyArgs: readonly string[];
  models?: readonly ChatModelOption[];
  defaultModel?: string;
  defaultEffort?: ChatEffort;
}

export type Providers = ReadonlyMap<string, Provider>;

export function loadProviders(config: HoltConfig["providers"]): Providers {
  const providers = new Map<string, Provider>();
  for (const [name, provider] of Object.entries(config)) {
    const models = provider.models?.map((m): ChatModelOption => ({
      id: m.id,
      display_name: m.display_name ?? m.id,
      ...(m.description === undefined ? {} : { description: m.description }),
      ...(m.overflow ? { overflow: true } : {}),
      supported_efforts: [...m.supported_efforts],
    }));
    providers.set(name, {
      name,
      argv: provider.argv,
      prompt: provider.prompt,
      supportsReadOnly: provider.supports_read_only,
      readOnlyArgs: provider.read_only_args,
      ...(models === undefined ? {} : { models }),
      ...(provider.default_model === undefined ? {} : { defaultModel: provider.default_model }),
      ...(provider.default_effort === undefined ? {} : { defaultEffort: provider.default_effort }),
    });
  }
  return providers;
}

/** Why the provider may not run a session of `mode`; undefined when it may. */
export function modeProblem(provider: Provider, mode: SessionMode): string | undefined {
  if (mode === "draft") {
    return undefined;
  }
  if (
    ["sh", "bash", "zsh", "dash", "ash", "ksh", "env"].includes(basename(provider.argv[0] ?? ""))
  ) {
    return `provider ${provider.name} cannot run ${mode} sessions: wrapper executables are not allowed`;
  }
  const denied = deniedFlags([
    ...provider.argv,
    ...(mode === "own" ? provider.readOnlyArgs : []),
    provider.prompt,
  ]);
  if (denied.length > 0) {
    return `provider ${provider.name} cannot run ${mode} sessions: its arguments turn permission prompts off (${denied.join(", ")})`;
  }
  if (mode === "own" && !provider.supportsReadOnly) {
    return `provider ${provider.name} cannot run own sessions: it has no read-only mode (supports_read_only is false)`;
  }
  return undefined;
}

/** What `GET /api/sessions` says of a provider. */
export function describeProvider(provider: Provider): SessionProviderDto {
  const problems = (["pair", "own"] as const)
    .map((mode) => modeProblem(provider, mode))
    .filter((problem): problem is string => problem !== undefined);
  const modes = (["draft", "pair", "own"] as const).filter(
    (mode) => modeProblem(provider, mode) === undefined,
  );
  return {
    name: provider.name,
    supports_read_only: provider.supportsReadOnly,
    problems,
    modes,
    chat: chatLaunch(provider).ok,
  };
}

/**
 * The command of a session: the program, then `read_only_args` for an `own`
 * session, then the prompt with the item's key in it. Throws for a key that is
 * not plain text.
 */
export function buildArgv(provider: Provider, mode: SessionMode, key: string): string[] {
  if (!isSafeIssueKey(key)) {
    throw new Error("the key is not safe to put in a prompt");
  }
  const argv = [...provider.argv, ...(mode === "own" ? provider.readOnlyArgs : [])];
  if (provider.prompt !== "") {
    argv.push("--", provider.prompt.split(PROMPT_KEY_PLACEHOLDER).join(key));
  }
  const denied = mode === "draft" ? [] : deniedFlags(argv);
  if (denied.length > 0) {
    throw new Error(`the command holds a denied flag (${denied.join(", ")})`);
  }
  return argv;
}

/**
 * Flags the chat runner sets itself (agent-runner/runner.mjs refuses them too):
 * the I/O format, the permission mode and prompts, session resume, and the tool lists.
 */
const CHAT_OWNED_FLAGS =
  /^(?:-p|-r|--print|--resume|--session-id|--include-partial-messages|--input-format|--output-format|--permission-mode|--permission-prompts|--permission-prompt-tool|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--allowed-?[tT]ools|--disallowed-?[tT]ools|--tools|--settings|--bare|--setting-sources)(?:=|$)/;

/**
 * Where the `/contribute` skill is on the server (deploy/provision.sh, step_agent_skills).
 * Codex has no slash commands of Claude's, so it is told to read the file.
 */
export const CONTRIBUTE_SKILL_PATH = "/home/agent/.claude/skills/contribute/SKILL.md";

/** What opens a Codex chat whose provider configures no prompt of its own. */
export const CODEX_OPENING_PROMPT =
  `Read the file ${CONTRIBUTE_SKILL_PATH} and follow it in Holt mode for ${PROMPT_KEY_PLACEHOLDER}. ` +
  "If you cannot read it, say so and stop.";

/**
 * The initial prompt a chat session sends once on start, with `{key}` expanded,
 * or undefined when the provider configures no prompt. A Codex or Gemini provider
 * without one is told to follow the installed skill.
 */
export function chatInitialPrompt(provider: Provider, key: string): string | undefined {
  const kind = chatKind(provider);
  const prompt =
    provider.prompt === "" && (kind === "codex" || kind === "gemini")
      ? CODEX_OPENING_PROMPT
      : provider.prompt;
  if (prompt === "") {
    return undefined;
  }
  if (!isSafeIssueKey(key)) {
    throw new Error("the key is not safe to put in a prompt");
  }
  return prompt.split(PROMPT_KEY_PLACEHOLDER).join(key);
}

/** The CLI a chat of this provider would drive, by the name of its program. */
export function chatKind(provider: Provider): ChatKind | undefined {
  const command = provider.argv[0];
  if (command === undefined || command.split("/").includes("..")) return undefined;
  const found = /^(?:\/[A-Za-z0-9_./-]*\/)?(claude|codex|agy)$/.exec(command);
  const bin = found?.[1];
  if (bin === "agy") return "gemini";
  return bin as ChatKind | undefined;
}

export type ChatKind = "claude" | "codex" | "gemini";

export type ChatLaunch =
  { ok: true; kind: ChatKind; command: string; args: string[] } | { ok: false; problem: string };

/**
 * What a chat session runs of a provider: the `claude`, `codex`, or `agy` CLI. A claude provider
 * may add arguments (`--model opus`). The permission flags are the runner's, by mode, so
 * a provider that sets any of them cannot run a chat, in any mode. Codex and Gemini providers'
 * arguments reach nothing: the runner builds their whole command line, so only
 * `--model` is read, as the model a chat starts with, and anything else is refused.
 * `read_only_args` belongs to terminal sessions (`own` chat enforces read-only in
 * the runner); `prompt` is sent once as the chat's initial turn via `chatInitialPrompt`.
 */
export function chatLaunch(provider: Provider): ChatLaunch {
  const [command, ...args] = provider.argv;
  const kind = chatKind(provider);
  if (command === undefined || kind === undefined) {
    return {
      ok: false,
      problem: `provider ${provider.name} cannot run chat sessions: only the claude, codex and agy CLIs can`,
    };
  }
  if (kind === "codex" || kind === "gemini") {
    const left = [...args];
    const at = left.findIndex((arg) => arg === "--model" || arg === "-m");
    if (at >= 0) left.splice(at, 2);
    const rest = left.filter((arg) => !arg.startsWith("--model="));
    const label = kind === "codex" ? "Codex" : "Gemini";
    return rest.length === 0
      ? { ok: true, kind, command, args: [] }
      : {
          ok: false,
          problem: `provider ${provider.name} cannot run chat sessions: a ${label} chat takes no arguments but --model (${rest.join(", ")})`,
        };
  }
  const owned = args.filter((arg) => CHAT_OWNED_FLAGS.test(arg));
  const denied = [...new Set([...owned, ...deniedFlags(args)])];
  if (denied.length > 0) {
    return {
      ok: false,
      problem: `provider ${provider.name} cannot run chat sessions: its arguments set what the chat sets itself (${denied.join(", ")})`,
    };
  }
  return { ok: true, kind, command, args };
}

/** Why a chat of `mode` may not run on this provider; undefined when it may. */
export function chatModeProblem(provider: Provider, mode: SessionMode): string | undefined {
  const launch = chatLaunch(provider);
  if (!launch.ok) return launch.problem;
  if (launch.kind === "codex" && mode === "own") {
    return "Codex is not available in own mode: in your own picks the agent may not write code, and Codex has no way to hold that.";
  }
  return modeProblem(provider, mode);
}
