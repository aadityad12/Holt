import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  acquireSocketLock,
  closeServer,
  listenOnUnixSocket,
  removeStaleSocket,
} from "../src/sockets.js";
import { startServer } from "../src/runtime.js";
import { fixture, startChild } from "./child-helper.js";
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
  it("is exclusive per socket path and lives in a 0600 file next to the socket", async () => {
    const dir = makeTempDir();
    const path = join(dir, "web.sock");
    const previous = process.umask(0);
    let first;
    try {
      first = acquireSocketLock(path);
    } finally {
      process.umask(previous);
    }
    try {
      expect(first.path).toBe(join(realpathSync(dir), "web.sock.lock"));
      expect(lstatSync(first.path).isFile()).toBe(true);
      expect(lstatSync(first.path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["web.sock.lock"]);
      expect(existsSync(path)).toBe(false);

      expect(() => acquireSocketLock(path)).toThrow(/holt is already running/);
      // Another socket path has its own lock.
      acquireSocketLock(join(dir, "other.sock")).release();
    } finally {
      first.release();
    }
  });

  it("keeps the lock file after release and never unlinks it", () => {
    const dir = makeTempDir();
    const lock = acquireSocketLock(join(dir, "web.sock"));
    lock.release();
    expect(existsSync(lock.path)).toBe(true);
    expect(lstatSync(lock.path).mode & 0o777).toBe(0o600);
  });

  it("can be taken again after release, and release is safe to repeat", () => {
    const path = join(makeTempDir(), "web.sock");
    const first = acquireSocketLock(path);
    first.release();
    first.release();
    const second = acquireSocketLock(path);
    expect(() => acquireSocketLock(path)).toThrow(/already running/);
    second.release();
    // A repeated release of the first handle must not drop the second lock.
    const third = acquireSocketLock(path);
    first.release();
    expect(() => acquireSocketLock(path)).toThrow(/already running/);
    third.release();
  });

  it("treats a symlinked parent directory as the same lock", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sub"));
    symlinkSync(join(dir, "sub"), join(dir, "link"));
    const first = acquireSocketLock(join(dir, "sub", "web.sock"));
    try {
      expect(() => acquireSocketLock(join(dir, "link", "web.sock"))).toThrow(/already running/);
      expect(() => acquireSocketLock(join(dir, "sub", "..", "sub", "web.sock"))).toThrow(
        /already running/,
      );
      expect(readdirSync(join(dir, "sub"))).toEqual(["web.sock.lock"]);
    } finally {
      first.release();
    }
  });

  it("treats a literal '..' that crosses a symlink as the same lock", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    // link -> a/b, so link/.. is a (the filesystem answer), not dir (what a
    // textual collapse of "link/.." gives).
    symlinkSync(join(dir, "a", "b"), join(dir, "link"));
    const first = acquireSocketLock(join(dir, "a", "web.sock"));
    try {
      expect(() => acquireSocketLock(`${join(dir, "link")}/../web.sock`)).toThrow(
        /already running/,
      );
      // The lock for dir/web.sock, which the textual collapse would give, is a different one.
      acquireSocketLock(join(dir, "web.sock")).release();
    } finally {
      first.release();
    }
  });

  it("resolves a relative socket path against the working directory", () => {
    const dir = makeTempDir();
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const first = acquireSocketLock("web.sock");
      try {
        expect(first.path).toBe(join(realpathSync(dir), "web.sock.lock"));
        expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(/already running/);
      } finally {
        first.release();
      }
    } finally {
      process.chdir(previous);
    }
  });

  it("refuses a symlink at the lock path and does not create or touch its target", () => {
    const dir = makeTempDir();
    const target = join(dir, "target");
    symlinkSync(target, join(dir, "dangling.sock.lock"));
    expect(() => acquireSocketLock(join(dir, "dangling.sock"))).toThrow();
    expect(existsSync(target)).toBe(false);

    writeFileSync(target, "keep", { mode: 0o644 });
    symlinkSync(target, join(dir, "live.sock.lock"));
    expect(() => acquireSocketLock(join(dir, "live.sock"))).toThrow(/symlink/);
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(lstatSync(target).mode & 0o777).toBe(0o644);
  });

  it("refuses a lock path that is not a regular file", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "web.sock.lock"));
    expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(/not a regular file/);
  });

  it.each([0o644, 0o666, 0o400, 0o000])("tightens a lock file left with mode %o", (mode) => {
    const dir = makeTempDir();
    const lockPath = join(dir, "web.sock.lock");
    writeFileSync(lockPath, "", { mode });
    chmodSync(lockPath, mode);
    const lock = acquireSocketLock(join(dir, "web.sock"));
    try {
      expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
    } finally {
      lock.release();
    }
  });

  it("fails clearly when the socket directory does not exist", () => {
    const path = join(makeTempDir(), "missing", "web.sock");
    expect(() => acquireSocketLock(path)).toThrow(/cannot take the start-up lock.*ENOENT/);
  });

  it("is held by another process, and the kernel drops it when that process is killed", async () => {
    const path = join(makeTempDir(), "web.sock");
    const holder = await startChild(
      fixture("socket-lock-child.ts"),
      [path, "60000"],
      true,
      "locked",
    );
    try {
      expect(() => acquireSocketLock(path)).toThrow(/holt is already running/);
      // Killed, not asked to release: nothing runs in the holder.
      await holder.dispose();
      expect(await holder.exited).toBeNull();
      const lock = acquireSocketLock(path);
      lock.release();
    } finally {
      await holder.dispose();
    }
  }, 30_000);

  it("is released when the holding process exits normally", async () => {
    const path = join(makeTempDir(), "web.sock");
    const holder = await startChild(
      fixture("socket-lock-child.ts"),
      [path, "60000"],
      true,
      "locked",
    );
    try {
      expect(() => acquireSocketLock(path)).toThrow(/already running/);
      holder.send("release");
      expect(await holder.exited).toBe(0);
      acquireSocketLock(path).release();
    } finally {
      await holder.dispose();
    }
  }, 30_000);

  it.skipIf(process.platform !== "linux")(
    "is not blocked, and not delayed, by a process on the old abstract-socket name",
    async () => {
      const dir = makeTempDir();
      const path = join(dir, "web.sock");
      const digest = createHash("sha256")
        .update(join(realpathSync(dir), "web.sock"))
        .digest("hex")
        .slice(0, 32);
      const squatter = createServer();
      await new Promise<void>((resolve, reject) => {
        squatter.once("error", reject);
        squatter.listen({ path: `\0holt-lock-${digest}` }, resolve);
      });
      // A local user holding a connection open used to stall release() forever.
      const connection = connect({ path: `\0holt-lock-${digest}` });
      await new Promise<void>((resolve) => connection.once("connect", resolve));
      try {
        const lock = acquireSocketLock(path);
        expect(() => acquireSocketLock(path)).toThrow(/already running/);
        const started = Date.now();
        lock.release();
        expect(Date.now() - started).toBeLessThan(1000);
        acquireSocketLock(path).release();
      } finally {
        connection.destroy();
        await closeServer(squatter);
      }
    },
  );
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

describe("start-up with the lock held elsewhere", () => {
  it("fails before it opens or migrates the database or touches a stale socket", () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    const holder = acquireSocketLock(config.listen.web_socket);
    return expect(startServer(config, { env: {}, logStream: createLogCapture().stream }))
      .rejects.toThrow(/already running/)
      .then(() => {
        expect(existsSync(join(root, "holt.db"))).toBe(false);
        expect(existsSync(config.listen.web_socket)).toBe(false);
      })
      .finally(() => {
        holder.release();
      });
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
