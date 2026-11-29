import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import type { Server } from "node:net";

const SOCKET_MODE = 0o600;

/**
 * Removes a stale socket file left by a crash. Refuses to touch anything that
 * is not a socket, so a wrong path in the config cannot delete a real file.
 */
export function removeStaleSocket(path: string): void {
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
  unlinkSync(path);
}

/**
 * Binds `server` to a Unix socket that only the current user can use (0600).
 * The umask is tightened for the bind itself so the socket is never briefly
 * more open, and the mode is set and checked again afterwards.
 */
export async function listenOnUnixSocket(server: Server, path: string): Promise<void> {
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
  chmodSync(path, SOCKET_MODE);
  const mode = lstatSync(path).mode & 0o777;
  if (mode !== SOCKET_MODE) {
    throw new Error(`${path} has mode ${mode.toString(8)}, expected 600`);
  }
}
