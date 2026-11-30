import { spawn } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db.js";
import { loadMigrations, migrate, schemaVersion } from "../src/migrate.js";
import { makeTempDir } from "./helpers.js";

describe("database", () => {
  it("creates holt.db with mode 0600 whatever the umask, with the Holt pragmas", () => {
    const dir = makeTempDir();
    const previous = process.umask(0);
    let db;
    try {
      db = openDatabase(dir);
      migrate(db);
      db.prepare("INSERT INTO meta (key, value) VALUES ('a', 'b')").run();
    } finally {
      process.umask(previous);
    }
    try {
      expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
      // SQLite gives the WAL files the mode of the main file.
      expect(statSync(join(dir, "holt.db-wal")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "holt.db-shm")).mode & 0o777).toBe(0o600);

      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("synchronous", { simple: true })).toBe(1); // NORMAL
    } finally {
      db.close();
    }
  });

  it("tightens the mode of an existing database file", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "holt.db"), "", { mode: 0o644 });
    openDatabase(dir).close();
    expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
  });

  it("refuses a database path that is not a regular file", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "holt.db"));
    expect(() => openDatabase(dir)).toThrow(/not a regular file/);
  });
});

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** A child process with stdout lines and its exit status. */
function startChild(script: string, args: string[], withTsx: boolean) {
  const child = spawn(
    process.execPath,
    [...(withTsx ? ["--import", "tsx"] : []), script, ...args],
    {
      env: { PATH: process.env["PATH"] ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  const waiters: (() => void)[] = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    for (const wake of waiters.splice(0)) {
      wake();
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      resolve(code);
    });
  });
  const waitForOutput = async (text: string): Promise<void> => {
    while (!stdout.includes(text)) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        void exited.then(() => {
          resolve();
        });
      });
      if (!stdout.includes(text) && child.exitCode !== null) {
        throw new Error(`child exited before printing ${text}: ${stderr}`);
      }
    }
  };
  return { stdout: () => stdout, stderr: () => stderr, exited, waitForOutput };
}

describe("database start-up races", () => {
  it("sets busy_timeout before it switches to WAL", () => {
    const pragma = vi.spyOn(Database.prototype, "pragma");
    try {
      openDatabase(makeTempDir()).close();
      const order = pragma.mock.calls.map(([text]) => String(text).split(" ")[0]);
      expect(order.indexOf("busy_timeout")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("busy_timeout")).toBeLessThan(order.indexOf("journal_mode"));
    } finally {
      pragma.mockRestore();
    }
  });

  it("waits for a lock held by another process while switching to WAL (busy_timeout is set first)", async () => {
    const dir = makeTempDir();
    const path = join(dir, "holt.db");
    writeFileSync(path, "", { mode: 0o600 });
    const holder = startChild(fixture("lock-child.ts"), [path, "600"], true);
    await holder.waitForOutput("locked");

    // Blocks until the other process commits. Without a busy timeout this
    // would throw SQLITE_BUSY at once.
    const started = Date.now();
    const db = openDatabase(dir);
    try {
      expect(Date.now() - started).toBeGreaterThanOrEqual(200);
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    } finally {
      db.close();
    }
    expect(await holder.exited).toBe(0);
  });

  it("lets several processes initialise an empty data directory at the same moment", async () => {
    const dir = makeTempDir();
    const go = join(makeTempDir(), "go");
    const children = Array.from({ length: 4 }, () =>
      startChild(fixture("db-child.ts"), [dir, go], true),
    );
    await Promise.all(children.map((child) => child.waitForOutput("ready")));
    writeFileSync(go, "");

    const codes = await Promise.all(children.map((child) => child.exited));
    expect(codes).toEqual([0, 0, 0, 0]);
    for (const child of children) {
      expect(child.stdout()).toContain("opened wal");
      expect(child.stderr()).toBe("");
    }
    expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
  }, 30_000);
});

describe("migrations", () => {
  it("first migration creates only schema_migrations and meta", () => {
    const db = openDatabase(makeTempDir());
    try {
      const result = migrate(db);
      expect(result.applied).toEqual(["0001_init.sql"]);
      expect(result.version).toBe(1);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all();
      expect(tables).toEqual([{ name: "meta" }, { name: "schema_migrations" }]);
    } finally {
      db.close();
    }
  });

  it("runs twice without error and applies nothing the second time", () => {
    const db = openDatabase(makeTempDir());
    try {
      expect(migrate(db).applied).toHaveLength(1);
      const second = migrate(db);
      expect(second.applied).toEqual([]);
      expect(second.version).toBe(1);
      expect(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("applies only the new migration when one is added", () => {
    const dir = makeTempDir();
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(
      join(migrations, "0001_a.sql"),
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
    );
    const db = openDatabase(dir);
    try {
      expect(migrate(db, migrations).applied).toEqual(["0001_a.sql"]);
      writeFileSync(join(migrations, "0002_b.sql"), "CREATE TABLE b (id INTEGER PRIMARY KEY);");
      expect(migrate(db, migrations).applied).toEqual(["0002_b.sql"]);
      expect(schemaVersion(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it("rolls back a migration that fails and records nothing for it", () => {
    const dir = makeTempDir();
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(
      join(migrations, "0001_a.sql"),
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
    );
    writeFileSync(
      join(migrations, "0002_bad.sql"),
      "CREATE TABLE half (id INTEGER); SELECT * FROM missing_table;",
    );
    const db = openDatabase(dir);
    try {
      expect(() => migrate(db, migrations)).toThrow(/missing_table/);
      expect(schemaVersion(db)).toBe(1);
      const half = db.prepare("SELECT name FROM sqlite_master WHERE name = 'half'").get();
      expect(half).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("refuses a database that is newer than this build", () => {
    const dir = makeTempDir();
    const db = openDatabase(dir);
    try {
      migrate(db);
      db.prepare("INSERT INTO schema_migrations VALUES (99, '0099_future.sql', 'now')").run();
      expect(() => migrate(db)).toThrow(/migration 99 that this build does not know about/);
    } finally {
      db.close();
    }
  });

  it("rejects badly named and duplicate migration files", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "init.sql"), "SELECT 1;");
    expect(() => loadMigrations(dir)).toThrow(/must look like 0001_name\.sql/);

    const dup = makeTempDir();
    writeFileSync(join(dup, "0001_a.sql"), "SELECT 1;");
    writeFileSync(join(dup, "0001_b.sql"), "SELECT 1;");
    expect(() => loadMigrations(dup)).toThrow(/share version 1/);
  });
});
