import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { acquireSocketLock } from "../src/sockets.js";
import { fixtureTimeout } from "./child-helper.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

const VALID_TOML = (root: string): string => `
public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/run/web.sock"
agent_socket = "${root}/run/agent.sock"
`;

async function run(
  args: string[],
  env: NodeJS.ProcessEnv,
  options: { euid?: number; now?: Date } = {},
) {
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(args, {
    env,
    euid: options.euid,
    now: () => options.now ?? new Date("2026-12-24T15:30:00Z"),
    stdout: out.stream,
    stderr: err.stream,
  });
  return { code, stdout: out.text(), stderr: err.text() };
}

/** A data directory with a migrated holt.db and one marker row, and its config file. */
async function migratedRoot(): Promise<{ root: string; env: NodeJS.ProcessEnv }> {
  const root = makeTempDir();
  const config = join(root, "config.toml");
  writeFileSync(config, VALID_TOML(root));
  const env = { HOLT_CONFIG: config };
  expect((await run(["migrate"], env)).code).toBe(0);
  const db = new Database(join(root, "holt.db"));
  db.exec("CREATE TABLE marker (value TEXT)");
  db.prepare("INSERT INTO marker VALUES (?)").run("before");
  db.close();
  return { root, env };
}

function markers(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare("SELECT value FROM marker").all() as { value: string }[]).map(
      (row) => row.value,
    );
  } finally {
    db.close();
  }
}

function addMarker(root: string, value: string): void {
  const db = new Database(join(root, "holt.db"));
  db.prepare("INSERT INTO marker VALUES (?)").run(value);
  db.close();
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("holt-admin backup", () => {
  it("copies the database into backups/, 0600 in a 0700 folder, and prints only its path", async () => {
    const { root, env } = await migratedRoot();
    const result = await run(["backup"], env);
    const path = join(root, "backups", "holt-20261224T153000.000Z.db");
    expect(result).toEqual({ code: 0, stdout: `${path}\n`, stderr: "" });
    expect(mode(join(root, "backups"))).toBe(0o700);
    expect(mode(path)).toBe(0o600);
    expect(markers(path)).toEqual(["before"]);
    expect(readdirSync(join(root, "backups"))).toEqual(["holt-20261224T153000.000Z.db"]);
  });

  it("includes what is only in the write-ahead log of a database that is open", async () => {
    const { root, env } = await migratedRoot();
    const writer = new Database(join(root, "holt.db"));
    try {
      writer.pragma("wal_autocheckpoint = 0");
      writer.prepare("INSERT INTO marker VALUES (?)").run("in the log");
      const result = await run(["backup"], env);
      expect(result.code).toBe(0);
      expect(markers(result.stdout.trim())).toEqual(["before", "in the log"]);
    } finally {
      writer.close();
    }
  });

  it("keeps the newest seven and removes the older ones", async () => {
    const { root, env } = await migratedRoot();
    for (let day = 1; day <= 9; day++) {
      const now = new Date(`2026-12-${String(day).padStart(2, "0")}T03:00:00Z`);
      expect((await run(["backup"], env, { now })).code).toBe(0);
    }
    expect(readdirSync(join(root, "backups"))).toEqual(
      [3, 4, 5, 6, 7, 8, 9].map((day) => `holt-2026120${day}T030000.000Z.db`),
    );
  });

  it("leaves a backup of the same moment alone and keeps nothing half-written", async () => {
    const { root, env } = await migratedRoot();
    expect((await run(["backup"], env)).code).toBe(0);
    addMarker(root, "after");
    const again = await run(["backup"], env);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(readdirSync(join(root, "backups"))).toEqual(["holt-20261224T153000.000Z.db"]);
    expect(markers(join(root, "backups", "holt-20261224T153000.000Z.db"))).toEqual(["before"]);
  });

  it("removes what a backup that was cut off left behind", async () => {
    const { root, env } = await migratedRoot();
    mkdirSync(join(root, "backups"), { mode: 0o700 });
    writeFileSync(join(root, "backups", ".holt-0123abcd.tmp"), "half");
    writeFileSync(join(root, "backups", ".holt-0123abcd.tmp-journal"), "half");
    writeFileSync(join(root, "backups", "notes.txt"), "mine");
    expect((await run(["backup"], env)).code).toBe(0);
    expect(readdirSync(join(root, "backups")).sort()).toEqual([
      "holt-20261224T153000.000Z.db",
      "notes.txt",
    ]);
  });

  it("refuses when there is no database, and makes no folder", async () => {
    const root = makeTempDir();
    writeFileSync(join(root, "config.toml"), VALID_TOML(root));
    const result = await run(["backup"], { HOLT_CONFIG: join(root, "config.toml") });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("nothing to back up");
    expect(existsSync(join(root, "backups"))).toBe(false);
  });

  it("refuses root and a user who does not own data_dir", async () => {
    const { root, env } = await migratedRoot();
    const ownUid = process.geteuid?.() ?? 1000;
    for (const euid of [0, ownUid + 1]) {
      const result = await run(["backup"], env, { euid });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("sudo -u holt holt-admin backup");
    }
    expect(existsSync(join(root, "backups"))).toBe(false);
  });

  it("refuses a backups path that is not a folder", async () => {
    const { root, env } = await migratedRoot();
    writeFileSync(join(root, "backups"), "");
    const result = await run(["backup"], env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is not a directory");
  });
});

describe("holt-admin restore", () => {
  it("puts the backup in place, keeps the database it replaced, and records it", async () => {
    const { root, env } = await migratedRoot();
    const backup = (await run(["backup"], env)).stdout.trim();
    addMarker(root, "after");
    const later = new Date("2026-12-24T16:00:00Z");
    const result = await run(["restore", backup], env, { now: later });
    const previous = join(root, "backups", "holt-20261224T160000.000Z.db");
    expect(result).toEqual({
      code: 0,
      stdout: `restored ${backup}\nthe database it replaced is in ${previous}\n`,
      stderr: "",
    });
    expect(markers(join(root, "holt.db"))).toEqual(["before"]);
    expect(markers(previous)).toEqual(["before", "after"]);
    expect(mode(join(root, "holt.db"))).toBe(0o600);
    const db = new Database(join(root, "holt.db"), { readonly: true });
    const row = db
      .prepare("SELECT action, result, detail FROM audit ORDER BY id DESC LIMIT 1")
      .get() as { action: string; result: string; detail: string };
    db.close();
    expect(row).toMatchObject({ action: "admin.restore", result: "ok" });
    expect(JSON.parse(row.detail)).toMatchObject({
      file: "holt-20261224T153000.000Z.db",
      previous: "holt-20261224T160000.000Z.db",
    });
  });

  it("keeps what was only in the old write-ahead log in the replaced database's backup, not in the restored one", async () => {
    const { root, env } = await migratedRoot();
    const backup = (await run(["backup"], env)).stdout.trim();
    // A server killed with changes only in holt.db-wal.
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `const Database = require("better-sqlite3");
         const db = new Database(process.argv[1]);
         db.pragma("wal_autocheckpoint = 0");
         db.prepare("INSERT INTO marker VALUES ('only in the log')").run();
         process.kill(process.pid, "SIGKILL");`,
        join(root, "holt.db"),
      ],
      { cwd: new URL("..", import.meta.url), ...fixtureTimeout },
    );
    expect(child.signal).toBe("SIGKILL");
    expect(statSync(join(root, "holt.db-wal")).size).toBeGreaterThan(0);
    const result = await run(["restore", backup], env, { now: new Date("2026-12-24T16:00:00Z") });
    expect(result.code).toBe(0);
    expect(existsSync(join(root, "holt.db-wal"))).toBe(false);
    expect(markers(join(root, "holt.db"))).toEqual(["before"]);
    expect(markers(join(root, "backups", "holt-20261224T160000.000Z.db"))).toEqual([
      "before",
      "only in the log",
    ]);
  });

  it("refuses while the server holds its start-up lock, and changes nothing", async () => {
    const { root, env } = await migratedRoot();
    const backup = (await run(["backup"], env)).stdout.trim();
    addMarker(root, "after");
    mkdirSync(join(root, "run"));
    const lock = acquireSocketLock(join(root, "run", "web.sock"));
    try {
      const result = await run(["restore", backup], env, { now: new Date("2026-12-24T16:00:00Z") });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("holt is already running");
      expect(result.stderr).toContain("sudo systemctl stop holt");
    } finally {
      lock.release();
    }
    expect(markers(join(root, "holt.db"))).toEqual(["before", "after"]);
    expect(readdirSync(join(root, "backups"))).toEqual(["holt-20261224T153000.000Z.db"]);
  });

  it("refuses a file that is not a sound Holt database, and changes nothing", async () => {
    const { root, env } = await migratedRoot();
    const plain = join(root, "plain.db");
    const other = new Database(plain);
    other.exec("CREATE TABLE t (x)");
    other.close();
    const damaged = join(root, "damaged.db");
    writeFileSync(damaged, readFileSync(join(root, "holt.db")).subarray(0, 4096));
    const text = join(root, "text.db");
    writeFileSync(text, "not a database");
    for (const [file, message] of [
      [plain, "is not a Holt database"],
      [damaged, ""],
      [text, ""],
      [root, "is not a regular file"],
    ] as const) {
      const result = await run(["restore", file], env);
      expect(result.code, file).toBe(1);
      expect(result.stderr).toContain(message);
      expect(markers(join(root, "holt.db"))).toEqual(["before"]);
    }
    expect(existsSync(join(root, "backups"))).toBe(true);
    expect(readdirSync(join(root, "backups"))).toEqual([]);
  });

  it("needs exactly one file", async () => {
    for (const args of [["restore"], ["restore", ""], ["restore", "a", "b"]]) {
      expect((await run(args, {})).code).toBe(64);
    }
  });
});
