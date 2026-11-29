import { createServer, type Server } from "node:http";
import type { DestinationStream } from "pino";
import { ConfigError, devTcpProblems, type HoltConfig } from "./config.js";
import { openDatabase, type Db } from "./db.js";
import { buildApp, type HoltApp } from "./http.js";
import { createLogger } from "./logger.js";
import { migrate } from "./migrate.js";
import { listenOnUnixSocket, removeStaleSocket } from "./sockets.js";

/** How long shutdown waits for open requests before closing them. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface RunningServer {
  app: HoltApp;
  db: Db;
  /** The development TCP listener, `127.0.0.1:<port>`, when enabled. */
  devTcpAddress: string | undefined;
  /** Stops accepting connections, waits for open requests, closes the database. */
  close: () => Promise<void>;
}

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  /** Where log lines go. Defaults to stdout. */
  logStream?: DestinationStream;
  migrationsDir?: string;
  shutdownTimeoutMs?: number;
}

interface ShutdownParts {
  app: { close: () => PromiseLike<unknown>; server: Server };
  db: Db;
  extraServers: Server[];
  timeoutMs: number;
  log: { warn: (fields: object, message: string) => void };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
    server.closeIdleConnections();
  });
}

/**
 * Stop accepting connections, give open requests up to `timeoutMs` to finish,
 * force-close what is left, then close the database.
 */
export async function shutdown(parts: ShutdownParts): Promise<void> {
  const { app, db, extraServers, timeoutMs, log } = parts;
  // Fastify only closes a server it started itself with app.listen(), and
  // this one is bound by hand (see sockets.ts), so close it here too.
  const servers = [app.server, ...extraServers];
  const closing = Promise.all([app.close(), ...servers.map(closeServer)]);

  // A keep-alive connection turns idle only after its last response, so keep
  // closing idle ones until the servers have stopped.
  const sweep = setInterval(() => {
    for (const server of servers) {
      server.closeIdleConnections();
    }
  }, 50);

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([closing.then(() => "closed" as const), timedOut]);
    if (outcome === "timeout") {
      log.warn({ timeoutMs }, "open requests did not finish in time; closing them");
      for (const server of servers) {
        server.closeAllConnections();
      }
      await closing;
    }
  } finally {
    clearInterval(sweep);
    clearTimeout(timer);
    if (db.open) {
      db.close();
    }
  }
}

function assertDevTcpAllowed(config: HoltConfig, env: NodeJS.ProcessEnv): void {
  const problems = devTcpProblems(config.listen.dev_tcp, env);
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
}

/**
 * Opens and migrates the database, then listens on the web socket (mode 0600)
 * and, in development only, on 127.0.0.1. Never listens on any other address.
 */
export async function startServer(
  config: HoltConfig,
  options: StartOptions = {},
): Promise<RunningServer> {
  const env = options.env ?? process.env;
  assertDevTcpAllowed(config, env);

  const logger = createLogger(config.log_level, options.logStream);
  const db = openDatabase(config.data_dir);
  const extraServers: Server[] = [];
  let app: HoltApp | undefined;

  try {
    const result =
      options.migrationsDir === undefined ? migrate(db) : migrate(db, options.migrationsDir);
    if (result.applied.length > 0) {
      logger.info({ applied: result.applied, version: result.version }, "applied migrations");
    }

    app = buildApp({ db, logger });
    await app.ready();

    removeStaleSocket(config.listen.web_socket);
    await listenOnUnixSocket(app.server, config.listen.web_socket);
    logger.info({ socket: config.listen.web_socket }, "listening on unix socket");

    let devTcpAddress: string | undefined;
    if (config.listen.dev_tcp !== "") {
      const port = Number(config.listen.dev_tcp.split(":")[1]);
      const tcp = createServer((request, response) => {
        app?.routing(request, response);
      });
      extraServers.push(tcp);
      await new Promise<void>((resolve, reject) => {
        tcp.once("error", reject);
        tcp.listen({ host: "127.0.0.1", port }, () => {
          tcp.off("error", reject);
          resolve();
        });
      });
      devTcpAddress = config.listen.dev_tcp;
      logger.warn({ address: devTcpAddress }, "development TCP listener enabled");
    }

    const runningApp = app;
    let closing: Promise<void> | undefined;
    return {
      app: runningApp,
      db,
      devTcpAddress,
      close: () =>
        (closing ??= shutdown({
          app: runningApp,
          db,
          extraServers,
          timeoutMs: options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS,
          log: runningApp.log,
        })),
    };
  } catch (error) {
    await app?.close().catch(() => undefined);
    for (const server of extraServers) {
      await closeServer(server);
    }
    if (db.open) {
      db.close();
    }
    throw error;
  }
}
