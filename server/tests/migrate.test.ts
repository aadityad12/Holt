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

/** How long a child may take to print its ready line. Includes starting tsx. */
const READY_TIMEOUT_MS = 20_000;

interface Child {
  stdout: () => string;
  stderr: () => string;
  /** The exit code. null when the child was killed by a signal. */
  exited: Promise<number | null>;
  waitForOutput: (text: string) => Promise<void>;
  /** Kills the child if it still runs, and waits until it is gone. */
  dispose: () => Promise<void>;
}

/**
 * Starts a child process and resolves once it printed `readyText`. Rejects if
 * the child cannot be spawned, exits (or is killed by a signal) before that,
 * or takes longer than READY_TIMEOUT_MS. A child that failed to become ready
 * is killed and reaped before the rejection.
 */
async function startChild(
  script: string,
  args: string[],
  withTsx: boolean,
  readyText: string,
  readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<Child> {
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
  let spawnError: Error | undefined;
  let finished = false;
  const waiters: (() => void)[] = [];
  const wakeAll = (): void => {
    for (const wake of waiters.splice(0)) {
      wake();
    }
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    wakeAll();
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve) => {
    // "close" fires after exit and after stdio has drained. It fires with a
    // null code when a signal ended the child, and after a failed spawn.
    child.on("close", (code) => {
      finished = true;
      wakeAll();
      resolve(code);
    });
    child.on("error", (error) => {
      spawnError = error;
      finished = true;
      wakeAll();
      resolve(null);
    });
  });

  const waitForOutput = async (text: string): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs;
    while (!stdout.includes(text)) {
      if (spawnError !== undefined) {
        throw new Error(`child could not start: ${spawnError.message}`);
      }
      if (finished) {
        throw new Error(`child exited before printing ${text}: ${stderr}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`child did not print ${text} within ${readyTimeoutMs} ms: ${stderr}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  const dispose = async (): Promise<void> => {
    if (!finished) {
      child.kill("SIGKILL");
    }
    await exited;
  };

  const handle: Child = {
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    waitForOutput,
    dispose,
  };
  try {
    await waitForOutput(readyText);
  } catch (error) {
    await dispose();
    throw error;
  }
  return handle;
}

describe("test child helper", () => {
  function script(body: string): string {
    const path = join(makeTempDir(), "child.js");
    writeFileSync(path, body);
    return path;
  }

  it("rejects when the child exits before it is ready", async () => {
    await expect(
      startChild(script("process.stderr.write('bad start'); process.exit(4);"), [], false, "ready"),
    ).rejects.toThrow(/exited before printing ready: bad start/);
  });

  it("rejects, and does not loop, when a signal ends the child before it is ready", async () => {
    await expect(
      startChild(script("process.kill(process.pid, 'SIGKILL');"), [], false, "ready"),
    ).rejects.toThrow(/exited before printing ready/);
  });

  it("rejects after the deadline and kills a child that never becomes ready", async () => {
    const started = Date.now();
    await expect(
      startChild(script("setTimeout(() => undefined, 60000);"), [], false, "ready", 300),
    ).rejects.toThrow(/did not print ready within 300 ms/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("reports a signal death as a null exit code and disposes cleanly", async () => {
    const child = await startChild(
      script("process.stdout.write('ready\\n'); setTimeout(() => undefined, 60000);"),
      [],
      false,
      "ready",
    );
    await child.dispose();
    expect(await child.exited).toBeNull();
    // Disposing again is harmless.
    await child.dispose();
  });
});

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

  /** Makes the first `failures` journal_mode pragmas throw an error with `code`. */
  function failJournalMode(code: string, failures: number) {
    const original = Database.prototype.pragma;
    let remaining = failures;
    let attempts = 0;
    const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (
      this: Database.Database,
      ...args: Parameters<typeof original>
    ) {
      if (String(args[0]).startsWith("journal_mode")) {
        attempts += 1;
        if (remaining > 0) {
          remaining -= 1;
          throw Object.assign(new Error("database is locked"), { code });
        }
      }
      return original.apply(this, args);
    });
    return { spy, attempts: () => attempts };
  }

  it.each(["SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_SNAPSHOT"])(
    "retries the WAL switch when SQLite reports %s",
    (code) => {
      const stub = failJournalMode(code, 2);
      try {
        const db = openDatabase(makeTempDir());
        db.close();
        expect(stub.attempts()).toBe(3);
      } finally {
        stub.spy.mockRestore();
      }
    },
  );

  it.each(["SQLITE_IOERR", "SQLITE_BUSYNESS", "EBUSY"])(
    "does not retry the WAL switch for %s",
    (code) => {
      const stub = failJournalMode(code, 1);
      try {
        expect(() => openDatabase(makeTempDir())).toThrow(/database is locked/);
        expect(stub.attempts()).toBe(1);
      } finally {
        stub.spy.mockRestore();
      }
    },
  );

  it("waits for a lock held by another process while switching to WAL (busy_timeout is set first)", async () => {
    const dir = makeTempDir();
    const path = join(dir, "holt.db");
    writeFileSync(path, "", { mode: 0o600 });
    const holder = await startChild(fixture("lock-child.ts"), [path, "600"], true, "locked");
    try {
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
    } finally {
      await holder.dispose();
    }
  });

  it("lets several processes initialise an empty data directory at the same moment", async () => {
    const dir = makeTempDir();
    const go = join(makeTempDir(), "go");
    const children: Child[] = [];
    try {
      const started = await Promise.allSettled(
        Array.from({ length: 4 }, async () => {
          children.push(await startChild(fixture("db-child.ts"), [dir, go], true, "ready"));
        }),
      );
      for (const result of started) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
      writeFileSync(go, "");

      const codes = await Promise.all(children.map((child) => child.exited));
      expect(codes).toEqual([0, 0, 0, 0]);
      for (const child of children) {
        expect(child.stdout()).toContain("opened wal");
        expect(child.stderr()).toBe("");
      }
      expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
    } finally {
      await Promise.all(children.map((child) => child.dispose()));
    }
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
