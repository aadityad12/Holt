import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config.js";
import type { Db } from "../src/db.js";
import { shutdown, splitShutdownBudget, startServer } from "../src/runtime.js";
import { acquireSocketLock, listenOnUnixSocket } from "../src/sockets.js";
import { leaveStaleSocket } from "./child-helper.js";
import {
  allowEveryone,
  createLogCapture,
  getOverSocket,
  makeConfig,
  makeTempDir,
} from "./helpers.js";

// Every database handle the server opens is recorded here, so a test can look
// at the handle of a start-up that failed and was never returned to the caller.
const opened = vi.hoisted(() => ({
  handles: [] as Db[],
  /** Called with each handle as it is opened, so a test can change how it behaves. */
  onOpen: undefined as ((db: Db) => void) | undefined,
}));

vi.mock("../src/db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db.js")>();
  return {
    ...actual,
    openDatabase: (...args: Parameters<typeof actual.openDatabase>) => {
      const db = actual.openDatabase(...args);
      opened.handles.push(db);
      opened.onOpen?.(db);
      return db;
    },
  };
});

const { openDatabase } = await import("../src/db.js");

describe("startServer start-up lock", () => {
  it("lets exactly one of several simultaneous starts win a stale socket, which stays reachable", async () => {
    for (let round = 0; round < 5; round += 1) {
      const config = makeConfig(makeTempDir());
      leaveStaleSocket(config.listen.web_socket);

      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          startServer(config, { env: {}, logStream: createLogCapture().stream }),
        ),
      );
      const winners = results.filter((result) => result.status === "fulfilled");
      const losers = results.filter((result) => result.status === "rejected");
      try {
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(3);
        for (const loser of losers) {
          expect(String(loser.reason)).toMatch(/already running/);
        }
        const health = await getOverSocket(config.listen.web_socket, "/healthz");
        expect(health.body).toBe('{"ok":true}');
      } finally {
        for (const winner of winners) {
          await winner.value.close();
        }
      }
    }
  });

  it("does not open or migrate the database when another instance is running", async () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    const migrations = join(root, "migrations");
    mkdirSync(migrations);
    copyFileSync(
      new URL("../migrations/0001_init.sql", import.meta.url),
      join(migrations, "0001_init.sql"),
    );
    const first = await startServer(config, {
      env: {},
      logStream: createLogCapture().stream,
      migrationsDir: migrations,
    });
    try {
      // A new migration appears, as after an upgrade. Only the running
      // instance's database may change, and it must not change here.
      writeFileSync(join(migrations, "0002_extra.sql"), "CREATE TABLE extra (id INTEGER);");
      const versionBefore = first.db
        .prepare("SELECT MAX(version) AS v FROM schema_migrations")
        .get();
      const dataVersionBefore = first.db.pragma("data_version", { simple: true });

      await expect(
        startServer(config, {
          env: {},
          logStream: createLogCapture().stream,
          migrationsDir: migrations,
        }),
      ).rejects.toThrow(/already running/);

      expect(first.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual(
        versionBefore,
      );
      expect(
        first.db.prepare("SELECT name FROM sqlite_master WHERE name = 'extra'").get(),
      ).toBeUndefined();
      // data_version changes when another connection writes to the file.
      expect(first.db.pragma("data_version", { simple: true })).toBe(dataVersionBefore);
    } finally {
      await first.close();
    }
  });

  it("does not create the database when the socket check fails", async () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    writeFileSync(config.listen.web_socket, "not a socket");
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/not a socket/);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("releases the lock on close and when start-up fails", async () => {
    const config = makeConfig(makeTempDir());
    const first = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    await first.close();
    const second = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    await second.close();

    // A failed start gives the lock back too.
    writeFileSync(config.listen.web_socket, "not a socket");
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/not a socket/);
    unlinkSync(config.listen.web_socket);
    const third = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    await third.close();
  });
});

describe("startServer", () => {
  it("serves /healthz on the web socket; db and socket have mode 0600", async () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    const capture = createLogCapture();

    // A loose umask must not leak into the file modes.
    const previous = process.umask(0);
    let server;
    try {
      server = await startServer(config, { env: {}, logStream: capture.stream });
    } finally {
      process.umask(previous);
    }

    try {
      expect(statSync(config.listen.web_socket).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "holt.db")).mode & 0o777).toBe(0o600);

      const health = await getOverSocket(config.listen.web_socket, "/healthz");
      expect(health.status).toBe(200);
      expect(health.body).toBe('{"ok":true}');

      // No forwarded peer address, so the identity rule refuses it.
      const status = await getOverSocket(config.listen.web_socket, "/api/status");
      expect(status.status).toBe(403);

      expect(server.devTcpAddress).toBeUndefined();
      // The agent socket is open to the agent's group (the tests' own group here) and serves no web route.
      expect(statSync(config.listen.agent_socket).mode & 0o777).toBe(0o660);
      const viaAgent = await getOverSocket(config.listen.agent_socket, "/healthz");
      expect(viaAgent.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("closes the database and removes the socket on graceful shutdown", async () => {
    const config = makeConfig(makeTempDir());
    const server = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    expect(server.db.open).toBe(true);

    await server.close();
    expect(server.db.open).toBe(false);
    expect(existsSync(config.listen.web_socket)).toBe(false);

    // Closing again is harmless.
    await server.close();
  });

  it("replaces a stale socket file left by a crash", async () => {
    const config = makeConfig(makeTempDir());
    leaveStaleSocket(config.listen.web_socket);
    expect(lstatSync(config.listen.web_socket).isSocket()).toBe(true);

    const server = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    try {
      const health = await getOverSocket(config.listen.web_socket, "/healthz");
      expect(health.body).toBe('{"ok":true}');
    } finally {
      await server.close();
    }
  });

  it("refuses to replace a regular file at the socket path", async () => {
    const config = makeConfig(makeTempDir());
    writeFileSync(config.listen.web_socket, "not a socket");
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/not a socket/);
  });

  it("refuses dev_tcp without HOLT_DEV=1 and under NODE_ENV=production, before opening anything", async () => {
    const root = makeTempDir();
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: "127.0.0.1:8787",
      },
    });
    await expect(startServer(config, { env: {} })).rejects.toThrow(ConfigError);
    await expect(
      startServer(config, { env: { HOLT_DEV: "1", NODE_ENV: "production" } }),
    ).rejects.toThrow(ConfigError);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
    expect(existsSync(join(root, "web.sock"))).toBe(false);
  });

  it("listens on 127.0.0.1 only in development, next to the socket", async () => {
    const root = makeTempDir();
    // Find a free port.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    const server = await startServer(config, {
      env: { HOLT_DEV: "1" },
      logStream: createLogCapture().stream,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(await response.text()).toBe('{"ok":true}');
    } finally {
      await server.close();
    }
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it("ignores X-Forwarded-For on the development TCP listener, but not on the web socket", async () => {
    const root = makeTempDir();
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    // An identity check that takes the forwarded address as the owner, and notes what it saw.
    const seen: (string | undefined)[] = [];
    const server = await startServer(config, {
      env: { HOLT_DEV: "1" },
      logStream: createLogCapture().stream,
      identity: {
        check: (headers) => {
          const forwarded = headers["x-forwarded-for"];
          seen.push(typeof forwarded === "string" ? forwarded : undefined);
          return Promise.resolve(
            forwarded === "100.64.0.2"
              ? { ok: true, peer: "100.64.0.2" }
              : { ok: false, reason: "no_peer", peer: "" },
          );
        },
      },
    });
    try {
      // A local process claims to be the owner's phone: the header is dropped, so it is refused.
      const forged = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { "x-forwarded-for": "100.64.0.2" },
      });
      expect(forged.status).toBe(403);
      expect(seen).toEqual([undefined]);
      // On the web socket (tailscaled's side) the header is the one the rules read.
      const viaSocket = await getOverSocket(config.listen.web_socket, "/api/status", {
        "x-forwarded-for": "100.64.0.2",
      });
      expect(viaSocket.status).toBe(401);
      expect(seen).toEqual([undefined, "100.64.0.2"]);
    } finally {
      await server.close();
    }
  });

  it("releases the start-up lock when startup fails before the database is opened", async () => {
    const config = makeConfig(makeTempDir());
    writeFileSync(config.listen.web_socket, "not a socket");
    opened.handles.length = 0;
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/not a socket/);
    // The stale-socket check fails first: the database was never opened.
    expect(opened.handles).toHaveLength(0);
    acquireSocketLock(config.listen.web_socket).release();
  });

  it("closes the opened database, the web socket and the lock when a later listener fails", async () => {
    const root = makeTempDir();
    // Hold the development port, so the listener that starts last cannot bind.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    opened.handles.length = 0;
    try {
      await expect(
        startServer(config, { env: { HOLT_DEV: "1" }, logStream: createLogCapture().stream }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });

      // The database was opened, and startServer closed that very handle.
      expect(opened.handles).toHaveLength(1);
      expect(opened.handles[0]?.open).toBe(false);
      // The web socket was bound before the failure and is gone again.
      expect(existsSync(config.listen.web_socket)).toBe(false);
      // The start-up lock is free: a second acquire succeeds.
      acquireSocketLock(config.listen.web_socket).release();
      // And the database can be opened again.
      openDatabase(config.data_dir).close();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

/** Opens a connection to a Unix socket and collects everything the server sends until it closes. */
function rawExchange(
  socketPath: string,
  firstWrite: string | Buffer,
): { socket: Socket; received: () => string; closed: Promise<void> } {
  const socket = connect(socketPath);
  let received = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    received += chunk;
  });
  socket.on("error", () => undefined);
  socket.on("connect", () => {
    socket.write(firstWrite);
  });
  const closed = new Promise<void>((resolve) => {
    socket.on("close", () => {
      resolve();
    });
  });
  return { socket, received: () => received, closed };
}

describe("malformed requests", () => {
  it("rejects garbage bytes at trace level without crashing or logging them, and keeps serving", async () => {
    const config = makeConfig(makeTempDir(), { log_level: "trace" });
    const capture = createLogCapture();
    const server = await startServer(config, { env: {}, logStream: capture.stream });
    try {
      const garbage =
        "\x00\x01\x02 NOT-HTTP\r\nAuthorization: Bearer garbage-credential-1234\r\n" +
        "Cookie: holt_session=garbage-cookie-5678\r\n\r\n";
      const exchange = rawExchange(config.listen.web_socket, garbage);
      await exchange.closed;

      expect(exchange.received()).toMatch(/^HTTP\/1\.1 400 Bad Request/);
      expect(exchange.received()).toContain('{"error":"bad_request"}');

      const health = await getOverSocket(config.listen.web_socket, "/healthz");
      expect(health.body).toBe('{"ok":true}');
    } finally {
      await server.close();
    }

    expect(capture.text()).not.toContain("garbage-credential-1234");
    expect(capture.text()).not.toContain("garbage-cookie-5678");
    expect(capture.text()).not.toContain("rawPacket");
    const clientErrors = capture.entries().filter((entry) => entry["msg"] === "client error");
    expect(clientErrors).toHaveLength(1);
    expect(clientErrors[0]?.["clientError"]).toEqual({
      reason: expect.stringMatching(/^HPE_/) as unknown,
      status: 400,
    });
  });

  it.each([
    ["GET /healthz HTTP/X.1\r\n\r\n", "HPE_INVALID_VERSION"],
    ["GET /healthz HTTP/1.1\r\nHost: x\r\nBad Header: x\r\n\r\n", "HPE_INVALID_HEADER_TOKEN"],
    [
      "POST /healthz HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\n\r\n",
      "HPE_INVALID_CONTENT_LENGTH",
    ],
    [
      "POST /healthz HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n",
      "HPE_INVALID_CHUNK_SIZE",
    ],
  ])("logs the parser error of %j as reason %s", async (request, reason) => {
    const config = makeConfig(makeTempDir(), { log_level: "trace" });
    const capture = createLogCapture();
    const server = await startServer(config, { env: {}, logStream: capture.stream });
    try {
      const exchange = rawExchange(config.listen.web_socket, request);
      await exchange.closed;
      expect(exchange.received()).toMatch(/^HTTP\/1\.1 400 Bad Request/);
    } finally {
      await server.close();
    }
    const clientErrors = capture.entries().filter((entry) => entry["msg"] === "client error");
    expect(clientErrors.map((entry) => entry["clientError"])).toEqual([{ reason, status: 400 }]);
  });

  it("answers an oversized header with 431", async () => {
    const config = makeConfig(makeTempDir(), { log_level: "trace" });
    const server = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    try {
      const request = `GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(70_000)}\r\n\r\n`;
      const exchange = rawExchange(config.listen.web_socket, request);
      await exchange.closed;
      expect(exchange.received()).toMatch(/^HTTP\/1\.1 431 /);
    } finally {
      await server.close();
    }
  });
});

describe("shutdown budget", () => {
  it("keeps the drain and cleanup parts inside the total", () => {
    expect(splitShutdownBudget(10_000)).toEqual({ drainMs: 9_000, cleanupMs: 1_000 });
    expect(splitShutdownBudget(500)).toEqual({ drainMs: 450, cleanupMs: 50 });
  });
});

describe("startServer cleanup", () => {
  it("closes the hand-bound web socket when a later listener fails to start", async () => {
    const root = makeTempDir();
    // Hold a port so the development listener cannot bind it.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      const config = makeConfig(root, {
        listen: {
          web_socket: join(root, "web.sock"),
          agent_socket: join(root, "agent.sock"),
          dev_tcp: `127.0.0.1:${port}`,
        },
      });
      await expect(
        startServer(config, { env: { HOLT_DEV: "1" }, logStream: createLogCapture().stream }),
      ).rejects.toThrow(/EADDRINUSE/);
      // The web socket was bound before the failure, so it must be closed again.
      expect(existsSync(config.listen.web_socket)).toBe(false);
      await expect(getOverSocket(config.listen.web_socket, "/healthz")).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("startServer preflight", () => {
  /** root/a/nested exists and root/link points to it, so root/link/.. is root/a. */
  function symlinkedRoot(): string {
    const root = makeTempDir();
    mkdirSync(join(root, "a", "nested"), { recursive: true });
    symlinkSync(join(root, "a", "nested"), join(root, "link"));
    return root;
  }

  it("refuses a real socket collision with a ConfigError (exit 78) before the lock, the database or a migration", async () => {
    const root = symlinkedRoot();
    // As text link/../web.sock.lock is root/web.sock.lock, which is not the
    // lock file of root/a/web.sock. Really it is root/a/web.sock.lock.
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "a", "web.sock"),
        agent_socket: `${root}/link/../web.sock.lock`,
      },
    });
    const log = createLogCapture();
    const migrations = join(root, "migrations");
    mkdirSync(migrations);
    const opens = opened.handles.length;
    await expect(
      startServer(config, { env: {}, logStream: log.stream, migrationsDir: migrations }),
    ).rejects.toThrow(ConfigError);
    expect(opened.handles).toHaveLength(opens);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
    expect(readdirSync(join(root, "a")).sort()).toEqual(["nested"]);
    expect(log.text()).not.toContain("applied migrations");
  });

  it("starts when the agent socket only looks like the web socket's lock file as text", async () => {
    const root = symlinkedRoot();
    // As text link/../web.sock.lock is root/web.sock.lock, the lock file of
    // root/web.sock. Really it is root/a/web.sock.lock, a different file.
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: `${root}/link/../web.sock.lock`,
      },
    });
    const server = await startServer(config, { env: {}, logStream: createLogCapture().stream });
    try {
      expect((await getOverSocket(config.listen.web_socket, "/healthz")).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("refuses an unusable data directory before it takes the lock", async () => {
    const root = makeTempDir();
    const config = makeConfig(root, { data_dir: join(root, "no-such-dir") });
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow(/no-such-dir/);
    expect(existsSync(join(root, "web.sock.lock"))).toBe(false);
  });
});

describe("startServer cleanup when closing the database fails", () => {
  it("still releases the start-up lock", async () => {
    const root = makeTempDir();
    // Hold a port so the development listener cannot bind it, which fails
    // start-up after the database is open.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const config = makeConfig(root, {
      listen: {
        web_socket: join(root, "web.sock"),
        agent_socket: join(root, "agent.sock"),
        dev_tcp: `127.0.0.1:${port}`,
      },
    });
    opened.onOpen = (db) => {
      const close = db.close.bind(db);
      db.close = () => {
        close();
        throw new Error("close failed");
      };
    };
    try {
      await expect(
        startServer(config, { env: { HOLT_DEV: "1" }, logStream: createLogCapture().stream }),
      ).rejects.toThrow("close failed");
      // The lock is free again: taking it does not fail with "already running".
      acquireSocketLock(config.listen.web_socket).release();
    } finally {
      opened.onOpen = undefined;
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("shutdown", () => {
  /** A Fastify app on a hand-bound socket (as in production) with a route that is slow or hangs. */
  async function appWithSlowRoute(delayMs: number | "never") {
    const root = makeTempDir();
    const db = openDatabase(root);
    const app = Fastify({ logger: false });
    let reached: () => void = () => undefined;
    const handlerReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    app.get("/slow", async () => {
      reached();
      if (delayMs === "never") {
        await new Promise(() => undefined);
      } else {
        await sleep(delayMs);
      }
      return { done: true };
    });
    await app.ready();
    const socket = join(root, "s.sock");
    await listenOnUnixSocket(app.server, socket);
    return { app, db, socket, handlerReached };
  }

  it("lets an open request finish, then closes the database", async () => {
    const { app, db, socket, handlerReached } = await appWithSlowRoute(300);
    const pending = getOverSocket(socket, "/slow");
    await handlerReached;

    await shutdown({ app, db, extraServers: [], timeoutMs: 5000, log: app.log });

    expect((await pending).body).toBe('{"done":true}');
    expect(db.open).toBe(false);
    expect(existsSync(socket)).toBe(false);
  });

  it("force-closes a request that never finishes once the drain time is up", async () => {
    const { app, db, socket, handlerReached } = await appWithSlowRoute("never");
    const pending = getOverSocket(socket, "/slow").then(
      () => "answered",
      (error: unknown) => error,
    );
    await handlerReached;

    const warnings: string[] = [];
    const started = Date.now();
    await shutdown({
      app,
      db,
      extraServers: [],
      timeoutMs: 300,
      cleanupMs: 200,
      log: { warn: (_fields, message) => warnings.push(message) },
    });
    const elapsed = Date.now() - started;

    // It waited for the whole drain time, and no longer than drain plus cleanup.
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(300 + 200 + 500);
    expect(warnings).toEqual(["open requests did not finish in time; closing them"]);

    // The client saw its connection dropped, not an answer.
    const outcome = await pending;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as NodeJS.ErrnoException).code).toBe("ECONNRESET");
    expect(db.open).toBe(false);
    expect(existsSync(socket)).toBe(false);
  });
});

describe("RunningServer.close() with a request in flight", () => {
  /**
   * Starts a POST whose body is not finished, so the request stays open. It
   * passes the request rules (the test's identity check allows everyone), so
   * the server waits for the body.
   */
  function openUpload(socketPath: string) {
    const head =
      "POST /api/pair HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
      "Origin: https://holt.example.ts.net\r\n" +
      "Content-Length: 2\r\nConnection: close\r\n\r\n{";
    return rawExchange(socketPath, head);
  }

  it("waits for the request to finish when it ends inside the drain time", async () => {
    const config = makeConfig(makeTempDir());
    const capture = createLogCapture();
    const server = await startServer(config, {
      env: {},
      logStream: capture.stream,
      shutdownTimeoutMs: 5000,
      identity: allowEveryone,
    });
    const upload = openUpload(config.listen.web_socket);
    await sleep(100);

    const closing = server.close();
    await sleep(100);
    expect(server.db.open).toBe(true);
    upload.socket.write("}");
    await closing;
    await upload.closed;

    // The body `{}` has no code: a bad request, answered once the body arrived.
    expect(upload.received()).toMatch(/^HTTP\/1\.1 400 /);
    expect(server.db.open).toBe(false);
    expect(capture.text()).not.toContain("did not finish in time");
  });

  it("force-closes it after the drain time and finishes inside the total budget", async () => {
    const config = makeConfig(makeTempDir());
    const capture = createLogCapture();
    const server = await startServer(config, {
      env: {},
      logStream: capture.stream,
      shutdownTimeoutMs: 1000,
      identity: allowEveryone,
    });
    const upload = openUpload(config.listen.web_socket);
    await sleep(100);

    const started = Date.now();
    await server.close();
    const elapsed = Date.now() - started;
    await upload.closed;

    // 900 ms drain, then at most 100 ms of cleanup, inside the 1000 ms total.
    expect(elapsed).toBeGreaterThanOrEqual(850);
    expect(elapsed).toBeLessThan(1000 + 400);
    expect(upload.received()).toBe("");
    expect(server.db.open).toBe(false);
    expect(existsSync(config.listen.web_socket)).toBe(false);
    expect(capture.text()).toContain("did not finish in time");
  });
});
