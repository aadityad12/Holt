#!/usr/bin/env node
import { accessSync, constants, lstatSync, statSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import {
  ConfigError,
  EXIT_CONFIG,
  formatConfigProblems,
  loadConfig,
  resolveConfigPath,
  type HoltConfig,
} from "./config.js";
import { DB_FILE_NAME, openDatabase } from "./db.js";
import { isEntrypoint } from "./entrypoint.js";
import { migrate } from "./migrate.js";
import { closeServer, listenOnUnixSocket, MAX_SOCKET_PATH_BYTES } from "./sockets.js";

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
  check     check the config, data directory, database and sockets
  migrate   apply pending database migrations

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

function checkDataDir(config: HoltConfig): CheckResult {
  const name = "data_dir";
  try {
    if (!statSync(config.data_dir).isDirectory()) {
      return { status: "FAIL", name, detail: `${config.data_dir} is not a directory` };
    }
    accessSync(config.data_dir, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    return { status: "FAIL", name, detail: `${config.data_dir}: ${errorText(error)}` };
  }
  return { status: "PASS", name, detail: `${config.data_dir} is writable` };
}

function checkDatabase(config: HoltConfig): CheckResult {
  const name = "database";
  let db;
  try {
    db = openDatabase(config.data_dir);
    const result = migrate(db);
    const integrity = db.pragma("quick_check", { simple: true });
    if (integrity !== "ok") {
      return { status: "FAIL", name, detail: `quick_check reported: ${String(integrity)}` };
    }
    const mode = (statSync(join(config.data_dir, DB_FILE_NAME)).mode & 0o777).toString(8);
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

/**
 * Binds a throwaway socket next to the real one, so a running server's socket
 * is never touched. The probe name is short so it fits where the real path fits.
 */
async function checkSocket(label: string, socketPath: string): Promise<CheckResult> {
  const name = label;
  const dir = dirname(socketPath);
  try {
    statSync(dir);
  } catch (error) {
    if (isMissingFile(error) && resolve(dir) === SYSTEMD_RUNTIME_DIR) {
      return {
        status: "SKIP",
        name,
        detail: `${dir} does not exist yet (systemd creates it when the service starts)`,
      };
    }
    return { status: "FAIL", name, detail: `${dir}: ${errorText(error)}` };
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

  const probe = join(dir, `.hc-${randomBytes(3).toString("hex")}`);
  const probeLength = Buffer.byteLength(probe);
  if (probeLength > MAX_SOCKET_PATH_BYTES) {
    return {
      status: "FAIL",
      name,
      detail: `${probe} is ${probeLength} bytes; a Unix socket path can be at most ${MAX_SOCKET_PATH_BYTES}`,
    };
  }
  const server = createServer();
  let bound = false;
  server.once("listening", () => {
    bound = true;
  });
  let result: CheckResult;
  try {
    await listenOnUnixSocket(server, probe);
    result = { status: "PASS", name, detail: `a socket can be created in ${dir}` };
  } catch (error) {
    result = { status: "FAIL", name, detail: errorText(error) };
  } finally {
    await closeServer(server);
  }
  if (bound) {
    // Closing the server already removes the file; this covers a close that did not.
    try {
      unlinkSync(probe);
    } catch (error) {
      if (!isMissingFile(error)) {
        result = { status: "FAIL", name, detail: `could not remove ${probe}: ${errorText(error)}` };
      }
    }
  }
  return result;
}

function printCheck(io: CliIo, result: CheckResult): void {
  io.stdout.write(`${result.status} ${result.name}: ${result.detail}\n`);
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
    for (const line of formatConfigProblems(error, path)) {
      io.stderr.write(`${line}\n`);
    }
    return { exitCode: EXIT_CONFIG, path };
  }
}

function currentEuid(io: CliIo): number | undefined {
  return io.euid ?? process.geteuid?.();
}

function sudoHint(command: string): string {
  return `Run it as the holt user: sudo -u holt holt-admin ${command}`;
}

/**
 * Both commands open holt.db, which creates holt.db, holt.db-wal and
 * holt.db-shm. Run as root, or as anyone but the owner of the data directory,
 * those files would belong to the wrong user and the service could not open
 * them. Returns the message to print, or undefined when the user is right.
 */
function wrongUserMessage(io: CliIo, command: string, config: HoltConfig): string | undefined {
  const euid = currentEuid(io);
  if (euid === undefined) {
    return undefined;
  }
  let owner: number;
  try {
    owner = statSync(config.data_dir).uid;
  } catch {
    // The data directory does not exist; nothing can be created inside it.
    return undefined;
  }
  if (owner !== euid) {
    return (
      `holt-admin ${command}: ${config.data_dir} is owned by uid ${owner} but this ` +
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
  const wrongUser = wrongUserMessage(io, "check", config);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return 1;
  }

  const results: CheckResult[] = [
    { status: "PASS", name: "config", detail: `${configPath} is valid` },
    checkDataDir(config),
  ];
  // The database check creates holt.db, so only run it when the directory works.
  if (results[1]?.status === "PASS") {
    results.push(checkDatabase(config));
  }
  results.push(await checkSocket("web_socket", config.listen.web_socket));
  results.push(await checkSocket("agent_socket", config.listen.agent_socket));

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
  const wrongUser = wrongUserMessage(io, "migrate", config);
  if (wrongUser !== undefined) {
    io.stderr.write(`${wrongUser}\n`);
    return 1;
  }

  const db = openDatabase(config.data_dir);
  try {
    const result = migrate(db);
    io.stdout.write(
      `applied ${result.applied.length} migration(s), schema version ${result.version}\n`,
    );
    return 0;
  } finally {
    db.close();
  }
}

/** Runs one holt-admin command and returns the process exit code. */
export async function runCli(args: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === "-h" || command === "--help" || command === "help") {
    io.stdout.write(USAGE);
    return 0;
  }
  if (command === undefined || rest.length > 0 || (command !== "check" && command !== "migrate")) {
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
    return command === "check" ? await runCheck(io) : runMigrate(io);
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
