import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { shutdown, startServer } from "../src/runtime.js";
import { createLogCapture, getOverSocket, makeConfig, makeTempDir } from "./helpers.js";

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

      const status = await getOverSocket(config.listen.web_socket, "/api/status");
      expect(status.status).toBe(401);

      expect(server.devTcpAddress).toBeUndefined();
      expect(existsSync(config.listen.agent_socket)).toBe(false);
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
    // A process that exits without closing its server leaves the socket file behind.
    execFileSync(process.execPath, [
      "-e",
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
      config.listen.web_socket,
    ]);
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

  it("closes the database again when startup fails", async () => {
    const config = makeConfig(makeTempDir());
    writeFileSync(config.listen.web_socket, "not a socket");
    await expect(
      startServer(config, { env: {}, logStream: createLogCapture().stream }),
    ).rejects.toThrow();
    // The database can be opened and locked again, so the failed start did not keep it.
    const db = openDatabase(config.data_dir);
    db.close();
  });
});

describe("shutdown", () => {
  async function appWithSlowRoute(delayMs: number | "never") {
    const root = makeTempDir();
    const db = openDatabase(root);
    const app = Fastify({ logger: false });
    app.get("/slow", async () => {
      if (delayMs !== "never") {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return { done: true };
    });
    const socket = join(root, "s.sock");
    await app.listen({ path: socket });
    return { app, db, socket };
  }

  it("lets an open request finish, then closes the database", async () => {
    const { app, db, socket } = await appWithSlowRoute(300);
    const pending = getOverSocket(socket, "/slow");
    await new Promise((resolve) => setTimeout(resolve, 50));

    await shutdown({ app, db, extraServers: [], timeoutMs: 5000, log: app.log });

    expect((await pending).body).toBe('{"done":true}');
    expect(db.open).toBe(false);
  });

  it("gives up on a request that never finishes after the timeout", async () => {
    const { app, db, socket } = await appWithSlowRoute("never");
    const pending = getOverSocket(socket, "/slow").catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const started = Date.now();
    await shutdown({ app, db, extraServers: [], timeoutMs: 300, log: app.log });

    expect(Date.now() - started).toBeLessThan(3000);
    expect(db.open).toBe(false);
    expect(await pending).toBeDefined();
  });
});
