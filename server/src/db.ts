import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

export const DB_FILE_NAME = "holt.db";
const DB_MODE = 0o600;
const BUSY_TIMEOUT_MS = 5000;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Makes sure the database file exists with mode 0600 before SQLite touches it,
 * so it is never readable by other users, whatever the process umask is. SQLite
 * gives new -wal and -shm files the mode of the main file.
 */
function prepareDatabaseFile(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    try {
      // Opening and closing a descriptor is safe only here: the file did not
      // exist, so no connection in this process can hold SQLite locks on it
      // (see secureExistingFile).
      closeSync(openSync(path, "wx", DB_MODE));
    } catch (createError) {
      // Another process created the file between our lstat and open (two
      // first starts at once). That is fine: look at what it made, and run the
      // same checks as for a file that was already there.
      if ((createError as NodeJS.ErrnoException).code !== "EEXIST") {
        throw createError;
      }
    }
    stat = lstatSync(path);
  }
  if (!stat.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  // A path, not a descriptor, for the same reason as in secureExistingFile.
  if ((stat.mode & 0o7777) !== DB_MODE) {
    chmodSync(path, DB_MODE);
  }
}

/**
 * Checks that an existing database file is a regular file this process can
 * read and write, before SQLite can fall back to a read-only connection, and
 * sets its mode to 0600 (clearing setuid, setgid and sticky bits too).
 *
 * This never opens a descriptor on the file. Another connection in this
 * process may already have it open, and on POSIX, close() on any descriptor
 * for a file drops every fcntl lock this process holds on it, including that
 * connection's SQLite locks. Without a descriptor, lstat does not follow a
 * symlink and nothing here blocks on a FIFO. The path can still be swapped
 * between these checks and SQLite's open, but only by someone who can write to
 * the data directory, which belongs to the service user alone.
 */
function secureExistingFile(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new Error(`${path} must be readable and writable`, { cause: error });
    }
    throw error;
  }
  if ((stat.mode & 0o7777) === DB_MODE) {
    return;
  }
  try {
    chmodSync(path, DB_MODE);
  } catch (error) {
    throw new Error(`could not set ${path} to mode 0600`, { cause: error });
  }
  const after = lstatSync(path);
  if (
    after.dev !== stat.dev ||
    after.ino !== stat.ino ||
    !after.isFile() ||
    (after.mode & 0o7777) !== DB_MODE
  ) {
    throw new Error(`${path} changed while its mode was set to 0600`);
  }
}

/** Blocks the thread for `ms` milliseconds. Only used while starting up. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** SQLITE_BUSY, and its extended codes such as SQLITE_BUSY_RECOVERY and SQLITE_BUSY_SNAPSHOT. */
function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_"));
}

/**
 * Switches the database to WAL. When two processes do this on a new database
 * at once, SQLite fails the loser with SQLITE_BUSY straight away: it does not
 * call the busy handler here, because waiting could deadlock. So retry for as
 * long as the busy timeout would have waited.
 */
function enableWal(db: Db): unknown {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      return db.pragma("journal_mode = WAL", { simple: true });
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) {
        throw error;
      }
      sleepSync(10 + Math.floor(Math.random() * 20));
    }
  }
}

/** Follow symlinks before processing "..". path.join would collapse it lexically. */
export function resolveDataDir(dataDir: string): string {
  return realpathSync.native(dataDir);
}

/**
 * Throws unless `dataDir` is a directory this process can read, write and
 * enter. Run before anything
 * is created, so a wrong data directory is reported by name instead of as a
 * SQLite error.
 */
export function assertDataDirUsable(dataDir: string): void {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(dataDir).isDirectory();
    if (isDirectory) {
      accessSync(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
    }
  } catch (error) {
    throw new Error(`${dataDir}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!isDirectory) {
    throw new Error(`${dataDir} is not a directory`);
  }
}

/**
 * Opens `${dataDir}/holt.db` with the Holt pragmas. Does not run migrations.
 * `dataDir` should already be resolved (see `resolveDataDir`).
 */
export function openDatabase(dataDir: string, { fileMustExist = false } = {}): Db {
  const path = join(dataDir, DB_FILE_NAME);
  if (fileMustExist) {
    secureExistingFile(path);
  } else {
    prepareDatabaseFile(path);
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      secureExistingFile(path + suffix);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  const db = new Database(path, { fileMustExist });
  try {
    // First, so that the WAL switch below waits for a lock another process
    // holds (a second first start) instead of failing at once with SQLITE_BUSY.
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (fileMustExist) {
      db.pragma("journal_mode", { simple: true });
    } else {
      const mode = enableWal(db);
      if (mode !== "wal") {
        throw new Error(`could not enable WAL journal mode (got ${String(mode)})`);
      }
    }
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
    db.pragma("cache_size = -32000");
    db.pragma("temp_store = MEMORY");
    db.pragma("mmap_size = 67108864");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
