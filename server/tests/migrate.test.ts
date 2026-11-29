import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
