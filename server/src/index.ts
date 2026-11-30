import {
  ConfigError,
  EXIT_CONFIG,
  formatConfigProblems,
  loadConfig,
  resolveConfigPath,
} from "./config.js";
import { isEntrypoint } from "./entrypoint.js";
import { startServer, type RunningServer } from "./runtime.js";

export { getVersion } from "./version.js";

/** Prints why start-up failed and returns the exit status to use. */
function reportStartFailure(error: unknown, configPath: string): Promise<number> {
  const isConfig = error instanceof ConfigError;
  const lines = isConfig
    ? formatConfigProblems(error, configPath)
    : [`holt: failed to start: ${error instanceof Error ? error.message : String(error)}`];
  // process.exit can discard buffered writes when stderr is a pipe.
  return new Promise((resolve) => {
    process.stderr.write(`${lines.join("\n")}\n`, () => resolve(isConfig ? EXIT_CONFIG : 1));
  });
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
 * its own status, whether or not a signal came first. The handlers are removed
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
    server.close().then(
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

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configPath = resolveConfigPath(env);
  await runServer({
    startServer: () => startServer(loadConfig(configPath, env), { env }),
    reportStartFailure: (error) => reportStartFailure(error, configPath),
    exit: (code) => process.exit(code),
  });
}

if (isEntrypoint(import.meta.url)) {
  void main();
}
