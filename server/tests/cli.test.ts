import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { startServer } from "../src/runtime.js";
import { MAX_SOCKET_PATH_BYTES } from "../src/socket-path.js";
import { acquireSocketLock, closeServer, listenOnUnixSocket } from "../src/sockets.js";
import { fixtureTimeout } from "./child-helper.js";
import { createLogCapture, getOverSocket, makeTempDir } from "./helpers.js";

const VALID_TOML = (root: string): string => `
public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
`;

async function run(args: string[], env: NodeJS.ProcessEnv, euid?: number) {
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(args, { env, euid, stdout: out.stream, stderr: err.stream });
  return { code, stdout: out.text(), stderr: err.text() };
}

function writeConfig(root: string, text: string): string {
  const path = join(root, "config.toml");
  writeFileSync(path, text);
  return path;
}

/** root/a/nested exists and root/link points to it, so root/link/.. is root/a. */
function symlinkedRoot(): string {
  const root = makeTempDir();
  mkdirSync(join(root, "a", "nested"), { recursive: true });
  symlinkSync(join(root, "a", "nested"), join(root, "link"));
  return root;
}

describe("holt-admin check", () => {
  it("prints one PASS line per check and exits 0", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    const result = await run(["check"], { HOLT_CONFIG: config });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.map((line) => line.split(":")[0])).toEqual([
      "PASS config",
      "PASS data_dir",
      "PASS database",
      "SKIP scout",
      "PASS web_socket",
      "PASS agent_socket",
    ]);
    expect(existsSync(join(root, "web.sock.lock"))).toBe(false);
    expect(statSync(join(root, "holt.db")).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["unrelated file", 1],
    ["", 0],
  ] as const)(
    "checks existing web lock contents %j without modifying the file",
    async (contents, code) => {
      const root = makeTempDir();
      const config = writeConfig(root, VALID_TOML(root));
      const path = join(root, "web.sock.lock");
      writeFileSync(path, contents, { mode: 0o640 });
      // The mode given to writeFileSync is filtered by the umask.
      chmodSync(path, 0o640);
      const before = statSync(path, { bigint: true });
      const result = await run(["check"], { HOLT_CONFIG: config });
      expect(result.code).toBe(code);
      if (code === 1) {
        expect(result.stdout).toContain(
          `FAIL web_socket: ${path} is not empty (${contents.length} bytes)`,
        );
      } else {
        expect(result.stdout).toMatch(/^PASS web_socket:/m);
      }
      expect(readFileSync(path, "utf8")).toBe(contents);
      const after = statSync(path, { bigint: true });
      expect([after.ino, after.mode, after.mtimeNs]).toEqual([
        before.ino,
        before.mode,
        before.mtimeNs,
      ]);
    },
  );

  it("does not disturb existing sockets or leave probe files behind", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    await run(["check"], { HOLT_CONFIG: config });
    const leftovers = readdirSync(root).filter((name) => name.startsWith(".hc-"));
    expect(leftovers).toEqual([]);
  });

  it("passes while a server runs, without taking its start-up lock or touching its files", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    const server = await startServer(loadConfig(config, {}), {
      env: {},
      logStream: createLogCapture().stream,
    });
    try {
      const before = readdirSync(root).sort();
      expect(before).toContain("web.sock.lock");
      const lockBefore = statSync(join(root, "web.sock.lock"));

      const result = await run(["check"], { HOLT_CONFIG: config });
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^PASS web_socket:/m);
      expect(readdirSync(root).sort()).toEqual(before);
      const lockAfter = statSync(join(root, "web.sock.lock"));
      expect([lockAfter.ino, lockAfter.mtimeMs]).toEqual([lockBefore.ino, lockBefore.mtimeMs]);
      // The server still holds its lock and still answers.
      expect(() => acquireSocketLock(join(root, "web.sock"))).toThrow(/already running/);
      expect((await getOverSocket(join(root, "web.sock"), "/healthz")).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("exits 78 and prints one readable line per problem on a broken config", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, 'log_level = "loud"\nnope = 1\n');
    const result = await run(["check"], { HOLT_CONFIG: config });

    expect(result.code).toBe(78);
    expect(result.stdout).toMatch(/^FAIL config:/);
    const lines = result.stderr.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines).toContain(`holt: config ${config}: public_origin: is required`);
    expect(lines).toContain(`holt: config ${config}: nope: unknown key`);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("exits 78 when the config file is missing", async () => {
    const root = makeTempDir();
    const result = await run(["check"], { HOLT_CONFIG: join(root, "absent.toml") });
    expect(result.code).toBe(78);
  });

  it("exits 78 when sessions.briefings_dir still points under /srv/holt", async () => {
    const root = makeTempDir();
    const config = writeConfig(
      root,
      `${VALID_TOML(root)}\n[sessions]\nbriefings_dir = "/srv/holt/briefings"\n`,
    );
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(78);
    expect(result.stdout).toMatch(/^FAIL config:/);
    expect(result.stderr).toContain("sessions.briefings_dir");
    expect(result.stderr).toContain("/srv/agent/briefings");
  });

  it("exits 78 when dev_tcp is set in production mode", async () => {
    const root = makeTempDir();
    const config = writeConfig(
      root,
      `${VALID_TOML(root).replace("[listen]", '[listen]\ndev_tcp = "127.0.0.1:8787"')}`,
    );
    const result = await run(["check"], {
      HOLT_CONFIG: config,
      HOLT_DEV: "1",
      NODE_ENV: "production",
    });
    expect(result.code).toBe(78);
  });

  it("exits 1 with a FAIL line when the data directory is missing", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(join(root, "no-such-dir")));
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL data_dir:/m);
    expect(result.stdout).not.toMatch(/database/);
  });

  it("fails when a custom socket directory does not exist", async () => {
    const root = makeTempDir();
    const toml = VALID_TOML(root).replace(`${root}/web.sock`, `${root}/missing/web.sock`);
    const config = writeConfig(root, toml);
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL web_socket: .*missing/m);
    expect(result.stdout).toMatch(/^PASS agent_socket:/m);
  });

  it.skipIf(existsSync("/run/holt"))(
    "skips the socket check when /run/holt (made by systemd at service start) is missing",
    async () => {
      const root = makeTempDir();
      const toml = VALID_TOML(root).replace(`${root}/web.sock`, "/run/holt//web.sock");
      const config = writeConfig(root, toml);
      const result = await run(["check"], { HOLT_CONFIG: config });
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^SKIP web_socket: .*systemd creates it/m);
      expect(result.stdout).toMatch(/^PASS agent_socket:/m);
    },
  );

  describe("sockets that collide only through the filesystem", () => {
    it("accepts an agent socket that only looks like the web socket's lock file as text", async () => {
      const root = symlinkedRoot();
      // As text link/../web.sock.lock is root/web.sock.lock. Really it is
      // root/a/web.sock.lock, so it is a distinct file.
      const toml = VALID_TOML(root).replace(`${root}/agent.sock`, `${root}/link/../web.sock.lock`);
      const result = await run(["check"], { HOLT_CONFIG: writeConfig(root, toml) });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^PASS agent_socket:/m);
    });

    it("rejects a real collision with a FAIL line and exit 78, and creates no database", async () => {
      const root = symlinkedRoot();
      // As text link/../web.sock.lock is root/web.sock.lock, which is not the
      // lock file of root/a/web.sock. Really it is root/a/web.sock.lock.
      const toml = VALID_TOML(root)
        .replace(`${root}/web.sock`, `${root}/a/web.sock`)
        .replace(`${root}/agent.sock`, `${root}/link/../web.sock.lock`);
      const result = await run(["check"], { HOLT_CONFIG: writeConfig(root, toml) });
      expect(result.code).toBe(78);
      expect(result.stdout).toMatch(/^FAIL config: .* is not valid$/m);
      expect(result.stderr).toContain(
        "listen.agent_socket: must differ from the lock file of listen.web_socket",
      );
      expect(existsSync(join(root, "holt.db"))).toBe(false);
      expect(readdirSync(join(root, "a"))).toEqual(["nested"]);
    });
  });

  it("fails when the socket path is a dangling symlink", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    symlinkSync(join(root, "nowhere"), join(root, "web.sock"));
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL web_socket: .*not a socket/m);
  });

  it("passes for a socket path 5 bytes under the limit, which the server accepts, and leaves no probe behind", async () => {
    const root = makeTempDir();
    const longDir = join(root, "d".repeat(MAX_SOCKET_PATH_BYTES - 7 - Buffer.byteLength(root) - 1));
    mkdirSync(longDir);
    expect(Buffer.byteLength(longDir)).toBe(MAX_SOCKET_PATH_BYTES - 7);
    const toml = VALID_TOML(root).replace(`${root}/web.sock`, `${longDir}/w`);
    expect(Buffer.byteLength(`${longDir}/w`)).toBe(MAX_SOCKET_PATH_BYTES - 5);
    const config = writeConfig(root, toml);
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(readdirSync(longDir)).toEqual([]);
  });

  it("passes for a socket path of exactly the platform limit, the longest the server accepts", async () => {
    const root = makeTempDir();
    const longDir = join(root, "d".repeat(MAX_SOCKET_PATH_BYTES - 7 - Buffer.byteLength(root) - 1));
    mkdirSync(longDir);
    const toml = VALID_TOML(root).replace(`${root}/web.sock`, `${longDir}/${"w".repeat(6)}`);
    expect(Buffer.byteLength(`${longDir}/wwwwww`)).toBe(MAX_SOCKET_PATH_BYTES);
    const result = await run(["check"], { HOLT_CONFIG: writeConfig(root, toml) });
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(readdirSync(longDir)).toEqual([]);
  });

  it("passes when the directory leaves only 4 bytes for a file name", async () => {
    const root = makeTempDir();
    const longDir = join(root, "d".repeat(MAX_SOCKET_PATH_BYTES - 5 - Buffer.byteLength(root) - 1));
    mkdirSync(longDir);
    expect(Buffer.byteLength(longDir)).toBe(MAX_SOCKET_PATH_BYTES - 5);
    const toml = VALID_TOML(root).replace(`${root}/web.sock`, `${longDir}/w`);
    const result = await run(["check"], { HOLT_CONFIG: writeConfig(root, toml) });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^PASS web_socket:/m);
    expect(readdirSync(longDir)).toEqual([]);
  });

  it("builds the probe from the configured spelling, so a '..' that crosses a symlink names the directory the server binds in", async () => {
    const root = makeTempDir();
    // link -> a/b, so link/.. is a (what the kernel follows). Collapsing the
    // '..' as text gives root/real instead, which does not exist.
    mkdirSync(join(root, "a", "b"), { recursive: true });
    mkdirSync(join(root, "a", "real"));
    symlinkSync(join(root, "a", "b"), join(root, "link"));
    expect(existsSync(join(root, "real"))).toBe(false);
    const web = `${root}/link/../real/web.sock`;
    const config = writeConfig(root, VALID_TOML(root).replace(`${root}/web.sock`, web));

    // The server binds this exact string without trouble.
    const server = createServer();
    await listenOnUnixSocket(server, web);
    await closeServer(server);
    expect(readdirSync(join(root, "a", "real"))).toEqual([]);

    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.stdout).toMatch(/^PASS web_socket: a socket can be created in /m);
    expect(result.code).toBe(0);
    expect(existsSync(join(root, "real"))).toBe(false);
    expect(readdirSync(join(root, "a", "real"))).toEqual([]);
  });

  it("fails when the socket path holds a regular file", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    writeFileSync(join(root, "web.sock"), "x");
    const result = await run(["check"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^FAIL web_socket:/m);
  });
});

describe("holt-admin user checks", () => {
  const ownUid = process.geteuid?.() ?? 1000;

  it.each(["check", "migrate"])(
    "refuses to run %s as root and creates nothing",
    async (command) => {
      const root = makeTempDir();
      const config = writeConfig(root, VALID_TOML(root));
      const result = await run([command], { HOLT_CONFIG: config }, 0);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("refusing to run as root");
      expect(result.stderr).toContain(`sudo -u holt holt-admin ${command}`);
      expect(result.stdout).toBe("");
      expect(existsSync(join(root, "holt.db"))).toBe(false);
    },
  );

  it.each(["check", "migrate"])(
    "refuses to run %s as a user who does not own data_dir and creates nothing",
    async (command) => {
      const root = makeTempDir();
      const config = writeConfig(root, VALID_TOML(root));
      const result = await run([command], { HOLT_CONFIG: config }, ownUid + 1);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `owned by uid ${ownUid} but this process runs as uid ${ownUid + 1}`,
      );
      expect(result.stderr).toContain(`sudo -u holt holt-admin ${command}`);
      expect(result.stdout).toBe("");
      expect(existsSync(join(root, "holt.db"))).toBe(false);
    },
  );

  it("runs when the user owns data_dir", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    expect((await run(["migrate"], { HOLT_CONFIG: config }, ownUid)).code).toBe(0);
  });

  it.each(["check", "migrate"])(
    "%s reports a regular file as an invalid data_dir even when another user owns it",
    async (command) => {
      const root = makeTempDir();
      const file = join(root, "file");
      writeFileSync(file, "");
      const config = writeConfig(
        root,
        VALID_TOML(root).replace(`data_dir = "${root}"`, `data_dir = "${file}"`),
      );
      const result = await run([command], { HOLT_CONFIG: config }, ownUid + 1);
      expect(result.code).toBe(1);
      if (command === "check") {
        expect(result.stdout).toContain(`FAIL data_dir: ${file} is not a directory`);
        expect(result.stdout).not.toContain("database");
        expect(result.stderr).toBe("");
      } else {
        expect(result.stderr).toBe(`holt-admin migrate: ${file} is not a directory\n`);
        expect(result.stdout).toBe("");
      }
      expect(existsSync(join(root, "holt.db"))).toBe(false);
    },
  );

  it("checks the web lock file's owner against the same uid as everything else", async () => {
    const root = makeTempDir();
    // A data_dir that fails on its own, so the socket checks still run.
    const config = writeConfig(
      root,
      VALID_TOML(root).replace(`data_dir = "${root}"`, `data_dir = "${join(root, "absent")}"`),
    );
    const lock = join(root, "web.sock.lock");
    writeFileSync(lock, "", { mode: 0o600 });
    const result = await run(["check"], { HOLT_CONFIG: config }, ownUid + 1);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      `FAIL web_socket: ${lock} is owned by uid ${ownUid}, not by this process (uid ${ownUid + 1})`,
    );
  });

  it("still names the owner when data_dir is a directory this process cannot write", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    chmodSync(dataDir, 0);
    try {
      const config = writeConfig(
        root,
        VALID_TOML(root).replace(`data_dir = "${root}"`, `data_dir = "${dataDir}"`),
      );
      const result = await run(["check"], { HOLT_CONFIG: config }, ownUid + 1);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `owned by uid ${ownUid} but this process runs as uid ${ownUid + 1}`,
      );
      expect(result.stderr).toContain("sudo -u holt holt-admin check");
      expect(result.stdout).toBe("");
    } finally {
      chmodSync(dataDir, 0o700);
    }
  });

  it("does not run the owner check when data_dir does not exist yet", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(join(root, "absent")));
    const result = await run(["check"], { HOLT_CONFIG: config }, ownUid + 1);
    expect(result.stdout).toMatch(/^FAIL data_dir:/m);
  });
});

describe("holt-admin migrate", () => {
  it("applies migrations, and a second run applies none", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    const first = await run(["migrate"], { HOLT_CONFIG: config });
    expect(first).toMatchObject({
      code: 0,
      stdout: "applied 30 migration(s), schema version 30\n",
    });
    const second = await run(["migrate"], { HOLT_CONFIG: config });
    expect(second).toMatchObject({
      code: 0,
      stdout: "applied 0 migration(s), schema version 30\n",
    });
  });

  it("reports a data_dir that is a regular file before opening SQLite", async () => {
    const root = makeTempDir();
    const file = join(root, "file");
    writeFileSync(file, "");
    const config = writeConfig(root, VALID_TOML(file));
    const result = await run(["migrate"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`holt-admin migrate: ${file} is not a directory\n`);
  });

  it("exits 78 on a bad config", async () => {
    const root = makeTempDir();
    const config = writeConfig(root, "bogus = 1");
    expect((await run(["migrate"], { HOLT_CONFIG: config })).code).toBe(78);
  });
});

describe("holt-admin usage", () => {
  it("prints usage and exits 64 for no command, an unknown command or extra arguments", async () => {
    for (const args of [[], ["frobnicate"], ["check", "extra"], ["migrate", "--force"]]) {
      const result = await run(args, {});
      expect(result.code).toBe(64);
      expect(result.stderr).toContain("usage: holt-admin");
      expect(result.stdout).toBe("");
    }
  });

  it("prints usage and exits 0 for --help", async () => {
    const result = await run(["--help"], {});
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("usage: holt-admin");
  });
});

describe("holt-admin as a real process", () => {
  const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const spawnCli = (args: string[], env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ["--import", "tsx", cliPath, ...args], {
      env: { PATH: process.env["PATH"] ?? "", ...env },
      encoding: "utf8",
      ...fixtureTimeout,
    });

  it("exits with status 78 for a bad config", () => {
    const root = makeTempDir();
    const config = writeConfig(root, "public_origin = 'nope'");
    const result = spawnCli(["check"], { HOLT_CONFIG: config });
    expect(result.status).toBe(78);
    expect(result.stderr).toContain("public_origin: must be the exact origin");
  });

  it("migrate reports a missing data_dir in one line and exits 1", () => {
    const root = makeTempDir();
    const missing = join(root, "absent");
    const config = writeConfig(root, VALID_TOML(missing));
    const result = spawnCli(["migrate"], { HOLT_CONFIG: config });
    expect(result.status).toBe(1);
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain("holt-admin migrate:");
    expect(result.stderr).toContain(missing);
    expect(result.stdout).toBe("");
  });

  it("exits 78 for a real collision when run as the command line", () => {
    const root = symlinkedRoot();
    const toml = VALID_TOML(root)
      .replace(`${root}/web.sock`, `${root}/a/web.sock`)
      .replace(`${root}/agent.sock`, `${root}/link/../web.sock.lock`);
    const result = spawnCli(["check"], { HOLT_CONFIG: writeConfig(root, toml) });
    expect(result.status).toBe(78);
  });

  it("exits with status 0 for a good config", () => {
    const root = makeTempDir();
    const config = writeConfig(root, VALID_TOML(root));
    const result = spawnCli(["check"], { HOLT_CONFIG: config });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^PASS config:/);
  });
});

/**
 * data_dir = root/link/.. where link -> root/a/nested. As text that is root,
 * but the filesystem resolves it to root/a. Every part of check, migrate and
 * start-up must use root/a.
 */
describe("data_dir that goes through a symlink and ..", () => {
  const withLinkedDataDir = (): { root: string; actual: string; config: string } => {
    const root = symlinkedRoot();
    const toml = VALID_TOML(root).replace(`data_dir = "${root}"`, `data_dir = "${root}/link/.."`);
    return { root, actual: realpathSync(join(root, "a")), config: writeConfig(root, toml) };
  };

  it("check opens holt.db in the resolved directory and reports that directory", async () => {
    const { root, actual, config } = withLinkedDataDir();
    const resolvePath = vi.spyOn(realpathSync, "native");
    let result;
    try {
      result = await run(["check"], { HOLT_CONFIG: config });
      const paths = resolvePath.mock.calls.map(([path]) => path);
      expect(paths.filter((path) => path === `${root}/link/..` || path === actual)).toEqual([
        `${root}/link/..`,
      ]);
    } finally {
      resolvePath.mockRestore();
    }
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`PASS data_dir: ${actual} (${root}/link/..) is writable`);
    expect(existsSync(join(actual, "holt.db"))).toBe(true);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("migrate opens holt.db in the resolved directory", async () => {
    const { root, actual, config } = withLinkedDataDir();
    expect((await run(["migrate"], { HOLT_CONFIG: config })).code).toBe(0);
    expect(existsSync(join(actual, "holt.db"))).toBe(true);
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it.each(["check", "migrate"])(
    "%s reports the resolved directory on an owner mismatch",
    async (command) => {
      const { actual, config } = withLinkedDataDir();
      const result = await run([command], { HOLT_CONFIG: config }, (process.geteuid?.() ?? 0) + 1);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`holt-admin ${command}: ${actual} is owned by uid`);
    },
  );

  it("start-up opens holt.db in the same directory check reports", async () => {
    const { root, actual, config } = withLinkedDataDir();
    const server = await startServer(loadConfig(config, {}), {
      env: {},
      logStream: createLogCapture().stream,
    });
    try {
      expect(existsSync(join(actual, "holt.db"))).toBe(true);
      expect(existsSync(join(root, "holt.db"))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
