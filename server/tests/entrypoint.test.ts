import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { getOverSocket, makeTempDir } from "./helpers.js";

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

function startEntry(configPath: string) {
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    env: { PATH: process.env["PATH"] ?? "", HOLT_CONFIG: configPath },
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

async function waitForHealth(socketPath: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (existsSync(socketPath)) {
      try {
        if ((await getOverSocket(socketPath, "/healthz")).status === 200) {
          return;
        }
      } catch {
        // Not accepting yet.
      }
    }
    await sleep(100);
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

describe("the server entrypoint (src/index.ts) as a real process", () => {
  it("exits 78 with one line per problem on a bad config", async () => {
    const root = makeTempDir();
    const run = startEntry(writeConfig(root, 'log_level = "loud"\n'));
    const { code } = await run.exited;
    expect(code).toBe(78);
    expect(run.stderr()).toContain("public_origin: is required");
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("exits 78 when the config file is missing", async () => {
    const root = makeTempDir();
    const run = startEntry(join(root, "absent.toml"));
    expect((await run.exited).code).toBe(78);
  });

  it("exits 0 within 10 seconds of SIGTERM and leaves an intact database", async () => {
    const root = makeTempDir();
    const run = startEntry(writeConfig(root));
    const socket = join(root, "web.sock");
    try {
      await waitForHealth(socket);
      const sent = Date.now();
      run.child.kill("SIGTERM");
      const result = await run.exited;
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

  it("a second process on the same socket exits 1 and leaves the first running", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    const first = startEntry(config);
    const socket = join(root, "web.sock");
    try {
      await waitForHealth(socket);
      const second = startEntry(config);
      const result = await second.exited;
      expect(result.code).toBe(1);
      expect(second.stderr()).toContain("already running");

      expect((await getOverSocket(socket, "/healthz")).body).toBe('{"ok":true}');
      first.child.kill("SIGTERM");
      expect((await first.exited).code).toBe(0);
    } finally {
      first.child.kill("SIGKILL");
    }
  }, 30_000);

  it("exits 0 when SIGTERM arrives while it is still starting", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    // Another process holds the database locked, so start-up waits in openDatabase.
    const dbPath = join(root, "holt.db");
    writeFileSync(dbPath, "", { mode: 0o600 });
    const holder = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("./fixtures/lock-child.ts", import.meta.url)),
        dbPath,
        "1500",
      ],
      { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    const run = startEntry(config);
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("locked")) {
            resolve();
          }
        });
        holder.on("exit", () => {
          reject(new Error("lock holder exited early"));
        });
      });
      // "starting" is logged after the signal handlers are installed.
      await waitForLogMessage(run, "starting");
      run.child.kill("SIGTERM");

      const result = await run.exited;
      expect(result).toEqual({ code: 0, signal: null });
      expect(run.stdout()).toContain('"msg":"shutting down"');
      expect(run.stdout()).toContain('"signal":"SIGTERM"');
      expect(existsSync(join(root, "web.sock"))).toBe(false);
    } finally {
      run.child.kill("SIGKILL");
      holder.kill("SIGKILL");
    }
  }, 30_000);

  it("lets exactly one of several processes start against a stale socket", async () => {
    const root = makeTempDir();
    const config = writeConfig(root);
    const socket = join(root, "web.sock");
    execFileSync(process.execPath, [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
      socket,
    ]);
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
      expect((await winners[0]?.exited)?.code).toBe(0);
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
      await first.exited;
      // The socket file is still there, and the lock is gone with the process.
      expect(existsSync(socket)).toBe(true);

      const second = startEntry(config);
      try {
        await waitForHealth(socket);
        expect((await getOverSocket(socket, "/healthz")).body).toBe('{"ok":true}');
        second.child.kill("SIGTERM");
        expect((await second.exited).code).toBe(0);
      } finally {
        second.child.kill("SIGKILL");
      }
    } finally {
      first.child.kill("SIGKILL");
    }
  }, 60_000);
});
