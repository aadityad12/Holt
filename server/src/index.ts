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

function fail(error: unknown, configPath: string): never {
  if (error instanceof ConfigError) {
    for (const line of formatConfigProblems(error, configPath)) {
      console.error(line);
    }
    process.exit(EXIT_CONFIG);
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error(`holt: failed to start: ${message}`);
  process.exit(1);
}

/**
 * Starts the server and shuts it down cleanly on SIGTERM or SIGINT.
 *
 * The handlers are installed before start-up, because Node's default action
 * for these signals is to kill the process at once. A signal that arrives
 * while the server is still starting is remembered; start-up finishes, then
 * the server shuts down and the process exits 0. A start-up failure still
 * exits with its own status.
 */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configPath = resolveConfigPath(env);
  let running: RunningServer | undefined;
  let pendingSignal: string | undefined;
  let stopping = false;

  const stop = (server: RunningServer, signal: string): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    server.app.log.info({ signal }, "shutting down");
    server.close().then(
      () => {
        process.exit(0);
      },
      (error: unknown) => {
        server.app.log.error({ err: error }, "shutdown failed");
        process.exit(1);
      },
    );
  };
  const onSignal = (signal: string): void => {
    if (running === undefined) {
      pendingSignal ??= signal;
    } else {
      stop(running, signal);
    }
  };
  process.on("SIGTERM", () => {
    onSignal("SIGTERM");
  });
  process.on("SIGINT", () => {
    onSignal("SIGINT");
  });

  try {
    running = await startServer(loadConfig(configPath, env), { env });
  } catch (error) {
    fail(error, configPath);
  }
  if (pendingSignal !== undefined) {
    stop(running, pendingSignal);
  }
}

if (isEntrypoint(import.meta.url)) {
  void main();
}
