import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createAudit, type AuditRow } from "../src/audit.js";
import { sha256Hex } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { sessionOf } from "../src/auth/rules.js";
import { insertSession } from "../src/auth/sessions.js";
import { runCli } from "../src/cli.js";
import { openDatabase, type Db } from "../src/db.js";
import { buildApp, sessionConnectionsOf, type HoltApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations, migrate } from "../src/migrate.js";
import { closeServer, listenOnUnixSocket } from "../src/sockets.js";
import { withDeadline } from "./child-helper.js";
import { allowEveryone, createLogCapture, makeTempDir } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";

function toml(root: string, login = "owner@example.com"): string {
  return `
public_origin = "${ORIGIN}"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"

[owner]
tailscale_login = "${login}"
`;
}

/** A data directory with a migrated database and a config file for it. */
function prepared(login?: string): { root: string; env: NodeJS.ProcessEnv } {
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  db.close();
  const config = join(root, "config.toml");
  writeFileSync(config, toml(root, login));
  return { root, env: { HOLT_CONFIG: config, SUDO_USER: "owner" } };
}

async function run(args: string[], env: NodeJS.ProcessEnv, euid?: number) {
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(args, { env, euid, stdout: out.stream, stderr: err.stream });
  return { code, stdout: out.text(), stderr: err.text() };
}

function withDb<T>(root: string, read: (db: Db) => T): T {
  const db = openDatabase(root);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function auditRows(root: string): AuditRow[] {
  return withDb(root, (db) => db.prepare("SELECT * FROM audit ORDER BY id").all() as AuditRow[]);
}

/** An app on `db` whose identity check allows everyone, so a test reaches pairing. */
function appFor(db: Db): HoltApp {
  const logger = createLogger("info", createLogCapture().stream);
  return buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit: createAudit({ db, logger }) },
  });
}

async function pairWith(app: HoltApp, code: string, label = "phone") {
  return app.inject({
    method: "POST",
    url: "/api/pair",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    payload: JSON.stringify({ code, device_label: label }),
  });
}

const PRINTED_CODE = /^ {4}([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})$/m;

describe("holt-admin pair", () => {
  it("prints the local pairing address only for full device pairing when enabled", async () => {
    const { root, env } = prepared();
    writeFileSync(
      join(root, "config.toml"),
      `${toml(root)}\n[publish]\nunix_user = "owner"\n[local_browser]\nenabled = true\n`,
    );
    const local = await run(["pair"], env);
    expect(local.code).toBe(0);
    expect(local.stdout).toContain("https://holt.internal:844/pair");
    expect(local.stdout).toContain(`${ORIGIN}/pair`);
    const usage = await run(["pair", "--scope", "usage:push", "--label", "laptop"], env);
    expect(usage.code).toBe(0);
    expect(usage.stdout).not.toContain("holt.internal");
  });

  it("prints a grouped code once and the pairing URL, and stores only its digest", async () => {
    const { root, env } = prepared();
    const result = await run(["pair"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const code = PRINTED_CODE.exec(result.stdout)?.[1] ?? "";
    expect(code).not.toBe("");
    expect(result.stdout).toContain(`Open ${ORIGIN}/pair on the device and enter the code.`);
    expect(result.stdout).toMatch(/works once, for 5 minutes, until \d{4}-\d\d-\d\dT/);

    const rows = withDb(root, (db) => db.prepare("SELECT * FROM pairing_codes").all()) as {
      code_hash: string;
      created_at: string;
      expires_at: string;
      used_at: null;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.code_hash).toBe(sha256Hex(code.replace(/-/g, "")));
    expect(rows[0]?.used_at).toBeNull();
    const lifetime = Date.parse(rows[0]?.expires_at ?? "") - Date.parse(rows[0]?.created_at ?? "");
    expect(lifetime).toBe(5 * 60 * 1000);

    const [row] = auditRows(root);
    expect(row).toMatchObject({ action: "pair.create", result: "ok" });
    expect(JSON.parse(row?.detail ?? "")).toEqual({
      expires_at: rows[0]?.expires_at,
      sudo_user: "owner",
      scope: "full",
    });
    expect(JSON.stringify(auditRows(root))).not.toContain(code.replace(/-/g, ""));

    // The code signs a browser in, once.
    const db = openDatabase(root);
    const app = appFor(db);
    try {
      expect((await pairWith(app, code)).statusCode).toBe(200);
      expect((await pairWith(app, code)).statusCode).toBe(401);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("makes a usage:push code for a named device, which pairs only that scope", async () => {
    const { root, env } = prepared();
    const result = await run(["pair", "--scope", "usage:push", "--label", "laptop"], env);
    expect(result.code, result.stderr).toBe(0);
    const code = PRINTED_CODE.exec(result.stdout)?.[1] ?? "";
    expect(result.stdout).toContain(`holt usage pair ${ORIGIN}/pair ${code}`);
    expect(result.stdout).toContain('a device named "laptop" that may only upload usage counts');
    const [row] = auditRows(root);
    expect(JSON.parse(row?.detail ?? "")).toMatchObject({
      scope: "usage:push",
      device_label: "laptop",
    });
    const db = openDatabase(root);
    const app = appFor(db);
    try {
      // The label the device sends is ignored; the scope is the code's.
      const response = await pairWith(app, code, "my phone");
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ paired: true, scope: "usage:push" });
      expect(db.prepare("SELECT device_label, scope FROM sessions").get()).toEqual({
        device_label: "laptop",
        scope: "usage:push",
      });
    } finally {
      await app.close();
      db.close();
    }
    const listed = await run(["sessions"], env);
    expect(listed.stdout.split("\n")[1]).toMatch(/^1 +laptop +usage:push +/);
  });

  it("refuses a bad scope or label, and a label without the scope", async () => {
    const { root, env } = prepared();
    for (const args of [
      ["pair", "--scope", "admin", "--label", "laptop"],
      ["pair", "--label", "laptop"],
      ["pair", "--scope", "usage:push"],
      ["pair", "--scope", "usage:push", "--label", "box"],
      ["pair", "--scope", "usage:push", "--label", "my laptop"],
      ["pair", "--scope", "usage:push", "--label", "x".repeat(41)],
      ["pair", "--scope", "usage:push", "--label", "7K3M-Q9XD-4HTA"],
      ["pair", "--scope", "usage:push", "--label", "7k3mq9xd4hta"],
      ["pair", "extra"],
    ]) {
      expect((await run(args, env)).code, args.join(" ")).toBe(64);
    }
    expect(
      withDb(root, (db) => db.prepare("SELECT count(*) FROM pairing_codes").pluck().get()),
    ).toBe(0);
    expect(auditRows(root)).toEqual([]);
    const { stderr } = await run(
      ["pair", "--scope", "usage:push", "--label", "7K3M-Q9XD-4HTA"],
      env,
    );
    expect(stderr).toContain("--label looks like a pairing code");
    expect(stderr).not.toContain("7K3M");
  });

  it("still makes full codes by default", async () => {
    const { root, env } = prepared();
    const code = PRINTED_CODE.exec((await run(["pair"], env)).stdout)?.[1] ?? "";
    const db = openDatabase(root);
    const app = appFor(db);
    try {
      expect((await pairWith(app, code)).json()).toEqual({ paired: true, scope: "full" });
      // A device that asks for usage:push gets nothing from a full code.
      const other = PRINTED_CODE.exec((await run(["pair"], env)).stdout)?.[1] ?? "";
      const refused = await app.inject({
        method: "POST",
        url: "/api/pair",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({ code: other, scope: "usage:push" }),
      });
      expect(refused.statusCode).toBe(401);
      expect(db.prepare("SELECT scope FROM sessions").pluck().all()).toEqual(["full"]);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("prints a different code each time", async () => {
    const { env } = prepared();
    const codes = new Set<string>();
    for (let index = 0; index < 5; index += 1) {
      codes.add(PRINTED_CODE.exec((await run(["pair"], env)).stdout)?.[1] ?? "");
    }
    expect(codes.size).toBe(5);
  });

  it("refuses when no owner login is configured, and creates nothing", async () => {
    const { root, env } = prepared("");
    const result = await run(["pair"], env);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("owner.tailscale_login is empty");
    expect(
      withDb(root, (db) => db.prepare("SELECT count(*) FROM pairing_codes").pluck().get()),
    ).toBe(0);
  });

  it("creates no code when the audit row cannot be written", () => {
    const db = openDatabase(makeTempDir());
    try {
      migrate(db);
      expect(() => createPairingCode(db, () => ({ ok: false }), "admin:x", {})).toThrow(/audit/);
      expect(db.prepare("SELECT count(*) FROM pairing_codes").pluck().get()).toBe(0);
    } finally {
      db.close();
    }
  });

  it.each(["pair", "sessions", "revoke"])("%s refuses root and the wrong user", async (command) => {
    const { root, env } = prepared();
    const args = command === "revoke" ? ["revoke", "--all"] : [command];
    const asRoot = await run(args, env, 0);
    expect(asRoot.code).toBe(1);
    expect(asRoot.stderr).toContain("refusing to run as root");
    const other = await run(args, env, (process.geteuid?.() ?? 0) + 1);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("sudo -u holt holt-admin");
    expect(
      withDb(root, (db) => db.prepare("SELECT count(*) FROM pairing_codes").pluck().get()),
    ).toBe(0);
  });

  it("refuses without a database, and without the sign-in tables", async () => {
    const root = makeTempDir();
    const config = join(root, "config.toml");
    writeFileSync(config, toml(root));
    const missing = await run(["pair"], { HOLT_CONFIG: config });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("does not exist");

    // A database at schema version 2, before this issue's migration.
    const old = join(root, "old-migrations");
    mkdirSync(old);
    for (const name of ["0001_init.sql", "0002_audit.sql"]) {
      writeFileSync(join(old, name), readMigration(name));
    }
    const db = openDatabase(root);
    migrate(db, old);
    db.close();
    const result = await run(["pair"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("holt-admin migrate");
  });

  it("refuses a database without the newest sign-in columns", async () => {
    const root = makeTempDir();
    const config = join(root, "config.toml");
    writeFileSync(config, toml(root));
    const old = join(root, "old-migrations");
    mkdirSync(old);
    for (const { name } of loadMigrations().filter(({ version }) => version < 40)) {
      writeFileSync(join(old, name), readMigration(name));
    }
    const db = openDatabase(root);
    migrate(db, old);
    db.close();
    const result = await run(["sessions"], { HOLT_CONFIG: config });
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain("holt-admin migrate");
  });
});

function readMigration(name: string): string {
  return readFileSync(join(DEFAULT_MIGRATIONS_DIR, name), "utf8");
}

describe("holt-admin sessions and revoke", () => {
  it("lists live sessions with id, device, created and last seen", async () => {
    const { root, env } = prepared();
    expect((await run(["sessions"], env)).stdout).toBe("no active sessions\n");
    const phoneAt = Math.floor(Date.now() / 1000) * 1000 - 60_000;
    const phoneIso = new Date(phoneAt).toISOString();
    withDb(root, (db) => {
      insertSession(db, "phone", phoneAt);
      insertSession(db, "laptop \u001b[31mred", Date.now());
      insertSession(db, "old", Date.parse("2020-01-01T00:00:00.000Z"));
    });
    const result = await run(["sessions"], env);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID +DEVICE +SCOPE +CREATED +LAST SEEN$/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(
      new RegExp(
        `^1 +phone +full +${phoneIso.replaceAll(".", "\\.")} +${phoneIso.replaceAll(".", "\\.")}$`,
      ),
    );
    // A terminal escape in a label is printed harmless.
    expect(lines[2]).toContain("laptop �[31mred");
    expect(result.stdout).not.toContain("\u001b");
    // The expired session is not listed.
    expect(result.stdout).not.toContain("old");
  });

  it("revokes one session, then all, and records each", async () => {
    const { root, env } = prepared();
    withDb(root, (db) => {
      insertSession(db, "phone", Date.now());
      insertSession(db, "laptop", Date.now());
      insertSession(db, "tablet", Date.now());
    });
    const one = await run(["revoke", "2"], env);
    expect(one).toMatchObject({ code: 0, stdout: "revoked session 2\n" });
    const again = await run(["revoke", "2"], env);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("no active session with id 2");
    expect((await run(["revoke", "99"], env)).code).toBe(1);
    expect((await run(["sessions"], env)).stdout).not.toContain("laptop");

    const all = await run(["revoke", "--all"], env);
    expect(all).toMatchObject({ code: 0, stdout: "revoked 2 session(s)\n" });
    expect((await run(["sessions"], env)).stdout).toBe("no active sessions\n");

    const rows = auditRows(root).filter((row) => row.action === "session.revoke");
    expect(rows.map((row) => [row.target, JSON.parse(row.detail)])).toEqual([
      ["session:2", { session_id: 2, count: 1, sudo_user: "owner" }],
      ["all", { all: true, count: 2, sudo_user: "owner" }],
    ]);
  });

  it("revokes what was paired from a session with it, and says how many", async () => {
    const { root, env } = prepared();
    withDb(root, (db) => {
      const now = Date.now();
      const from = (addedBy: number) => ({ verifiedAt: new Date(now).toISOString(), addedBy });
      const desk = insertSession(db, "desk", now).id;
      const phone = insertSession(db, "phone", now, "full", from(desk)).id;
      insertSession(db, "laptop", now, "usage:push", from(phone));
      insertSession(db, "other", now);
    });
    expect(await run(["revoke", "1"], env)).toMatchObject({
      code: 0,
      stdout: "revoked session 1 and 2 session(s) that were paired from it\n",
    });
    const listed = (await run(["sessions"], env)).stdout.trimEnd().split("\n");
    expect(listed).toHaveLength(2);
    expect(listed[1]).toMatch(/^4 +other /);
    const [row] = auditRows(root).filter((entry) => entry.action === "session.revoke");
    expect(JSON.parse(row?.detail ?? "")).toEqual({
      session_id: 1,
      count: 3,
      sudo_user: "owner",
    });
  });

  it.each([
    [["revoke"]],
    [["revoke", "abc"]],
    [["revoke", "0"]],
    [["revoke", "-1"]],
    [["revoke", "1", "2"]],
    [["revoke", "--all", "1"]],
    [["sessions", "x"]],
    [["pair", "x"]],
  ])("refuses the command line %j with usage", async (args) => {
    const { env } = prepared();
    const result = await run(args, env);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("usage: holt-admin");
  });

  it("lists the new commands in the help", async () => {
    const result = await run(["--help"], {});
    for (const command of ["pair", "sessions", "revoke <id>", "revoke --all"]) {
      expect(result.stdout).toContain(command);
    }
  });
});

describe("revoking closes the session's WebSockets", () => {
  /** Opens a test-only upgrade on the real socket and resolves once 101 arrives. */
  function openSocket(socketPath: string, cookie: string) {
    const socket = connect(socketPath);
    let received = "";
    const closed = new Promise<void>((resolve) => {
      socket.on("close", () => {
        resolve();
      });
    });
    socket.on("error", () => undefined);
    const upgraded = new Promise<void>((resolve) => {
      socket.on("data", (chunk) => {
        received += chunk.toString("utf8");
        if (received.includes("\r\n\r\n")) {
          resolve();
        }
      });
    });
    socket.write(
      "GET /api/test-ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        `Origin: ${ORIGIN}\r\nCookie: ${cookie}\r\n\r\n`,
    );
    let isClosed = false;
    void closed.then(() => {
      isClosed = true;
    });
    return { upgraded, closed, received: () => received, isClosed: () => isClosed };
  }

  it("closes them within a second of holt-admin revoke, and leaves other sessions' open", async () => {
    const { root, env } = prepared();
    const db = openDatabase(root);
    const app = appFor(db);
    // A stand-in for a WebSocket route: answers 101 and registers the connection.
    app.get("/api/test-ws", (request, reply) => {
      const session = sessionOf(request);
      if (session === undefined) {
        throw new Error("the rules did not attach a session");
      }
      reply.hijack();
      const socket = request.raw.socket;
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
      const untrack = sessionConnectionsOf(app).track(session.id, {
        close: () => socket.destroy(),
      });
      socket.on("close", untrack);
    });
    await app.ready();
    const socketPath = join(root, "web.sock");
    await listenOnUnixSocket(app.server, socketPath);
    try {
      const cookies: string[] = [];
      for (const label of ["phone", "laptop"]) {
        const code = PRINTED_CODE.exec((await run(["pair"], env)).stdout)?.[1] ?? "";
        const response = await pairWith(app, code, label);
        cookies.push(String(response.headers["set-cookie"]).split(";")[0] ?? "");
      }
      const phone = openSocket(socketPath, cookies[0] ?? "");
      const laptop = openSocket(socketPath, cookies[1] ?? "");
      await Promise.all([phone.upgraded, laptop.upgraded]);
      expect(phone.received()).toMatch(/^HTTP\/1\.1 101 /);
      expect(sessionConnectionsOf(app).size()).toBe(2);

      const started = Date.now();
      expect((await run(["revoke", "1"], env)).code).toBe(0);
      await phone.closed;
      expect(Date.now() - started).toBeLessThan(2500);
      expect(laptop.isClosed()).toBe(false);
      expect(sessionConnectionsOf(app).size()).toBe(1);

      // The revoked cookie cannot open a new one either.
      const again = openSocket(socketPath, cookies[0] ?? "");
      await again.upgraded;
      expect(again.received()).toMatch(/^HTTP\/1\.1 401 /);

      expect((await run(["revoke", "--all"], env)).code).toBe(0);
      await laptop.closed;
      expect(sessionConnectionsOf(app).size()).toBe(0);
    } finally {
      await app.close();
      await closeServer(app.server);
      db.close();
    }
  });

  it("closes every connection when the app closes", async () => {
    const db = openDatabase(makeTempDir());
    migrate(db);
    const app = appFor(db);
    const id = insertSession(db, "phone", Date.now()).id;
    let closed = 0;
    sessionConnectionsOf(app).track(id, {
      close: () => {
        closed += 1;
      },
    });
    await app.close();
    db.close();
    expect(closed).toBe(1);
  });
});

/** Node's WebSocket client takes request headers (an undici option the DOM typings lack). */
const HeaderWebSocket = WebSocket as unknown as new (
  url: string,
  options: { headers: Record<string, string> },
) => WebSocket;

describe("revoking from another process closes a real WebSocket", () => {
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

  /** Runs `holt-admin <args>` as its own process, as an administrator at a shell would. */
  function spawnAdmin(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", cliPath, ...args], {
        env: { PATH: process.env["PATH"] ?? "", ...env },
        stdio: "ignore",
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code });
      });
    });
  }

  it("closes the revoked session's connection promptly, and not another session's", async () => {
    const { root, env } = prepared();
    const db = openDatabase(root);
    const app = appFor(db);
    // A stand-in for a WebSocket route: the RFC 6455 handshake, then the connection is tracked.
    app.get("/api/test-ws", (request, reply) => {
      const session = sessionOf(request);
      const key = request.headers["sec-websocket-key"];
      if (session === undefined || typeof key !== "string") {
        throw new Error("not a signed-in WebSocket upgrade");
      }
      reply.hijack();
      const socket = request.raw.socket;
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const untrack = sessionConnectionsOf(app).track(session.id, {
        close: () => socket.destroy(),
      });
      socket.on("close", untrack);
    });
    await app.ready();
    await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
    const address = app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const sockets: WebSocket[] = [];
    try {
      const cookies: string[] = [];
      for (const label of ["phone", "laptop"]) {
        const code = PRINTED_CODE.exec((await run(["pair"], env)).stdout)?.[1] ?? "";
        const response = await pairWith(app, code, label);
        expect(response.statusCode).toBe(200);
        cookies.push(String(response.headers["set-cookie"]).split(";")[0] ?? "");
      }
      const open = async (cookie: string) => {
        const socket = new HeaderWebSocket(`ws://127.0.0.1:${port}/api/test-ws`, {
          headers: { origin: ORIGIN, cookie },
        });
        sockets.push(socket);
        const closed = new Promise<void>((resolve) => {
          socket.addEventListener("close", () => {
            resolve();
          });
        });
        await withDeadline(
          new Promise<void>((resolve, reject) => {
            socket.addEventListener("open", () => {
              resolve();
            });
            socket.addEventListener("error", () => {
              reject(new Error("the WebSocket did not open"));
            });
          }),
          5000,
          "the WebSocket did not open",
        );
        return { socket, closed };
      };
      const phone = await open(cookies[0] ?? "");
      const laptop = await open(cookies[1] ?? "");
      expect(phone.socket.readyState).toBe(WebSocket.OPEN);
      expect(sessionConnectionsOf(app).size()).toBe(2);

      // Revoke from a separate process against the same database file.
      const started = Date.now();
      expect(await spawnAdmin(["revoke", "1"], env)).toEqual({ code: 0 });
      await withDeadline(phone.closed, 3000, "the revoked WebSocket was not closed");
      // Within the sweep interval (1 s) of the revocation, not of the process start.
      expect(Date.now() - started).toBeLessThan(6000);
      expect(phone.socket.readyState).toBe(WebSocket.CLOSED);
      expect(laptop.socket.readyState).toBe(WebSocket.OPEN);
      expect(sessionConnectionsOf(app).size()).toBe(1);

      expect(await spawnAdmin(["revoke", "--all"], env)).toEqual({ code: 0 });
      await withDeadline(laptop.closed, 3000, "the second WebSocket was not closed");
      expect(sessionConnectionsOf(app).size()).toBe(0);
    } finally {
      for (const socket of sockets) {
        socket.close();
      }
      await app.close();
      await closeServer(app.server);
      db.close();
    }
  }, 30_000);
});
