import { spawn } from "node:child_process";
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
});
