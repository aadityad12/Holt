import { chmodSync, closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

export const DB_FILE_NAME = "holt.db";
const DB_MODE = 0o600;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Makes sure the database file exists with mode 0600 before SQLite touches it,
 * so it is never readable by other users, whatever the process umask is. SQLite
 * gives the -wal and -shm files the mode of the main file.
 */
function prepareDatabaseFile(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    closeSync(openSync(path, "wx", DB_MODE));
    stat = lstatSync(path);
  }
  if (!stat.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
  if ((stat.mode & 0o777) !== DB_MODE) {
    chmodSync(path, DB_MODE);
  }
}

/** Opens `${dataDir}/holt.db` with the Holt pragmas. Does not run migrations. */
export function openDatabase(dataDir: string): Db {
  const path = join(dataDir, DB_FILE_NAME);
  prepareDatabaseFile(path);

  const db = new Database(path);
  try {
    const mode = db.pragma("journal_mode = WAL", { simple: true });
    if (mode !== "wal") {
      throw new Error(`could not enable WAL journal mode (got ${String(mode)})`);
    }
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
