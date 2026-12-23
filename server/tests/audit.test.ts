import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import Database, * as sqlite from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  buildDetail,
  createAudit,
  DETAIL_KEYS,
  fitDetail,
  GENESIS_HASH,
  MAX_DETAIL_BYTES,
  NEVER_STORED_KEYS,
  rowHash,
  textFingerprint,
  verifyAuditChain,
  type AuditEntry,
  type AuditRow,
} from "../src/audit.js";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import * as database from "../src/db.js";
import { openDatabase, type Db } from "../src/db.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { startServer } from "../src/runtime.js";
import {
  CHILD_TEST_TIMEOUT_MS,
  EXIT_TIMEOUT_MS,
  fixture,
  startChild,
  withDeadline,
  type Child,
} from "./child-helper.js";
import { createLogCapture, makeTempDir } from "./helpers.js";

// Expose a configurable constructor so tests can inspect file permissions
// immediately before the native SQLite open.
vi.mock("better-sqlite3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("better-sqlite3")>()),
}));

/**
 * Token-shaped values, built at run time so that no source file contains a
 * string that looks like a real credential.
 */
const tokenLike = (prefix: string): string => `${prefix}_${"Q7x".repeat(10)}`;
const TOKENS = [
  tokenLike(["github", "pat"].join("_")),
  tokenLike("ghp"),
  tokenLike("gho"),
  tokenLike("ghs"),
  tokenLike("ghu"),
  tokenLike("ghr"),
  tokenLike("tk"),
];

const FIXED_TIME = new Date("2026-11-29T08:15:30.123Z");

function migratedDb(dir = makeTempDir()): Db {
  const db = openDatabase(dir);
  migrate(db);
  return db;
}

function auditFor(db: Db, capture = createLogCapture()) {
  return createAudit({ db, logger: createLogger("info", capture.stream), now: () => FIXED_TIME });
}

function rows(db: Db): AuditRow[] {
  return db.prepare("SELECT * FROM audit ORDER BY id").all() as AuditRow[];
}

const ENTRY: AuditEntry = { actor: "system", action: "server.start", result: "ok" };

describe("the audit table is append-only", () => {
  function withRow(): Db {
    const db = migratedDb();
    expect(auditFor(db)({ ...ENTRY, result: "error" }).ok).toBe(true);
    return db;
  }

  it("refuses UPDATE with the trigger error", () => {
    const db = withRow();
    try {
      expect(() => db.prepare("UPDATE audit SET result = 'ok'").run()).toThrow(
        "audit is append-only: UPDATE is not allowed",
      );
      expect(rows(db)[0]?.result).toBe("error");
    } finally {
      db.close();
    }
  });

  it("refuses DELETE with the trigger error", () => {
    const db = withRow();
    try {
      expect(() => db.prepare("DELETE FROM audit").run()).toThrow(
        "audit is append-only: DELETE is not allowed",
      );
      expect(rows(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("refuses INSERT OR REPLACE over an existing row, and an UPSERT", () => {
    const db = withRow();
    try {
      const [row] = rows(db);
      expect(() =>
        db
          .prepare(
            "INSERT OR REPLACE INTO audit (id, ts, actor, peer, action, target, result, detail, prev_hash, hash) " +
              "VALUES (1, 'x', 'x', '', 'x.y', '', 'ok', '{}', ?, ?)",
          )
          .run(GENESIS_HASH, "f".repeat(64)),
      ).toThrow("audit is append-only: replacing a row is not allowed");
      expect(() =>
        db
          .prepare(
            "INSERT INTO audit (id, ts, actor, peer, action, target, result, detail, prev_hash, hash) " +
              "VALUES (1, 'x', 'x', '', 'x.y', '', 'ok', '{}', ?, ?) " +
              "ON CONFLICT (id) DO UPDATE SET result = 'ok'",
          )
          .run(GENESIS_HASH, "e".repeat(64)),
      ).toThrow(/append-only/);
      expect(rows(db)).toEqual([row]);
    } finally {
      db.close();
    }
  });

  it("refuses a detail that is not JSON or is longer than 1024 bytes", () => {
    const db = migratedDb();
    try {
      const insert = db.prepare(
        "INSERT INTO audit (ts, actor, peer, action, target, result, detail, prev_hash, hash) " +
          "VALUES ('x', 'x', '', 'x.y', '', 'ok', ?, ?, ?)",
      );
      expect(() => insert.run("not json", GENESIS_HASH, "a".repeat(64))).toThrow(/CHECK/);
      const big = JSON.stringify({ v: "x".repeat(MAX_DETAIL_BYTES) });
      expect(() => insert.run(big, GENESIS_HASH, "b".repeat(64))).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });
});

describe("the hash chain", () => {
  it("chains each row to the one before, starting from 64 zeros, over the documented canonical JSON", () => {
    const db = migratedDb();
    try {
      const audit = auditFor(db);
      expect(audit({ ...ENTRY, detail: { version: "1.2.3" } })).toEqual({ ok: true, id: 1 });
      expect(
        audit({
          actor: "admin:holt",
          action: "admin.migrate",
          result: "refused",
          peer: "p",
          target: "t",
        }),
      ).toEqual({ ok: true, id: 2 });
      const [first, second] = rows(db);
      expect(first?.prev_hash).toBe("0".repeat(64));
      expect(first?.ts).toBe("2026-11-29T08:15:30.123Z");
      // Written out by hand, exactly as docs/operations.md describes it.
      const canonical =
        '{"id":1,"ts":"2026-11-29T08:15:30.123Z","actor":"system","peer":"","action":"server.start",' +
        '"target":"","result":"ok","detail":"{\\"version\\":\\"1.2.3\\"}"}';
      const expected = createHash("sha256")
        .update("0".repeat(64) + canonical)
        .digest("hex");
      expect(first?.hash).toBe(expected);
      expect(second?.prev_hash).toBe(first?.hash);
      expect(verifyAuditChain(db)).toEqual({ ok: true, rows: 2 });
    } finally {
      db.close();
    }
  });

  it("uses the real clock in UTC with milliseconds by default", () => {
    const db = migratedDb();
    try {
      createAudit({ db, logger: createLogger("info", createLogCapture().stream) })(ENTRY);
      expect(rows(db)[0]?.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    } finally {
      db.close();
    }
  });

  it("stores text so that it still verifies: lone surrogates and control characters are replaced", () => {
    const db = migratedDb();
    try {
      const audit = auditFor(db);
      expect(audit({ ...ENTRY, target: "a\uD800b\u0000c\nd\uDC00", actor: "x\u007fy" }).ok).toBe(
        true,
      );
      expect(rows(db)[0]).toMatchObject({
        target: "a\uFFFDb\uFFFDc\uFFFDd\uFFFD",
        actor: "x\uFFFDy",
      });
      expect(verifyAuditChain(db)).toEqual({ ok: true, rows: 1 });
    } finally {
      db.close();
    }
  });

  it("cuts long text fields with a marker", () => {
    const db = migratedDb();
    try {
      auditFor(db)({ ...ENTRY, target: "t".repeat(2000), actor: "a".repeat(2000) });
      const [row] = rows(db);
      expect(Array.from(row?.target ?? "")).toHaveLength(500);
      expect(row?.target.endsWith("…")).toBe(true);
      expect(Array.from(row?.actor ?? "")).toHaveLength(200);
    } finally {
      db.close();
    }
  });

  it(
    "prints the diagnostic reason when a child cannot write an audit row",
    async () => {
      const dir = makeTempDir(); // No audit table.
      const child = await startChild(
        fixture("audit-child.ts"),
        [dir, dir, "1", "a"],
        true,
        "ready",
      );
      try {
        expect(await withDeadline(child.exited, EXIT_TIMEOUT_MS, "the child did not exit")).toBe(0);
        expect(child.stdout()).toContain("appended 0");
        expect(child.stderr()).toBe("audit-child: SQLITE_ERROR\n");
      } finally {
        await child.dispose();
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it(
    "does not fork when two processes append at the same moment",
    async () => {
      const dir = makeTempDir();
      migratedDb(dir).close();
      const go = join(makeTempDir(), "go");
      const children: Child[] = [];
      try {
        const started = await Promise.allSettled(
          ["a", "b", "c"].map(async (label) => {
            children.push(
              await startChild(fixture("audit-child.ts"), [dir, go, "40", label], true, "ready"),
            );
          }),
        );
        for (const result of started) {
          if (result.status === "rejected") {
            throw result.reason;
          }
        }
        writeFileSync(go, "");
        const codes = await withDeadline(
          Promise.all(children.map((child) => child.exited)),
          EXIT_TIMEOUT_MS,
          "the children did not all exit",
        );
        expect(codes).toEqual([0, 0, 0]);
        for (const child of children) {
          expect(child.stderr()).toBe("");
          expect(child.stdout()).toContain("appended 40");
        }
        const db = openDatabase(dir);
        try {
          expect(verifyAuditChain(db)).toEqual({ ok: true, rows: 120 });
        } finally {
          db.close();
        }
      } finally {
        await Promise.all(children.map((child) => child.dispose()));
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});

describe("detail", () => {
  it("is cut to at most 1024 bytes with a marker, and stays valid JSON", () => {
    for (const filler of ["x", "é", '"\\', "😀"]) {
      const detail = buildDetail("server.start", { version: filler.repeat(2000) });
      expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(MAX_DETAIL_BYTES);
      const parsed = JSON.parse(detail) as { _truncated: boolean; _bytes: number; _head: string };
      expect(parsed._truncated).toBe(true);
      expect(parsed._bytes).toBeGreaterThan(MAX_DETAIL_BYTES);
      expect(parsed._head.startsWith('{"version":"')).toBe(true);
      // Nearly all of the room is used.
      expect(Buffer.byteLength(detail)).toBeGreaterThan(MAX_DETAIL_BYTES - 8);
    }
  });

  it("keeps a detail that fits as it is", () => {
    const json = JSON.stringify({ version: "x".repeat(MAX_DETAIL_BYTES - 14) });
    expect(Buffer.byteLength(json)).toBe(MAX_DETAIL_BYTES);
    expect(fitDetail(json)).toBe(json);
    expect(fitDetail(`${json} `)).toMatch(/^\{"_truncated":true,"_bytes":1025,"_head":/);
  });

  it("is truncated in the stored row too", () => {
    const db = migratedDb();
    try {
      auditFor(db)({ ...ENTRY, detail: { version: "v".repeat(5000) } });
      const detail = rows(db)[0]?.detail ?? "";
      expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(MAX_DETAIL_BYTES);
      expect(JSON.parse(detail)).toMatchObject({ _truncated: true });
      expect(verifyAuditChain(db).ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it.each(TOKENS)("redacts a token-looking value (%s prefix)", (token) => {
    const db = migratedDb();
    try {
      auditFor(db)({
        ...ENTRY,
        target: `owner/repo with ${token} in it`,
        detail: { version: `before ${token} after` },
      });
      const [row] = rows(db);
      expect(JSON.stringify(row)).not.toContain(token);
      expect(JSON.parse(row?.detail ?? "")).toEqual({ version: "before [redacted] after" });
      expect(row?.target).toBe("owner/repo with [redacted] in it");
    } finally {
      db.close();
    }
  });

  it("redacts before it truncates, so a cut cannot hide part of a token", () => {
    const token = TOKENS[0] ?? "";
    const detail = buildDetail("server.start", { version: `${"x".repeat(990)}${token}` });
    expect(detail).not.toContain(token.slice(0, 20));
  });

  it("rejects a body field (and any key the action does not allow), and records that it did", () => {
    const db = migratedDb();
    try {
      auditFor(db)({
        actor: "admin:holt",
        action: "admin.migrate",
        result: "ok",
        detail: {
          command: "migrate",
          body: "the full pull request body",
          Title: "the pull request title",
          extra: 1,
          nested: { a: 1 },
        },
      });
      const detail = rows(db)[0]?.detail ?? "";
      expect(detail).not.toContain("pull request");
      expect(JSON.parse(detail)).toEqual({
        command: "migrate",
        _dropped: ["Title", "body", "extra", "nested"],
      });
    } finally {
      db.close();
    }
  });

  it("excludes body and title from every configured allowlist", () => {
    for (const keys of Object.values(DETAIL_KEYS)) {
      for (const key of keys) {
        expect(NEVER_STORED_KEYS.has(key.toLowerCase())).toBe(false);
      }
    }
    expect([...NEVER_STORED_KEYS].sort()).toEqual(["body", "title"]);
  });

  it("stores no keys for an action without an allowlist, and lists odd key names generically", () => {
    expect(JSON.parse(buildDetail("login.ok", { device: "phone", "a b<c>": 1 }))).toEqual({
      _dropped: ["[other]", "device"],
    });
    expect(buildDetail("login.ok", undefined)).toBe("{}");
  });

  it("drops values that are not plain, and keys whose getter throws", () => {
    const detail: Record<string, unknown> = { version: Number.NaN, schema_version: 2 };
    Object.defineProperty(detail, "migrations_applied", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(JSON.parse(buildDetail("server.start", detail))).toEqual({
      schema_version: 2,
      _dropped: ["migrations_applied", "version"],
    });
  });

  it("fingerprints a body as its length and SHA-256", () => {
    expect(textFingerprint("héllo")).toEqual({
      bytes: 6,
      sha256: createHash("sha256").update("héllo").digest("hex"),
    });
  });
});

describe("audit() never throws", () => {
  it("returns ok: false and logs when the table does not exist", () => {
    const db = openDatabase(makeTempDir());
    const capture = createLogCapture();
    try {
      expect(auditFor(db, capture)(ENTRY)).toEqual({ ok: false });
      const [line] = capture.entries();
      expect(line).toMatchObject({
        level: "error",
        msg: "audit write failed",
        reason: "SQLITE_ERROR",
      });
    } finally {
      db.close();
    }
  });

  it("returns ok: false when the database is closed", () => {
    const db = migratedDb();
    db.close();
    expect(auditFor(db)(ENTRY)).toEqual({ ok: false });
  });

  it.each([
    ["an invalid action", { ...ENTRY, action: "Not An Action <x>" }],
    ["a one-part action", { ...ENTRY, action: "start" }],
    ["an invalid result", { ...ENTRY, result: "maybe" }],
    ["an empty actor", { ...ENTRY, actor: "" }],
    ["a target that is not text", { ...ENTRY, target: 5 }],
  ])("refuses %s without writing and without logging its value", (_label, entry) => {
    const db = migratedDb();
    const capture = createLogCapture();
    try {
      expect(auditFor(db, capture)(entry as AuditEntry)).toEqual({ ok: false });
      expect(rows(db)).toEqual([]);
      expect(capture.text()).not.toContain("Not An Action");
      expect(capture.entries()[0]?.["msg"]).toBe("audit write failed");
    } finally {
      db.close();
    }
  });

  it("keeps private text from a throwing detail out of the entire log", () => {
    const db = migratedDb();
    const capture = createLogCapture();
    const privateText = "private text from a detail getter";
    try {
      const detail = new Proxy(
        {},
        {
          ownKeys() {
            throw Object.assign(new Error(privateText), { code: privateText });
          },
        },
      );
      expect(auditFor(db, capture)({ ...ENTRY, detail })).toEqual({ ok: false });
      expect(capture.text().includes(privateText)).toBe(false);
      expect(capture.entries()[0]).toMatchObject({
        reason: "write_failed",
        msg: "audit write failed",
      });
      expect(rows(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rejects a token-shaped action without storing or logging it", () => {
    const db = migratedDb();
    const capture = createLogCapture();
    const token = tokenLike("ghp").toLowerCase();
    try {
      expect(auditFor(db, capture)({ ...ENTRY, action: `${token}.x` })).toEqual({ ok: false });
      expect(rows(db)).toEqual([]);
      expect(capture.text().includes(token)).toBe(false);
      expect(capture.entries()[0]).toMatchObject({ msg: "audit write failed" });
    } finally {
      db.close();
    }
  });

  it("does not throw when the logger throws too", () => {
    const db = openDatabase(makeTempDir());
    try {
      const audit = createAudit({
        db,
        logger: {
          error: () => {
            throw new Error("logger down");
          },
        },
      });
      expect(audit(ENTRY)).toEqual({ ok: false });
    } finally {
      db.close();
    }
  });

  it("commits or rolls back with a transaction it is called in", () => {
    const db = migratedDb();
    try {
      const audit = auditFor(db);
      expect(() =>
        db.transaction(() => {
          expect(audit(ENTRY).ok).toBe(true);
          throw new Error("the action failed");
        })(),
      ).toThrow("the action failed");
      expect(rows(db)).toEqual([]);
      expect(audit(ENTRY)).toEqual({ ok: true, id: 1 });
    } finally {
      db.close();
    }
  });
});

const VALID_TOML = (root: string): string => `
public_origin = "https://holt.example.ts.net"
data_dir = "${root}"

[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
`;

async function cli(args: string[], env: NodeJS.ProcessEnv, euid?: number) {
  const out = createLogCapture();
  const err = createLogCapture();
  const code = await runCli(args, { env, euid, stdout: out.stream, stderr: err.stream });
  return { code, stdout: out.text(), stderr: err.text() };
}

function configIn(root: string): string {
  const path = join(root, "config.toml");
  writeFileSync(path, VALID_TOML(root));
  return path;
}

/** A data directory whose database holds `count` audit rows, and its config file. */
function dataDirWithRows(count: number): { root: string; config: string } {
  const root = makeTempDir();
  const db = migratedDb(root);
  try {
    const audit = auditFor(db);
    for (let index = 0; index < count; index += 1) {
      audit({ ...ENTRY, result: index % 2 === 0 ? "ok" : "error", target: `row ${index + 1}` });
    }
  } finally {
    db.close();
  }
  return { root, config: configIn(root) };
}

/** Runs `sql` with the append-only triggers dropped, as someone editing the file would. */
function tamper(root: string, sql: string): void {
  const db = openDatabase(root);
  try {
    db.exec("DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;");
    db.exec(sql);
  } finally {
    db.close();
  }
}

const ownUid = process.geteuid?.() ?? 0;

describe("holt-admin audit verify", () => {
  it("prints ok: 5 rows after 5 rows, and records its own run", async () => {
    const { root, config } = dataDirWithRows(5);
    expect(await cli(["audit", "verify"], { HOLT_CONFIG: config })).toEqual({
      code: 0,
      stdout: "ok: 5 rows\n",
      stderr: "",
    });
    const second = await cli(["audit", "verify"], { HOLT_CONFIG: config, SUDO_USER: "aadi" });
    expect(second.stdout).toBe("ok: 6 rows\n");
    const db = openDatabase(root);
    try {
      const last = rows(db).at(-1);
      expect(last).toMatchObject({
        actor: `admin:${userInfo().username}`,
        action: "admin.audit_verify",
        result: "ok",
      });
      expect(JSON.parse(last?.detail ?? "")).toEqual({ rows: 6, sudo_user: "aadi" });
    } finally {
      db.close();
    }
  });

  it("prints ok: 0 rows for an empty log", async () => {
    const { config } = dataDirWithRows(0);
    expect((await cli(["audit", "verify"], { HOLT_CONFIG: config })).stdout).toBe("ok: 0 rows\n");
  });

  it("names the edited row and exits 1", async () => {
    const { root, config } = dataDirWithRows(5);
    tamper(root, "UPDATE audit SET result = 'refused' WHERE id = 3");
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      "broken: row 3: its hash does not match its contents (2 rows before it are intact)\n",
    );
    // The failed check is itself recorded, chained onto the last row.
    const db = openDatabase(root);
    try {
      expect(rows(db).at(-1)).toMatchObject({ action: "admin.audit_verify", result: "error" });
      expect(JSON.parse(rows(db).at(-1)?.detail ?? "")).toEqual({ rows: 2, broken_id: 3 });
    } finally {
      db.close();
    }
  });

  it("names the row after a removed one", async () => {
    const { root, config } = dataDirWithRows(5);
    tamper(root, "DELETE FROM audit WHERE id = 2");
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^broken: row 3: expected row id 2/);
  });

  it.each([0, 3])(
    "detects a removed suffix after %i intact rows, before and after an append",
    async (intact) => {
      const { root, config } = dataDirWithRows(5);
      tamper(root, `DELETE FROM audit WHERE id > ${intact}`);
      const verify = () => cli(["audit", "verify"], { HOLT_CONFIG: config });
      const first = await verify();
      expect.soft(first.code).toBe(1);
      expect
        .soft(first.stdout)
        .toBe(
          `broken: row ${intact + 1}: rows after id ${intact} were removed (${intact} rows before it are intact)\n`,
        );
      // The first verification appended its own event at id 6, chained to the surviving tip.
      const second = await verify();
      expect(second.code).toBe(1);
      expect(second.stdout).toBe(
        `broken: row 6: expected row id ${intact + 1} (${intact} rows before it are intact)\n`,
      );
    },
  );

  it("names the successor of a row edited with a recomputed hash", async () => {
    const { root, config } = dataDirWithRows(3);
    const db = openDatabase(root);
    try {
      const second = rows(db)[1];
      if (!second) throw new Error("missing second row");
      const edited = { ...second, target: "edited target" };
      db.exec("DROP TRIGGER audit_no_update");
      db.prepare("UPDATE audit SET target = ?, hash = ? WHERE id = ?").run(
        edited.target,
        rowHash(second.prev_hash, edited),
        second.id,
      );
    } finally {
      db.close();
    }
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      "broken: row 3: its prev_hash is not the hash of the row before it (2 rows before it are intact)\n",
    );
  });

  it("reports a failed verification audit write with only the diagnostic code", async () => {
    const { root, config } = dataDirWithRows(1);
    tamper(
      root,
      "CREATE TRIGGER busy_insert BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'private text'); END",
    );
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(
      "holt-admin: could not write the audit log entry: SQLITE_CONSTRAINT_TRIGGER\n",
    );
  });

  it.each([false, true])(
    "secures a restored database while open (existing sidecars: %s)",
    async (existing) => {
      const { root, config } = dataDirWithRows(1);
      const path = join(root, "holt.db");
      chmodSync(root, 0o755);
      const files = [path, path + "-wal", path + "-shm"];
      const holder = existing
        ? await startChild(
            fixture("lock-child.ts"),
            [path, String(CHILD_TEST_TIMEOUT_MS), "read"],
            true,
            "locked",
          )
        : undefined;
      const open = database.openDatabase;
      try {
        for (const file of existing ? files : [path]) chmodSync(file, 0o644);
        const modes: number[] = [];
        const spy = vi.spyOn(database, "openDatabase").mockImplementationOnce((...args) => {
          const db = open(...args);
          db.prepare("SELECT id FROM audit").get();
          for (const file of files) modes.push(statSync(file).mode & 0o777);
          return db;
        });
        try {
          expect(await cli(["audit", "verify"], { HOLT_CONFIG: config })).toEqual({
            code: 0,
            stdout: "ok: 1 rows\n",
            stderr: "",
          });
          expect(modes).toEqual([0o600, 0o600, 0o600]);
        } finally {
          spy.mockRestore();
        }
      } finally {
        await holder?.dispose();
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );

  it("keeps DELETE journal mode when it records a successful verification", async () => {
    const { root, config } = dataDirWithRows(1);
    const path = join(root, "holt.db");
    const original = new Database(path);
    try {
      expect(original.pragma("journal_mode = DELETE", { simple: true })).toBe("delete");
    } finally {
      original.close();
    }
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result).toEqual({ code: 0, stdout: "ok: 1 rows\n", stderr: "" });
    const restored = new Database(path);
    try {
      expect(restored.pragma("journal_mode", { simple: true })).toBe("delete");
    } finally {
      restored.close();
    }
  });

  it("leaves a zero-byte database empty", async () => {
    const root = makeTempDir();
    const path = join(root, "holt.db");
    writeFileSync(path, "");
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: configIn(root) });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no audit table");
    expect(statSync(path).size).toBe(0);
  });

  it("refuses a read-only database before creating sidecars", async () => {
    const { root, config } = dataDirWithRows(1);
    const path = join(root, "holt.db");
    chmodSync(path, 0o400);
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${path} must be readable and writable`);
    expect(result.stdout).toBe("");
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(existsSync(path + "-wal")).toBe(false);
    expect(existsSync(path + "-shm")).toBe(false);
  });

  it("refuses a symlinked sidecar before changing its target", async () => {
    const { root, config } = dataDirWithRows(1);
    const target = join(root, "other");
    writeFileSync(target, "");
    chmodSync(target, 0o644);
    symlinkSync(target, join(root, "holt.db-shm"));
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("holt.db-shm");
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  it("does not recreate a database moved just before open", async () => {
    const { root, config } = dataDirWithRows(1);
    const path = join(root, "holt.db");
    const open = database.openDatabase;
    const spy = vi.spyOn(database, "openDatabase").mockImplementationOnce((...args) => {
      renameSync(path, join(root, "moved.db"));
      return open(...args);
    });
    try {
      const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
      expect(spy).toHaveBeenCalledOnce();
      expect(result.code).toBe(1);
      expect(existsSync(path)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("fails without creating holt.db when it does not exist", async () => {
    const root = makeTempDir();
    const config = configIn(root);
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `holt-admin audit verify: ${join(root, "holt.db")} does not exist\n`,
    );
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("fails when the database has no audit table yet, and does not migrate", async () => {
    const root = makeTempDir();
    openDatabase(root).close();
    const result = await cli(["audit", "verify"], { HOLT_CONFIG: configIn(root) });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no audit table yet");
    const db = openDatabase(root);
    try {
      expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("refuses root and any user but the data directory's owner", async () => {
    const { config } = dataDirWithRows(1);
    const root = await cli(["audit", "verify"], { HOLT_CONFIG: config }, 0);
    expect(root.code).toBe(1);
    expect(root.stderr).toContain("refusing to run as root");
    expect(root.stderr).toContain("sudo -u holt holt-admin audit verify");
    const other = await cli(["audit", "verify"], { HOLT_CONFIG: config }, ownUid + 1);
    expect(other.code).toBe(1);
    expect(other.stderr).toContain(`but this process runs as uid ${ownUid + 1}`);
    expect(other.stdout).toBe("");
  });

  it("exits 78 on a bad config", async () => {
    const root = makeTempDir();
    const config = join(root, "config.toml");
    writeFileSync(config, "bogus = 1");
    expect((await cli(["audit", "verify"], { HOLT_CONFIG: config })).code).toBe(78);
  });

  it("is a usage error without exactly the verify subcommand", async () => {
    for (const args of [["audit"], ["audit", "frobnicate"], ["audit", "verify", "x"], ["verify"]]) {
      const result = await cli(args, {});
      expect(result.code, args.join(" ")).toBe(64);
      expect(result.stderr).toContain("audit verify");
    }
  });
});

describe("holt-admin records its commands", () => {
  it("migrate writes an admin.migrate row", async () => {
    const root = makeTempDir();
    const config = configIn(root);
    expect((await cli(["migrate"], { HOLT_CONFIG: config, SUDO_USER: "aadi" })).code).toBe(0);
    expect((await cli(["migrate"], { HOLT_CONFIG: config, SUDO_USER: "bad name;" })).code).toBe(0);
    const db = openDatabase(root);
    try {
      const [first, second] = rows(db);
      expect(first).toMatchObject({
        action: "admin.migrate",
        result: "ok",
        actor: `admin:${userInfo().username}`,
      });
      expect(JSON.parse(first?.detail ?? "")).toEqual({
        command: "migrate",
        applied: 18,
        schema_version: 20,
        sudo_user: "aadi",
      });
      expect(JSON.parse(second?.detail ?? "")).toEqual({
        command: "migrate",
        applied: 0,
        schema_version: 20,
      });
    } finally {
      db.close();
    }
  });

  it("check writes a row only when it applied migrations", async () => {
    const root = makeTempDir();
    const config = configIn(root);
    expect((await cli(["check"], { HOLT_CONFIG: config })).code).toBe(0);
    expect((await cli(["check"], { HOLT_CONFIG: config })).code).toBe(0);
    const db = openDatabase(root);
    try {
      const all = rows(db);
      expect(all).toHaveLength(1);
      expect(JSON.parse(all[0]?.detail ?? "")).toEqual({
        command: "check",
        applied: 18,
        schema_version: 20,
      });
    } finally {
      db.close();
    }
  });
});

describe("opening restored databases", () => {
  it.each(["server startup", "migrate", "check"] as const)(
    "secures restored WAL files before SQLite opens during %s",
    async (entrypoint) => {
      const root = makeTempDir();
      chmodSync(root, 0o755);
      const config = configIn(root);
      const path = join(database.resolveDataDir(root), "holt.db");
      const files = [path, path + "-wal", path + "-shm"];
      const source = makeTempDir();
      const db = migratedDb(source);
      try {
        // Copy while the source connection still holds the WAL files open.
        for (const suffix of ["", "-wal", "-shm"]) {
          copyFileSync(join(source, "holt.db" + suffix), path + suffix);
          chmodSync(path + suffix, 0o644);
        }
      } finally {
        db.close();
      }

      const modes = () => files.map((file) => statSync(file).mode & 0o7777);
      let modesAtOpen: number[] | undefined;
      const RealDatabase = Database;
      const spy = vi.spyOn(sqlite, "default").mockImplementation(function (...args) {
        if (args[0] === path) modesAtOpen = modes();
        return new RealDatabase(...args);
      });
      try {
        if (entrypoint === "server startup") {
          const server = await startServer(loadConfig(config, {}), {
            env: {},
            logStream: createLogCapture().stream,
          });
          try {
            expect(modes()).toEqual([0o600, 0o600, 0o600]);
          } finally {
            await server.close();
          }
        } else {
          expect((await cli([entrypoint], { HOLT_CONFIG: config })).code).toBe(0);
        }
        expect(modesAtOpen).toEqual([0o600, 0o600, 0o600]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    { command: ["audit", "verify"], stdout: "ok: 1 rows\n" },
    { command: ["migrate"], stdout: "applied 0 migration(s), schema version 20\n" },
  ])("secures a retained rollback journal before SQLite opens during $command", async (entry) => {
    const { root, config } = dataDirWithRows(1);
    const path = join(root, "holt.db");
    const journal = path + "-journal";
    const original = new Database(path);
    try {
      expect(original.pragma("journal_mode = PERSIST", { simple: true })).toBe("persist");
      original.pragma("user_version = 1");
    } finally {
      original.close();
    }
    expect(statSync(journal).size).toBeGreaterThan(0);
    chmodSync(journal, 0o644);

    const RealDatabase = Database;
    let modeAtOpen: number | undefined;
    const spy = vi.spyOn(sqlite, "default").mockImplementationOnce(function (...args) {
      modeAtOpen = statSync(journal).mode & 0o7777;
      return new RealDatabase(...args);
    });
    try {
      expect(await cli(entry.command, { HOLT_CONFIG: config })).toEqual({
        code: 0,
        stdout: entry.stdout,
        stderr: "",
      });
      expect(modeAtOpen).toBe(0o600);
      if (existsSync(journal)) expect(statSync(journal).mode & 0o7777).toBe(0o600);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a symlinked sidecar during server startup without touching its target", async () => {
    const { root, config: configPath } = dataDirWithRows(1);
    const config = loadConfig(configPath, {});
    const target = join(root, "other");
    const sidecar = join(database.resolveDataDir(root), "holt.db-shm");
    writeFileSync(target, "untouched");
    chmodSync(target, 0o644);
    symlinkSync(target, sidecar);

    const startup = startServer(config, { env: {}, logStream: createLogCapture().stream });
    await expect(startup.then((server) => server.close())).rejects.toThrow(sidecar);
    expect(existsSync(config.listen.web_socket)).toBe(false);
    expect(lstatSync(sidecar).isSymbolicLink()).toBe(true);
    expect(statSync(target).mode & 0o7777).toBe(0o644);
    expect(readFileSync(target, "utf8")).toBe("untouched");
  });
});

describe("server start and stop", () => {
  it("records server.start after the migrations and before readiness, and server.stop at the end", async () => {
    const root = makeTempDir();
    const config = loadConfig(configIn(root), {});
    let rowsAtReady: AuditRow[] = [];
    const server = await startServer(config, {
      env: { NOTIFY_SOCKET: "/nonexistent/notify" },
      logStream: createLogCapture().stream,
      notifyExec: async () => {
        // A second connection, as another process would see the database.
        const reader = openDatabase(root);
        try {
          rowsAtReady = rows(reader);
        } finally {
          reader.close();
        }
      },
    });
    expect(rowsAtReady.map((row) => row.action)).toEqual(["server.start"]);
    expect(JSON.parse(rowsAtReady[0]?.detail ?? "")).toMatchObject({
      schema_version: 20,
      migrations_applied: 18,
    });
    await server.close({ signal: "SIGTERM" });

    const db = openDatabase(root);
    try {
      const all = rows(db);
      expect(all.map((row) => [row.actor, row.action, row.result])).toEqual([
        ["system", "server.start", "ok"],
        ["system", "server.stop", "ok"],
      ]);
      expect(JSON.parse(all[1]?.detail ?? "")).toMatchObject({ signal: "SIGTERM", forced: false });
      expect(verifyAuditChain(db)).toEqual({ ok: true, rows: 2 });
    } finally {
      db.close();
    }
    expect(statSync(join(root, "holt.db")).mode & 0o777).toBe(0o600);
  });

  it("finishes within the shutdown budget when another connection holds the write lock", async () => {
    const root = makeTempDir();
    const capture = createLogCapture();
    const budgetMs = 150;
    const server = await startServer(loadConfig(configIn(root), {}), {
      shutdownTimeoutMs: budgetMs,
      env: {},
      logStream: capture.stream,
    });
    const writer = openDatabase(root);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      await server.close();
      expect(performance.now() - started).toBeLessThan(budgetMs + 100);
      expect(server.db.open).toBe(false);
      expect(capture.entries()).toContainEqual(
        expect.objectContaining({
          level: "error",
          msg: "audit write failed",
          reason: "SQLITE_BUSY",
        }),
      );
    } finally {
      writer.close();
      await server.close();
    }
  });

  it("still starts when the audit row cannot be written", async () => {
    const root = makeTempDir();
    const migrations = join(root, "migrations");
    mkdirSync(migrations);
    copyFileSync(
      new URL("../migrations/0001_init.sql", import.meta.url),
      join(migrations, "0001_init.sql"),
    );
    const capture = createLogCapture();
    const server = await startServer(loadConfig(configIn(root), {}), {
      env: {},
      logStream: capture.stream,
      migrationsDir: migrations,
    });
    await server.close();
    expect(capture.entries().filter((entry) => entry["msg"] === "audit write failed")).toHaveLength(
      2,
    );
  });
});
