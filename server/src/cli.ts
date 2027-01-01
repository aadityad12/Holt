#!/usr/bin/env node
import { existsSync, lstatSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { randomInt } from "node:crypto";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { encodeQr, qrTerminal } from "@holt/shared";
import { createAudit, hasAuditTable, verifyAuditChain, type AuditFn } from "./audit.js";
import { BACKUPS_KEPT, backupDatabase, restoreDatabase } from "./backup.js";
import {
  ConfigError,
  EXIT_CONFIG,
  formatConfigProblems,
  LOCAL_BROWSER_ORIGIN,
  loadConfig,
  missingScoutKeys,
  resolveConfigPath,
  scoutSource,
  type HoltConfig,
} from "./config.js";
import { checkLocalBrowser } from "./local-browser.js";
import { formatPairingCode } from "./auth/codes.js";
import {
  checkCredentials,
  loadCredentials,
  type Credentials,
  type FetchLike,
  type Probe,
} from "./credentials.js";
import { redactText } from "./redact.js";
import {
  createPairingCode,
  FULL_GRANT,
  hasSignInTables,
  isPushDeviceLabel,
  PairingCodeLabelError,
  PAIRING_CODE_TTL_MS,
  type PairingGrant,
} from "./auth/pairing.js";
import { effectiveActions, runName } from "./dispatch/contract.js";
import { ActionDispatcher } from "./dispatch/dispatcher.js";
import type { TextCheckOptions } from "./dispatch/text-gate.js";
import { hasPendingTable, PendingStore, recordRun } from "./dispatch/pending.js";
import {
  listLiveSessions,
  revokeAllSessions,
  revokeSessionTree,
  type SessionRow,
} from "./auth/sessions.js";
import { assertDataDirUsable, DB_FILE_NAME, openDatabase, resolveDataDir, type Db } from "./db.js";
import { isEntrypoint } from "./entrypoint.js";
import { scoutNotice } from "./scout/notice.js";
import { hasScoutData } from "./scout/sync.js";
import { migrate, schemaVersion } from "./migrate.js";
import {
  acquireSocketLock,
  assertDistinctSocketFiles,
  checkSocketLock,
  closeServer,
  listenOnUnixSocket,
  MAX_SOCKET_PATH_BYTES,
} from "./sockets.js";
import { auditWorkspaces, formatReports } from "./workspaces/report.js";
import { DEFAULT_CONTRIB_DIR } from "./workspaces/repo.js";

/** Exit status for a bad command line (EX_USAGE in sysexits.h). */
const EXIT_USAGE = 64;

/** The directory systemd creates for the service (RuntimeDirectory=holt) when it starts. */
const SYSTEMD_RUNTIME_DIR = "/run/holt";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  /** The effective user id to check against. Defaults to process.geteuid(); tests set it. */
  euid?: number | undefined;
  /** `isTTY` as process.stdout has it: `pair` then prints a QR code too. */
  stdout: { write: (text: string) => unknown; isTTY?: boolean };
  stderr: { write: (text: string) => unknown };
  /** Replaces the network for `credentials check` and `dispatch`. Tests set it. */
  fetch?: FetchLike;
  /** Clock for token-expiry warnings. Defaults to the current time. */
  now?: () => Date;
}

const USAGE = `usage: holt-admin <command>

commands:
  check          check the config, data directory, database and sockets
  credentials check [--send-test]
                 check the GitHub token scopes and ntfy (--send-test publishes)
  migrate        apply pending database migrations
  audit verify   check the audit log's hash chain, row by row
  backup         copy the database into <data_dir>/backups and keep the newest ${BACKUPS_KEPT}
  restore <file> replace the database with a backup (stop the service first)
  pair [--qr | --no-qr]
                 print a one-time code that signs a browser in (valid 5 minutes), and
                 on a terminal, or with --qr, a QR code of the pairing page with it
  pair --scope usage:push --label <name>
                 print a one-time code for a device that may only upload usage counts
  sessions       list the signed-in browsers and devices, with their scope
  revoke <id>    sign one browser out now (revoke --all: every browser)
  dispatch --key <owner/repo#n> --action <action> [--title <text>] [--body <text>] [--dry-run]
                 start the data repository's act.yml for one item
  workspaces audit [--dir <path>]
                 scan the project clones for git hooks and settings that run programs

The config file is read from $HOLT_CONFIG (default /etc/holt/config.toml).
Run as the holt user: sudo -u holt holt-admin check
Run workspaces audit as your own login user, which can read the clones; it
needs no config.
`;

/** WARN is worth a look and does not fail the check. */
type CheckStatus = "PASS" | "WARN" | "FAIL" | "SKIP";

interface CheckResult {
  status: CheckStatus;
  name: string;
  detail: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The actor of rows holt-admin writes: `admin:<user name>`, or the uid when
 * the user has no name. The user is always the data directory's owner (see
 * wrongUserMessage), so who ran sudo is recorded as `sudo_user` too.
 */
function adminActor(io: CliIo): string {
  try {
    return `admin:${userInfo().username}`;
  } catch {
    return `admin:uid ${String(currentEuid(io) ?? "unknown")}`;
  }
}

/** $SUDO_USER when it looks like a user name. Only informative: the caller sets it. */
function sudoUser(io: CliIo): Record<string, string> {
  const name = io.env["SUDO_USER"];
  return name !== undefined && /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(name)
    ? { sudo_user: name }
    : {};
}

/**
 * audit() for holt-admin. A failed write is reported on stderr and does not
 * change the exit status: the command itself has already run.
 */
function cliAudit(io: CliIo, db: Db): AuditFn {
  return createAudit({
    db,
    logger: {
      error: ({ reason }) => {
        io.stderr.write(`holt-admin: could not write the audit log entry: ${reason}\n`);
      },
    },
  });
}

/**
 * `check` is a diagnostic that is safe to run at any time, also next to a
 * running server or from a monitor, so it writes no audit row of its own. It
 * does apply pending migrations, and a schema change is recorded: when it
 * applied any, it writes an `admin.migrate` row with `command: "check"`.
 */
function checkDatabase(io: CliIo, dataDir: string): CheckResult {
  const name = "database";
  let db;
  try {
    db = openDatabase(dataDir);
    const result = migrate(db);
    if (result.applied.length > 0) {
      cliAudit(
        io,
        db,
      )({
        actor: adminActor(io),
        action: "admin.migrate",
        result: "ok",
        detail: {
          command: "check",
          applied: result.applied.length,
          schema_version: result.version,
          ...sudoUser(io),
        },
      });
    }
    const integrity = db.pragma("quick_check", { simple: true });
    if (integrity !== "ok") {
      return { status: "FAIL", name, detail: `quick_check reported: ${String(integrity)}` };
    }
    const mode = (statSync(join(dataDir, DB_FILE_NAME)).mode & 0o777).toString(8);
    return {
      status: "PASS",
      name,
      detail: `${DB_FILE_NAME} opens, schema version ${result.version}, mode ${mode}`,
    };
  } catch (error) {
    return { status: "FAIL", name, detail: errorText(error) };
  } finally {
    db?.close();
  }
}

function checkScout(config: HoltConfig, dataDir: string): CheckResult {
  const source = scoutSource(config.scout);
  if (source !== undefined) {
    return { status: "PASS", name: "scout", detail: `picks come from ${source.data_repo}` };
  }
  const { fault, text } = scoutNotice({
    missing: missingScoutKeys(config.scout),
    had_data: hasScoutData(dataDir),
  });
  return { status: fault ? "WARN" : "SKIP", name: "scout", detail: text };
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Characters a probe name is made of. No `.`, `/` or case, so every name is plain and portable. */
const PROBE_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
/** Tries with a new name when the chosen one is already taken. */
const PROBE_ATTEMPTS = 8;
/** The most random characters in a probe name. */
const PROBE_MAX_RANDOM = 8;
/** A name this long or longer gets the readable `.hc-` prefix. */
const PROBE_PREFIX_ROOM = ".hc-".length + PROBE_MAX_RANDOM;

/** `length` random characters from PROBE_ALPHABET. */
function randomChars(length: number): string {
  let text = "";
  for (let index = 0; index < length; index += 1) {
    text += PROBE_ALPHABET.charAt(randomInt(PROBE_ALPHABET.length));
  }
  return text;
}

/**
 * Picks a probe file name of at most `room` bytes (at least 1) that is not in
 * `skip`: `.hc-` and 8 random characters when there is space, `.` and what
 * fits when tight, and a single character when only one byte is left. Returns
 * undefined when no name is left to try.
 */
function pickProbeName(room: number, skip: ReadonlySet<string>): string | undefined {
  const prefix = room >= PROBE_PREFIX_ROOM ? ".hc-" : room >= 2 ? "." : "";
  const length = Math.min(PROBE_MAX_RANDOM, room - prefix.length);
  // A 1-byte name has only a few dozen values, so draw a bounded number of times.
  for (let draw = 0; draw < 200; draw += 1) {
    const name = `${prefix}${randomChars(length)}`;
    if (!skip.has(name)) {
      return name;
    }
  }
  return undefined;
}

/**
 * The directory part of a socket path, exactly as it is spelled, trailing
 * slash included (`/run/holt//web.sock` gives `/run/holt//`). It is not
 * normalised: `path.join` and `path.dirname` collapse a `..` before the
 * filesystem follows a symlink, which names a different directory when the
 * `..` follows a symlink. The server hands the configured string to bind(2)
 * unchanged, so the probe has to be built from the same spelling.
 */
function directoryPrefix(socketPath: string): string {
  return socketPath.slice(0, socketPath.lastIndexOf("/") + 1);
}

/**
 * Binds a throwaway socket next to the real one, so a running server's socket
 * is never touched. The probe path is the configured directory spelling plus a
 * new name, sized to fit wherever the real path fits.
 */
async function checkSocket(
  label: "web_socket" | "agent_socket",
  socketPath: string,
  reserved: ReadonlySet<string>,
  euid: number | undefined,
): Promise<CheckResult> {
  const name = label;
  const prefix = directoryPrefix(socketPath);
  const dir = prefix.replace(/\/+$/, "") || "/";
  try {
    statSync(prefix);
  } catch (error) {
    if (isMissingFile(error) && resolve(prefix) === SYSTEMD_RUNTIME_DIR) {
      return {
        status: "SKIP",
        name,
        detail: `${dir} does not exist yet (systemd creates it when the service starts)`,
      };
    }
    return { status: "FAIL", name, detail: `${dir}: ${redactText(errorText(error))}` };
  }

  if (label === "web_socket") {
    try {
      checkSocketLock(socketPath, euid);
    } catch (error) {
      return { status: "FAIL", name, detail: errorText(error) };
    }
  }

  // lstat, so a dangling symlink counts as "something is there", like it does
  // for the server, which refuses anything that is not a socket.
  try {
    if (!lstatSync(socketPath).isSocket()) {
      return { status: "FAIL", name, detail: `${socketPath} exists and is not a socket` };
    }
  } catch (error) {
    if (!isMissingFile(error)) {
      return { status: "FAIL", name, detail: `${socketPath}: ${redactText(errorText(error))}` };
    }
  }

  // The probe name is sized to the room the path limit leaves after the
  // directory, so every path the server accepts can also be checked. It can be
  // as short as one byte.
  const room = MAX_SOCKET_PATH_BYTES - Buffer.byteLength(prefix);
  if (room < 1) {
    return {
      status: "FAIL",
      name,
      detail: `${dir} leaves no room for a file name; a Unix socket path can be at most ${MAX_SOCKET_PATH_BYTES} bytes on this platform`,
    };
  }
  const skip = new Set(reserved);
  let result: CheckResult = { status: "FAIL", name, detail: "no probe socket could be created" };
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    const probeName = pickProbeName(room, skip);
    if (probeName === undefined) {
      break;
    }
    skip.add(probeName);
    const attemptResult = await tryProbe(name, dir, `${prefix}${probeName}`);
    result = attemptResult.result;
    if (!attemptResult.collided) {
      break;
    }
  }
  return result;
}

/**
 * Binds and closes one probe socket. `collided` is true when the name was
 * already taken. The file is removed by Node when the server closes, and by
 * nothing else: an unlink by name afterwards could delete the probe of a
 * second check that has just picked the same name.
 */
async function tryProbe(
  name: string,
  dir: string,
  probe: string,
): Promise<{ result: CheckResult; collided: boolean }> {
  const server = createServer();
  let result: CheckResult;
  let collided = false;
  try {
    await listenOnUnixSocket(server, probe);
    result = { status: "PASS", name, detail: `a socket can be created in ${dir}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    collided = code === "EADDRINUSE" || code === "EEXIST";
    result = { status: "FAIL", name, detail: errorText(error) };
  } finally {
    await closeServer(server);
  }
  return { result, collided };
}

function printCheck(io: CliIo, result: CheckResult): void {
  io.stdout.write(`${result.status} ${result.name}: ${result.detail}\n`);
}

/** Prints a config problem to stderr, one line each, and returns the exit code for it. */
function reportConfigError(io: CliIo, error: ConfigError, path: string): number {
  for (const line of formatConfigProblems(error, path)) {
    io.stderr.write(`${redactText(line)}\n`);
  }
  return EXIT_CONFIG;
}

/** Loads the config, or prints the problems and returns the exit code to use. */
function loadConfigOrReport(
  io: CliIo,
): { config: HoltConfig; path: string } | { exitCode: number; path: string } {
  const path = resolveConfigPath(io.env);
  try {
    return { config: loadConfig(path, io.env), path };
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    return { exitCode: reportConfigError(io, error, path), path };
  }
}

function currentEuid(io: CliIo): number | undefined {
  return io.euid ?? process.geteuid?.();
}

function sudoHint(command: string): string {
  return `Run it as the holt user: sudo -u holt holt-admin ${command}`;
}

/**
 * Every command opens holt.db, which creates holt.db, holt.db-wal and
 * holt.db-shm. Run as root, or as anyone but the owner of the data directory,
 * those files would belong to the wrong user and the service could not open
 * them. Returns the message to print, or undefined when the user is right.
 *
 * Throws "<path> is not a directory" first for anything but a directory, a
 * regular file owned by someone else included: the owner hint is only useful
 * once the path is a directory.
 */
function wrongUserMessage(io: CliIo, command: string, dataDir: string): string | undefined {
  const stat = statSync(dataDir);
  if (!stat.isDirectory()) {
    throw new Error(`${dataDir} is not a directory`);
  }
  const euid = currentEuid(io);
  if (euid === undefined) {
    return undefined;
  }
  const owner = stat.uid;
  if (owner !== euid) {
    return (
      `holt-admin ${command}: ${dataDir} is owned by uid ${owner} but this ` +
      `process runs as uid ${euid}, so it would create database files the service ` +
      `cannot use. ${sudoHint(command)}`
    );
  }
  return undefined;
}

async function runCheck(io: CliIo): Promise<number> {
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    io.stdout.write(`FAIL config: ${loaded.path} is not valid\n`);
    return loaded.exitCode;
  }
  const { config, path: configPath } = loaded;
  // The same filesystem-aware test the server runs before it takes the lock,
  // and before anything is created, so a collision never leaves a database.
  try {
    assertDistinctSocketFiles(config.listen.web_socket, config.listen.agent_socket);
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    reportConfigError(io, error, configPath);
    io.stdout.write(`FAIL config: ${configPath} is not valid\n`);
    return EXIT_CONFIG;
  }
  const results: CheckResult[] = [
    { status: "PASS", name: "config", detail: `${configPath} is valid` },
  ];
  if (config.local_browser.enabled) {
    try {
      checkLocalBrowser(config);
      results.push({ status: "PASS", name: "local_browser", detail: LOCAL_BROWSER_ORIGIN });
    } catch (error) {
      results.push({ status: "FAIL", name: "local_browser", detail: errorText(error) });
    }
  }
  let usableDir: string | undefined;
  try {
    const dataDir = resolveDataDir(config.data_dir);
    const wrongUser = wrongUserMessage(io, "check", dataDir);
    if (wrongUser !== undefined) {
      io.stderr.write(`${wrongUser}\n`);
      return 1;
    }
    assertDataDirUsable(dataDir);
    const via = dataDir === config.data_dir ? "" : ` (${config.data_dir})`;
    results.push({ status: "PASS", name: "data_dir", detail: `${dataDir}${via} is writable` });
    usableDir = dataDir;
  } catch (error) {
    results.push({ status: "FAIL", name: "data_dir", detail: errorText(error) });
  }
  if (usableDir !== undefined) {
    results.push(checkDatabase(io, usableDir), checkScout(config, usableDir));
  }
  // A probe must never get the name of a real socket, or of the lock file next
  // to one, so a running server's files are never touched.
  const reserved = new Set<string>();
  for (const socket of [config.listen.web_socket, config.listen.agent_socket]) {
    reserved.add(basename(socket));
    reserved.add(`${basename(socket)}.lock`);
  }
  const euid = currentEuid(io);
  results.push(await checkSocket("web_socket", config.listen.web_socket, reserved, euid));
  results.push(await checkSocket("agent_socket", config.listen.agent_socket, reserved, euid));

  for (const result of results) {
    printCheck(io, result);
  }
  return results.some((result) => result.status === "FAIL") ? 1 : 0;
}

function runMigrate(io: CliIo): number {
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    return loaded.exitCode;
  }
  const { config } = loaded;
  const dataDir = resolveDataDir(config.data_dir);
  const wrongUser = wrongUserMessage(io, "migrate", dataDir);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return 1;
  }

  assertDataDirUsable(dataDir);
  const db = openDatabase(dataDir);
  try {
    let result;
    try {
      result = migrate(db);
    } catch (error) {
      // Recorded when the audit table exists by then; otherwise only reported.
      if (hasAuditTable(db)) {
        cliAudit(
          io,
          db,
        )({
          actor: adminActor(io),
          action: "admin.migrate",
          result: "error",
          detail: { command: "migrate", ...sudoUser(io) },
        });
      }
      throw error;
    }
    io.stdout.write(
      `applied ${result.applied.length} migration(s), schema version ${result.version}\n`,
    );
    cliAudit(
      io,
      db,
    )({
      actor: adminActor(io),
      action: "admin.migrate",
      result: "ok",
      detail: {
        command: "migrate",
        applied: result.applied.length,
        schema_version: result.version,
        ...sudoUser(io),
      },
    });
    return 0;
  } finally {
    db.close();
  }
}

/** The data directory, once the config, the user and the directory itself are right. */
function usableDataDir(
  io: CliIo,
  command: string,
): { dataDir: string; config: HoltConfig } | { exitCode: number } {
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    return { exitCode: loaded.exitCode };
  }
  const dataDir = resolveDataDir(loaded.config.data_dir);
  const wrongUser = wrongUserMessage(io, command, dataDir);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return { exitCode: 1 };
  }
  assertDataDirUsable(dataDir);
  return { dataDir, config: loaded.config };
}

/**
 * Prints the path of the new backup and nothing else, so a script can use it.
 * It writes no audit row: the daily timer runs it, and a backup changes nothing.
 */
async function runBackup(io: CliIo): Promise<number> {
  const usable = usableDataDir(io, "backup");
  if ("exitCode" in usable) {
    return usable.exitCode;
  }
  const path = await backupDatabase(usable.dataDir, (io.now ?? (() => new Date()))());
  io.stdout.write(`${path}\n`);
  return 0;
}

/**
 * Holds the server's start-up lock while it replaces the database, so it can
 * neither run against a running server nor let one start meanwhile. Without
 * the socket's directory there is no server: systemd removes /run/holt when the
 * service stops. Records `admin.restore` in the restored database.
 */
async function runRestore(io: CliIo, file: string): Promise<number> {
  const usable = usableDataDir(io, "restore");
  if ("exitCode" in usable) {
    return usable.exitCode;
  }
  const { dataDir, config } = usable;
  let lock;
  if (existsSync(dirname(config.listen.web_socket))) {
    try {
      lock = acquireSocketLock(config.listen.web_socket);
    } catch (error) {
      io.stderr.write(
        `holt-admin restore: ${redactText(errorText(error))}. ` +
          "Stop it first: sudo systemctl stop holt\n",
      );
      return 1;
    }
  }
  try {
    const source = resolve(file);
    const { previous } = await restoreDatabase(dataDir, source, (io.now ?? (() => new Date()))());
    const db = openDatabase(dataDir, { fileMustExist: true });
    try {
      if (hasAuditTable(db)) {
        cliAudit(
          io,
          db,
        )({
          actor: adminActor(io),
          action: "admin.restore",
          result: "ok",
          detail: {
            file: basename(source),
            previous: previous === undefined ? null : basename(previous),
            ...sudoUser(io),
          },
        });
      }
    } finally {
      db.close();
    }
    io.stdout.write(`restored ${source}\n`);
    if (previous !== undefined) {
      io.stdout.write(`the database it replaced is in ${previous}\n`);
    }
    return 0;
  } finally {
    lock?.release();
  }
}

/**
 * Walks the audit chain and prints `ok: N rows`, or the first broken row and
 * exits 1. It neither creates holt.db nor migrates: a missing database or
 * audit table is an error. The run itself is recorded as `admin.audit_verify`
 * after the walk, so it is never part of what it checked.
 */
function runAuditVerify(io: CliIo): number {
  const command = "audit verify";
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    return loaded.exitCode;
  }
  const dataDir = resolveDataDir(loaded.config.data_dir);
  const wrongUser = wrongUserMessage(io, command, dataDir);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return 1;
  }
  assertDataDirUsable(dataDir);
  const path = join(dataDir, DB_FILE_NAME);
  try {
    if (!lstatSync(path).isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
  } catch (error) {
    if (isMissingFile(error)) {
      io.stderr.write(`holt-admin ${command}: ${path} does not exist\n`);
      return 1;
    }
    throw error;
  }
  const db = openDatabase(dataDir, { fileMustExist: true });
  try {
    if (!hasAuditTable(db)) {
      io.stderr.write(
        `holt-admin ${command}: the database has no audit table yet. ` +
          "Run: sudo -u holt holt-admin migrate\n",
      );
      return 1;
    }
    const verdict = verifyAuditChain(db);
    const audit = cliAudit(io, db);
    if (verdict.ok) {
      io.stdout.write(`ok: ${verdict.rows} rows\n`);
      audit({
        actor: adminActor(io),
        action: "admin.audit_verify",
        result: "ok",
        detail: { rows: verdict.rows, ...sudoUser(io) },
      });
      return 0;
    }
    io.stdout.write(
      `broken: row ${verdict.brokenId}: ${verdict.reason} (${verdict.rows} rows before it are intact)\n`,
    );
    audit({
      actor: adminActor(io),
      action: "admin.audit_verify",
      result: "error",
      detail: { rows: verdict.rows, broken_id: verdict.brokenId, ...sudoUser(io) },
    });
    return 1;
  } finally {
    db.close();
  }
}

type SignInCommand = "pair" | "sessions" | "revoke";

/** What a command needs from the database before it may run. */
interface Requirement {
  met: (db: Db) => boolean;
  /** What is missing, for "the database has no ... yet". */
  missing: string;
}

const SIGN_IN_TABLES: Requirement = {
  // 40 added the session columns every sign-in command reads.
  met: (db) => schemaVersion(db) >= 40 && hasSignInTables(db) && hasAuditTable(db),
  missing: "sign-in tables",
};

const DISPATCH_TABLES: Requirement = {
  met: (db) => schemaVersion(db) >= 7 && hasPendingTable(db) && hasAuditTable(db),
  missing: "pending actions table",
};

/**
 * Opens the existing database for a sign-in or dispatch command, after the same
 * user and data directory checks as the other commands. It neither creates
 * holt.db nor migrates. Returns the open database and the config, or prints why
 * not and returns the exit code.
 */
function openExisting(
  io: CliIo,
  command: string,
  requirement: Requirement = SIGN_IN_TABLES,
): { db: Db; config: HoltConfig } | { exitCode: number } {
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    return { exitCode: loaded.exitCode };
  }
  const dataDir = resolveDataDir(loaded.config.data_dir);
  const wrongUser = wrongUserMessage(io, command, dataDir);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return { exitCode: 1 };
  }
  assertDataDirUsable(dataDir);
  const path = join(dataDir, DB_FILE_NAME);
  try {
    if (!lstatSync(path).isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
  } catch (error) {
    if (isMissingFile(error)) {
      io.stderr.write(`holt-admin ${command}: ${path} does not exist. Start the server first.\n`);
      return { exitCode: 1 };
    }
    throw error;
  }
  const db = openDatabase(dataDir, { fileMustExist: true });
  if (!requirement.met(db)) {
    db.close();
    io.stderr.write(
      `holt-admin ${command}: the database has no ${requirement.missing} yet. ` +
        "Run: sudo -u holt holt-admin migrate\n",
    );
    return { exitCode: 1 };
  }
  return { db, config: loaded.config };
}

interface PairArgs {
  grant: PairingGrant;
  /** --qr or --no-qr. Undefined: only on a terminal. */
  qr: boolean | undefined;
}

/**
 * The arguments of `pair [--scope usage:push --label <name>] [--qr | --no-qr]`,
 * or undefined when the command line is not right. `--label` goes with
 * `--scope usage:push` only, and `--qr` never does: that code is typed into a
 * command, and a phone that scanned it would become a usage device.
 */
function parsePairArgs(args: readonly string[]): PairArgs | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        scope: { type: "string" },
        label: { type: "string" },
        qr: { type: "boolean" },
        "no-qr": { type: "boolean" },
      },
    }));
  } catch {
    return undefined;
  }
  const wanted = values.qr === true;
  const unwanted = values["no-qr"] === true;
  if (wanted && unwanted) {
    return undefined;
  }
  if ((values.scope ?? "full") === "full" && values.label === undefined) {
    return { grant: FULL_GRANT, qr: wanted ? true : unwanted ? false : undefined };
  }
  if (values.scope !== "usage:push" || values.label === undefined || wanted) {
    return undefined;
  }
  return { grant: { scope: "usage:push", deviceLabel: values.label }, qr: false };
}

/**
 * The QR code of `url` for stdout. On a terminal every line sets white on black
 * from the fixed part of the 256-color palette, so it scans on any theme; in a
 * file or a pipe it is plain text. Undefined when `url` is too long for a code.
 */
function qrText(url: string, isTTY: boolean): string | undefined {
  let text: string;
  try {
    text = qrTerminal(encodeQr(url));
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return undefined;
  }
  return isTTY ? text.replace(/^.+$/gm, "\u001b[48;5;16;38;5;231m$&\u001b[0m") : text;
}

/**
 * Prints a new pairing code once, grouped (7K3M-Q9XD-4HTA), and the pairing
 * URL. Only its digest is stored. Refuses when no owner login is configured,
 * because sign-in would refuse every request anyway, and when the audit row
 * cannot be written (no code is created then). The QR code opens the pairing
 * page with the code in its fragment, which browsers do not send.
 */
function runPair(io: CliIo, { grant, qr }: PairArgs): number {
  if (grant.scope === "usage:push" && !isPushDeviceLabel(grant.deviceLabel)) {
    io.stderr.write(
      "holt-admin pair: --label must be 1 to 40 letters, digits, '.', '_' or '-', start with a " +
        "letter or digit, and not be box, manual, codex_log or mini-pc\n",
    );
    return EXIT_USAGE;
  }
  const opened = openExisting(io, "pair");
  if ("exitCode" in opened) {
    return opened.exitCode;
  }
  const { db, config } = opened;
  try {
    if (config.owner.tailscale_login.trim() === "") {
      io.stderr.write(
        "holt-admin pair: owner.tailscale_login is empty in the config, so sign-in refuses " +
          "every request. Set it to your login first.\n",
      );
      return 1;
    }
    const created = createPairingCode(
      db,
      cliAudit(io, db),
      adminActor(io),
      sudoUser(io),
      Date.now(),
      grant,
    );
    const minutes = Math.round(PAIRING_CODE_TTL_MS / 60_000);
    const code = formatPairingCode(created.code);
    io.stdout.write(
      `Pairing code (works once, for ${minutes} minutes, until ${created.expiresAt}):\n\n` +
        `    ${code}\n\n` +
        (grant.scope === "usage:push"
          ? `It pairs a device named "${grant.deviceLabel}" that may only upload usage counts.\n` +
            `On that device run: holt usage pair ${config.public_origin}/pair ${code}\n`
          : `Open ${config.public_origin}/pair on the device and enter the code.\n` +
            (config.local_browser.enabled
              ? `On this computer, open ${LOCAL_BROWSER_ORIGIN}/pair instead.\n`
              : "")),
    );
    const isTTY = io.stdout.isTTY === true;
    if (qr ?? isTTY) {
      const drawn = qrText(`${config.public_origin}/pair#code=${code}`, isTTY);
      io.stdout.write(
        drawn === undefined
          ? "\nThe address is too long for a QR code. Enter the code by hand.\n"
          : `\nOr scan this with the camera of a phone that is on your tailnet:\n\n${drawn}`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof PairingCodeLabelError) {
      io.stderr.write(
        "holt-admin pair: --label looks like a pairing code. Give the device a name instead\n",
      );
      return EXIT_USAGE;
    }
    throw error;
  } finally {
    db.close();
  }
}

/** A device label as printed: control characters (which a terminal would act on) as U+FFFD. */
function printableLabel(label: string): string {
  return label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD");
}

function sessionTable(rows: readonly SessionRow[]): string {
  const header = ["ID", "DEVICE", "SCOPE", "CREATED", "LAST SEEN"];
  const cells = rows.map((row) => [
    String(row.id),
    printableLabel(row.device_label),
    row.scope,
    row.created_at,
    row.last_seen_at,
  ]);
  const widths = header.map((title, column) =>
    Math.max(
      Array.from(title).length,
      ...cells.map((line) => Array.from(line[column] ?? "").length),
    ),
  );
  const line = (values: readonly string[]): string =>
    values
      .map((value, column) =>
        column === values.length - 1
          ? value
          : value + " ".repeat((widths[column] ?? 0) - Array.from(value).length),
      )
      .join("  ");
  return [header, ...cells].map(line).join("\n") + "\n";
}

/** Lists the live sessions: id, device label, scope, created, last seen (UTC). */
function runSessions(io: CliIo): number {
  const opened = openExisting(io, "sessions");
  if ("exitCode" in opened) {
    return opened.exitCode;
  }
  try {
    const rows = listLiveSessions(opened.db, Date.now());
    io.stdout.write(rows.length === 0 ? "no active sessions\n" : sessionTable(rows));
    return 0;
  } finally {
    opened.db.close();
  }
}

const SESSION_ID = /^[1-9][0-9]{0,14}$/;

/**
 * Revokes one session with every session paired from it, or all of them. The server refuses the session's next
 * request and closes its WebSockets within a second. The revocation happens
 * even when the audit row cannot be written (a warning says so).
 */
function runRevoke(io: CliIo, target: string): number {
  const all = target === "--all";
  if (!all && !SESSION_ID.test(target)) {
    io.stderr.write(USAGE);
    return EXIT_USAGE;
  }
  const opened = openExisting(io, "revoke");
  if ("exitCode" in opened) {
    return opened.exitCode;
  }
  const { db } = opened;
  try {
    const now = Date.now();
    const audit = cliAudit(io, db);
    if (all) {
      const count = revokeAllSessions(db, now);
      io.stdout.write(`revoked ${count} session(s)\n`);
      audit({
        actor: adminActor(io),
        action: "session.revoke",
        result: "ok",
        target: "all",
        detail: { all: true, count, ...sudoUser(io) },
      });
      return 0;
    }
    const id = Number(target);
    const revokedIds = revokeSessionTree(db, id, now);
    if (revokedIds.length === 0) {
      io.stderr.write(`holt-admin revoke: no active session with id ${id}\n`);
      return 1;
    }
    const added = revokedIds.length - 1;
    io.stdout.write(
      `revoked session ${id}` +
        (added === 0 ? "\n" : ` and ${added} session(s) that were paired from it\n`),
    );
    audit({
      actor: adminActor(io),
      action: "session.revoke",
      result: "ok",
      target: `session:${id}`,
      detail: { session_id: id, count: revokedIds.length, ...sudoUser(io) },
    });
    return 0;
  } finally {
    db.close();
  }
}

function printProbe(io: CliIo, item: Probe): void {
  io.stdout.write(`${item.state.toUpperCase()} ${item.name}: ${item.detail}\n`);
}

/** The service credentials as systemd loads them, or the printed reason there are none. */
function loadCliCredentials(io: CliIo, scoutConnected: boolean): Credentials | undefined {
  const dir = io.env["CREDENTIALS_DIRECTORY"] ?? "/run/credentials/holt.service";
  try {
    return loadCredentials({ ...io.env, CREDENTIALS_DIRECTORY: dir }, scoutConnected);
  } catch (error) {
    const message = redactText(error instanceof Error ? error.message : String(error));
    io.stdout.write(`FAIL credentials: ${message}\n`);
    return undefined;
  }
}

interface DispatchArgs {
  key: string;
  action: string;
  title?: string;
  body?: string;
  dryRun: boolean;
}

/** The arguments of `dispatch`, or undefined when the command line is not right. */
function parseDispatchArgs(args: readonly string[]): DispatchArgs | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        key: { type: "string" },
        action: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        "dry-run": { type: "boolean" },
      },
    }));
  } catch {
    return undefined;
  }
  const { key, action, title, body } = values;
  if (key === undefined || action === undefined) {
    return undefined;
  }
  return {
    key,
    action,
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    dryRun: values["dry-run"] === true,
  };
}

/**
 * Starts `act.yml` for one item with the checks of `POST /api/actions`. The
 * running server follows the dispatch; it lists only a real one.
 */
async function runDispatch(io: CliIo, args: DispatchArgs): Promise<number> {
  const opened = openExisting(io, "dispatch", DISPATCH_TABLES);
  if ("exitCode" in opened) {
    return opened.exitCode;
  }
  const { db, config } = opened;
  try {
    const scout = scoutSource(config.scout);
    const credentials = loadCliCredentials(io, scout !== undefined);
    if (credentials === undefined) {
      return 1;
    }
    const audit = cliAudit(io, db);
    const store = new PendingStore(db, () => (io.now?.() ?? new Date()).getTime());
    // A dispatch also ends what has timed out, and that is recorded.
    store.onTimedOut = (row) => {
      recordRun(audit, "action.run_finished", row);
    };
    const textCheck: TextCheckOptions = { directory: config.publish.oss_scout_dir };
    const dispatcher = new ActionDispatcher({
      store,
      audit,
      allowed: effectiveActions(config.actions.enabled),
      dataRepo: scout?.data_repo,
      credential: credentials.githubDispatch,
      textCheck,
      ...(io.fetch !== undefined ? { fetchFn: io.fetch } : {}),
    });
    const { dryRun, ...input } = args;
    const outcome = await dispatcher.dispatchAction(input, {
      actor: adminActor(io),
      dryRun,
      auditDetail: sudoUser(io),
    });
    if (!outcome.ok) {
      io.stderr.write(`holt-admin dispatch: ${redactText(outcome.error)}\n`);
      return 1;
    }
    const { inputs } = outcome;
    io.stdout.write(
      redactText(
        `GitHub accepted the dispatch to ${config.scout.data_repo}\n` +
          `run: ${runName(inputs.action, inputs.key)}\n` +
          `dry_run: ${inputs.dry_run}\n` +
          `title: ${inputs.title.length} characters, ` +
          `body: ${Buffer.from(inputs.body_b64, "base64").length} bytes\n`,
      ),
    );
    return 0;
  } finally {
    db.close();
  }
}

/**
 * Checks the tokens. It does not open the database. The ntfy token is sent
 * only when `sendTest` is set, and only as an Authorization header.
 */
async function runCredentialsCheck(io: CliIo, sendTest: boolean): Promise<number> {
  const loaded = loadConfigOrReport(io);
  if ("exitCode" in loaded) {
    return loaded.exitCode;
  }
  const scout = scoutSource(loaded.config.scout);
  const credentials = loadCliCredentials(io, scout !== undefined);
  if (credentials === undefined) {
    return 1;
  }
  const report = await checkCredentials({
    credentials,
    scout,
    ntfy: loaded.config.ntfy,
    sendTest,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    ...(io.now !== undefined ? { now: io.now } : {}),
  });
  for (const item of report.probes) {
    printProbe(io, item);
  }
  return report.ok ? 0 : 1;
}

/** The `--dir` of `workspaces audit`, or undefined when the command line is not right. */
function parseWorkspacesDir(args: readonly string[]): string | undefined {
  if (args.length === 0) {
    return DEFAULT_CONTRIB_DIR;
  }
  try {
    const { values } = parseArgs({ args: [...args], options: { dir: { type: "string" } } });
    return values.dir === "" ? undefined : values.dir;
  } catch {
    return undefined;
  }
}

/**
 * Scans every clone for git traps and exits 1 when there is any finding, or
 * when the folder cannot be read. It reads no config, database or credential
 * and writes nothing, so it runs as whoever can read the clones: the owner.
 */
async function runWorkspacesAudit(io: CliIo, dir: string): Promise<number> {
  const command = "workspaces audit";
  let reports;
  try {
    reports = await auditWorkspaces(resolve(dir));
  } catch (error) {
    io.stderr.write(
      `holt-admin ${command}: ${redactText(errorText(error))}\n` +
        "Run it as your own login user, which can read the clones.\n",
    );
    return 1;
  }
  if (reports.length === 0) {
    io.stdout.write(`no clones in ${resolve(dir)}\n`);
    return 0;
  }
  io.stdout.write(formatReports(reports));
  return reports.some((report) => report.findings.length > 0) ? 1 : 0;
}

/** Runs one holt-admin command and returns the process exit code. */
export async function runCli(args: readonly string[], io: CliIo): Promise<number> {
  const [first, ...rest] = args;
  if (first === "-h" || first === "--help" || first === "help") {
    io.stdout.write(USAGE);
    return 0;
  }
  if (first === "workspaces" && rest[0] === "audit") {
    const dir = parseWorkspacesDir(rest.slice(1));
    if (dir === undefined) {
      io.stderr.write(USAGE);
      return EXIT_USAGE;
    }
    return runWorkspacesAudit(io, dir);
  }
  let command:
    | "check"
    | "migrate"
    | "backup"
    | "restore"
    | "audit verify"
    | "credentials check"
    | "dispatch"
    | SignInCommand;
  let revokeTarget = "";
  let restoreFile = "";
  let pairArgs: PairArgs | undefined;
  let dispatchArgs: DispatchArgs | undefined;
  let sendTest = false;
  if (
    (first === "check" || first === "migrate" || first === "backup" || first === "sessions") &&
    rest.length === 0
  ) {
    command = first;
  } else if (first === "restore" && rest.length === 1 && rest[0] !== undefined && rest[0] !== "") {
    command = "restore";
    restoreFile = rest[0];
  } else if (first === "pair" && (pairArgs = parsePairArgs(rest)) !== undefined) {
    command = "pair";
  } else if (first === "audit" && rest.length === 1 && rest[0] === "verify") {
    command = "audit verify";
  } else if (
    first === "credentials" &&
    rest[0] === "check" &&
    (rest.length === 1 || (rest.length === 2 && rest[1] === "--send-test"))
  ) {
    command = "credentials check";
    sendTest = rest.length === 2;
  } else if (first === "revoke" && rest.length === 1 && rest[0] !== undefined) {
    command = "revoke";
    revokeTarget = rest[0];
  } else if (first === "dispatch" && (dispatchArgs = parseDispatchArgs(rest)) !== undefined) {
    command = "dispatch";
  } else {
    io.stderr.write(USAGE);
    return EXIT_USAGE;
  }
  if (currentEuid(io) === 0) {
    io.stderr.write(
      `holt-admin ${command}: refusing to run as root, because it would create ` +
        `root-owned database files. ${sudoHint(command)}\n`,
    );
    return 1;
  }
  try {
    switch (command) {
      case "check":
        return await runCheck(io);
      case "credentials check":
        return await runCredentialsCheck(io, sendTest);
      case "migrate":
        return runMigrate(io);
      case "backup":
        return await runBackup(io);
      case "restore":
        return await runRestore(io, restoreFile);
      case "audit verify":
        return runAuditVerify(io);
      case "pair":
        return runPair(io, pairArgs!);
      case "sessions":
        return runSessions(io);
      case "revoke":
        return runRevoke(io, revokeTarget);
      case "dispatch":
        return await runDispatch(io, dispatchArgs!);
    }
  } catch (error) {
    io.stderr.write(`holt-admin ${command}: ${redactText(errorText(error))}\n`);
    return 1;
  }
}

if (isEntrypoint(import.meta.url)) {
  runCli(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`holt-admin: ${redactText(errorText(error))}`);
      process.exitCode = 1;
    },
  );
}
