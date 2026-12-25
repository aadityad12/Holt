/**
 * The runner of a chat session as Holt holds it: a child process (`sudo -n -u
 * agent agentctl chat-start`) whose standard input and output are Holt's own
 * pipes. That process is only a relay: `agentctl` forwards the pipes over a
 * private socket to holt-chat.service (agent-chat-broker), which starts the
 * runner, in a session and process group of its own, and ends the whole group
 * when the socket closes. Holt writes JSON lines to the relay and reads JSON
 * lines from it, and that is all: no agent SDK is imported here or anywhere in Holt.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { redactText } from "../redact.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";

/** The longest line read from the runner, in bytes. A longer one is dropped. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** Codex signs in, checks its guard and sandbox and opens its thread before it is ready. */
const READY_TIMEOUT_MS = 45_000;
const STOP_TERM_MS = 3000;
const STOP_KILL_MS = 8000;
const STDERR_KEEP = 2000;

export interface RunnerConfig {
  mode: string;
  provider?: string;
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  model?: string | null;
  effort?: string | null;
  /** The permission level of a chat. The runner holds the strictest one without it. */
  permission?: string;
  /** The CLI's own conversation, for a chat that is continued. */
  resume?: string;
  /** Set for a chat of a project: whether other chats are on its board as this one starts. */
  coordinate?: boolean;
  /** Whether the conversation in `resume` has the tool for them. */
  message_tool?: boolean;
}

export interface ChatProcess {
  /** The runner printed its first line: it is up, or this rejects with why it was not. */
  readonly ready: Promise<void>;
  /** One JSON line to the runner's input. False when it was not written: the runner cannot hear it. */
  write(message: object): boolean;
  /** Whether the runner's input can take a line now. */
  writable(): boolean;
  onLine(handler: (line: string) => void): void;
  onExit(handler: (info: { code: number | null; signal: string | null }) => void): void;
  /**
   * Closes the input, which ends the relay and, through the broker, the runner's
   * whole process group; the relay is signalled if it stays. Resolves once it has exited.
   */
  stop(): Promise<void>;
  /** The last of what the runner wrote to standard error, safe to log. */
  stderrTail(): string;
}

export interface ChatLauncher {
  /** `general`: a chat with no pick, in the folder of a project. */
  launch(request: {
    id: string;
    dir: string | null;
    general?: true;
    config: RunnerConfig;
  }): ChatProcess;
}

/** Why a runner could not start, in the runner's own words. */
export class RunnerError extends Error {}

/** Splits a stream into lines, dropping a line that is too long. */
export class LineSplitter {
  private pending = Buffer.alloc(0);
  private dropping = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly maxBytes = MAX_LINE_BYTES,
  ) {}

  push(chunk: Buffer): void {
    let rest = chunk;
    for (;;) {
      const newline = rest.indexOf(0x0a);
      if (newline < 0) {
        if (!this.dropping) {
          this.pending = Buffer.concat([this.pending, rest]);
          if (this.pending.length > this.maxBytes) {
            this.pending = Buffer.alloc(0);
            this.dropping = true;
          }
        }
        return;
      }
      const head = rest.subarray(0, newline);
      rest = rest.subarray(newline + 1);
      if (this.dropping) {
        this.dropping = false;
      } else {
        const line = Buffer.concat([this.pending, head]);
        if (line.length <= this.maxBytes && line.length > 0) {
          this.onLine(line.toString("utf8"));
        }
      }
      this.pending = Buffer.alloc(0);
    }
  }
}

export type SpawnFn = (file: string, args: readonly string[]) => ChildProcess;

const spawnRunner: SpawnFn = (file, args) =>
  spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" } });

/** Runs a handler so that its failure reaches neither the pipe's callback nor the other handlers. */
function guarded<T extends unknown[]>(
  handler: (...args: T) => void,
  logger: { warn: (fields: object, message: string) => void } | undefined,
  where: string,
): (...args: T) => void {
  return (...args) => {
    try {
      handler(...args);
    } catch (error) {
      try {
        // Where and the error's code only: never the line.
        const code = (error as { code?: unknown } | null)?.code;
        logger?.warn(
          { where, ...(typeof code === "string" ? { code: code.slice(0, 40) } : {}) },
          "a chat runner handler failed",
        );
      } catch {
        /* A logger that throws must not undo this. */
      }
    }
  };
}

export function createChatLauncher(
  options: {
    spawn?: SpawnFn;
    logger?: { warn: (fields: object, message: string) => void };
  } = {},
): ChatLauncher {
  const start = options.spawn ?? spawnRunner;
  return {
    launch({ id, dir, general, config }) {
      const child = start(SUDO_PATH, [
        "-n",
        "-u",
        "agent",
        AGENTCTL_PATH,
        "chat-start",
        id,
        dir ?? "--temporary",
        ...(general === true ? ["--general"] : []),
      ]);
      const lineHandlers: ((line: string) => void)[] = [];
      const exitHandlers: ((info: { code: number | null; signal: string | null }) => void)[] = [];
      let stderr = "";
      let exited = false;
      let exitInfo: { code: number | null; signal: string | null } | undefined;
      let isReady = false;
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      // Nobody may be left with an unhandled rejection when the start is not waited for.
      ready.catch(() => undefined);
      const timer = setTimeout(() => {
        rejectReady(new Error("the chat runner did not start in time"));
      }, READY_TIMEOUT_MS);
      timer.unref();

      const splitter = new LineSplitter((line) => {
        try {
          const event = JSON.parse(line) as { type?: string; state?: string; message?: string };
          if (!isReady && event.type === "error") {
            clearTimeout(timer);
            rejectReady(
              dir !== null && event.message !== undefined
                ? new RunnerError(event.message)
                : new Error("chat runner failed"),
            );
          }
          if (!isReady && event.type === "status" && event.state === "idle") {
            isReady = true;
            clearTimeout(timer);
            resolveReady();
          }
        } catch {
          /* Ignore non-JSON output. */
        }
        for (const handler of lineHandlers) guarded(handler, options.logger, "line")(line);
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        splitter.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (dir !== null) stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_KEEP);
      });
      child.stdin?.on("error", () => undefined);
      child.on("error", (error) => {
        rejectReady(error);
      });
      const gone = new Promise<void>((resolve) => {
        child.once("close", (code, signal) => {
          exited = true;
          clearTimeout(timer);
          exitInfo = { code, signal };
          rejectReady(new Error(`the chat runner exited before it was ready (${String(code)})`));
          for (const handler of exitHandlers) guarded(handler, options.logger, "exit")(exitInfo);
          resolve();
        });
        child.once("error", () => {
          if (child.pid === undefined) {
            exited = true;
            exitInfo = { code: null, signal: null };
            for (const handler of exitHandlers) guarded(handler, options.logger, "exit")(exitInfo);
            resolve();
          }
        });
      });

      // The config is the first line. It holds no message of the owner's.
      child.stdin?.write(`${JSON.stringify(config)}\n`);

      return {
        ready,
        writable() {
          const stdin = child.stdin;
          return !exited && stdin?.writable === true && !stdin.destroyed;
        },
        write(message) {
          const stdin = child.stdin;
          if (exited || stdin?.writable !== true || stdin.destroyed) return false;
          try {
            stdin.write(`${JSON.stringify(message)}\n`);
            return true;
          } catch {
            return false;
          }
        },
        onLine(handler) {
          lineHandlers.push(handler);
        },
        onExit(handler) {
          exitHandlers.push(handler);
          if (exitInfo !== undefined) guarded(handler, options.logger, "exit")(exitInfo);
        },
        async stop() {
          if (exited) return;
          child.stdin?.end();
          const signal = (name: NodeJS.Signals) => {
            try {
              child.kill(name);
            } catch {
              /* Cross-UID children may refuse signals. */
            }
          };
          const term = setTimeout(() => signal("SIGTERM"), STOP_TERM_MS);
          const kill = setTimeout(() => signal("SIGKILL"), STOP_KILL_MS);
          term.unref();
          kill.unref();
          let deadline: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            gone,
            new Promise<void>((resolve) => {
              deadline = setTimeout(resolve, STOP_KILL_MS + 1000);
            }),
          ]);
          clearTimeout(deadline);
          clearTimeout(term);
          clearTimeout(kill);
        },
        stderrTail: () => redactText(stderr).replace(/[^\x20-\x7e\n]/g, "?"),
      };
    },
  };
}
