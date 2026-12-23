import { createArenaAgentRunner } from "./arena/agent-runner.js";
import {
  ConfigError,
  EXIT_CONFIG,
  formatConfigProblems,
  loadConfig,
  resolveConfigPath,
} from "./config.js";
import { CredentialsError } from "./credentials.js";
import { redactText } from "./redact.js";
import { isEntrypoint } from "./entrypoint.js";
import { startServer, type RunningServer, type StartOptions } from "./runtime.js";

export { getVersion } from "./version.js";

/**
 * The longest start-up diagnostics may take to reach stderr before the process
 * exits anyway. A reader that stops reading would otherwise keep a broken
 * config from ever exiting 78.
 */
export const REPORT_TIMEOUT_MS = 3_000;

/**
 * Writes `text` to `stream` and settles once, on whichever comes first: the
 * write finishing (or failing), an `error` event on the stream (EPIPE when
 * the reader has gone), or REPORT_TIMEOUT_MS. Never rejects.
 *
 * The `error` listener stays after settling: a failed write calls back first
 * and emits `error` on a later tick, which with no listener would crash the
 * process with status 1 before it exits with its own.
 */
export function writeDiagnostics(
  text: string,
  stream: NodeJS.WritableStream = process.stderr,
  timeoutMs: number = REPORT_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(settle, timeoutMs);
    stream.on("error", settle);
    try {
      stream.write(text, () => {
        settle();
      });
    } catch {
      settle();
    }
  });
}

/** Prints why start-up failed and returns the exit status to use. */
async function reportStartFailure(error: unknown, configPath: string): Promise<number> {
  const isConfig = error instanceof ConfigError;
  // A missing credential file is not repaired by restarting, same as a bad config.
  const isCredentials = error instanceof CredentialsError;
  const lines = isConfig
    ? formatConfigProblems(error, configPath).map((line) => redactText(line))
    : [
        `holt: failed to start: ${redactText(error instanceof Error ? error.message : String(error))}`,
      ];
  // process.exit can discard buffered writes when stderr is a pipe, so wait
  // for them, but only as long as REPORT_TIMEOUT_MS.
  await writeDiagnostics(`${lines.join("\n")}\n`);
  return isConfig || isCredentials ? EXIT_CONFIG : 1;
}

/** The signals a running server shuts down on. */
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/** What `runServer` listens on and calls. The defaults are the real process. */
export interface RunServerOptions {
  /** Starts the server. May reject, or throw at once. */
  startServer: () => Promise<RunningServer>;
  /** Called once with the exit status, after the signal handlers are removed. */
  exit: (code: number) => void;
  /** Prints why start-up failed and returns the exit status for it. */
  reportStartFailure: (error: unknown) => number | Promise<number>;
  /** Where signals come from. Defaults to `process`. */
  signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
}

/**
 * Starts the server and shuts it down cleanly on SIGTERM or SIGINT.
 *
 * The handlers are installed before start-up, because Node's default action
 * for these signals is to kill the process at once. A signal that arrives
 * while the server is still starting is remembered; start-up finishes, then
 * the server shuts down and `exit(0)` is called. A start-up failure exits with
 * its own status, whether a signal came first or arrives while the failure
 * is reported (which takes at most REPORT_TIMEOUT_MS). The handlers are removed
 * just before `exit`, not earlier, so a second signal during shutdown is
 * still ignored instead of killing the process half-way.
 */
export async function runServer(options: RunServerOptions): Promise<void> {
  const signals = options.signals ?? process;
  let running: RunningServer | undefined;
  let pendingSignal: string | undefined;
  let stopping = false;

  const handlers = SHUTDOWN_SIGNALS.map((signal) => {
    const handler = (): void => {
      if (running === undefined) {
        pendingSignal ??= signal;
      } else {
        stop(running, signal);
      }
    };
    return [signal, handler] as const;
  });
  const finish = (code: number): void => {
    for (const [signal, handler] of handlers) {
      signals.off(signal, handler);
    }
    options.exit(code);
  };
  const stop = (server: RunningServer, signal: string): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    server.app.log.info({ signal }, "shutting down");
    server.close({ signal }).then(
      () => {
        finish(0);
      },
      (error: unknown) => {
        server.app.log.error({ err: error }, "shutdown failed");
        finish(1);
      },
    );
  };
  for (const [signal, handler] of handlers) {
    signals.on(signal, handler);
  }

  try {
    running = await options.startServer();
  } catch (error) {
    finish(await options.reportStartFailure(error));
    return;
  }
  if (pendingSignal !== undefined) {
    stop(running, pendingSignal);
  }
}

/**
 * How the real process starts the server. `HOLT_SCOUT_BACKGROUND=0` turns off
 * the periodic scout sync and runs poll, for tests and local development. It is
 * ignored when `NODE_ENV` is `production`. Arena matches need the installed
 * broker and login, so they can only be started in production.
 */
export function entrypointStartOptions(env: NodeJS.ProcessEnv): StartOptions {
  const production = env["NODE_ENV"] === "production";
  return {
    env,
    requireCredentials: true,
    startBackground: production || env["HOLT_SCOUT_BACKGROUND"] !== "0",
    ...(production
      ? { createArenaRunner: (providers) => createArenaAgentRunner({ providers }) }
      : {}),
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configPath = resolveConfigPath(env);
  await runServer({
    startServer: () => startServer(loadConfig(configPath, env), entrypointStartOptions(env)),
    reportStartFailure: (error) => reportStartFailure(error, configPath),
    exit: (code) => process.exit(code),
  });
}

if (isEntrypoint(import.meta.url)) {
  void main();
}
