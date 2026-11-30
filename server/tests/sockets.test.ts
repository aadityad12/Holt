import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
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
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config.js";
import { MAX_SOCKET_PATH_BYTES } from "../src/socket-path.js";
import {
  acquireSocketLock,
  assertDistinctSocketFiles,
  closeServer,
  listenOnUnixSocket,
  removeStaleSocket,
} from "../src/sockets.js";
import { startServer } from "../src/runtime.js";
import {
  EXIT_TIMEOUT_MS,
  fixture,
  fixtureTimeout,
  leaveStaleSocket,
  startChild,
  withDeadline,
} from "./child-helper.js";
import { createLogCapture, getOverSocket, makeConfig, makeTempDir } from "./helpers.js";

describe("removeStaleSocket", () => {
  it("does nothing when the path does not exist", async () => {
    await expect(removeStaleSocket(join(makeTempDir(), "none.sock"))).resolves.toBeUndefined();
  });

  it("removes a socket file that nobody listens on", async () => {
    const path = join(makeTempDir(), "stale.sock");
    leaveStaleSocket(path);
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
    // The mode given to writeFileSync is filtered by the umask.
    chmodSync(target, 0o644);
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

  describe("adopting an existing lock file", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** What a test needs to see that a refused file was left exactly as it was. */
    function snapshot(path: string): { mode: number; bytes: string; mtimeMs: number; ino: number } {
      const stat = lstatSync(path);
      return {
        mode: stat.mode & 0o777,
        bytes: readFileSync(path).toString("hex"),
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      };
    }

    it("refuses an unrelated SQLite database, and leaves its mode, journal mode and bytes alone", () => {
      const dir = makeTempDir();
      const lockPath = join(dir, "web.sock.lock");
      const other = new Database(lockPath);
      other.pragma("journal_mode = WAL");
      other.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
      other.exec("INSERT INTO notes (body) VALUES ('keep me')");
      other.pragma("wal_checkpoint(TRUNCATE)");
      other.close();
      chmodSync(lockPath, 0o640);
      const before = snapshot(lockPath);
      const names = readdirSync(dir).sort();

      expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(
        new RegExp(`${lockPath.replaceAll(".", "\\.")} is not empty`),
      );

      expect(snapshot(lockPath)).toEqual(before);
      // No -wal, -shm or journal file appeared, and the file is still in WAL mode.
      expect(readdirSync(dir).sort()).toEqual(names);
      const check = new Database(lockPath, { readonly: true, fileMustExist: true });
      expect(check.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(check.prepare("SELECT body FROM notes").pluck().get()).toBe("keep me");
      check.close();
    });

    it("refuses any non-empty file, even one with an unreadable mode, without touching it", () => {
      for (const mode of [0o644, 0o000]) {
        const dir = makeTempDir();
        const lockPath = join(dir, "web.sock.lock");
        writeFileSync(lockPath, "not a lock", { mode });
        chmodSync(lockPath, mode);
        const { ino } = lstatSync(lockPath);
        expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(/is not empty/);
        // chmod happens only after the file is accepted.
        expect(lstatSync(lockPath).mode & 0o777).toBe(mode);
        expect(lstatSync(lockPath).ino).toBe(ino);
        chmodSync(lockPath, 0o600);
        expect(readFileSync(lockPath, "utf8")).toBe("not a lock");
      }
    });

    it("refuses a file owned by another user and does not change its mode", () => {
      const dir = makeTempDir();
      const lockPath = join(dir, "web.sock.lock");
      writeFileSync(lockPath, "", { mode: 0o644 });
      chmodSync(lockPath, 0o644);
      const own = process.geteuid?.() ?? 0;
      // The file is ours; pretend this process is someone else.
      vi.spyOn(process, "geteuid").mockReturnValue(own + 1);
      expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(
        new RegExp(`owned by uid ${String(own)}, not by this process \\(uid ${String(own + 1)}\\)`),
      );
      vi.restoreAllMocks();
      expect(lstatSync(lockPath).mode & 0o777).toBe(0o644);
    });

    it("refuses a file with more than one hard link and does not change its mode", () => {
      const dir = makeTempDir();
      const lockPath = join(dir, "web.sock.lock");
      writeFileSync(lockPath, "", { mode: 0o644 });
      chmodSync(lockPath, 0o644);
      linkSync(lockPath, join(dir, "elsewhere"));
      expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(/2 hard links/);
      expect(lstatSync(lockPath).mode & 0o777).toBe(0o644);
    });

    it("refuses a FIFO without waiting on it", () => {
      const dir = makeTempDir();
      execFileSync("mkfifo", [join(dir, "web.sock.lock")], fixtureTimeout);
      expect(() => acquireSocketLock(join(dir, "web.sock"))).toThrow(/not a regular file/);
    });

    it("accepts an empty file of its own, a fresh one and one used before, and keeps it empty", () => {
      const dir = makeTempDir();
      const path = join(dir, "web.sock");
      const fresh = acquireSocketLock(path);
      expect(lstatSync(fresh.path).size).toBe(0);
      fresh.release();
      expect(lstatSync(fresh.path).size).toBe(0);

      const again = acquireSocketLock(path);
      expect(again.path).toBe(fresh.path);
      expect(lstatSync(again.path).size).toBe(0);
      again.release();

      // An empty file somebody else left, owned by us, is adopted and tightened.
      const lockPath = join(dir, "other.sock.lock");
      writeFileSync(lockPath, "", { mode: 0o640 });
      chmodSync(lockPath, 0o640);
      acquireSocketLock(join(dir, "other.sock")).release();
      expect(lstatSync(lockPath).mode & 0o777).toBe(0o600);
    });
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
      expect(
        await withDeadline(holder.exited, EXIT_TIMEOUT_MS, "the lock holder did not exit"),
      ).toBeNull();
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
      expect(
        await withDeadline(holder.exited, EXIT_TIMEOUT_MS, "the lock holder did not exit"),
      ).toBe(0);
      acquireSocketLock(path).release();
    } finally {
      await holder.dispose();
    }
  }, 30_000);

  // Passes by construction now that the lock is a file. It guards against
  // reintroducing an abstract-namespace lock that any local user could squat.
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
  const limitMessage = new RegExp(`at most ${String(MAX_SOCKET_PATH_BYTES)} bytes`);

  it("rejects a path one byte over the platform limit before listening", async () => {
    const server = createServer();
    const path = `/${"a".repeat(MAX_SOCKET_PATH_BYTES)}`;
    expect(Buffer.byteLength(path)).toBe(MAX_SOCKET_PATH_BYTES + 1);
    await expect(listenOnUnixSocket(server, path)).rejects.toThrow(limitMessage);
    expect(server.listening).toBe(false);
  });

  it("counts bytes, not characters", async () => {
    const server = createServer();
    const characters = Math.ceil(MAX_SOCKET_PATH_BYTES / 2) + 1;
    const path = `/${"é".repeat(characters)}`;
    expect(path.length).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES);
    expect(Buffer.byteLength(path)).toBeGreaterThan(MAX_SOCKET_PATH_BYTES);
    await expect(listenOnUnixSocket(server, path)).rejects.toThrow(limitMessage);
  });

  it("accepts a path of exactly the platform limit", async () => {
    const dir = makeTempDir();
    const room = MAX_SOCKET_PATH_BYTES - Buffer.byteLength(`${dir}/`);
    // Only meaningful when the temp dir leaves room for a name.
    expect(room).toBeGreaterThan(0);
    const path = `${dir}/${"b".repeat(room)}`;
    expect(Buffer.byteLength(path)).toBe(MAX_SOCKET_PATH_BYTES);
    const server = createServer();
    await listenOnUnixSocket(server, path);
    await closeServer(server);
  });
});

describe("assertDistinctSocketFiles", () => {
  it("accepts two different sockets, and a socket directory that does not exist", () => {
    const dir = makeTempDir();
    expect(() => {
      assertDistinctSocketFiles(join(dir, "web.sock"), join(dir, "agent.sock"));
    }).not.toThrow();
    expect(() => {
      assertDistinctSocketFiles(join(dir, "web.sock"), join(dir, "missing", "web.sock"));
    }).not.toThrow();
    expect(() => {
      assertDistinctSocketFiles(join(dir, "web.sock"), join(dir, "a", "web.sock.lock2"));
    }).not.toThrow();
  });

  it("refuses the same file spelled through a symlinked directory, or through a '..' over a symlink", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    symlinkSync(join(dir, "a"), join(dir, "link"));
    symlinkSync(join(dir, "a", "b"), join(dir, "deep"));
    const web = join(dir, "a", "web.sock");
    expect(() => {
      assertDistinctSocketFiles(web, join(dir, "link", "web.sock"));
    }).toThrow(/must differ from listen\.web_socket \(both are the file /);
    // deep/.. is a (the filesystem answer), not dir.
    expect(() => {
      assertDistinctSocketFiles(web, `${join(dir, "deep")}/../web.sock`);
    }).toThrow(/must differ from listen\.web_socket \(both are the file /);
  });

  it("refuses a socket that is the lock file of the other, in either direction", () => {
    const dir = makeTempDir();
    const link = join(makeTempDir(), "link");
    symlinkSync(dir, link);
    expect(() => {
      assertDistinctSocketFiles(join(dir, "web.sock"), join(link, "web.sock.lock"));
    }).toThrow(/listen\.agent_socket: must differ from the lock file of listen\.web_socket/);
    expect(() => {
      assertDistinctSocketFiles(join(link, "agent.sock.lock"), join(dir, "agent.sock"));
    }).toThrow(/listen\.web_socket: must differ from the lock file of listen\.agent_socket/);
  });
});

describe("assertDistinctSocketFiles judges by the filesystem, not by the spelling", () => {
  /** root/a/nested exists and root/link points to it, so root/link/.. is root/a. */
  function symlinkedTree(): string {
    const root = makeTempDir();
    mkdirSync(join(root, "a", "nested"), { recursive: true });
    symlinkSync(join(root, "a", "nested"), join(root, "link"));
    return root;
  }

  it("throws a ConfigError, so start-up and `holt-admin check` exit 78", () => {
    const root = symlinkedTree();
    let caught: unknown;
    try {
      assertDistinctSocketFiles(join(root, "a", "web.sock"), `${root}/link/../web.sock`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
  });

  it("accepts a '..' that only looks like the web socket's lock file as text", () => {
    const root = symlinkedTree();
    // Collapsed as text this is root/web.sock.lock, the lock file of web. It
    // is really root/a/web.sock.lock, a different file.
    expect(() => {
      assertDistinctSocketFiles(join(root, "web.sock"), `${root}/link/../web.sock.lock`);
    }).not.toThrow();
    expect(() => {
      assertDistinctSocketFiles(`${root}/link/../agent.sock.lock`, join(root, "agent.sock"));
    }).not.toThrow();
    // The same for two sockets that look alike as text.
    expect(() => {
      assertDistinctSocketFiles(join(root, "web.sock"), `${root}/link/../web.sock`);
    }).not.toThrow();
  });

  it("refuses a '..' that makes a socket the other's lock file, which the text hides", () => {
    const root = symlinkedTree();
    // Collapsed as text this is root/web.sock.lock, which differs from web's
    // lock file root/a/web.sock.lock. Really it is that very file.
    expect(() => {
      assertDistinctSocketFiles(join(root, "a", "web.sock"), `${root}/link/../web.sock.lock`);
    }).toThrow(/listen\.agent_socket: must differ from the lock file of listen\.web_socket/);
    expect(() => {
      assertDistinctSocketFiles(`${root}/link/../agent.sock.lock`, join(root, "a", "agent.sock"));
    }).toThrow(/listen\.web_socket: must differ from the lock file of listen\.agent_socket/);
  });

  it("falls back to the normalised text when a directory does not exist", () => {
    const root = makeTempDir();
    expect(() => {
      assertDistinctSocketFiles(
        join(root, "missing", "web.sock"),
        `${root}/missing/sub/../web.sock`,
      );
    }).toThrow(/both are the file/);
    expect(() => {
      assertDistinctSocketFiles(
        join(root, "missing", "web.sock"),
        `${root}//missing/./web.sock.lock`,
      );
    }).toThrow(/lock file of listen\.web_socket/);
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

describe("start-up with colliding socket files", () => {
  it("refuses an agent socket that is the web socket's lock file through a symlink, before it takes any lock or opens the database", async () => {
    const root = makeTempDir();
    const dir = join(root, "run");
    mkdirSync(dir);
    symlinkSync(dir, join(root, "link"));
    // The config check sees two different spellings and accepts them.
    const config = makeConfig(root, {
      listen: {
        web_socket: join(dir, "web.sock"),
        agent_socket: join(root, "link", "web.sock.lock"),
      },
    });
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/listen\.agent_socket: must differ from the lock file of listen\.web_socket/);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("refuses the same socket named through two directory spellings", async () => {
    const root = makeTempDir();
    const dir = join(root, "run");
    mkdirSync(dir);
    symlinkSync(dir, join(root, "link"));
    const config = makeConfig(root, {
      listen: {
        web_socket: join(dir, "web.sock"),
        agent_socket: join(root, "link", "web.sock"),
      },
    });
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/must differ from listen\.web_socket \(both are the file /);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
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
