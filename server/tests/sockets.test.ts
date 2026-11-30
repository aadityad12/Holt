import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  acquireSocketLock,
  closeServer,
  listenOnUnixSocket,
  removeStaleSocket,
} from "../src/sockets.js";
import { startServer } from "../src/runtime.js";
import { createLogCapture, getOverSocket, makeConfig, makeTempDir } from "./helpers.js";

describe("removeStaleSocket", () => {
  it("does nothing when the path does not exist", async () => {
    await expect(removeStaleSocket(join(makeTempDir(), "none.sock"))).resolves.toBeUndefined();
  });

  it("removes a socket file that nobody listens on", async () => {
    const path = join(makeTempDir(), "stale.sock");
    execFileSync(process.execPath, [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
      path,
    ]);
    expect(lstatSync(path).isSocket()).toBe(true);
    await removeStaleSocket(path);
    expect(existsSync(path)).toBe(false);
  });

  it("refuses to remove a socket a live process is listening on", async () => {
    const path = join(makeTempDir(), "live.sock");
    const live = createServer();
    await listenOnUnixSocket(live, path);
    try {
      await expect(removeStaleSocket(path)).rejects.toThrow(/already running/);
      expect(lstatSync(path).isSocket()).toBe(true);
    } finally {
      await closeServer(live);
    }
  });

  it("refuses a regular file and a symlink", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "file"), "x");
    symlinkSync(join(dir, "file"), join(dir, "link"));
    await expect(removeStaleSocket(join(dir, "file"))).rejects.toThrow(/not a socket/);
    await expect(removeStaleSocket(join(dir, "link"))).rejects.toThrow(/not a socket/);
    expect(existsSync(join(dir, "file"))).toBe(true);
  });
});

describe("acquireSocketLock", () => {
  it("is exclusive per socket path and leaves no file behind", async () => {
    const dir = makeTempDir();
    const path = join(dir, "web.sock");
    const first = await acquireSocketLock(path);
    try {
      await expect(acquireSocketLock(path)).rejects.toThrow(/holt is already running/);
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
      // Another path has its own lock.
      const other = await acquireSocketLock(join(dir, "other.sock"));
      await other.release();
    } finally {
      await first.release();
    }
  });

  it("treats two spellings of one path as the same lock", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "sub"), join(dir, "link"));
    const first = await acquireSocketLock(join(dir, "sub", "web.sock"));
    try {
      await expect(acquireSocketLock(join(dir, "sub", "..", "sub", "web.sock"))).rejects.toThrow(
        /already running/,
      );
      await expect(acquireSocketLock(join(dir, "link", "web.sock"))).rejects.toThrow(
        /already running/,
      );
    } finally {
      await first.release();
    }
  });

  it("can be taken again after release, and release is safe to repeat", async () => {
    const path = join(makeTempDir(), "web.sock");
    const first = await acquireSocketLock(path);
    await first.release();
    await first.release();
    const second = await acquireSocketLock(path);
    await second.release();
  });
});

describe("listenOnUnixSocket", () => {
  it("rejects a path longer than 107 bytes before listening", async () => {
    const server = createServer();
    const path = `/${"a".repeat(107)}`;
    expect(Buffer.byteLength(path)).toBe(108);
    await expect(listenOnUnixSocket(server, path)).rejects.toThrow(/at most 107/);
    expect(server.listening).toBe(false);
  });

  it("counts bytes, not characters", async () => {
    const server = createServer();
    // 60 characters, 120 bytes.
    await expect(listenOnUnixSocket(server, `/${"é".repeat(60)}`)).rejects.toThrow(/at most 107/);
  });

  it("accepts a path of exactly 107 bytes", async () => {
    const dir = makeTempDir();
    const room = 107 - Buffer.byteLength(`${dir}/`);
    // Only meaningful when the temp dir leaves room for a name.
    expect(room).toBeGreaterThan(0);
    const path = `${dir}/${"b".repeat(room)}`;
    expect(Buffer.byteLength(path)).toBe(107);
    const server = createServer();
    await listenOnUnixSocket(server, path);
    await closeServer(server);
  });
});

describe("a second instance on the same socket", () => {
  it("fails to start with 'already running' and leaves the first instance reachable", async () => {
    const config = makeConfig(makeTempDir());
    const first = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    try {
      await expect(
        startServer(config, { env: {}, logStream: createLogCapture().stream }),
      ).rejects.toThrow(/already running/);

      const health = await getOverSocket(config.listen.web_socket, "/healthz");
      expect(health.body).toBe('{"ok":true}');
      expect(first.db.open).toBe(true);
    } finally {
      await first.close();
    }
  });
});
