#!/usr/bin/env node
import { lstatSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { randomInt } from "node:crypto";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { createAudit, hasAuditTable, verifyAuditChain, type AuditFn } from "./audit.js";
import {
  ConfigError,
  EXIT_CONFIG,
  formatConfigProblems,
  loadConfig,
  resolveConfigPath,
  type HoltConfig,
} from "./config.js";
import { assertDataDirUsable, DB_FILE_NAME, openDatabase, resolveDataDir, type Db } from "./db.js";
import { isEntrypoint } from "./entrypoint.js";
import { migrate } from "./migrate.js";
import {
  assertDistinctSocketFiles,
  checkSocketLock,
  closeServer,
  listenOnUnixSocket,
  MAX_SOCKET_PATH_BYTES,
} from "./sockets.js";

/** Exit status for a bad command line (EX_USAGE in sysexits.h). */
const EXIT_USAGE = 64;

/** The directory systemd creates for the service (RuntimeDirectory=holt) when it starts. */
const SYSTEMD_RUNTIME_DIR = "/run/holt";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  /** The effective user id to check against. Defaults to process.geteuid(); tests set it. */
  euid?: number | undefined;
  stdout: { write: (text: string) => unknown };
  stderr: { write: (text: string) => unknown };
}

const USAGE = `usage: holt-admin <command>

commands:
  check          check the config, data directory, database and sockets
  migrate        apply pending database migrations
  audit verify   check the audit log's hash chain, row by row

The config file is read from $HOLT_CONFIG (default /etc/holt/config.toml).
Run as the holt user: sudo -u holt holt-admin check
`;

type CheckStatus = "PASS" | "FAIL" | "SKIP";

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
    return { status: "FAIL", name, detail: `${dir}: ${errorText(error)}` };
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
      return { status: "FAIL", name, detail: `${socketPath}: ${errorText(error)}` };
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
    io.stderr.write(`${line}\n`);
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
    results.push(checkDatabase(io, usableDir));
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

/** Runs one holt-admin command and returns the process exit code. */
export async function runCli(args: readonly string[], io: CliIo): Promise<number> {
  const [first, ...rest] = args;
  if (first === "-h" || first === "--help" || first === "help") {
    io.stdout.write(USAGE);
    return 0;
  }
  let command: "check" | "migrate" | "audit verify";
  if ((first === "check" || first === "migrate") && rest.length === 0) {
    command = first;
  } else if (first === "audit" && rest.length === 1 && rest[0] === "verify") {
    command = "audit verify";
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
    if (command === "check") {
      return await runCheck(io);
    }
    return command === "migrate" ? runMigrate(io) : runAuditVerify(io);
  } catch (error) {
    io.stderr.write(`holt-admin ${command}: ${errorText(error)}\n`);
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
      console.error(`holt-admin: ${errorText(error)}`);
      process.exitCode = 1;
    },
  );
}
