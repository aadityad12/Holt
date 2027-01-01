import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "../src/db.js";
import { canonicalItemKey } from "../src/dispatch/contract.js";
import { loadMigrations, migrate, schemaVersion } from "../src/migrate.js";
import {
  CHILD_TEST_TIMEOUT_MS,
  CLEANUP_MARGIN_MS,
  EXIT_TIMEOUT_MS,
  fixture,
  READY_TIMEOUT_MS,
  startChild,
  withDeadline,
  type Child,
} from "./child-helper.js";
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
      expect(db.pragma("cache_size", { simple: true })).toBe(-32000);
      expect(db.pragma("temp_store", { simple: true })).toBe(2); // MEMORY
      expect(db.pragma("mmap_size", { simple: true })).toBe(67108864);
    } finally {
      db.close();
    }
  });

  it("tightens the mode of an existing database file", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "holt.db"), "", { mode: 0o644 });
    // The mode given to writeFileSync is filtered by the umask.
    chmodSync(join(dir, "holt.db"), 0o644);
    openDatabase(dir).close();
    expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
  });

  it("clears special mode bits on an existing database file", () => {
    const path = join(makeTempDir(), "holt.db");
    writeFileSync(path, "");
    chmodSync(path, 0o7600);
    expect(statSync(path).mode & 0o7777).toBe(0o7600);
    openDatabase(join(path, "..")).close();
    expect(statSync(path).mode & 0o7777).toBe(0o600);
  });

  it("refuses a database path that is not a regular file", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "holt.db"));
    expect(() => openDatabase(dir)).toThrow(/not a regular file/);
  });

  it(
    "keeps the write lock when the same process reopens the database",
    async () => {
      const dir = makeTempDir();
      const db = openDatabase(dir);
      let child: Child | undefined;
      try {
        db.exec("CREATE TABLE writes (id INTEGER PRIMARY KEY); INSERT INTO writes VALUES (1)");
        db.exec("BEGIN IMMEDIATE; INSERT INTO writes VALUES (2)");
        openDatabase(dir).close();
        openDatabase(dir, { fileMustExist: true }).close();

        child = await startChild(
          fixture("db-writer-child.ts"),
          [join(dir, "holt.db")],
          true,
          "ready",
        );
        expect(await withDeadline(child.exited, EXIT_TIMEOUT_MS, "the writer did not exit")).toBe(
          0,
        );
        db.exec("COMMIT");
        expect(child.stdout()).toBe("ready\nSQLITE_BUSY\n");
        const reader = openDatabase(dir);
        try {
          expect(reader.prepare("SELECT id FROM writes ORDER BY id").all()).toEqual([
            { id: 1 },
            { id: 2 },
          ]);
        } finally {
          reader.close();
        }
      } finally {
        try {
          await child?.dispose();
        } finally {
          db.close();
        }
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});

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

  it("bounds the wait for child stdio to close after SIGKILL", async () => {
    const child = await startChild(
      script("console.log('ready'); setInterval(() => {}, 1000);"),
      [],
      false,
      "ready",
    );
    vi.useFakeTimers();
    try {
      const disposing = child.dispose();
      // Advance the reap deadline before Node delivers the child's close event.
      vi.advanceTimersByTime(CLEANUP_MARGIN_MS);
      await expect(disposing).rejects.toThrow("child did not close after SIGKILL");
    } finally {
      vi.useRealTimers();
      await child.dispose();
    }
  });

  it(
    "reports a signal death as a null exit code and disposes cleanly",
    async () => {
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
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});

describe("database start-up races", () => {
  it("the child time budget fits in the test timeout, so cleanup always runs inside the test", () => {
    // Ready, then exit, then cleanup: the sum must leave room before vitest gives up.
    expect(READY_TIMEOUT_MS + EXIT_TIMEOUT_MS + CLEANUP_MARGIN_MS).toBeLessThanOrEqual(
      CHILD_TEST_TIMEOUT_MS,
    );
  });

  it("withDeadline rejects early when the work never finishes, and passes results through", async () => {
    await expect(withDeadline(Promise.resolve(7), 1000, "late")).resolves.toBe(7);
    await expect(withDeadline(new Promise<void>(() => undefined), 50, "stuck")).rejects.toThrow(
      "stuck within 50 ms",
    );
  });

  it(
    "a child that never exits is killed and reaped by the cleanup after the deadline",
    async () => {
      const dir = makeTempDir();
      const hang = join(dir, "hang.js");
      writeFileSync(hang, "process.stdout.write('ready\\n'); setInterval(() => undefined, 1000);");
      const child = await startChild(hang, [], false, "ready");
      try {
        await expect(withDeadline(child.exited, 100, "no exit")).rejects.toThrow(/no exit within/);
      } finally {
        await child.dispose();
      }
      expect(await child.exited).toBeNull();
    },
    CHILD_TEST_TIMEOUT_MS,
  );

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

  it(
    "waits for a lock held by another process while switching to WAL (busy_timeout is set first)",
    async () => {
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
        expect(
          await withDeadline(holder.exited, EXIT_TIMEOUT_MS, "the lock holder did not exit"),
        ).toBe(0);
      } finally {
        await holder.dispose();
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "lets several processes initialise an empty data directory at the same moment",
    async () => {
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

        // A child that never exits must fail the test here, early enough for the
        // finally block to kill and reap every child before the vitest timeout.
        const codes = await withDeadline(
          Promise.all(children.map((child) => child.exited)),
          EXIT_TIMEOUT_MS,
          "the children did not all exit",
        );
        expect(codes).toEqual([0, 0, 0, 0]);
        for (const child of children) {
          expect(child.stdout()).toContain("opened wal");
          expect(child.stderr()).toBe("");
        }
        expect(statSync(join(dir, "holt.db")).mode & 0o777).toBe(0o600);
      } finally {
        await Promise.all(children.map((child) => child.dispose()));
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});

describe("migrations", () => {
  it("the migrations create schema_migrations, meta, the audit table and the sign-in tables", () => {
    const db = openDatabase(makeTempDir());
    try {
      const result = migrate(db);
      expect(result.applied).toEqual([
        "0001_init.sql",
        "0002_audit.sql",
        "0003_sign_in.sql",
        "0004_pending_actions.sql",
        "0005_nightly_dispatches.sql",
        "0006_workspaces.sql",
        "0007_pending_canonical_key.sql",
        "0008_sessions.sql",
        "0009_agent_events.sql",
        "0010_session_history.sql",
        "0011_chat_events.sql",
        "0012_approvals.sql",
        "0013_usage.sql",
        "0014_applier.sql",
        "0015_limits.sql",
        "0016_chat_models.sql",
        "0017_evaluations.sql",
        "0018_usage_push.sql",
        "0019_arena.sql",
        "0020_experiments.sql",
        "0021_general_chat.sql",
        "0022_chat_attachments.sql",
        "0023_inbox.sql",
        "0024_projects.sql",
        "0025_chat_permission.sql",
        "0026_applier_tracker.sql",
        "0027_chat_continue.sql",
        "0028_applier_latex.sql",
        "0029_chat_work.sql",
        "0030_unattended_work.sql",
        "0031_scout_pulls.sql",
        "0032_applier_selection.sql",
        "0033_gemini_provider.sql",
        "0034_applier_removed.sql",
        "0035_perf_indexes.sql",
        "0036_helpers.sql",
        "0037_chat_messages_read.sql",
        "0038_quota.sql",
        "0039_arena_measurement.sql",
        "0040_chat_review.sql",
        "0041_context_notes.sql",
      ]);
      expect(result.version).toBe(41);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all();
      // sqlite_sequence is SQLite's own table for the audit table's AUTOINCREMENT.
      expect(tables).toEqual([
        { name: "active_work" },
        { name: "agent_events" },
        { name: "agent_sessions" },
        { name: "applier_applications" },
        { name: "applier_cells" },
        { name: "applier_choice" },
        { name: "applier_columns" },
        { name: "applier_fit" },
        { name: "applier_instruction_files" },
        { name: "applier_messages" },
        { name: "applier_pdfs" },
        { name: "applier_profile" },
        { name: "applier_runs" },
        { name: "applier_sent" },
        { name: "applier_suggestions" },
        { name: "applier_templates" },
        { name: "applier_versions" },
        { name: "approvals" },
        { name: "arena_matches" },
        { name: "arena_runs" },
        { name: "arena_waiting" },
        { name: "audit" },
        { name: "chat_attachments" },
        { name: "chat_events" },
        { name: "chat_preferences" },
        { name: "chat_provider_models" },
        { name: "chat_queue" },
        { name: "chat_work" },
        { name: "context_notes" },
        { name: "experiment_arms" },
        { name: "experiment_assignments" },
        { name: "experiment_skips" },
        { name: "experiments" },
        { name: "inbox_items" },
        { name: "limit_alert_settings" },
        { name: "limit_alerts" },
        { name: "limit_repeats" },
        { name: "limit_snapshot_revisions" },
        { name: "limit_snapshots" },
        { name: "meta" },
        { name: "nightly_dispatches" },
        { name: "pairing_codes" },
        { name: "pending_actions" },
        { name: "plans" },
        { name: "pr_observations" },
        { name: "project_copies" },
        { name: "projects" },
        { name: "quota_apps" },
        { name: "quota_settings" },
        { name: "schema_migrations" },
        { name: "scout_pull_chats" },
        { name: "scout_pulls" },
        { name: "session_history" },
        { name: "session_outcomes" },
        { name: "session_tokens" },
        { name: "sessions" },
        { name: "sqlite_sequence" },
        { name: "unattended_settings" },
        { name: "usage_cursors" },
        { name: "usage_devices" },
        { name: "usage_events" },
        { name: "usage_revisions" },
        { name: "workspaces" },
      ]);
      // The limits page's cache relies on these triggers; a rebuilt table would drop them.
      const triggers = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .all();
      expect(triggers).toEqual(
        expect.arrayContaining([
          { name: "limit_snapshots_revision_delete" },
          { name: "limit_snapshots_revision_insert" },
          { name: "limit_snapshots_revision_update" },
          { name: "usage_events_revision_delete" },
          { name: "usage_events_revision_insert" },
          { name: "usage_events_revision_update" },
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("runs twice without error and applies nothing the second time", () => {
    const db = openDatabase(makeTempDir());
    try {
      expect(migrate(db).applied).toHaveLength(41);
      const second = migrate(db);
      expect(second.applied).toEqual([]);
      expect(second.version).toBe(41);
      expect(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get()).toEqual({ n: 41 });
    } finally {
      db.close();
    }
  });

  it("gives earlier pending actions one spelling of their item", () => {
    const dir = makeTempDir();
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    const shipped = loadMigrations();
    for (const { name, sql } of shipped.filter((migration) => migration.version < 7)) {
      writeFileSync(join(migrations, name), sql);
    }
    const db = openDatabase(dir);
    try {
      migrate(db, migrations);
      const insert = db.prepare(
        "INSERT INTO pending_actions (key, action, dispatched_at, status) VALUES (?, ?, 'x', ?)",
      );
      const keys = [
        "Owner/Repo#007",
        "o/r#0",
        "o/r#000",
        "o/r#100",
        "o/0r#010",
        "É/R#1",
        "no-number",
      ];
      for (const key of keys) insert.run(key, "later", "succeeded");
      // Two spellings of one item, both unfinished, which the new index forbids.
      insert.run("o/r#7", "pair", "dispatched");
      insert.run("O/R#07", "pair", "running");
      insert.run("O/R#007", "unpair", "dispatched");
      migrate(db);
      const rows = db
        .prepare("SELECT key, canonical_item_key AS item, status FROM pending_actions ORDER BY id")
        .all() as { key: string; item: string; status: string }[];
      expect(rows.map((row) => row.item)).toEqual([
        "owner/repo#7",
        "o/r#0",
        "o/r#0",
        "o/r#100",
        "o/0r#10",
        "É/r#1",
        "no-number",
        "o/r#7",
        "o/r#7",
        "o/r#7",
      ]);
      // The migration and the code agree.
      expect(rows.map((row) => row.item)).toEqual(rows.map((row) => canonicalItemKey(row.key)));
      expect(rows.slice(-3).map((row) => row.status)).toEqual([
        "dispatched",
        "timed_out",
        "timed_out",
      ]);
      for (const action of ["pair", "unpair"]) {
        expect(() =>
          db
            .prepare(
              "INSERT INTO pending_actions (key, canonical_item_key, action, dispatched_at, status) " +
                "VALUES ('o/r#0007', 'o/r#7', ?, 'x', 'dispatched')",
            )
            .run(action),
        ).toThrow(/UNIQUE/);
      }
      const planActive = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT 1 FROM pending_actions " +
            "WHERE canonical_item_key = ? AND status IN ('dispatched', 'running')",
        )
        .all("o/r#7") as Array<{ detail: string }>;
      expect(planActive.map((row) => row.detail).join(" ")).toContain(
        "idx_pending_actions_active_item",
      );
      const planTimedOut = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT MAX(finished_at) FROM pending_actions " +
            "WHERE canonical_item_key = ? AND action = ? AND id < ? " +
            "AND status = 'timed_out' AND run_id IS NULL",
        )
        .all("o/r#7", "pair", 99) as Array<{ detail: string }>;
      expect(planTimedOut.map((row) => row.detail).join(" ")).toContain(
        "idx_pending_actions_timed_out_unclaimed",
      );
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

it("keeps populated session data and foreign keys when enabling general chats", () => {
  const migrations = join(makeTempDir(), "migrations");
  mkdirSync(migrations);
  const shipped = loadMigrations();
  for (const migration of shipped.filter(({ version }) => version < 21)) {
    writeFileSync(join(migrations, migration.name), migration.sql);
  }
  const db = openDatabase(makeTempDir());
  try {
    expect(migrate(db, migrations).version).toBe(20);
    db.exec(`
      INSERT INTO agent_sessions (
        id, key, slug, repo, mode, provider, tmux_name, status, dir, briefing_dir,
        started_at, started_by, kind, model, effort, initial_prompt_sent, task_kind
      ) VALUES ('holt-00000001','a/b#1','a__b__1','a/b','draft','claude','holt-00000001',
        'running','/clone','/briefing','2026-01-01','owner','chat','sonnet','high',1,'bug');
      INSERT INTO session_history (session_id,key,repo,mode,provider,started_at,outcome_note,created_at)
        VALUES ('holt-00000001','a/b#1','a/b','draft','claude','2026-01-01','done','2026-01-02');
      INSERT INTO session_tokens VALUES ('holt-00000001', hex(zeroblob(32)), '2026-01-01', NULL);
      INSERT INTO agent_events (session_id,event,received_at) VALUES ('holt-00000001','Stop','2026-01-01');
      INSERT INTO chat_events VALUES ('holt-00000001',1,'2026-01-01','note','{"type":"note","text":"Start"}');
      INSERT INTO approvals (id,session_id,request_id,source,tool,summary,input_hash,status,created_at,expires_at)
        VALUES ('apr_000000000000000000000001','holt-00000001','1','chat','Edit','one file',
          'hash','pending','2026-01-01','2026-01-02');
      INSERT INTO usage_events (ts,provider,model,session_id,native_session_id,dedupe_id,input_tokens)
        VALUES (1,'claude','sonnet','holt-00000001','native','dedupe',3);
      INSERT INTO usage_cursors (session_id,updated_at) VALUES ('holt-00000001','2026-01-01');
      INSERT INTO session_outcomes (session_id,key,mode,context_mode,tests_result,pr_opened,pr_status)
        VALUES ('holt-00000001','a/b#1','draft','off','passed','no','unknown');
      INSERT INTO experiments VALUES (1,'Model comparison','model','bug',42,'running','2026-01-01',NULL);
      INSERT INTO experiment_arms VALUES (1,1,0,'claude','sonnet');
      INSERT INTO experiment_assignments VALUES (
        'holt-00000001',1,1,0,'claude','sonnet','high',0,'2026-01-01');
    `);
    const tables = [
      "agent_sessions",
      "session_history",
      "session_tokens",
      "agent_events",
      "chat_events",
      "approvals",
      "usage_events",
      "usage_cursors",
      "session_outcomes",
      "experiments",
      "experiment_arms",
      "experiment_assignments",
    ];
    const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).get());
    expect(migrate(db).applied).toEqual([
      "0021_general_chat.sql",
      "0022_chat_attachments.sql",
      "0023_inbox.sql",
      "0024_projects.sql",
      "0025_chat_permission.sql",
      "0026_applier_tracker.sql",
      "0027_chat_continue.sql",
      "0028_applier_latex.sql",
      "0029_chat_work.sql",
      "0030_unattended_work.sql",
      "0031_scout_pulls.sql",
      "0032_applier_selection.sql",
      "0033_gemini_provider.sql",
      "0034_applier_removed.sql",
      "0035_perf_indexes.sql",
      "0036_helpers.sql",
      "0037_chat_messages_read.sql",
      "0038_quota.sql",
      "0039_arena_measurement.sql",
      "0040_chat_review.sql",
      "0041_context_notes.sql",
    ]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const [index, table] of tables.entries()) {
      const original = before[index];
      if (original === undefined || original === null || typeof original !== "object") {
        throw new Error(`missing fixture for ${table}`);
      }
      expect(db.prepare(`SELECT * FROM ${table}`).get()).toMatchObject(original);
    }
    expect(() => db.exec("DELETE FROM agent_sessions WHERE id = 'holt-00000001'")).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => db.exec("UPDATE agent_sessions SET key = NULL")).toThrow(/CHECK/);
    const addChat = db.prepare(`
      INSERT INTO agent_sessions (
        id,title,start_request_id,mode,kind,provider,tmux_name,status,dir,started_at,started_by
      ) VALUES (?, 'General chat', ?, 'draft', 'chat', 'codex', ?, 'running',
        '/scratch/' || ?, '2026-01-01', 'owner')
    `);
    for (const id of ["holt-00000002", "holt-00000003"]) addChat.run(id, id, id, id);
  } finally {
    db.close();
  }
});

it("the Arena measurement migration keeps earlier runs and files their usage under Arena", () => {
  const migrations = join(makeTempDir(), "migrations");
  mkdirSync(migrations);
  for (const migration of loadMigrations().filter(({ version }) => version < 39)) {
    writeFileSync(join(migrations, migration.name), migration.sql);
  }
  const db = openDatabase(makeTempDir());
  try {
    migrate(db, migrations);
    db.exec(`
      INSERT INTO arena_matches (id, task_id, task_version, repeats, status, estimate_hash,
        created_at, started_at) VALUES ('m', 't', 'v', 1, 'completed', 'h', 'x', 'x');
      INSERT INTO arena_runs (id, match_id, task_id, task_version, recipe_id, recipe_version,
        provider_account, provider_accounts, repeat_number, schedule_order, status, session_id)
        VALUES ('r', 'm', 't', 'v', 'a', 1, 'codex', '["codex"]', 1, 0, 'finished', 'holt-0a0a0a0a');
      INSERT INTO usage_events (ts, provider, model, session_id, native_session_id, dedupe_id,
        service_tier, input_tokens, output_tokens) VALUES
        (1, 'codex', 'm', 'holt-0a0a0a0a', 'n', 'one', 'standard', 1, 1),
        (2, 'codex', 'm', 'holt-0b0b0b0b', 'n', 'two', 'standard', 1, 1);
    `);
    expect(migrate(db).applied).toEqual([
      "0039_arena_measurement.sql",
      "0040_chat_review.sql",
      "0041_context_notes.sql",
    ]);
    expect(db.prepare("SELECT app FROM usage_events ORDER BY ts").pluck().all()).toEqual([
      "arena",
      null,
    ]);
    expect(db.prepare("SELECT * FROM arena_runs").get()).toMatchObject({
      id: "r",
      cases_passed: null,
      lines_added: null,
      refusals: 0,
      has_evidence: 0,
    });
  } finally {
    db.close();
  }
});

describe("the projects migration", () => {
  /** A database as 0023 leaves it, holding `sql`, migrated to 0024. */
  function upgraded(sql: string, test: (db: Db, before: Map<string, unknown[]>) => void) {
    const migrations = join(makeTempDir(), "migrations");
    mkdirSync(migrations);
    for (const migration of loadMigrations().filter(({ version }) => version < 24)) {
      writeFileSync(join(migrations, migration.name), migration.sql);
    }
    const db = openDatabase(makeTempDir());
    try {
      expect(migrate(db, migrations).version).toBe(23);
      db.exec(sql);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .pluck()
        .all() as string[];
      const before = new Map(
        tables
          .filter((table) => table !== "schema_migrations")
          .map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]),
      );
      expect(migrate(db).applied).toEqual([
        "0024_projects.sql",
        "0025_chat_permission.sql",
        "0026_applier_tracker.sql",
        "0027_chat_continue.sql",
        "0028_applier_latex.sql",
        "0029_chat_work.sql",
        "0030_unattended_work.sql",
        "0031_scout_pulls.sql",
        "0032_applier_selection.sql",
        "0033_gemini_provider.sql",
        "0034_applier_removed.sql",
        "0035_perf_indexes.sql",
        "0036_helpers.sql",
        "0037_chat_messages_read.sql",
        "0038_quota.sql",
        "0039_arena_measurement.sql",
        "0040_chat_review.sql",
        "0041_context_notes.sql",
      ]);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      test(db, before);
    } finally {
      db.close();
    }
  }

  const ROOT = "/srv/agent/oss-contrib";
  const pick = (id: string, repo: string, status: string, mode = "draft") => `
    INSERT INTO agent_sessions (id,key,slug,repo,mode,provider,tmux_name,status,dir,briefing_dir,
      started_at,ended_at,end_reason,started_by,kind,model,effort,initial_prompt_sent,task_kind,
      initial_workspace_status)
    VALUES ('${id}','${repo}#${Number(id.slice(-2))}','slug-${id}','${repo}','${mode}','claude','${id}',
      '${status}','${ROOT}/${repo.replace("/", "__")}','/srv/agent/briefings/x','2026-01-0${id.slice(-1)}',
      ${status === "ended" ? "'2026-01-09','stopped'" : "NULL,NULL"},'owner:phone','chat','sonnet','high',
      1,'bug','{"branch":"main","dirty":false,"unpushed_branches":[]}');`;
  const workspace = (repo: string) => `
    INSERT INTO workspaces VALUES ('${repo}','${ROOT}/${repo.replace("/", "__")}','2025-12-01','2026-01-01');`;
  const REAL = `
    ${workspace("acme/widgets")}${workspace("other/tool")}
    ${pick("holt-00000001", "acme/widgets", "ended")}
    ${pick("holt-00000002", "Acme/Widgets", "running")}
    ${pick("holt-00000003", "gone/clone", "ended", "own")}
    ${pick("holt-00000004", "other/tool", "waiting", "pair")}
    INSERT INTO agent_sessions (id,title,start_request_id,pending_message,mode,kind,provider,tmux_name,
      status,dir,started_at,started_by)
    VALUES ('holt-00000005','Plan my week','req-5',NULL,'draft','chat','codex','holt-00000005','running',
      '/srv/agent/chat-workspaces/holt-00000005','2026-01-05','owner:phone'),
      ('holt-00000006','Not sent yet','req-6','hello','draft','chat','claude','holt-00000006','ended',
      '/srv/agent/chat-workspaces/holt-00000006','2026-01-06','owner:phone');
    INSERT INTO session_history (session_id,key,repo,mode,provider,started_at,outcome_note,created_at,
      tests_result,task_kind)
      VALUES ('holt-00000001','acme/widgets#1','acme/widgets','draft','claude','2026-01-01','cleaned up',
        '2026-01-02','passed','bug'),
        ('holt-00000003','gone/clone#3','gone/clone','own','claude','2026-01-03','cleaned up',
        '2026-01-04','unknown',NULL);
    INSERT INTO session_tokens VALUES ('holt-00000002', hex(zeroblob(32)), '2026-01-01', NULL);
    INSERT INTO agent_events (session_id,event,received_at) VALUES ('holt-00000002','Stop','2026-01-01');
    INSERT INTO chat_events VALUES
      ('holt-00000002',1,'2026-01-02','note','{"type":"note","text":"Started"}'),
      ('holt-00000005',1,'2026-01-05','user_message','{"type":"user_message","text":"hi"}');
    INSERT INTO approvals (id,session_id,request_id,source,tool,summary,input_hash,status,created_at,expires_at)
      VALUES ('apr_000000000000000000000001','holt-00000002','1','chat','Bash','make test','hash','pending',
        '2026-01-02','2026-01-03');
    INSERT INTO usage_events (ts,provider,model,session_id,native_session_id,dedupe_id,input_tokens)
      VALUES (1,'claude','sonnet','holt-00000001','n1','d1',3),(2,'codex','gpt','holt-00000005','n2','d2',4);
    INSERT INTO usage_cursors (session_id,updated_at) VALUES ('holt-00000002','2026-01-02');
    INSERT INTO session_outcomes (session_id,key,mode,context_mode,tests_result,pr_opened,pr_status)
      VALUES ('holt-00000001','acme/widgets#1','draft','off','passed','no','unknown');
    INSERT INTO experiments VALUES (1,'Model comparison','model','bug',42,'running','2026-01-01',NULL);
    INSERT INTO experiment_arms VALUES (1,1,0,'claude','sonnet');
    INSERT INTO experiment_assignments VALUES ('holt-00000002',1,1,0,'claude','sonnet','high',0,'2026-01-01');
    INSERT INTO chat_attachments (id,session_id,status,original_name,stored_name,media_type,kind,size_bytes,
      sha256,created_at)
      VALUES ('att_000000000000000000000001','holt-00000005','stored','notes.txt',
        'att_000000000000000000000001.txt','text/plain','text',5,'x','2026-01-05');
    INSERT INTO active_work VALUES
      ('acme/widgets','acme/widgets#2','holt-00000002','active','2026-01-02',NULL),
      ('other/tool','other/tool#4','holt-00000004','active','2026-01-04',NULL),
      ('held/pair','held/pair#9','holt-00000009','reserved','2026-01-05','7');`;

  it("keeps every row and gives each repository a project where its clone is", () => {
    upgraded(REAL, (db, before) => {
      for (const [table, rows] of before) {
        const after = db.prepare(`SELECT * FROM ${table}`).all();
        expect(after, table).toHaveLength(rows.length);
        for (const row of rows) {
          expect(after, table).toContainEqual(expect.objectContaining(row as object));
        }
      }
      expect(
        db
          .prepare("SELECT name, repo, dir, created_at, removed_at FROM projects ORDER BY repo")
          .all(),
      ).toEqual([
        {
          name: "acme/widgets",
          repo: "acme/widgets",
          dir: `${ROOT}/acme__widgets`,
          created_at: "2025-12-01",
          removed_at: null,
        },
        // No clone record, but its sessions had one.
        {
          name: "gone/clone",
          repo: "gone/clone",
          dir: `${ROOT}/gone__clone`,
          created_at: "2026-01-03",
          removed_at: null,
        },
        {
          name: "other/tool",
          repo: "other/tool",
          dir: `${ROOT}/other__tool`,
          created_at: "2025-12-01",
          removed_at: null,
        },
      ]);
      expect(
        db
          .prepare(
            "SELECT s.id, p.repo FROM agent_sessions s LEFT JOIN projects p ON p.id = s.project_id ORDER BY s.id",
          )
          .all(),
      ).toEqual([
        { id: "holt-00000001", repo: "acme/widgets" },
        { id: "holt-00000002", repo: "acme/widgets" },
        { id: "holt-00000003", repo: "gone/clone" },
        { id: "holt-00000004", repo: "other/tool" },
        { id: "holt-00000005", repo: null },
        { id: "holt-00000006", repo: null },
      ]);
      expect(db.prepare("SELECT repo, dir FROM active_work ORDER BY repo").all()).toEqual([
        { repo: "acme/widgets", dir: `${ROOT}/Acme__Widgets` },
        { repo: "held/pair", dir: `${ROOT}/held__pair` },
        { repo: "other/tool", dir: `${ROOT}/other__tool` },
      ]);
    });
  });

  it("lets the database refuse a second active session in one folder, and only that", () => {
    upgraded(REAL, (db) => {
      const project = db
        .prepare("SELECT id FROM projects WHERE repo = 'acme/widgets'")
        .pluck()
        .get();
      const add = db.prepare(
        `INSERT INTO agent_sessions (id,title,start_request_id,mode,kind,provider,tmux_name,status,dir,
          started_at,started_by,project_id)
         VALUES (?, 'Chat', ?, ?, 'chat', 'claude', ?, ?, ?, '2026-01-07', 'owner', ?)`,
      );
      const chat = (id: string, dir: string, status = "running", mode = "draft", of = project) =>
        add.run(id, id, mode, id, status, dir, of);
      expect(() => chat("holt-0000000a", `${ROOT}/ACME__widgets`)).toThrow(/UNIQUE/);
      chat("holt-0000000b", `${ROOT}/acme__widgets`, "ended");
      // A copy of the same project, in the project's stricter mode.
      chat("holt-0000000c", `${ROOT}/copy-0000000c`, "running", "own");
      expect(() => chat("holt-0000000d", `${ROOT}/copy-0000000c`, "starting")).toThrow(/UNIQUE/);
      expect(() =>
        chat("holt-0000000e", "/srv/agent/chat-workspaces/holt-0000000e", "running", "own", null),
      ).toThrow(/CHECK/);
      expect(() => chat("holt-0000000f", "/x", "running", "draft", "project-ffffffff")).toThrow(
        /FOREIGN KEY/,
      );
    });
  });

  it("does not fail for two repositories that share a folder name", () => {
    const sessions =
      pick("holt-00000001", "a__b/c", "ended") + pick("holt-00000002", "a/b__c", "ended");
    upgraded(sessions, (db) => {
      expect(db.prepare("SELECT repo FROM projects").all()).toEqual([{ repo: "a__b/c" }]);
      expect(
        db.prepare("SELECT project_id IS NULL AS n FROM agent_sessions ORDER BY id").all(),
      ).toEqual([{ n: 0 }, { n: 1 }]);
    });
  });

  it("works on a database with nothing in it", () => {
    upgraded("", (db) => {
      expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
    });
  });
});
