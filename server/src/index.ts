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

/** Starts the server and shuts it down cleanly on SIGTERM or SIGINT. */
export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const configPath = resolveConfigPath(env);
  let server: RunningServer;
  try {
    server = await startServer(loadConfig(configPath, env), { env });
  } catch (error) {
    fail(error, configPath);
  }

  let stopping = false;
  const stop = (signal: string): void => {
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
  process.on("SIGTERM", () => {
    stop("SIGTERM");
  });
  process.on("SIGINT", () => {
    stop("SIGINT");
  });
}

if (isEntrypoint(import.meta.url)) {
  void main();
}
