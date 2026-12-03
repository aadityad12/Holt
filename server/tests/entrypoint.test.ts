import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  CHILD_TEST_TIMEOUT_MS,
  EXIT_TIMEOUT_MS,
  fixture,
  leaveStaleSocket,
  startChild,
  withDeadline,
} from "./child-helper.js";
import { getOverSocket, makeTempDir } from "./helpers.js";
import { buildPlainEntrypoint } from "./plain-entry.js";
import { REPORT_TIMEOUT_MS } from "../src/index.js";
import { closeServer, listenOnUnixSocket } from "../src/sockets.js";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function writeConfig(root: string, text?: string): string {
  const path = join(root, "config.toml");
  writeFileSync(
    path,
    text ??
      `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
`,
  );
  return path;
}

/** Waits for the process to exit, but never longer than EXIT_TIMEOUT_MS, so a test's cleanup still runs. */
function exitOf(
  run: ReturnType<typeof startEntry>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return withDeadline(run.exited, EXIT_TIMEOUT_MS, "the server process did not exit");
}

/** Credential files the real process requires before it will listen. Values are not tokens. */
function credentialDirectory(configPath: string): string {
  const dir = join(dirname(configPath), "credentials");
  mkdirSync(dir, { recursive: true });
  for (const name of ["github-read", "github-dispatch", "ntfy-token"]) {
    const path = join(dir, name);
    if (!existsSync(path)) {
      writeFileSync(path, `${name}-dev\n`);
    }
  }
  return dir;
}

/** Starts src/index.ts through tsx, or with `plain`, as plain JavaScript (see buildPlainEntrypoint). */
function startEntry(configPath: string, { plain = false }: { plain?: boolean } = {}) {
  const args = plain ? [buildPlainEntrypoint()] : ["--import", "tsx", entry];
  const child = spawn(process.execPath, args, {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOLT_CONFIG: configPath,
      CREDENTIALS_DIRECTORY: credentialDirectory(configPath),
      // No git or GitHub calls from a test process.
      HOLT_SCOUT_BACKGROUND: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function waitForHealth(socketPath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let remaining = timeoutMs;
  while (remaining > 0) {
    if (existsSync(socketPath)) {
      try {
        const response = await getOverSocket(socketPath, "/healthz", {}, Math.min(1000, remaining));
        if (response.status === 200) {
          return;
        }
      } catch {
        // Not accepting yet, or the probe timed out.
      }
    }
    await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    remaining = deadline - Date.now();
  }
  throw new Error("the server did not become healthy");
}

/** Waits until the process has printed a log line with this message. */
async function waitForLogMessage(
  run: ReturnType<typeof startEntry>,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (run.stdout().includes(`"msg":"${message}"`)) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`no "${message}" log line; stderr: ${run.stderr()}`);
}

/** A bad config with 12,000 unknown keys: its diagnostics are far more than a pipe holds. */
function writeHugeBadConfig(root: string): { config: string; keys: string[] } {
  const keys = Array.from({ length: 12_000 }, (_, index) => `unknown_setting_${index}`);
  const config = writeConfig(
    root,
    ['public_origin = "https://holt.example.ts.net"', ...keys.map((key) => `${key} = 1`)].join(
      "\n",
    ),
  );
  return { config, keys };
}

/**
 * Starts the entrypoint as plain JavaScript (see buildPlainEntrypoint) with
 * only stderr piped. `exited` follows the exit event, not close, so a reader
 * that never drains stderr does not delay it.
 */
function startStderrOnly(configPath: string) {
  const child = spawn(process.execPath, [buildPlainEntrypoint()], {
    env: { PATH: process.env["PATH"] ?? "", HOLT_CONFIG: configPath },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise<{ code: number | null; at: number }>((resolve) => {
    child.on("exit", (code) => {
      resolve({ code, at: Date.now() });
    });
  });
  /** Resolves with the time the first stderr bytes arrived, and stops reading there. */
  const firstOutput = new Promise<number>((resolve) => {
    child.stderr.once("data", () => {
      child.stderr.pause();
      resolve(Date.now());
    });
  });
  return { child, exited, firstOutput };
}

/** Slack on top of REPORT_TIMEOUT_MS for a loaded machine. */
const REPORT_SLACK_MS = 2_500;

describe("socket test deadlines", () => {
  it("aborts a stalled socket request and bounds the total health wait", async () => {
    const path = join(makeTempDir(), "silent.sock");
    const server = createHttpServer(() => {});
    await listenOnUnixSocket(server, path);
    try {
      await expect(
        withDeadline(getOverSocket(path, "/healthz", {}, 100), 2000, "request hung"),
      ).rejects.toMatchObject({ code: "ABORT_ERR" });
      await expect(
        withDeadline(waitForHealth(path, 200), 2000, "health wait hung"),
      ).rejects.toThrow("the server did not become healthy");
    } finally {
      server.closeAllConnections();
      await closeServer(server);
    }
  });
});

describe("the server entrypoint (src/index.ts) as a real process", () => {
  it(
    "exits 78 with one line per problem on a bad config",
    async () => {
      const root = makeTempDir();
      const run = startEntry(writeConfig(root, 'log_level = "loud"\n'));
      try {
        const { code } = await exitOf(run);
        expect(code).toBe(78);
        expect(run.stderr()).toContain("public_origin: is required");
        expect(existsSync(join(root, "holt.db"))).toBe(false);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "delivers every config diagnostic through a backpressured stderr pipe before exiting 78",
    async () => {
      const { config, keys } = writeHugeBadConfig(makeTempDir());
      // Pause as soon as the first bytes arrive, so the pipe fills and stays
      // full. Reading the whole stream as fast as it is written hides an exit
      // that drops the bytes still buffered in the child. Plain JavaScript,
      // because under tsx the write blocks instead of buffering.
      const child = spawn(process.execPath, [buildPlainEntrypoint()], {
        env: { PATH: process.env["PATH"] ?? "", HOLT_CONFIG: config },
        stdio: ["ignore", "ignore", "pipe"],
      });
      const stderr = child.stderr;
      stderr.setEncoding("utf8");
      let text = "";
      const exited = new Promise<{ code: number | null }>((resolve) => {
        child.on("close", (code) => {
          resolve({ code });
        });
      });
      try {
        await withDeadline(
          new Promise<void>((resolve) => {
            stderr.once("data", (chunk: string) => {
              text += chunk;
              stderr.pause();
              resolve();
            });
          }),
          EXIT_TIMEOUT_MS,
          "no config diagnostics",
        );
        await sleep(200);
        expect(child.exitCode).toBeNull();
        stderr.on("data", (chunk: string) => {
          text += chunk;
        });
        stderr.resume();
        const result = await withDeadline(
          exited,
          EXIT_TIMEOUT_MS,
          "the server process did not exit",
        );
        expect(result.code).toBe(78);
        expect(text.trimEnd().split("\n")).toEqual(
          keys.map((key) => `holt: config ${config}: ${key}: unknown key`),
        );
      } finally {
        child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "still exits 78 when the stderr reader has gone (EPIPE)",
    async () => {
      const { config } = writeHugeBadConfig(makeTempDir());
      const run = startStderrOnly(config);
      // Close the reading end before the child writes anything.
      run.child.stderr.destroy();
      try {
        const { code } = await withDeadline(
          run.exited,
          EXIT_TIMEOUT_MS,
          "the server process did not exit",
        );
        expect(code).toBe(78);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "exits 78 within the report bound when stderr is never drained",
    async () => {
      const { config } = writeHugeBadConfig(makeTempDir());
      const run = startStderrOnly(config);
      try {
        const started = await withDeadline(run.firstOutput, EXIT_TIMEOUT_MS, "no diagnostics");
        const { code, at } = await withDeadline(
          run.exited,
          REPORT_TIMEOUT_MS + REPORT_SLACK_MS,
          "the server process did not exit",
        );
        expect(code).toBe(78);
        expect(at - started).toBeLessThan(REPORT_TIMEOUT_MS + REPORT_SLACK_MS);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "exits 78 within the report bound on SIGTERM while stderr is not drained",
    async () => {
      const { config } = writeHugeBadConfig(makeTempDir());
      const run = startStderrOnly(config);
      try {
        await withDeadline(run.firstOutput, EXIT_TIMEOUT_MS, "no diagnostics");
        const signalled = Date.now();
        run.child.kill("SIGTERM");
        const { code, at } = await withDeadline(
          run.exited,
          REPORT_TIMEOUT_MS + REPORT_SLACK_MS,
          "the server process did not exit after SIGTERM",
        );
        expect(code).toBe(78);
        expect(at - signalled).toBeLessThan(REPORT_TIMEOUT_MS + REPORT_SLACK_MS);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "exits 78 when the config file is missing",
    async () => {
      const root = makeTempDir();
      const run = startEntry(join(root, "absent.toml"));
      try {
        expect((await exitOf(run)).code).toBe(78);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  // The unit has no ExecStartPre, so this process is the only preflight and
  // its exit status 78 is what stops systemd from restarting it. The
  // collision is only visible through the filesystem: link -> a/nested, so
  // link/../web.sock.lock is a/web.sock.lock, the lock file of the web socket.
  it(
    "exits 78 on a socket that is the web socket's lock file through a symlink, before it creates a database or takes a lock",
    async () => {
      const root = makeTempDir();
      mkdirSync(join(root, "a", "nested"), { recursive: true });
      symlinkSync(join(root, "a", "nested"), join(root, "link"));
      const run = startEntry(
        writeConfig(
          root,
          `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/a/web.sock"
agent_socket = "${root}/link/../web.sock.lock"
`,
        ),
      );
      try {
        const { code } = await exitOf(run);
        expect(code).toBe(78);
        expect(run.stderr()).toContain(
          "listen.agent_socket: must differ from the lock file of listen.web_socket",
        );
        expect(existsSync(join(root, "holt.db"))).toBe(false);
        expect(existsSync(join(root, "a", "web.sock.lock"))).toBe(false);
        expect(existsSync(join(root, "a", "web.sock"))).toBe(false);
      } finally {
        run.child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it("exits 0 within 10 seconds of SIGTERM and leaves an intact database", async () => {
    const root = makeTempDir();
    const run = startEntry(writeConfig(root));
    const socket = join(root, "web.sock");
    try {
      await waitForHealth(socket);
      const sent = Date.now();
      run.child.kill("SIGTERM");
      const result = await exitOf(run);
      expect(Date.now() - sent).toBeLessThan(10_000);
      expect(result).toEqual({ code: 0, signal: null });
    } finally {
      run.child.kill("SIGKILL");
    }

    expect(existsSync(socket)).toBe(false);
    const db = new Database(join(root, "holt.db"), { readonly: true });
    try {
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      db.close();
    }
    // Every line on stdout is a JSON log record.
    for (const line of run.stdout().split("\n").filter(Boolean)) {
      expect(() => JSON.parse(line) as unknown).not.toThrow();
    }
  }, 30_000);

  it("runs as plain JavaScript, as dist/ does: serves /healthz and exits 0 on SIGTERM", async () => {
    const root = makeTempDir();
    const run = startEntry(writeConfig(root), { plain: true });
    const socket = join(root, "web.sock");
    try {
      await waitForHealth(socket);
      run.child.kill("SIGTERM");
      expect(await exitOf(run)).toEqual({ code: 0, signal: null });
    } finally {
      run.child.kill("SIGKILL");
    }
    expect(run.stderr()).toBe("");
  }, 30_000);

  it("a second process on the same socket exits 1 and leaves the first running", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    const first = startEntry(config);
    const socket = join(root, "web.sock");
    try {
      await waitForHealth(socket);
      const second = startEntry(config);
      try {
        const result = await exitOf(second);
        expect(result.code).toBe(1);
        expect(second.stderr()).toContain("already running");
      } finally {
        second.child.kill("SIGKILL");
      }

      expect((await getOverSocket(socket, "/healthz")).body).toBe('{"ok":true}');
      first.child.kill("SIGTERM");
      expect((await exitOf(first)).code).toBe(0);
    } finally {
      first.child.kill("SIGKILL");
    }
  }, 30_000);

  // This proves the handlers exist before start-up begins: Node's default
  // action for SIGTERM would kill the process (signal, no exit code 0). It
  // cannot prove that a signal that arrives during start-up is remembered,
  // because the wait for the database lock blocks the event loop, so the
  // signal is only dispatched after start-up has finished. That part is tested
  // deterministically in signals.test.ts.
  it("installs its signal handlers before start-up, so SIGTERM sent during start-up exits 0", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    // Another process holds holt.db locked, so start-up waits in openDatabase,
    // which is after the signal handlers are installed and before the server
    // listens. (The start-up lock is a different file, web.sock.lock.)
    const dbPath = join(root, "holt.db");
    writeFileSync(dbPath, "", { mode: 0o600 });
    const holder = await startChild(fixture("lock-child.ts"), [dbPath, "20000"], true, "locked");
    let run: ReturnType<typeof startEntry> | undefined;
    try {
      // The holder holds the lock before the server exists.
      run = startEntry(config);
      // "starting" is logged after the signal handlers are installed.
      await waitForLogMessage(run, "starting");
      // Start-up cannot have finished: the database is locked.
      expect(run.stdout()).not.toContain("listening on unix socket");
      expect(run.child.exitCode).toBeNull();
      run.child.kill("SIGTERM");
      // Let go only now. The server finishes starting, sees the signal and stops.
      holder.send("release");

      const result = await exitOf(run);
      expect(result).toEqual({ code: 0, signal: null });
      expect(run.stdout()).toContain('"msg":"shutting down"');
      expect(run.stdout()).toContain('"signal":"SIGTERM"');
      expect(existsSync(join(root, "web.sock"))).toBe(false);
      expect(
        await withDeadline(holder.exited, EXIT_TIMEOUT_MS, "the lock holder did not exit"),
      ).toBe(0);
    } finally {
      run?.child.kill("SIGKILL");
      await holder.dispose();
    }
  }, 30_000);

  // Passes by construction now that the lock is a file. It guards against
  // reintroducing an abstract-namespace lock that any local user could squat.
  it.skipIf(process.platform !== "linux")(
    "is not blocked or delayed by another user on the old abstract-socket lock name",
    async () => {
      const root = makeTempDir();
      const config = writeConfig(root);
      const socket = join(root, "web.sock");
      const digest = createHash("sha256")
        .update(join(realpathSync(root), "web.sock"))
        .digest("hex")
        .slice(0, 32);
      const name = `\0holt-lock-${digest}`;
      const squatter = createServer();
      await new Promise<void>((resolve, reject) => {
        squatter.once("error", reject);
        squatter.listen({ path: name }, resolve);
      });
      const held = connect({ path: name });
      await new Promise<void>((resolve) => held.once("connect", resolve));
      const run = startEntry(config);
      try {
        await waitForHealth(socket);
        const sent = Date.now();
        run.child.kill("SIGTERM");
        const result = await exitOf(run);
        expect(Date.now() - sent).toBeLessThan(10_000);
        expect(result).toEqual({ code: 0, signal: null });
      } finally {
        run.child.kill("SIGKILL");
        held.destroy();
        await closeServer(squatter);
      }
    },
    30_000,
  );

  it("lets exactly one of several processes start against a stale socket", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    const socket = join(root, "web.sock");
    leaveStaleSocket(socket);
    const runs = Array.from({ length: 3 }, () => startEntry(config));
    try {
      // The winner keeps running; wait for the two losers to exit.
      for (let attempt = 0; runs.filter((run) => run.child.exitCode !== null).length < 2;) {
        attempt += 1;
        if (attempt > 300) {
          throw new Error("two of the three processes did not exit");
        }
        await sleep(100);
      }
      const losers = runs.filter((run) => run.child.exitCode !== null);
      const winners = runs.filter((run) => run.child.exitCode === null);
      expect(losers).toHaveLength(2);
      expect(winners).toHaveLength(1);
      for (const loser of losers) {
        expect(loser.child.exitCode).toBe(1);
        expect(loser.stderr()).toContain("already running");
      }
      await waitForHealth(socket);
      expect((await getOverSocket(socket, "/healthz")).body).toBe('{"ok":true}');
      winners[0]?.child.kill("SIGTERM");
      expect((await (winners[0] === undefined ? undefined : exitOf(winners[0])))?.code).toBe(0);
    } finally {
      for (const run of runs) {
        run.child.kill("SIGKILL");
      }
    }
  }, 60_000);

  it("a crashed process leaves nothing that stops the next start", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    const socket = join(root, "web.sock");
    const first = startEntry(config);
    try {
      await waitForHealth(socket);
      first.child.kill("SIGKILL");
      await exitOf(first);
      // The socket file is still there, and the lock is gone with the process.
      expect(existsSync(socket)).toBe(true);

      const second = startEntry(config);
      try {
        await waitForHealth(socket);
        expect((await getOverSocket(socket, "/healthz")).body).toBe('{"ok":true}');
        second.child.kill("SIGTERM");
        expect((await exitOf(second)).code).toBe(0);
      } finally {
        second.child.kill("SIGKILL");
      }
    } finally {
      first.child.kill("SIGKILL");
    }
  }, 60_000);
});
