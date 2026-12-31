import { randomBytes } from "node:crypto";
import type { ChatEffort, ChatProviderModelsDto } from "@holt/shared";
import { type ChatLauncher } from "../chat/process.js";
import { chatLaunch, type Providers } from "./providers.js";

/** The runner reads one request line of less than this many bytes. */
export const DOCUMENT_REQUEST_LIMIT = 1024 * 1024;
const DEADLINE_MS = 5 * 60_000;

export interface DocumentInput {
  instruction: string;
  files: readonly { name: string; text: string }[];
  /** A JSON Schema the provider's final answer must match (Claude Code's `--json-schema`). */
  output_schema?: Record<string, unknown>;
}

/** Why a run ended without a result. Codes only: never output or document text. */
export type DocumentFailure =
  "timeout" | "cleanup_unconfirmed" | "provider" | "too_large" | "interrupted";

export class DocumentRunError extends Error {
  constructor(readonly reason: DocumentFailure) {
    super(`document run failed: ${reason}`);
  }
}

/** The bytes of the request line a run would send, which must stay under the limit. */
export function documentRequestBytes(input: DocumentInput): number {
  return Buffer.byteLength(JSON.stringify({ type: "document_request", ...input }));
}

export interface DocumentRunOptions {
  /** Override the default deadline (clamped to 1..DEADLINE_MS). */
  timeoutMs?: number;
  /**
   * The model and effort of this run, in place of what the provider's own arguments say.
   * "default" is the model the CLI is set to. Without `model`, `effort` is not read.
   */
  model?: string;
  effort?: ChatEffort | null;
  /** Ends the run, with the reason `interrupted`. */
  signal?: AbortSignal;
  /** The caller has a session slot already, so a full server does not refuse the run. */
  holdsSlot?: boolean;
}

export interface DocumentSessions {
  providers(): string[];
  /** The models a run may name, for each of `providers()`. */
  models(): ChatProviderModelsDto[];
  hasCapacity(): boolean;
  run(
    provider: string,
    input: DocumentInput,
    app: string,
    options?: DocumentRunOptions,
  ): Promise<string>;
}

/** A value the document runner takes for a flag; `[1m]` names a long-context model. */
const ARGUMENT_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?:\[1m\])?$/;

/** Some chat CLI arguments can re-enable tools or write diagnostic files. */
function documentArgs(args: readonly string[]): string[] | undefined {
  const result: string[] = [];
  const flags = new Set(["--model", "--effort"]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined) return undefined;
    const equals = argument.indexOf("=");
    const name = equals === -1 ? argument : argument.slice(0, equals);
    const inline = equals === -1 ? undefined : argument.slice(equals + 1);
    const value = inline ?? args[++index];
    if (!flags.delete(name) || value === undefined || !ARGUMENT_VALUE.test(value)) return undefined;
    result.push(name, value);
  }
  return result;
}

function choiceArgs(model: string, effort: ChatEffort | null | undefined): string[] | undefined {
  return documentArgs([
    ...(model === "default" ? [] : ["--model", model]),
    ...(effort ? ["--effort", effort] : []),
  ]);
}

export class PrivateDocumentSessions implements DocumentSessions {
  private readonly launches = new Map<string, { command: string; args: string[] }>();
  private readonly running = new Map<string, () => Promise<void>>();
  private closed = false;

  constructor(
    private readonly launcher: ChatLauncher,
    providers: Providers,
    private readonly atCapacity: () => boolean,
    private readonly recordUsage: (app: string, usage: unknown) => void,
    /** What each chat provider offers. */
    private readonly catalog: () => readonly ChatProviderModelsDto[] = () => [],
  ) {
    for (const [name, provider] of providers) {
      const launch = chatLaunch(provider);
      // Private documents are written by Claude only (agent-runner/private-document.mjs).
      if (!launch.ok || launch.kind !== "claude") continue;
      const args = documentArgs(launch.args);
      if (args !== undefined) this.launches.set(name, { command: launch.command, args });
    }
  }

  providers(): string[] {
    return [...this.launches.keys()];
  }

  models(): ChatProviderModelsDto[] {
    const catalog = this.catalog();
    return this.providers().map((provider) => {
      const known = catalog.find((entry) => entry.provider === provider);
      const models = (known?.models ?? []).filter(({ id }) => ARGUMENT_VALUE.test(id));
      return {
        label: provider,
        source: "default",
        default_effort: null,
        ...known,
        provider,
        models,
        default_model:
          known !== undefined && ARGUMENT_VALUE.test(known.default_model)
            ? known.default_model
            : (models[0]?.id ?? "default"),
      };
    });
  }

  activeCount(): number {
    return this.running.size;
  }

  hasCapacity(): boolean {
    return !this.closed && !this.atCapacity();
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.running.values()].map((stop) => stop()));
  }

  async run(
    provider: string,
    input: DocumentInput,
    app: string,
    options?: DocumentRunOptions,
  ): Promise<string> {
    const launch = this.launches.get(provider);
    const request = { type: "document_request", ...input };
    const signal = options?.signal;
    if (this.closed || signal?.aborted) throw new DocumentRunError("interrupted");
    if (documentRequestBytes(input) >= DOCUMENT_REQUEST_LIMIT) {
      throw new DocumentRunError("too_large");
    }
    const args =
      options?.model === undefined ? launch?.args : choiceArgs(options.model, options.effort);
    if (
      launch === undefined ||
      args === undefined ||
      (options?.holdsSlot !== true && !this.hasCapacity())
    ) {
      throw new DocumentRunError("provider");
    }

    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(DEADLINE_MS, Math.floor(options.timeoutMs)))
        : DEADLINE_MS;
    const id = `holt-${randomBytes(4).toString("hex")}`;
    const process = this.launcher.launch({
      id,
      dir: null,
      config: { mode: "document", command: launch.command, args, env: {} },
    });
    let interruption: DocumentFailure | undefined;
    let interrupt!: () => void;
    const interrupted = new Promise<null>((resolve) => {
      interrupt = () => resolve(null);
    });
    const stopWith = (reason: DocumentFailure) => {
      interruption ??= reason;
      interrupt();
    };
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= process.stop());
    this.running.set(id, async () => {
      stopWith("interrupted");
      await stop();
    });
    const cancel = () => stopWith("interrupted");
    signal?.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(() => stopWith("timeout"), timeoutMs);
    deadline.unref();
    let result: string | undefined;
    let cleaned = false;
    let failed = false;
    process.onLine((line) => {
      try {
        const event = JSON.parse(line) as { type?: string; text?: unknown };
        if (event.type === "error") failed = true;
        if (event.type === "document_cleaned") cleaned = true;
        if (event.type === "document_usage" && !this.closed) {
          try {
            this.recordUsage(app, event);
          } catch {
            // Metering must not fail a draft whose provider turn already finished.
          }
        }
        if (event.type === "document_result" && typeof event.text === "string") result = event.text;
      } catch {
        failed = true;
      }
    });
    const exited = new Promise<number | null>((resolve) =>
      process.onExit(({ code }) => resolve(code)),
    );
    const failure = (): DocumentRunError =>
      new DocumentRunError(interruption ?? (this.closed ? "interrupted" : "provider"));
    try {
      const ready = await Promise.race([
        process.ready.then(
          () => true,
          () => false,
        ),
        interrupted,
      ]);
      if (ready !== true || !process.write(request)) throw failure();
      const code = await Promise.race([exited, interrupted]);
      if (interruption !== undefined || this.closed) throw failure();
      if (code !== 0 || failed || result === undefined) throw failure();
      if (!cleaned) throw new DocumentRunError("cleanup_unconfirmed");
      return result;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      try {
        await stop();
      } finally {
        this.running.delete(id);
      }
    }
  }
}
