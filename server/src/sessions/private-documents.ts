import { randomBytes } from "node:crypto";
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
}

export interface DocumentSessions {
  providers(): string[];
  hasCapacity(): boolean;
  run(
    provider: string,
    input: DocumentInput,
    app: string,
    options?: DocumentRunOptions,
  ): Promise<string>;
}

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
    if (
      !flags.delete(name) ||
      value === undefined ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)
    )
      return undefined;
    result.push(name, value);
  }
  return result;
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
    if (this.closed) throw new DocumentRunError("interrupted");
    if (documentRequestBytes(input) >= DOCUMENT_REQUEST_LIMIT) {
      throw new DocumentRunError("too_large");
    }
    if (launch === undefined || !this.hasCapacity()) throw new DocumentRunError("provider");

    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? Math.max(1, Math.min(DEADLINE_MS, Math.floor(options.timeoutMs)))
        : DEADLINE_MS;
    const id = `holt-${randomBytes(4).toString("hex")}`;
    const process = this.launcher.launch({
      id,
      dir: null,
      config: { mode: "document", ...launch, env: {} },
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
      try {
        await stop();
      } finally {
        this.running.delete(id);
      }
    }
  }
}
