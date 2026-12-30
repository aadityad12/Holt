/**
 * Provider-neutral chat model catalog, validation, and preference persistence.
 *
 * Each chat-capable provider exposes a grouped list of selectable models and the
 * effort levels each model supports. Models reported by the live CLI (cached in
 * SQLite) take priority over configured provider models, which take priority over
 * built-in defaults. Providers that cannot chat yet are excluded from the catalog.
 */
import {
  CHAT_EFFORTS,
  chatEffortSchema,
  chatModelOptionSchema,
  isChatEffort,
  isSafeModelName,
  type ChatEffort,
  type ChatModelChoice,
  type ChatModelOption,
  type ChatProviderModelsDto,
  type SessionMode,
} from "@holt/shared";
import type { Db } from "../db.js";
import { REDACTED, redactText } from "../redact.js";
import {
  chatLaunch,
  chatKind,
  chatModeProblem,
  type ChatLaunch,
  type Provider,
  type Providers,
} from "../sessions/providers.js";

/** Sensible fallback models for Claude before the CLI has reported its live list. */
export const DEFAULT_CLAUDE_MODELS: readonly ChatModelOption[] = [
  {
    id: "default",
    display_name: "Default (recommended)",
    description: "CLI default model",
    supported_efforts: [...CHAT_EFFORTS],
  },
  {
    id: "opus",
    display_name: "Opus",
    description: "For complex work and everyday tasks",
    supported_efforts: [...CHAT_EFFORTS],
  },
  {
    id: "sonnet",
    display_name: "Sonnet",
    description: "Balanced speed and capability",
    supported_efforts: [...CHAT_EFFORTS],
  },
  {
    id: "haiku",
    display_name: "Haiku",
    description: "Fastest for quick answers",
    supported_efforts: [...CHAT_EFFORTS],
  },
];

/**
 * What Codex offers before its CLI has reported a list: its own configured model. The
 * first Codex chat replaces this with the list of the owner's account.
 */
export const DEFAULT_CODEX_MODELS: readonly ChatModelOption[] = [
  {
    id: "default",
    display_name: "Codex default",
    description: "The model your Codex is set to",
    supported_efforts: ["low", "medium", "high"],
  },
];

/**
 * What Gemini (Antigravity) offers before `agy acp` has reported the account's live
 * list. The first Gemini chat replaces this with the live list of the owner's account.
 */
export const DEFAULT_GEMINI_MODELS: readonly ChatModelOption[] = [
  {
    id: "default",
    display_name: "Gemini default",
    description: "The model your Antigravity account is set to",
    supported_efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-neon",
    display_name: "Gemini Neon",
    description: "Frontier reasoning and coding model",
    supported_efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-carbon",
    display_name: "Gemini Carbon",
    description: "Deep reasoning flagship model",
    supported_efforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-helium",
    display_name: "Gemini Helium",
    description: "Balanced reasoning model",
    supported_efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-hydrogen",
    display_name: "Gemini Hydrogen",
    description: "Fast everyday model",
    supported_efforts: ["low", "medium", "high", "xhigh"],
  },
];

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
};

function labelOf(name: string): string {
  return PROVIDER_LABELS[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/** Extracts `--model` or `--effort` from a provider's static args, if set. */
export function staticFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function scrubText(text: string, maxChars: number): string {
  return redactText(text).replace(EMAIL_PATTERN, REDACTED).slice(0, maxChars);
}

/** Whether a model name holds a credential or an account: such a name cannot be scrubbed. */
function unsafeName(name: string | undefined): boolean {
  return name !== undefined && (name.includes("@") || redactText(name) !== name);
}

/**
 * What may be kept of a list a CLI reported, which can name the owner's account. A model
 * whose id or resolved model looks like a credential or an email address is left out; the
 * texts lose theirs. Fields that Holt does not know are dropped.
 */
function sanitizeCliModels(models: readonly unknown[]): ChatModelOption[] {
  const out: ChatModelOption[] = [];
  for (const model of models) {
    const parsed = chatModelOptionSchema.safeParse(model);
    if (!parsed.success) continue;
    const { data } = parsed;
    if (unsafeName(data.id) || unsafeName(data.resolved_model)) continue;
    out.push({
      ...data,
      display_name: scrubText(data.display_name, 120),
      ...(data.description === undefined ? {} : { description: scrubText(data.description, 300) }),
    });
  }
  return out;
}

export type ChoiceValidation =
  | { ok: true; choice: { provider: string; model: string; effort: ChatEffort | null } }
  | { ok: false; error: string };

interface CachedModelsRow {
  provider: string;
  models_json: string;
}

interface PreferenceRow {
  provider: string;
  model: string;
  effort: string | null;
}

/**
 * Keeps the available models per chat-capable provider, validates owner choices,
 * and persists both the CLI-discovered model cache and the last chosen default.
 */
export class ChatModelRegistry {
  private readonly chatProviders = new Map<string, Provider>();
  private cached: Map<string, ChatModelOption[]> | undefined;
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    providers: Providers,
    now: () => number = Date.now,
  ) {
    this.now = now;
    for (const [name, provider] of providers) {
      if (chatLaunch(provider).ok) {
        this.chatProviders.set(name, provider);
      }
    }
  }

  /** Read on first use, so a database without the table fails only then. */
  private get cliCache(): Map<string, ChatModelOption[]> {
    if (this.cached === undefined) {
      const rows = this.db
        .prepare("SELECT provider, models_json FROM chat_provider_models")
        .all() as CachedModelsRow[];
      this.cached = new Map();
      for (const row of rows) {
        if (!this.chatProviders.has(row.provider)) continue;
        const parsed = this.parseModelsJson(row.models_json);
        if (parsed.length > 0) this.cached.set(row.provider, parsed);
      }
    }
    return this.cached;
  }

  private parseModelsJson(text: string): ChatModelOption[] {
    try {
      const raw = JSON.parse(text) as unknown;
      // Again on reading: an earlier version stored the list as the CLI gave it.
      return Array.isArray(raw) ? sanitizeCliModels(raw) : [];
    } catch {
      return [];
    }
  }

  /** Whether `provider` is configured and supports chat sessions. */
  isChatProvider(provider: string): boolean {
    return this.chatProviders.has(provider);
  }

  /**
   * Updates the live CLI model list for a chat-capable provider and persists it, without
   * credentials and email addresses. False when nothing of the list could be kept.
   */
  updateCliModels(provider: string, models: readonly ChatModelOption[]): boolean {
    if (!this.chatProviders.has(provider) || models.length === 0) return false;
    const valid = sanitizeCliModels(models);
    if (valid.length === 0) return false;
    this.cliCache.set(provider, valid);
    this.db
      .prepare(
        "INSERT INTO chat_provider_models (provider, models_json, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(provider) DO UPDATE SET models_json = excluded.models_json, updated_at = excluded.updated_at",
      )
      .run(provider, JSON.stringify(valid), new Date(this.now()).toISOString());
    return true;
  }

  /**
   * The catalog of chat-capable providers and their models. A provider says why it
   * cannot be used: for a chat of `mode`, or else because `availability` has a reason
   * for it (not signed in, say).
   */
  providers(
    mode?: SessionMode,
    availability?: ReadonlyMap<string, string>,
  ): ChatProviderModelsDto[] {
    const out: ChatProviderModelsDto[] = [];
    for (const [name, provider] of this.chatProviders) {
      const why =
        (mode === undefined ? undefined : chatModeProblem(provider, mode)) ??
        availability?.get(name);
      const described = this.describeProvider(name, provider);
      out.push(why === undefined ? described : { ...described, unavailable: why.slice(0, 300) });
    }
    return out;
  }

  /** What a chat of `provider` runs, and whether a chat of `mode` may. */
  launch(provider: string, mode: SessionMode): ChatLaunch {
    const prov = this.chatProviders.get(provider);
    if (prov === undefined) return { ok: false, problem: "provider is not available for chat" };
    const problem = chatModeProblem(prov, mode);
    return problem === undefined ? chatLaunch(prov) : { ok: false, problem };
  }

  /** What to call a model of a provider in a note: "Opus (Claude)". */
  nameOf(provider: string, model: string): string {
    let known = this.findModel(provider, model);
    let name = model;
    // "default" is whatever the CLI is set to: name that model, when it says which.
    if (model === "default") {
      const resolved = known?.id === "default" ? known.resolved_model : undefined;
      known = resolved === undefined ? undefined : this.findModel(provider, resolved);
      if (known?.id === "default") known = undefined;
      if (known === undefined && resolved === undefined) return labelOf(provider);
      name = resolved ?? model;
    }
    return `${known?.display_name ?? name} (${labelOf(provider)})`;
  }

  private describeProvider(name: string, provider: Provider): ChatProviderModelsDto {
    const cli = this.cliCache.get(name);
    let models: ChatModelOption[];
    let source: "cli" | "config" | "default";
    if (cli !== undefined && cli.length > 0) {
      models = cli;
      source = "cli";
    } else if (provider.models !== undefined && provider.models.length > 0) {
      models = [...provider.models];
      source = "config";
    } else {
      const kind = chatKind(provider);
      models = [
        ...(kind === "codex"
          ? DEFAULT_CODEX_MODELS
          : kind === "gemini"
            ? DEFAULT_GEMINI_MODELS
            : DEFAULT_CLAUDE_MODELS),
      ];
      source = "default";
    }
    const argModel = staticFlagValue(provider.argv.slice(1), "--model");
    const argEffort = staticFlagValue(provider.argv.slice(1), "--effort");
    const defaultModel =
      (provider.defaultModel && isSafeModelName(provider.defaultModel)
        ? provider.defaultModel
        : undefined) ??
      (argModel && isSafeModelName(argModel) ? argModel : undefined) ??
      models[0]?.id ??
      "default";
    const defaultEffort =
      provider.defaultEffort ?? (argEffort && isChatEffort(argEffort) ? argEffort : null);
    const kind = chatKind(provider);
    return {
      provider: name,
      ...(kind !== undefined ? { kind } : {}),
      label: labelOf(name),
      models,
      default_model: defaultModel,
      default_effort: defaultEffort,
      source,
    };
  }

  /** Looks up one model option for a provider, matching by id or resolved_model. */
  findModel(provider: string, model: string): ChatModelOption | undefined {
    const prov = this.chatProviders.get(provider);
    if (prov === undefined) return undefined;
    const { models } = this.describeProvider(provider, prov);
    return models.find((m) => m.id === model) ?? models.find((m) => m.resolved_model === model);
  }

  /**
   * Validates a requested `{ provider, model, effort }` choice strictly.
   * Refuses non-chat providers, unsafe names, models the provider does not offer
   * (other than its configured default) and efforts the model does not support.
   */
  validateChoice(input: { provider: unknown; model: unknown; effort?: unknown }): ChoiceValidation {
    if (typeof input.provider !== "string" || !this.chatProviders.has(input.provider)) {
      return { ok: false, error: "provider is not available for chat" };
    }
    if (typeof input.model !== "string" || !isSafeModelName(input.model)) {
      return { ok: false, error: "invalid model name" };
    }
    let effort: ChatEffort | null = null;
    if (input.effort !== undefined && input.effort !== null) {
      const parsed = chatEffortSchema.safeParse(input.effort);
      if (!parsed.success) {
        return { ok: false, error: "invalid effort level" };
      }
      effort = parsed.data;
    }
    const known = this.findModel(input.provider, input.model);
    if (known === undefined) {
      const prov = this.chatProviders.get(input.provider)!;
      if (input.model !== this.describeProvider(input.provider, prov).default_model) {
        return { ok: false, error: "that model is not offered" };
      }
    } else if (effort !== null && !known.supported_efforts.includes(effort)) {
      return {
        ok: false,
        error:
          known.supported_efforts.length === 0
            ? `model ${known.display_name} does not support effort levels`
            : `model ${known.display_name} does not support effort "${effort}"`,
      };
    }
    return {
      ok: true,
      choice: { provider: input.provider, model: input.model, effort },
    };
  }

  /** The owner's last saved choice, when its provider still offers it. */
  lastChoice(): ChatModelChoice | null {
    const row = this.db
      .prepare("SELECT provider, model, effort FROM chat_preferences WHERE id = 1")
      .get() as PreferenceRow | undefined;
    if (row === undefined) return null;
    // A refreshed list may have dropped the effort: keep the model without it.
    for (const effort of [row.effort, null]) {
      const checked = this.validateChoice({ provider: row.provider, model: row.model, effort });
      if (checked.ok) return checked.choice;
    }
    return null;
  }

  /** Saves the owner's last chosen model and effort as the default for new chats. */
  saveLastChoice(choice: { provider: string; model: string; effort: ChatEffort | null }): void {
    this.db
      .prepare(
        "INSERT INTO chat_preferences (id, provider, model, effort, updated_at) VALUES (1, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, model = excluded.model, " +
          "effort = excluded.effort, updated_at = excluded.updated_at",
      )
      .run(choice.provider, choice.model, choice.effort, new Date(this.now()).toISOString());
  }

  /**
   * The choice a new chat of `provider` starts with: what the request names, else
   * what was chosen last, else the provider's default. An effort that was not
   * asked for is left out when the model cannot use it.
   */
  resolveStartChoice(
    provider: string,
    requested?: { model?: unknown; effort?: unknown },
  ): ChoiceValidation {
    const prov = this.chatProviders.get(provider);
    if (prov === undefined) {
      return { ok: false, error: "provider is not available for chat" };
    }
    const described = this.describeProvider(provider, prov);
    const last = this.lastChoice();
    const saved = last?.provider === provider ? last : null;
    const model = requested?.model ?? saved?.model ?? described.default_model;
    let effort: unknown = requested?.effort;
    if (effort === undefined) {
      const usual = saved === null ? described.default_effort : (saved.effort ?? null);
      const known = typeof model === "string" ? this.findModel(provider, model) : undefined;
      effort =
        usual !== null && known !== undefined && !known.supported_efforts.includes(usual)
          ? null
          : usual;
    }
    return this.validateChoice({ provider, model, effort });
  }
}
