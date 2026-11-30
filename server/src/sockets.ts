import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { connect, type Server } from "node:net";

const SOCKET_MODE = 0o600;

/** The longest Unix socket path Linux accepts (sun_path is 108 bytes, one is the NUL). */
export const MAX_SOCKET_PATH_BYTES = 107;

/** How long to wait for a listener to answer before treating the socket as in use. */
const PROBE_TIMEOUT_MS = 2000;

/** Stops accepting connections and resolves once the server is closed. Safe on a server that is not listening. */
export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
    // Only an HTTP server has idle connections to drop.
    (server as Partial<HttpServer>).closeIdleConnections?.();
  });
}

type Probe = "refused" | "listening" | "gone";

/** Connects to a socket file to see whether a process is listening on it. */
function probeSocket(path: string): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const client = connect(path);
    const timer = setTimeout(() => {
      client.destroy();
      resolve("listening");
    }, PROBE_TIMEOUT_MS);
    client.once("connect", () => {
      clearTimeout(timer);
      client.destroy();
      resolve("listening");
    });
    client.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      client.destroy();
      if (error.code === "ECONNREFUSED") {
        resolve("refused");
      } else if (error.code === "ENOENT") {
        resolve("gone");
      } else {
        reject(error);
      }
    });
  });
}

/**
 * Removes a stale socket file left by a crash. Refuses to touch anything that
 * is not a socket, so a wrong path in the config cannot delete a real file.
 * Before removing a socket it connects to it: if another process answers, that
 * instance is running and the socket is left alone and an error is thrown.
 * Only ECONNREFUSED (a file nobody listens on) counts as stale.
 */
export async function removeStaleSocket(path: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`${path} exists and is not a socket; refusing to replace it`);
  }

  let probe: Probe;
  try {
    probe = await probeSocket(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`cannot tell whether ${path} is in use (${code}); not removing it`, {
      cause: error,
    });
  }
  if (probe === "listening") {
    throw new Error(`holt is already running: another process is listening on ${path}`);
  }
  if (probe === "refused") {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

/**
 * Binds `server` to a Unix socket that only the current user can use (0600).
 * The umask is tightened for the bind itself so the socket is never briefly
 * more open, and the mode is set and checked again afterwards. If anything
 * fails after the bind, the server is closed again before the error is thrown.
 */
export async function listenOnUnixSocket(server: Server, path: string): Promise<void> {
  const length = Buffer.byteLength(path);
  if (length > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `${path} is ${length} bytes; a Unix socket path can be at most ${MAX_SOCKET_PATH_BYTES}`,
    );
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const previousUmask = process.umask(0o177);
    try {
      server.listen({ path }, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(previousUmask);
    }
  });
  try {
    chmodSync(path, SOCKET_MODE);
    const mode = lstatSync(path).mode & 0o777;
    if (mode !== SOCKET_MODE) {
      throw new Error(`${path} has mode ${mode.toString(8)}, expected 600`);
    }
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}
