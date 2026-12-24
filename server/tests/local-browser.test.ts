import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request as httpsRequest } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAudit, type AuditRow } from "../src/audit.js";
import { createPairingCode } from "../src/auth/pairing.js";
import {
  LOCAL_BROWSER_HOST,
  LOCAL_BROWSER_HOSTNAME,
  LOCAL_BROWSER_ORIGIN,
  parseConfig,
} from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/http.js";
import {
  establishedRow,
  lookupLoopbackClientUid,
  type ClientUidLookup,
} from "../src/identity/loopback.js";
import {
  checkLocalBrowser,
  createLocalBrowserListeners,
  localBrowserFds,
  takeListenVariables,
} from "../src/local-browser.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { closeServer } from "../src/sockets.js";
import { TerminalHub } from "../src/terminal/hub.js";
import { createLogCapture, makeTempDir } from "./helpers.js";
import { FakePtyFactory, FakeViewerHost, SESSION } from "./terminal-helpers.js";

const TAILNET = "https://holt.example.ts.net";
const OWNER = 1000;
const AGENT = 1001;
const SPOOFED = {
  "x-forwarded-for": "100.64.0.2",
  "x-forwarded-host": LOCAL_BROWSER_HOST,
  "tailscale-user-login": "owner@example.com",
};
let tls: { key: Buffer; cert: Buffer };

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "holt-local-tls-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-nodes",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-days",
        "1",
        "-subj",
        `/CN=${LOCAL_BROWSER_HOSTNAME}`,
        "-addext",
        `subjectAltName=DNS:${LOCAL_BROWSER_HOSTNAME}`,
        "-keyout",
        join(dir, "test.key"),
        "-out",
        join(dir, "test.crt"),
      ],
      { stdio: "ignore" },
    );
    tls = { key: readFileSync(join(dir, "test.key")), cert: readFileSync(join(dir, "test.crt")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withLocal(
  test: (rig: {
    request: (options?: {
      path?: string;
      headers?: Record<string, string | string[]>;
      body?: string;
      agent?: Agent | false;
    }) => Promise<{ status: number; cookie: string[]; body: string }>;
    upgrade: (headers?: Record<string, string>) => Promise<number>;
    pair: () => Promise<string>;
    rows: () => AuditRow[];
  }) => Promise<void>,
  lookup: ClientUidLookup = () => OWNER,
  address = "127.0.0.1",
): Promise<void> {
  const db = openDatabase(makeTempDir());
  migrate(db);
  const logger = createLogger("error", createLogCapture().stream);
  const audit = createAudit({ db, logger });
  const host = new FakeViewerHost();
  host.add(SESSION);
  const app = buildApp({
    db,
    logger,
    signIn: {
      publicOrigin: TAILNET,
      identity: { check: async () => ({ ok: false, peer: "", reason: "wrong_login" }) },
      audit,
    },
    terminal: {
      hub: new TerminalHub({
        factory: new FakePtyFactory(),
        sessions: host,
        capture: async () => "",
        audit,
        ringBytes: 4096,
        maxViewers: 5,
      }),
    },
  });
  const [server] = createLocalBrowserListeners(app, { ownerUid: OWNER, tls }, audit, lookup);
  if (server === undefined) throw new Error("missing HTTPS server");

  try {
    await app.ready();
    await new Promise<void>((resolve) => server.listen(0, address, resolve));
    const port = (server.address() as AddressInfo).port;
    const destination = { port, servername: LOCAL_BROWSER_HOSTNAME, ca: tls.cert };
    const request = (
      options: {
        path?: string;
        headers?: Record<string, string | string[]>;
        body?: string;
        agent?: Agent | false;
      } = {},
    ) =>
      new Promise<{ status: number; cookie: string[]; body: string }>((resolve, reject) => {
        const req = httpsRequest(
          {
            ...destination,
            host: address,
            path: options.path ?? "/api/status",
            method: options.body === undefined ? "GET" : "POST",
            headers: { host: LOCAL_BROWSER_HOST, ...SPOOFED, ...options.headers },
            agent: options.agent ?? false,
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8").on("data", (chunk: string) => {
              body += chunk;
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                cookie: res.headers["set-cookie"] ?? [],
                body,
              }),
            );
            res.on("error", reject);
          },
        );
        req.setTimeout(2000, () => req.destroy(new Error("request timed out")));
        req.on("error", reject).end(options.body);
      });
    const upgrade = (headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const wsHost = address === "::1" ? "[::1]" : address;
        const client = new WebSocket(`wss://${wsHost}:${port}/ws/terminal/${SESSION}`, {
          ...destination,
          headers: { host: LOCAL_BROWSER_HOST, ...SPOOFED, ...headers },
          handshakeTimeout: 2000,
        });
        client.on("error", reject);
        client.on("open", () => {
          client.terminate();
          resolve(101);
        });
        client.on("unexpected-response", (req, res) => {
          resolve(res.statusCode ?? 0);
          req.destroy();
          res.destroy();
        });
      });
    const pair = async () => {
      const code = createPairingCode(db, audit, "admin:test", {}).code;
      const paired = await request({
        path: "/api/pair",
        headers: { origin: LOCAL_BROWSER_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ code, device_label: "Local browser" }),
      });
      expect(paired.status).toBe(200);
      expect(paired.cookie[0]).toMatch(
        /__Host-holt_session=.*; Path=\/; HttpOnly; Secure; SameSite=Lax/i,
      );
      return paired.cookie[0]?.split(";")[0] ?? "";
    };
    await test({
      request,
      upgrade,
      pair,
      rows: () => db.prepare("SELECT * FROM audit").all() as AuditRow[],
    });
  } finally {
    await Promise.all([app.close(), closeServer(server)]);
    db.close();
  }
}

describe("the local HTTPS listener", () => {
  it("admits the owner over IPv6, enforces pairing, and ignores forwarding headers", async () => {
    await withLocal(
      async ({ request, pair, rows }) => {
        expect((await request()).status).toBe(401);
        const cookie = await pair();
        expect(
          (await request({ headers: { cookie, "x-forwarded-for": "100.64.0.1" } })).status,
        ).toBe(200);
        expect(rows()).toContainEqual(
          expect.objectContaining({ action: "local_browser.admitted", peer: "::1" }),
        );
        expect(rows().filter((row) => row.action === "local_browser.admitted")).toHaveLength(1);
      },
      undefined,
      "::1",
    );
  });

  it.each([
    ["agent", AGENT, "local_uid"],
    ["root", 0, "local_uid"],
    ["another user", 1002, "local_uid"],
    ["unknown", undefined, "local_unverified"],
  ] as const)(
    "closes connections from %s before HTTP or WebSocket parsing",
    async (_user, uid, reason) => {
      await withLocal(
        async ({ request, upgrade, rows }) => {
          await expect(request({ path: "/healthz" })).rejects.toHaveProperty("code", "ECONNRESET");
          await expect(upgrade({ origin: LOCAL_BROWSER_ORIGIN })).rejects.toHaveProperty(
            "code",
            "ECONNRESET",
          );
          const refusals = rows().filter((row) => row.action === "request.refused");
          expect(refusals).toHaveLength(1);
          expect(JSON.parse(refusals[0]?.detail ?? "")).toMatchObject({
            check: "identity",
            reason,
          });
        },
        () => uid,
      );
    },
  );

  it("fails closed when the kernel lookup throws", async () => {
    await withLocal(
      async ({ request, rows }) => {
        await expect(request()).rejects.toHaveProperty("code", "ECONNRESET");
        expect(rows()[0]?.detail).toContain("local_unverified");
      },
      () => {
        throw new Error("unreadable table");
      },
    );
  });

  it("checks Host even on health and pairing, and requires the local Origin on writes and upgrades", async () => {
    await withLocal(async ({ request, upgrade, pair }) => {
      for (const host of [
        "localhost",
        LOCAL_BROWSER_HOSTNAME,
        "other.test:844",
        [LOCAL_BROWSER_HOST, LOCAL_BROWSER_HOST],
      ]) {
        expect((await request({ path: "/healthz", headers: { host } })).status).toBe(403);
      }
      for (const origin of [
        undefined,
        TAILNET,
        "null",
        [LOCAL_BROWSER_ORIGIN, LOCAL_BROWSER_ORIGIN],
      ]) {
        const response = await request({
          path: "/api/pair",
          headers: {
            "content-type": "application/json",
            ...(origin === undefined ? {} : { origin }),
          },
          body: "{}",
        });
        expect(response.status).toBe(403);
      }
      const cookie = await pair();
      expect(await upgrade({ host: "localhost", origin: LOCAL_BROWSER_ORIGIN, cookie })).toBe(403);
      expect(await upgrade({ origin: TAILNET, cookie })).toBe(403);
      expect(await upgrade({ cookie })).toBe(403);
      expect(await upgrade({ origin: LOCAL_BROWSER_ORIGIN })).toBe(401);
      expect(await upgrade({ origin: LOCAL_BROWSER_ORIGIN, cookie })).toBe(101);
    });
  });

  it("looks up each accepted socket once and keeps the verdict through keep-alive", async () => {
    let uid = OWNER;
    const lookup = vi.fn(() => uid);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await withLocal(async ({ request, upgrade, pair }) => {
        const cookie = await pair();
        expect((await request({ agent, headers: { cookie } })).status).toBe(200);
        expect(lookup).toHaveBeenCalledTimes(2);
        uid = AGENT;
        expect((await request({ agent, headers: { cookie } })).status).toBe(200);
        expect(lookup).toHaveBeenCalledTimes(2);
        await expect(upgrade({ origin: LOCAL_BROWSER_ORIGIN, cookie })).rejects.toHaveProperty(
          "code",
          "ECONNRESET",
        );
        expect(lookup).toHaveBeenCalledTimes(3);
      }, lookup);
    } finally {
      agent.destroy();
    }
  });

  it("takes the systemd variables out of the environment", () => {
    const env = { PATH: "/usr/bin", LISTEN_PID: "7", LISTEN_FDS: "2", LISTEN_FDNAMES: "a:b" };
    expect(takeListenVariables(env)).toEqual({
      LISTEN_PID: "7",
      LISTEN_FDS: "2",
      LISTEN_FDNAMES: "a:b",
    });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("requires the two systemd-owned socket descriptors", () => {
    const env = {
      LISTEN_PID: String(process.pid),
      LISTEN_FDS: "2",
      LISTEN_FDNAMES: "holt-local:holt-local",
    };
    expect(localBrowserFds(env)).toEqual([3, 4]);
    expect(() => localBrowserFds({ ...env, LISTEN_PID: "0" })).toThrow("start holt-local.socket");
    expect(() => localBrowserFds({ ...env, LISTEN_FDS: "1" })).toThrow("start holt-local.socket");
    expect(() => localBrowserFds({ ...env, LISTEN_FDNAMES: "other:holt-local" })).toThrow(
      "start holt-local.socket",
    );
  });
});

describe("the local browser preflight", () => {
  const config = parseConfig(
    `public_origin = "${TAILNET}"\n[local_browser]\nenabled = true\n[publish]\nunix_user = "owner"`,
    {},
  );
  const uids: Record<string, number> = { owner: OWNER, agent: AGENT, holt: 999 };
  const uidOf = (user: string): number => {
    const uid = uids[user];
    if (uid === undefined) throw new Error("no such user");
    return uid;
  };
  let root: string;

  /** Mints a CA and a leaf the way provision.sh does, with overrides for refusals. */
  function mint(name: string, leaf: { host?: string; notAfter?: string; ownCa?: boolean } = {}) {
    const dir = join(root, name);
    mkdirSync(dir);
    const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });
    const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
    openssl(
      "req",
      "-x509",
      ...ec,
      "-days",
      "1",
      "-subj",
      "/CN=Test CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign",
      "-addext",
      `nameConstraints=critical,permitted;DNS:${LOCAL_BROWSER_HOSTNAME}`,
      "-keyout",
      join(dir, "ca.key"),
      "-out",
      join(dir, "ca.crt"),
    );
    openssl(
      "req",
      "-new",
      ...ec,
      "-subj",
      "/CN=leaf",
      "-keyout",
      join(dir, "server.key"),
      "-out",
      join(dir, "server.csr"),
    );
    writeFileSync(
      join(dir, "server.ext"),
      `basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:${leaf.host ?? LOCAL_BROWSER_HOSTNAME}\n`,
    );
    const issuer =
      leaf.ownCa === true
        ? ["-key", join(dir, "server.key")]
        : ["-CA", join(dir, "ca.crt"), "-CAkey", join(dir, "ca.key")];
    openssl(
      "x509",
      "-req",
      "-in",
      join(dir, "server.csr"),
      ...issuer,
      "-extfile",
      join(dir, "server.ext"),
      ...(leaf.notAfter === undefined
        ? ["-days", "1"]
        : ["-not_before", "20200101000000Z", "-not_after", leaf.notAfter]),
      "-out",
      join(dir, "server.crt"),
    );
    rmSync(join(dir, "ca.key"));
    return dir;
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "holt-local-preflight-"));
    return () => rmSync(root, { recursive: true, force: true });
  });

  it("returns the owner UID and the certificate from the TLS folder", () => {
    const tlsDir = mint("good");
    const settings = checkLocalBrowser(config, { tlsDir, uidOf });
    expect(settings.ownerUid).toBe(OWNER);
    expect(settings.tls.cert).toEqual(readFileSync(join(tlsDir, "server.crt")));
  });

  it.each([
    ["an unknown owner", "nobody-here"],
    ["root", 0],
    ["a system user", 998],
    ["nobody", 65534],
    ["the agent's UID", AGENT],
    ["holt's UID", 999],
  ] as const)("refuses %s as the owner", (_name, owner) => {
    const tlsDir = join(root, "good");
    const lookup = (user: string): number =>
      user === "owner" ? (typeof owner === "number" ? owner : uidOf(owner)) : uidOf(user);
    expect(() => checkLocalBrowser(config, { tlsDir, uidOf: lookup })).toThrow(
      "the owner must be a login user",
    );
  });

  it("refuses holt's UID even when holt is a login-range user", () => {
    const tlsDir = join(root, "good");
    const lookup = (user: string): number => (user === "holt" ? OWNER : uidOf(user));
    expect(() => checkLocalBrowser(config, { tlsDir, uidOf: lookup })).toThrow(
      "the owner must be a login user",
    );
  });

  it("refuses a missing, foreign, expired or mismatched certificate", () => {
    const missing = join(root, "missing");
    mkdirSync(missing);
    const mismatched = mint("mismatched");
    copyFileSync(join(mint("other-key"), "server.key"), join(mismatched, "server.key"));
    for (const tlsDir of [
      missing,
      mint("other-host", { host: "holt.example" }),
      mint("self-signed", { ownCa: true }),
      mint("expired", { notAfter: "20210101000000Z" }),
      mismatched,
    ]) {
      expect(() => checkLocalBrowser(config, { tlsDir, uidOf })).toThrow(
        `missing or invalid TLS files in ${tlsDir}`,
      );
    }
  });
});

describe("Linux TCP UID attribution", () => {
  const from = "0100007F:C000";
  const to = "0100007F:034C";
  const row = `1: ${from} ${to} 01 00000000:00000000 00:00000000 00000000 1000 0 12345`;

  it("requires an unambiguous established client row with both address/port pairs", () => {
    const samePort = row.replace("0100007F:C000", "0200007F:C000");
    const otherPort = row.replace("0100007F:034C", "0100007F:1234");
    expect(establishedRow([samePort, otherPort, row].join("\n"), from, to)).toEqual({
      uid: 1000,
      inode: "12345",
    });
    for (const table of [
      samePort,
      otherPort,
      `${row}\n${row}`,
      row.replace(" 01 ", " 06 "),
      row.replace("12345", "0"),
      row.replace("1000", "bad"),
    ]) {
      expect(establishedRow(table, from, to)).toBeUndefined();
    }
  });

  it.each(["127.0.0.1", "::1"])(
    "finds the current user's real client UID on %s and refuses a closed peer",
    async (host) => {
      const server = createServer({ allowHalfOpen: true });
      await new Promise<void>((resolve) => server.listen(0, host, resolve));
      const connection = once(server, "connection") as Promise<[Socket]>;
      const client = connect((server.address() as AddressInfo).port, host);
      const [accepted] = await connection;
      try {
        expect(lookupLoopbackClientUid(accepted)).toBe(process.getuid!());
        const ended = once(accepted, "end");
        client.end();
        await ended;
        expect(accepted.destroyed).toBe(false);
        expect(lookupLoopbackClientUid(accepted)).toBeUndefined();
      } finally {
        accepted.destroy();
        client.destroy();
        await closeServer(server);
      }
    },
  );
});
