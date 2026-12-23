import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./db.js";

/** server/migrations, found from both src/ (dev, tests) and dist/ (built). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

const MIGRATION_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface MigrationResult {
  /** Names of the migrations applied by this call, in order. */
  applied: string[];
  /** The schema version after this call. */
  version: number;
}

export function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".sql")) {
      continue;
    }
    const match = MIGRATION_NAME.exec(file);
    if (match === null) {
      throw new Error(`migration file name must look like 0001_name.sql: ${file}`);
    }
    const version = Number(match[1]);
    if (migrations.some((m) => m.version === version)) {
      throw new Error(`two migrations share version ${version}`);
    }
    migrations.push({
      version,
      name: file,
      sql: readFileSync(join(dir, file), "utf8"),
    });
  }
  return migrations;
}

function hasMigrationTable(db: Db): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("schema_migrations");
  return row !== undefined;
}

function appliedVersions(db: Db): Set<number> {
  if (!hasMigrationTable(db)) {
    return new Set();
  }
  const rows = db.prepare("SELECT version FROM schema_migrations").all() as {
    version: number;
  }[];
  return new Set(rows.map((row) => row.version));
}

/** The highest applied migration version, or 0 for an empty database. */
export function schemaVersion(db: Db): number {
  const versions = [...appliedVersions(db)];
  return versions.length === 0 ? 0 : Math.max(...versions);
}

/**
 * Applies every migration not yet recorded in schema_migrations. Each runs in
 * its own write transaction together with its bookkeeping row, so a failure
 * leaves no half-applied migration. Safe to run any number of times, also from
 * two processes at once (the second waits on the write lock, then sees the
 * first one's rows and skips them).
 */
export function migrate(db: Db, dir: string = DEFAULT_MIGRATIONS_DIR): MigrationResult {
  const migrations = loadMigrations(dir);
  const known = new Set(migrations.map((m) => m.version));
  for (const version of appliedVersions(db)) {
    if (!known.has(version)) {
      throw new Error(
        `the database has migration ${version} that this build does not know about; ` +
          "refusing to run against a newer schema",
      );
    }
  }

  const applied: string[] = [];
  const apply = db.transaction((migration: Migration): boolean => {
    if (appliedVersions(db).has(migration.version)) {
      return false;
    }
    if (migration.version < schemaVersion(db)) {
      throw new Error(`migration ${migration.name} is older than the applied schema version`);
    }
    db.exec(migration.sql);
    if (
      migration.sql.includes("-- foreign-keys-off") &&
      db.prepare("PRAGMA foreign_key_check").get() !== undefined
    ) {
      throw new Error(`migration ${migration.name} violates foreign keys`);
    }
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
      migration.version,
      migration.name,
      new Date().toISOString(),
    );
    return true;
  });

  for (const migration of migrations) {
    const rebuild = migration.sql.includes("-- foreign-keys-off");
    const foreignKeys = rebuild && db.pragma("foreign_keys", { simple: true }) === 1;
    if (foreignKeys) db.pragma("foreign_keys = OFF");
    try {
      if (apply.immediate(migration)) applied.push(migration.name);
    } finally {
      if (foreignKeys) db.pragma("foreign_keys = ON");
    }
  }
  return { applied, version: schemaVersion(db) };
}
