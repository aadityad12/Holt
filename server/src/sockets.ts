import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import type { Server as HttpServer } from "node:http";
import { connect, type Server } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { ConfigError } from "./config.js";
import { MAX_SOCKET_PATH_BYTES } from "./socket-path.js";

export { MAX_SOCKET_PATH_BYTES, maxSocketPathBytes } from "./socket-path.js";

const SOCKET_MODE = 0o600;

/** The agent socket: the agent user's group may connect, nobody else. */
export const AGENT_SOCKET_MODE = 0o660;
/** The Unix group of the agent user, which owns the agent socket's group. */
export const AGENT_GROUP = "agent";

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

/** What `acquireSocketLock` returns. */
export interface SocketLock {
  /** The lock file, `<real directory>/<socket name>.lock`. */
  path: string;
  /** Releases the lock. Synchronous, cannot wait on anyone, and safe to call more than once. */
  release: () => void;
}

const LOCK_MODE = 0o600;

/** SQLITE_BUSY, and its extended codes such as SQLITE_BUSY_RECOVERY and SQLITE_BUSY_SNAPSHOT. */
function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_"));
}

/**
 * The lock file for a socket path: `<name>.lock` in the socket's own directory.
 * The directory is resolved by the operating system's realpath(3), so every
 * spelling of the path (a symlinked directory, a `..` that crosses a symlink, a
 * relative path) names the same file. Node's non-native `realpathSync` and
 * `path.resolve` collapse `..` before following symlinks and so get that wrong.
 */
function lockFilePath(socketPath: string): string {
  let directory: string;
  try {
    directory = realpathSync.native(dirname(socketPath));
  } catch (error) {
    throw new Error(
      `cannot take the start-up lock for ${socketPath}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"} on ${dirname(socketPath)}`,
      { cause: error },
    );
  }
  return join(directory, `${basename(socketPath)}.lock`);
}

/**
 * Checks ownership, type, link count and size using the lock file's own
 * metadata. The file must belong to `euid` (this process, unless told otherwise).
 */
function validateLockFile(
  path: string,
  stat: Stats,
  euid: number | undefined = process.geteuid?.(),
): void {
  if (stat.isSymbolicLink()) {
    throw new Error(`${path} is a symlink; refusing to use it as the start-up lock`);
  }
  if (!stat.isFile()) {
    throw new Error(`${path} is not a regular file; refusing to use it as the start-up lock`);
  }
  if (euid !== undefined && stat.uid !== euid) {
    throw new Error(
      `${path} is owned by uid ${stat.uid}, not by this process (uid ${euid}); refusing to use it as the start-up lock`,
    );
  }
  if (stat.nlink !== 1) {
    throw new Error(
      `${path} has ${stat.nlink} hard links; refusing to use it as the start-up lock`,
    );
  }
  if (stat.size !== 0) {
    throw new Error(
      `${path} is not empty (${stat.size} bytes), so it is not a Holt lock file; ` +
        "refusing to use it as the start-up lock. Move it away if it is not needed",
    );
  }
}

/**
 * Inspects an existing start-up lock without opening it, including while it is
 * held. `euid` is the user the lock file must belong to; holt-admin passes the
 * one it checks everything else against.
 */
export function checkSocketLock(
  socketPath: string,
  euid: number | undefined = process.geteuid?.(),
): void {
  const path = lockFilePath(socketPath);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined) {
    validateLockFile(path, stat, euid);
  }
}

/**
 * Makes sure the lock file exists and is one this code can use, and returns its
 * identity so it can be checked again after it is opened.
 *
 * An existing file is adopted only when it is a regular file (never a symlink)
 * owned by the current user, with a single link, and empty. The lock never
 * writes to the file (see acquireSocketLock), so every lock file this code
 * made is empty. Anything else, such as a database that happens to have this
 * name, is refused and left exactly as it was: every check comes before the
 * mode change. The directory is writable only by the service user, so nobody
 * else can swap the file in between; its identity is checked again after the
 * mode change and again after the lock is taken.
 */
function prepareLockFile(path: string): { dev: number; ino: number } {
  try {
    // O_NOFOLLOW: a symlink planted at the path is never created through.
    closeSync(
      openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        LOCK_MODE,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const stat = lstatSync(path);
  validateLockFile(path, stat);
  if ((stat.mode & 0o777) !== LOCK_MODE) {
    chmodSync(path, LOCK_MODE);
    const after = lstatSync(path);
    if (after.dev !== stat.dev || after.ino !== stat.ino) {
      throw new Error(`${path} changed while it was being checked; refusing to use it`);
    }
    if ((after.mode & 0o777) !== LOCK_MODE) {
      throw new Error(`${path} has mode ${(after.mode & 0o777).toString(8)}, expected 600`);
    }
  }
  return { dev: stat.dev, ino: stat.ino };
}

/**
 * A socket path with its directory resolved the way the filesystem resolves
 * it, which is how bind(2) and the lock file see it. A directory that exists
 * is resolved by realpath(3), so a symlinked directory and a `..` that follows
 * a symlink name the real directory. A directory that does not exist cannot
 * alias anything yet, so its path is only normalised as text.
 */
function realSocketPath(socketPath: string): string {
  const directory = dirname(socketPath);
  try {
    return join(realpathSync.native(directory), basename(socketPath));
  } catch {
    return resolve(socketPath);
  }
}

/**
 * Throws a ConfigError when the two sockets, or either socket and either
 * `<socket>.lock` file, are the same file once symlinks and `..` are resolved
 * by the filesystem. A socket that is another socket's lock file would be
 * unlinked as "stale" or locked as a database. The one validator for both
 * `holt-admin check` and start-up, so the two always agree. The config file
 * check only rejects identical strings, because only the filesystem knows
 * what `link/../web.sock` names.
 */
export function assertDistinctSocketFiles(webSocket: string, agentSocket: string): void {
  const web = realSocketPath(webSocket);
  const agent = realSocketPath(agentSocket);
  if (web === agent) {
    throw new ConfigError([
      `listen.agent_socket: must differ from listen.web_socket (both are the file ${web})`,
    ]);
  }
  if (agent === `${web}.lock`) {
    throw new ConfigError([
      `listen.agent_socket: must differ from the lock file of listen.web_socket (${agent})`,
    ]);
  }
  if (web === `${agent}.lock`) {
    throw new ConfigError([
      `listen.web_socket: must differ from the lock file of listen.agent_socket (${web})`,
    ]);
  }
}

/**
 * Takes the lock that serializes start-up for one socket path: the stale
 * socket check, its removal and the bind. Two instances that both saw a stale
 * socket would otherwise race, and the slower one would delete the socket the
 * faster one had just bound.
 *
 * The lock is an exclusive SQLite transaction on `<socket>.lock`, a regular
 * file in the socket's own directory (`/run/holt`, which only the holt user can
 * write). SQLite takes a kernel file lock for it, so the kernel drops the lock
 * when the process dies for any reason, a crash or SIGKILL included, and a
 * crash can never leave a lock behind. The file stays on disk: it is created
 * with mode 0600, never removed, and holds no data. Nobody who cannot write the
 * directory can create, replace or open it, and nobody can hold it open to
 * delay `release()`, which only closes the handle. (A Linux abstract Unix
 * socket was used before. It ignores file permissions, so any local user could
 * bind the name or hold a connection to it.)
 *
 * Hold it for the life of the process and release it at shutdown. It works on
 * Linux and macOS alike. Throws "holt is already running" when another process
 * holds it.
 */
export function acquireSocketLock(socketPath: string): SocketLock {
  const path = lockFilePath(socketPath);
  const identity = prepareLockFile(path);

  const db = new Database(path, { fileMustExist: true });
  let held = false;
  try {
    // Fail at once instead of waiting for the other holder.
    db.pragma("busy_timeout = 0");
    // No journal file: nothing is ever written, only the lock matters.
    db.pragma("journal_mode = MEMORY");
    db.exec("BEGIN EXCLUSIVE");
    held = true;
    // The path must still be the file that was checked, not one swapped in meanwhile.
    const after = lstatSync(path);
    if (!after.isFile() || after.dev !== identity.dev || after.ino !== identity.ino) {
      throw new Error(`${path} changed while it was being locked; refusing to use it`);
    }
  } catch (error) {
    db.close();
    if (!held && isBusy(error)) {
      throw new Error(`holt is already running: another process holds the start-up lock ${path}`, {
        cause: error,
      });
    }
    throw error;
  }

  let released = false;
  return {
    path,
    release: () => {
      if (!released) {
        released = true;
        db.close();
      }
    },
  };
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
 * The numeric id of the Unix group `name`, read from /etc/group, or undefined
 * when there is no such group (a development machine has no `agent`).
 */
export function lookupGroupId(name: string, file = "/etc/group"): number | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    const [group, , id] = line.split(":");
    if (group === name && id !== undefined && /^\d{1,10}$/.test(id)) {
      return Number(id);
    }
  }
  return undefined;
}

export interface ListenOptions {
  /** The socket's mode. Defaults to 0600, for the current user alone. */
  mode?: number;
  /** Gives the socket to this group (the process must belong to it). */
  group?: number;
}

/**
 * Binds `server` to a Unix socket. It is 0600 (only the current user) unless
 * `options.mode` says otherwise. The umask is tightened for the bind itself so
 * the socket is never briefly more open than its final mode, and the group,
 * when given, is set before the mode opens it to the group. The mode and the
 * group are checked again afterwards. If anything fails after the bind, the
 * server is closed again before the error is thrown.
 */
export async function listenOnUnixSocket(
  server: Server,
  path: string,
  options: ListenOptions = {},
): Promise<void> {
  const mode = options.mode ?? SOCKET_MODE;
  const length = Buffer.byteLength(path);
  if (length > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `${path} is ${length} bytes; a Unix socket path can be at most ${MAX_SOCKET_PATH_BYTES} bytes on this platform`,
    );
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // Never wider than the mode wanted, and 0600 for the bind of a group socket.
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
    if (options.group !== undefined) {
      try {
        chownSync(path, lstatSync(path).uid, options.group);
      } catch (error) {
        throw new Error(
          `cannot give ${path} to group ${options.group} (${(error as NodeJS.ErrnoException).code ?? "unknown error"}): ` +
            "the service user must belong to that group",
          { cause: error },
        );
      }
    }
    chmodSync(path, mode);
    const after = lstatSync(path);
    if ((after.mode & 0o777) !== mode) {
      throw new Error(
        `${path} has mode ${(after.mode & 0o777).toString(8)}, expected ${mode.toString(8)}`,
      );
    }
    if (options.group !== undefined && after.gid !== options.group) {
      throw new Error(`${path} belongs to group ${after.gid}, expected ${options.group}`);
    }
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}
