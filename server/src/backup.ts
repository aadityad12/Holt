import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DB_FILE_NAME, openDatabase } from "./db.js";

/** `<data_dir>/backups`: holt's alone, like the data directory itself. */
export const BACKUP_DIR_NAME = "backups";
/** How many backups `backup` keeps. The oldest beyond this are removed. */
export const BACKUPS_KEPT = 7;

const BACKUP_NAME = /^holt-\d{8}T\d{6}\.\d{3}Z\.db$/;
/**
 * What a backup or a restore leaves behind when it is cut off: a copy not yet in
 * place. Each cleans up only its own, as a restore makes a backup while its copy waits.
 */
const TEMP_NAME = { backup: ".holt-", restore: ".restore-" } as const;
type TempKind = keyof typeof TEMP_NAME;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * `holt-20261224T153000.123Z.db`: sorts by time and says it is UTC. The
 * milliseconds let a restore back up the database it replaces in the same
 * second as the backup it restores was made.
 */
export function backupName(now: Date): string {
  return `holt-${now.toISOString().replace(/[-:]/g, "")}.db`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Makes sure the name in `dir` is written to the disk, not only the file. */
function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The backup folder, made 0700 if it is missing. A symlink or another user's folder is refused. */
function backupDirectory(dataDir: string): string {
  const dir = join(dataDir, BACKUP_DIR_NAME);
  try {
    mkdirSync(dir, { mode: DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`${dir} is not a directory`);
  }
  const euid = process.geteuid?.();
  if (euid !== undefined && stat.uid !== euid) {
    throw new Error(`${dir} is owned by uid ${stat.uid}, not by this process (uid ${euid})`);
  }
  if ((stat.mode & 0o7777) !== DIR_MODE) {
    chmodSync(dir, DIR_MODE);
  }
  return dir;
}

function tempPattern(kind: TempKind): RegExp {
  return new RegExp(`^\\${TEMP_NAME[kind]}[0-9a-f]+\\.tmp(-journal|-wal|-shm)?$`);
}

/** Removes what an earlier backup or restore left when it was cut off. */
function removeLeftovers(dir: string, kind: TempKind): void {
  const pattern = tempPattern(kind);
  for (const name of readdirSync(dir)) {
    if (pattern.test(name)) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function tempName(kind: TempKind): string {
  return `${TEMP_NAME[kind]}${randomBytes(6).toString("hex")}.tmp`;
}

function removeTemp(temp: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(temp + suffix, { force: true });
  }
}

/**
 * Turns a copy into one self-contained file (no -wal or -shm next to it, also
 * after someone reads it), and throws unless it is a Holt database SQLite finds
 * no damage in. The server switches it back to WAL when it opens it.
 */
function prepareCopy(path: string): void {
  const db = new Database(path, { fileMustExist: true });
  try {
    db.pragma("journal_mode = DELETE");
    const integrity = db.pragma("quick_check", { simple: true });
    if (integrity !== "ok") {
      throw new Error(`${path} is damaged: quick_check reported ${String(integrity)}`);
    }
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (table === undefined) {
      throw new Error(`${path} is not a Holt database`);
    }
  } finally {
    db.close();
  }
}

/**
 * Copies holt.db into `<data_dir>/backups/holt-<UTC time>.db` with SQLite's
 * online backup, so the server may keep running and writing meanwhile, and
 * keeps the newest BACKUPS_KEPT. It reads the database and never migrates it.
 *
 * The copy is written to a hidden name, checked, and only then given its real
 * name, so a backup cut off by a full disk or a kill is never taken for a good
 * one. Returns the path of the new backup.
 */
export async function backupDatabase(dataDir: string, now: Date): Promise<string> {
  const source = join(dataDir, DB_FILE_NAME);
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${source} does not exist, so there is nothing to back up`);
  }
  const dir = backupDirectory(dataDir);
  removeLeftovers(dir, "backup");
  const target = join(dir, backupName(now));
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`${target} already exists: run it again`);
  }
  const temp = join(dir, tempName("backup"));
  // Made here with mode 0600, so the copy is never readable by anyone else, whatever the umask.
  closeSync(openSync(temp, "wx", FILE_MODE));
  try {
    const db = openDatabase(dataDir, { fileMustExist: true });
    try {
      await db.backup(temp);
    } finally {
      db.close();
    }
    prepareCopy(temp);
    const fd = openSync(temp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // link() refuses an existing name, where rename() would replace it.
    linkSync(temp, target);
  } finally {
    removeTemp(temp);
  }
  syncDirectory(dir);
  const backups = readdirSync(dir)
    .filter((name) => BACKUP_NAME.test(name))
    .sort();
  for (const name of backups.slice(0, Math.max(0, backups.length - BACKUPS_KEPT))) {
    rmSync(join(dir, name), { force: true });
  }
  return target;
}

export interface RestoreResult {
  /** The backup of the database that was replaced, or undefined when there was none. */
  previous: string | undefined;
}

/**
 * Replaces holt.db with a copy of `file`, a backup made by backupDatabase. The
 * server must be stopped: the caller holds its start-up lock. The database it
 * replaces is backed up first, so a restore can be undone the same way.
 *
 * The copy is checked before anything is replaced. Any -wal or -shm file still
 * next to holt.db is removed before the copy takes its name: SQLite would
 * otherwise replay the old database's log into the restored one.
 */
export async function restoreDatabase(
  dataDir: string,
  file: string,
  now: Date,
): Promise<RestoreResult> {
  const stat = lstatSync(file);
  if (!stat.isFile()) {
    throw new Error(`${file} is not a regular file`);
  }
  const dir = backupDirectory(dataDir);
  removeLeftovers(dir, "restore");
  const temp = join(dir, tempName("restore"));
  copyFileSync(file, temp, constants.COPYFILE_EXCL);
  try {
    chmodSync(temp, FILE_MODE);
    prepareCopy(temp);
    const fd = openSync(temp, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = join(dataDir, DB_FILE_NAME);
    let previous: string | undefined;
    if (lstatSync(current, { throwIfNoEntry: false }) !== undefined) {
      previous = await backupDatabase(dataDir, now);
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        rmSync(current + suffix);
      } catch (error) {
        if (!isMissing(error)) {
          throw error;
        }
      }
    }
    // Same filesystem: the backup folder is inside the data directory.
    renameSync(temp, current);
    syncDirectory(dataDir);
    return { previous };
  } finally {
    removeTemp(temp);
  }
}
