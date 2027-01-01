/**
 * Whether each chat provider's CLI can be used right now. Holt cannot see the
 * agent's home, so it asks the chat broker (`agentctl provider-status`), which
 * answers with a state and nothing else.
 *
 * Only a definite answer blocks anything. `unknown` (a CLI of the owner's own, a
 * broker from before this, a probe that failed) never stops a chat.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ProviderCheckResultDto,
  ProviderKind,
  ProviderReadinessState,
  ProviderStatusDto,
} from "@holt/shared";
import type { ChatModelRegistry } from "../chat/models.js";
import { redactText } from "../redact.js";
import { chatKind, type Providers } from "../sessions/providers.js";
import { AGENTCTL_PATH, SUDO_PATH, type ExecFileFn } from "../workspaces/agentctl.js";

/** How long one answer of the probe is used again. */
export const PROBE_CACHE_MS = 60_000;
/** Longer than the broker's ten seconds, so it stops the CLI itself first. */
export const PROBE_TIMEOUT_MS = 20_000;
const MAX_DETAIL_CHARS = 300;

const PROGRAMS: Readonly<Record<ProviderKind, string>> = {
  claude: "claude",
  codex: "codex",
  gemini: "agy",
};

/** What the owner runs on the host to sign a CLI in (deploy/files/holt). */
export const SIGN_IN_COMMANDS: Readonly<Record<ProviderKind, string>> = {
  claude: "holt providers login claude",
  codex: "holt providers login codex",
  gemini: "holt providers login gemini",
};

const CLI_NAMES: Readonly<Record<ProviderKind, string>> = {
  claude: "Claude CLI (claude)",
  codex: "Codex CLI (codex)",
  gemini: "Gemini CLI (agy)",
};

/** The states `agentctl provider-status` may answer with. */
const PROBE_STATES: readonly ProviderReadinessState[] = [
  "ready",
  "signed_out",
  "not_installed",
  "unsupported_account",
  "unknown",
];

export type ProviderProbe = (kind: ProviderKind) => Promise<ProviderReadinessState>;

/** A handshake with a provider's CLI that sends no prompt. Its `detail` must hold no secret. */
export type VerifyRunner = (provider: string) => Promise<{
  ok: boolean;
  state: ProviderReadinessState;
  detail: string;
  modelsCount?: number;
}>;

const runFile: ExecFileFn = async (file, args, options) => {
  const { stdout } = await promisify(execFile)(file, [...args], { ...options, encoding: "utf8" });
  return { stdout };
};

/** The probe of a real box. Any failure, and any answer it does not know, is `unknown`. */
export function createProviderProbe(exec: ExecFileFn = runFile): ProviderProbe {
  return async (kind) => {
    try {
      const { stdout } = await exec(
        SUDO_PATH,
        ["-n", "-u", "agent", AGENTCTL_PATH, "provider-status", kind],
        { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin" } },
      );
      const answer = JSON.parse(stdout) as { ok?: unknown; state?: unknown } | null;
      const state = PROBE_STATES.find((known) => known === answer?.state);
      return answer?.ok === true && state !== undefined ? state : "unknown";
    } catch {
      return "unknown";
    }
  };
}

export interface ProviderReadinessOptions {
  providers: Providers;
  models: ChatModelRegistry;
  probe?: ProviderProbe;
  verifyRunner?: VerifyRunner;
  now?: () => number;
}

interface ProbeAnswer {
  state: ProviderReadinessState;
  at: number;
}

export class ProviderReadinessService {
  private readonly providers: Providers;
  private readonly models: ChatModelRegistry;
  private readonly probe: ProviderProbe;
  private readonly verifyRunner: VerifyRunner | undefined;
  private readonly now: () => number;
  private readonly answers = new Map<ProviderKind, ProbeAnswer>();
  /** A handshake belongs to one configured provider, even when several use the same CLI. */
  private readonly verified = new Map<string, ProbeAnswer>();
  private readonly running = new Map<ProviderKind, Promise<ProbeAnswer>>();
  /** The check of each provider that is running now, for callers that come together. */
  private readonly inFlightChecks = new Map<string, Promise<ProviderCheckResultDto>>();
  /** Providers whose CLI refused a chat although it says it is signed in. */
  private readonly expired = new Set<string>();

  constructor(options: ProviderReadinessOptions) {
    this.providers = options.providers;
    this.models = options.models;
    this.probe = options.probe ?? createProviderProbe();
    this.verifyRunner = options.verifyRunner;
    this.now = options.now ?? Date.now;
  }

  /** Whether `provider` is a configured chat provider, which is what can be checked. */
  isChatProvider(provider: string): boolean {
    return this.models.isChatProvider(provider);
  }

  /** A chat turn said this provider is not signed in. */
  markSignInExpired(provider: string): void {
    if (this.providers.has(provider)) this.expired.add(provider);
  }

  /** A check or a chat turn of this provider worked. */
  clearSignInExpired(provider: string): void {
    this.expired.delete(provider);
    this.verified.delete(provider);
  }

  /**
   * Why a chat cannot use `provider`, from what is known now; undefined when it may
   * try. It asks nothing: an answer older than the cache counts as unknown. Use
   * `availability()` to have the providers asked first.
   */
  unavailableReason(provider: string): string | undefined {
    const kind = this.kindOf(provider);
    if (kind === undefined) return undefined;
    const answer = this.cachedAnswer(provider, kind);
    return reasonFor(this.stateOf(provider, answer?.state ?? "unknown"), kind);
  }

  /** Every chat provider that cannot be used, and why, for `ChatModelRegistry.providers()`. */
  async availability(): Promise<ReadonlyMap<string, string>> {
    const out = new Map<string, string>();
    for (const status of await this.list()) {
      const reason = status.kind === undefined ? undefined : reasonFor(status.state, status.kind);
      if (reason !== undefined) out.set(status.provider, reason);
    }
    return out;
  }

  /** The state of every chat provider. `refresh` asks again instead of using the cache. */
  async list(options: { refresh?: boolean } = {}): Promise<ProviderStatusDto[]> {
    return Promise.all(
      this.models.providers().map(async (entry) => {
        const kind = this.kindOf(entry.provider);
        const answer = await this.answerFor(entry.provider, options.refresh === true);
        const state = this.stateOf(entry.provider, answer.state);
        const detail =
          kind === undefined || state === "unknown"
            ? "Sign-in could not be checked."
            : reasonFor(state, kind);
        return {
          provider: entry.provider,
          ...(kind === undefined ? {} : { kind }),
          label: entry.label,
          state,
          ...(detail === undefined ? {} : { detail }),
          ...(kind !== undefined && (state === "signed_out" || state === "sign_in_expired")
            ? { sign_in_command: SIGN_IN_COMMANDS[kind] }
            : {}),
          checked_at: new Date(answer.at).toISOString(),
          models_count: entry.models.length,
        };
      }),
    );
  }

  /**
   * Ask the CLI again and verify the sign-in unless the probe already ruled it out.
   * Callers that come together share one check, because each one starts a process.
   */
  async check(provider: string): Promise<ProviderCheckResultDto> {
    const shared = this.inFlightChecks.get(provider);
    if (shared !== undefined) return shared;
    // A tick later, so the entry is there before the check can end and remove it.
    const running = Promise.resolve()
      .then(() => this.runCheck(provider))
      .finally(() => this.inFlightChecks.delete(provider));
    this.inFlightChecks.set(provider, running);
    return running;
  }

  private async runCheck(provider: string): Promise<ProviderCheckResultDto> {
    const started = this.now();
    const kind = this.kindOf(provider);
    const label =
      this.models.providers().find((entry) => entry.provider === provider)?.label ?? provider;
    const { state: probed } = await this.answerFor(provider, true);
    const result = (
      state: ProviderReadinessState,
      detail: string,
      modelsCount?: number,
    ): ProviderCheckResultDto => ({
      provider,
      ok: state === "ready",
      state,
      detail: redactText(detail).slice(0, MAX_DETAIL_CHARS),
      duration_ms: Math.max(0, Math.round(this.now() - started)),
      ...(modelsCount === undefined ? {} : { models_count: modelsCount }),
    });

    if (
      kind !== undefined &&
      (probed === "ready" || probed === "unknown") &&
      this.verifyRunner !== undefined
    ) {
      let verified: Awaited<ReturnType<VerifyRunner>>;
      try {
        verified = await this.verifyRunner(provider);
      } catch {
        return result("unknown", `The check of ${label} did not finish.`);
      }
      // A failure is never reported as ready, whatever state came with it.
      const state = verified.ok ? "ready" : verified.state === "ready" ? "unknown" : verified.state;
      this.verified.set(provider, { state, at: this.now() });
      if (state === "ready" || state === "signed_out" || state === "unsupported_account")
        this.expired.delete(provider);
      if (state === "sign_in_expired") this.expired.add(provider);
      return result(
        state,
        verified.ok ? `${label} is signed in and ready.` : verified.detail,
        verified.modelsCount,
      );
    }

    // Nothing here can tell that a sign-in has expired: let a chat try again.
    if (probed === "ready" || probed === "unknown") this.expired.delete(provider);
    const state = this.stateOf(provider, probed);
    if (state === "ready") return result(state, `${label} is signed in and ready.`);
    const reason = kind === undefined ? undefined : reasonFor(state, kind);
    return result(state, reason ?? `${label} could not be checked. A chat may still work.`);
  }

  private kindOf(provider: string): ProviderKind | undefined {
    const configured = this.providers.get(provider);
    return configured === undefined ? undefined : chatKind(configured);
  }

  /**
   * Whether the configured program is the one the probe asks about: the box's own
   * install, by its path or by its bare name, which a chat's PATH finds there first.
   */
  private standard(provider: string): boolean {
    const kind = this.kindOf(provider);
    if (kind === undefined) return false;
    const program = this.providers.get(provider)?.argv[0];
    return program === PROGRAMS[kind] || program === `/opt/holt/agent-cli/bin/${PROGRAMS[kind]}`;
  }

  private fresh(answer: ProbeAnswer): boolean {
    return this.now() - answer.at < PROBE_CACHE_MS;
  }

  private stateOf(provider: string, probed: ProviderReadinessState): ProviderReadinessState {
    if (probed === "signed_out" || probed === "not_installed" || probed === "unsupported_account") {
      this.expired.delete(provider);
      return probed;
    }
    return this.expired.has(provider) ? "sign_in_expired" : probed;
  }

  private cachedAnswer(provider: string, kind: ProviderKind): ProbeAnswer | undefined {
    const checked = this.verified.get(provider);
    if (checked !== undefined && this.fresh(checked)) return checked;
    const probe = this.standard(provider) ? this.answers.get(kind) : undefined;
    return probe !== undefined && this.fresh(probe) ? probe : undefined;
  }

  private async answerFor(provider: string, refresh: boolean): Promise<ProbeAnswer> {
    const kind = this.kindOf(provider);
    if (refresh) this.verified.delete(provider);
    else if (kind !== undefined) {
      const cached = this.cachedAnswer(provider, kind);
      if (cached !== undefined) return cached;
    }
    if (kind === undefined || !this.standard(provider)) {
      return { state: "unknown", at: this.now() };
    }
    const shared = this.running.get(kind);
    if (shared !== undefined) return shared;
    const asked = this.ask(kind);
    this.running.set(kind, asked);
    return asked;
  }

  private async ask(kind: ProviderKind): Promise<ProbeAnswer> {
    let state: ProviderReadinessState;
    try {
      // Called a tick later, so even a probe that throws at once ends after `running` holds this.
      state = await Promise.resolve().then(() => this.probe(kind));
    } catch {
      state = "unknown";
    } finally {
      this.running.delete(kind);
    }
    const answer = { state, at: this.now() };
    this.answers.set(kind, answer);
    return answer;
  }
}

/** Why a state stops a chat; undefined for `ready` and `unknown`, which never do. */
function reasonFor(state: ProviderReadinessState, kind: ProviderKind): string | undefined {
  const signIn = `On the host, run: ${SIGN_IN_COMMANDS[kind]}`;
  switch (state) {
    case "not_installed":
      return `${CLI_NAMES[kind]} is not installed on this host.`;
    case "signed_out":
      return `Not signed in. ${signIn}`;
    case "sign_in_expired":
      return `Sign-in expired. ${signIn}`;
    case "unsupported_account":
      return "Unsupported account type for Holt.";
    default:
      return undefined;
  }
}
