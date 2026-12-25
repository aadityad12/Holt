import type { ChatLauncher, ChatProcess, RunnerConfig } from "../src/chat/process.js";

/** A runner with no process behind it: the test says what it prints. */
export class FakeChatProcess implements ChatProcess {
  /** Every line Holt wrote to it, parsed. */
  readonly written: Record<string, unknown>[] = [];
  stopped = false;
  ready: Promise<void> = Promise.resolve();
  stderr = "";
  private readonly lineHandlers: ((line: string) => void)[] = [];
  private readonly exitHandlers: ((info: {
    code: number | null;
    signal: string | null;
  }) => void)[] = [];
  private exitInfo: { code: number | null; signal: string | null } | undefined;

  constructor(
    readonly id: string,
    readonly dir: string | null,
    readonly config: RunnerConfig,
    readonly general = false,
  ) {}

  /** Tests only: the runner's input is broken (a closed pipe). */
  unwritable = false;
  /** Tests only: the input looks writable, and the write itself fails (the pipe broke just then). */
  failWrites = false;

  writable(): boolean {
    return !this.unwritable && this.exitInfo === undefined;
  }

  write(message: object): boolean {
    if (!this.writable() || this.failWrites) return false;
    this.written.push(message as Record<string, unknown>);
    return true;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandlers.push(handler);
  }

  onExit(handler: (info: { code: number | null; signal: string | null }) => void): void {
    this.exitHandlers.push(handler);
    if (this.exitInfo !== undefined) handler(this.exitInfo);
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.exit(0);
    return Promise.resolve();
  }

  stderrTail(): string {
    return this.stderr;
  }

  /** The runner prints an event, or any text. */
  say(line: object | string): void {
    const text = typeof line === "string" ? line : JSON.stringify(line);
    for (const handler of this.lineHandlers) handler(text);
  }

  /** The runner ends. */
  exit(code: number | null): void {
    if (this.exitInfo !== undefined) return;
    this.exitInfo = { code, signal: null };
    for (const handler of this.exitHandlers) handler(this.exitInfo);
  }

  /** The messages Holt sent of one type. */
  sent(type: string): Record<string, unknown>[] {
    return this.written.filter((message) => message["type"] === type);
  }
}

export class FakeChatLauncher implements ChatLauncher {
  readonly processes: FakeChatProcess[] = [];
  /** Makes the next runners fail to start, with this on their standard error. */
  failStart: string | undefined;
  /** Makes the next runners fail to start, with this as the reason. */
  failWith: Error | undefined;
  /** Whether a new runner says it is idle at once, as the real one does. */
  autoIdle = true;
  /** A runner from before permission levels: it never says which one it holds. */
  knowsPermissions = true;
  /** A runner from before chats knew of each other never says that it can tell its agent of them. */
  coordinates = true;
  /** Whether its agent has the tool: a Codex chat that began alone does not. */
  chatsTool = true;

  launch(request: Parameters<ChatLauncher["launch"]>[0]): FakeChatProcess {
    const process = new FakeChatProcess(
      request.id,
      request.dir,
      request.config,
      request.general === true,
    );
    if (this.failStart !== undefined || this.failWith !== undefined) {
      process.stderr = this.failStart ?? "";
      process.ready = Promise.reject(this.failWith ?? new Error("failed"));
      process.ready.catch(() => undefined);
    } else {
      queueMicrotask(() => {
        if (this.knowsPermissions)
          process.say({
            type: "permission_applied",
            level: request.config.permission ?? "read",
            queued: false,
          });
        if (request.config.coordinate !== undefined && this.coordinates)
          process.say({ type: "coordinating", tool: this.chatsTool });
        if (!this.autoIdle) return;
        process.say({ type: "status", state: "idle" });
      });
    }
    this.processes.push(process);
    return process;
  }

  get last(): FakeChatProcess {
    const process = this.processes.at(-1);
    if (process === undefined) throw new Error("no runner was started");
    return process;
  }
}
