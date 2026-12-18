import { randomBytes } from "node:crypto";
import { type ChatLauncher } from "../chat/process.js";
import { chatLaunch, type Providers } from "./providers.js";

const MAX_REQUEST_BYTES = 1024 * 1024;
const DEADLINE_MS = 5 * 60_000;

interface DocumentInput {
  instruction: string;
  files: readonly { name: string; text: string }[];
}

export interface DocumentSessions {
  providers(): string[];
  hasCapacity(): boolean;
  run(provider: string, input: DocumentInput, app: string): Promise<string>;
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
      if (!launch.ok) continue;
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

  async run(provider: string, input: DocumentInput, app: string): Promise<string> {
    const launch = this.launches.get(provider);
    const request = { type: "document_request", ...input };
    if (
      launch === undefined ||
      !this.hasCapacity() ||
      Buffer.byteLength(JSON.stringify(request)) >= MAX_REQUEST_BYTES
    ) {
      throw new Error("document run unavailable");
    }

    const id = `holt-${randomBytes(4).toString("hex")}`;
    const process = this.launcher.launch({
      id,
      dir: null,
      config: { mode: "document", ...launch, env: {} },
    });
    let interrupt!: () => void;
    const interrupted = new Promise<null>((resolve) => {
      interrupt = () => resolve(null);
    });
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= process.stop());
    this.running.set(id, async () => {
      interrupt();
      await stop();
    });
    const deadline = setTimeout(interrupt, DEADLINE_MS);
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
    try {
      const ready = await Promise.race([process.ready.then(() => true), interrupted]);
      if (ready !== true || !process.write(request)) throw new Error("document request failed");
      if (
        (await Promise.race([exited, interrupted])) !== 0 ||
        !cleaned ||
        failed ||
        result === undefined ||
        this.closed
      ) {
        throw new Error("document run failed");
      }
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
