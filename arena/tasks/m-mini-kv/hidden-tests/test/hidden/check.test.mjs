import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const WAL_URL = pathToFileURL(join(ROOT, "src/wal.mjs")).href;
const STORE_URL = pathToFileURL(join(ROOT, "src/store.mjs")).href;
const CLI_PATH = join(ROOT, "src/cli.mjs");

const realExit = process.exit;
before(() => {
  process.exit = (code) => {
    throw new Error(`unexpected process.exit(${code})`);
  };
});
after(() => {
  process.exit = realExit;
});

let walPromise;
let storePromise;
const loadWal = () => (walPromise ??= import(WAL_URL));
const loadStore = () => (storePromise ??= import(STORE_URL));

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-kv-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [CLI_PATH, "--dir", dir, ...args], { encoding: "utf8" });
}

test("computeRecordHash and formatWalLine follow the exact SHA-256 specification", async () => {
  const { computeRecordHash, formatWalLine } = await loadWal();
  const rec = { seq: 1, op: "set", key: "hello", value: [1, 2], expires_at: null };
  assert.equal(computeRecordHash(rec), "f607a4c586dd4162");
  assert.equal(
    computeRecordHash({ seq: 2, op: "del", key: "hello", value: null, expires_at: null }),
    "3d2373095a5fcc28",
  );
  assert.equal(
    computeRecordHash({ seq: 3, op: "set", key: "é", value: { a: 1 }, expires_at: 1500 }),
    "516f30d7179a4e37",
  );

  const line = formatWalLine(rec);
  assert.ok(line.endsWith("\n"));
  const parsed = JSON.parse(line);
  assert.equal(parsed.hash, "f607a4c586dd4162");
  assert.equal(parsed.seq, 1);
  assert.deepEqual(parsed.value, [1, 2]);
});

test("readWal returns empty without creating a file when wal.jsonl does not exist", async () => {
  const { readWal } = await loadWal();
  withTempDir((dir) => {
    const walPath = join(dir, "wal.jsonl");
    assert.deepEqual(readWal(walPath), { records: [], truncated: false });
    assert.equal(existsSync(walPath), false);
  });
});

test("readWal parses valid records and ignores trailing empty lines", async () => {
  const { formatWalLine, readWal } = await loadWal();
  withTempDir((dir) => {
    const walPath = join(dir, "wal.jsonl");
    const content =
      formatWalLine({ seq: 1, op: "set", key: "a", value: 1, expires_at: null }) +
      formatWalLine({ seq: 2, op: "del", key: "a", value: null, expires_at: null }) +
      "\n\n";
    writeFileSync(walPath, content);

    const res = readWal(walPath);
    assert.equal(res.truncated, false);
    assert.equal(res.records.length, 2);
    assert.equal(res.records[0].seq, 1);
    assert.equal(res.records[1].op, "del");
  });
});

test("readWal truncates a torn or checksum-mismatched final line including single-line files", async () => {
  const { formatWalLine, readWal } = await loadWal();
  withTempDir((dir) => {
    const walPath = join(dir, "wal.jsonl");
    const line1 = formatWalLine({ seq: 1, op: "set", key: "k", value: "v", expires_at: null });
    writeFileSync(walPath, `${line1}{"seq":2,"op":"set","key":"broken`);

    const res = readWal(walPath);
    assert.equal(res.truncated, true);
    assert.equal(res.records.length, 1);
    assert.equal(readFileSync(walPath, "utf8"), line1);

    // Single corrupt line truncates to empty
    const onlyPath = join(dir, "only.jsonl");
    writeFileSync(
      onlyPath,
      '{"seq":1,"op":"set","key":"k","value":1,"expires_at":null,"hash":"0000000000000000"}\n',
    );
    const onlyRes = readWal(onlyPath);
    assert.equal(onlyRes.truncated, true);
    assert.deepEqual(onlyRes.records, []);
    assert.equal(readFileSync(onlyPath, "utf8"), "");
  });
});

test("readWal throws CorruptionError on mid-log corruption without modifying the file", async () => {
  const { formatWalLine, readWal, CorruptionError } = await loadWal();
  withTempDir((dir) => {
    const walPath = join(dir, "wal.jsonl");
    const line1 = formatWalLine({ seq: 1, op: "set", key: "a", value: 1, expires_at: null });
    const badLine = JSON.stringify({
      seq: 2,
      op: "set",
      key: "b",
      value: "tampered",
      expires_at: null,
      hash: "0000000000000000",
    });
    const line3 = formatWalLine({ seq: 3, op: "set", key: "c", value: 3, expires_at: null });
    const original = `${line1}${badLine}\n${line3}`;
    writeFileSync(walPath, original);

    assert.throws(() => readWal(walPath), CorruptionError);
    assert.equal(readFileSync(walPath, "utf8"), original);
  });
});

test("readWal throws CorruptionError on non-increasing mid-log sequence numbers without modifying file", async () => {
  const { formatWalLine, readWal, CorruptionError } = await loadWal();
  withTempDir((dir) => {
    const walPath = join(dir, "wal.jsonl");
    const line1 = formatWalLine({ seq: 5, op: "set", key: "a", value: 1, expires_at: null });
    const line2 = formatWalLine({ seq: 5, op: "set", key: "b", value: 2, expires_at: null });
    const line3 = formatWalLine({ seq: 6, op: "set", key: "c", value: 3, expires_at: null });
    const original = line1 + line2 + line3;
    writeFileSync(walPath, original);

    assert.throws(() => readWal(walPath), CorruptionError);
    assert.equal(readFileSync(walPath, "utf8"), original);
  });
});

test("openStore throws CorruptionError on invalid or schema-broken snapshot.json", async () => {
  const { CorruptionError } = await loadWal();
  const { openStore } = await loadStore();
  const badSnapshots = [
    "{not valid json",
    JSON.stringify({ seq: -1, entries: {} }),
    JSON.stringify({ seq: 1, entries: [] }),
    JSON.stringify({ seq: 1, entries: { a: { expires_at: null } } }),
    JSON.stringify({ seq: 1, entries: { a: { value: 1, expires_at: "soon" } } }),
  ];

  for (const raw of badSnapshots) {
    withTempDir((dir) => {
      writeFileSync(join(dir, "snapshot.json"), raw);
      assert.throws(() => openStore(dir), CorruptionError);
    });
  }
});

test("openStore replays only WAL records with seq greater than snapshot.seq", async () => {
  const { formatWalLine } = await loadWal();
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    writeFileSync(
      join(dir, "snapshot.json"),
      JSON.stringify({
        seq: 3,
        entries: {
          kept: { value: "from-snapshot", expires_at: null },
        },
      }),
    );
    const wal =
      formatWalLine({ seq: 2, op: "set", key: "kept", value: "stale-wal", expires_at: null }) +
      formatWalLine({ seq: 3, op: "set", key: "old", value: "skip-me", expires_at: null }) +
      formatWalLine({ seq: 4, op: "set", key: "fresh", value: 42, expires_at: null });
    writeFileSync(join(dir, "wal.jsonl"), wal);

    const store = openStore(dir);
    assert.equal(store.get("kept"), "from-snapshot");
    assert.equal(store.get("old"), undefined);
    assert.equal(store.get("fresh"), 42);
    assert.equal(store.stats().seq, 4);
    assert.equal(store.set("next", true).seq, 5);
  });
});

test("store.set validates arguments and persists all JSON value types across reopen", async () => {
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    const store = openStore(dir);
    assert.throws(() => store.set("", 1), TypeError);
    assert.throws(() => store.set(123, 1), TypeError);
    assert.throws(() => store.set("k", undefined), TypeError);
    assert.throws(() => store.set("k", 1, { ttlMs: 0 }), RangeError);
    assert.throws(() => store.set("k", 1, { ttlMs: -5 }), RangeError);
    assert.throws(() => store.set("k", 1, { ttlMs: Number.POSITIVE_INFINITY }), RangeError);

    store.set("v_null", null);
    store.set("v_false", false);
    store.set("v_zero", 0);
    store.set("v_empty", "");
    store.set("v_obj", { nested: [1, true, "ok"] });

    const reopened = openStore(dir);
    assert.equal(reopened.get("v_null"), null);
    assert.equal(reopened.get("v_false"), false);
    assert.equal(reopened.get("v_zero"), 0);
    assert.equal(reopened.get("v_empty"), "");
    assert.deepEqual(reopened.get("v_obj"), { nested: [1, true, "ok"] });
  });
});

test("store.get, list, and stats enforce exact TTL boundaries and prefix filtering", async () => {
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    let clock = 1000;
    const store = openStore(dir, { now: () => clock });
    store.set("app:b", 2);
    const meta = store.set("app:a", 1, { ttlMs: 500 });
    store.set("other:x", "keep");
    assert.equal(meta.expires_at, 1500);

    clock = 1499;
    assert.equal(store.get("app:a"), 1);
    assert.deepEqual(store.list({ prefix: "app:" }), ["app:a", "app:b"]);
    assert.equal(store.stats().live_keys, 3);

    clock = 1500;
    assert.equal(store.get("app:a"), undefined);
    assert.deepEqual(store.list({ prefix: "app:" }), ["app:b"]);
    assert.equal(store.stats().live_keys, 2);
  });
});

test("store.delete reports live existence and prevents resurrection on reopen", async () => {
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    let clock = 100;
    const store = openStore(dir, { now: () => clock });
    store.set("live", "v1");
    store.set("expiring", "v2", { ttlMs: 50 });
    store.compact();

    clock = 150;
    assert.equal(store.delete("missing"), false);
    assert.equal(store.delete("expiring"), false);
    assert.equal(store.delete("live"), true);
    assert.equal(store.delete("live"), false);

    const reopened = openStore(dir, { now: () => clock });
    assert.equal(reopened.get("live"), undefined);
    assert.deepEqual(reopened.list(), []);
  });
});

test("store.compact prunes expired keys, empties WAL, leaves no temp files, and preserves seq", async () => {
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    let clock = 1000;
    const store = openStore(dir, { now: () => clock });
    store.set("keep", "yes");
    store.set("gone", "no", { ttlMs: 100 });
    clock = 1100;

    const res = store.compact();
    assert.deepEqual(res, { seq: 2, live_keys: 1 });
    assert.equal(store.stats().wal_records, 0);
    assert.equal(readFileSync(join(dir, "wal.jsonl"), "utf8"), "");
    assert.deepEqual(readdirSync(dir).sort(), ["snapshot.json", "wal.jsonl"]);

    const reopened = openStore(dir, { now: () => clock });
    assert.equal(reopened.get("keep"), "yes");
    assert.equal(reopened.get("gone"), undefined);
    assert.equal(reopened.set("after", 1).seq, 3);
  });
});

test("openStore recovers from a torn trailing WAL line and resets recovered_truncated on clean reopen", async () => {
  const { openStore } = await loadStore();
  withTempDir((dir) => {
    const store = openStore(dir);
    store.set("k1", "v1");
    store.set("k2", "v2");
    appendFileSync(join(dir, "wal.jsonl"), '{"seq":3,"op":"set","key":"k3","val');

    const recovered = openStore(dir);
    assert.equal(recovered.get("k1"), "v1");
    assert.equal(recovered.get("k2"), "v2");
    assert.equal(recovered.get("k3"), undefined);
    assert.equal(recovered.stats().recovered_truncated, true);
    assert.equal(recovered.stats().seq, 2);

    assert.equal(recovered.set("k3", "v3").seq, 3);
    const clean = openStore(dir);
    assert.equal(clean.get("k3"), "v3");
    assert.equal(clean.stats().recovered_truncated, false);
  });
});

test("CLI supports set, get, del, and list with --prefix", () => {
  withTempDir((dir) => {
    const s1 = runCli(dir, ["set", "user:1", '{"name":"Ada"}']);
    assert.equal(s1.status, 0, s1.stderr);
    assert.equal(JSON.parse(s1.stdout).seq, 1);

    const s2 = runCli(dir, ["set", "user:2", '"Grace"', "--ttl-ms", "60000"]);
    assert.equal(s2.status, 0, s2.stderr);

    const g1 = runCli(dir, ["get", "user:1"]);
    assert.equal(g1.status, 0, g1.stderr);
    assert.deepEqual(JSON.parse(g1.stdout), { found: true, value: { name: "Ada" } });

    const listed = runCli(dir, ["list", "--prefix", "user:"]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), { keys: ["user:1", "user:2"] });

    const del = runCli(dir, ["del", "user:2"]);
    assert.equal(del.status, 0, del.stderr);
    assert.deepEqual(JSON.parse(del.stdout), { deleted: true });
  });
});

test("CLI supports compact, stats, and exits 1 when get misses", () => {
  withTempDir((dir) => {
    assert.equal(runCli(dir, ["set", "a", "1"]).status, 0);
    const miss = runCli(dir, ["get", "missing"]);
    assert.equal(miss.status, 1);
    assert.deepEqual(JSON.parse(miss.stdout), { found: false });

    const comp = runCli(dir, ["compact"]);
    assert.equal(comp.status, 0, comp.stderr);
    assert.deepEqual(JSON.parse(comp.stdout), { seq: 1, live_keys: 1 });

    const st = runCli(dir, ["stats"]);
    assert.equal(st.status, 0, st.stderr);
    assert.deepEqual(JSON.parse(st.stdout), {
      seq: 1,
      live_keys: 1,
      wal_records: 0,
      recovered_truncated: false,
    });
  });
});

test("CLI exits 1 with stderr message on CorruptionError", () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, "snapshot.json"), "{corrupt");
    const res = runCli(dir, ["stats"]);
    assert.equal(res.status, 1);
    assert.ok(res.stderr.trim().length > 0);
  });
});

test("CLI exits 2 on bad flags, unknown command, invalid JSON value, or invalid --ttl-ms", () => {
  withTempDir((dir) => {
    // A command that always fails has not checked anything.
    assert.equal(runCli(dir, ["set", "x", "1"]).status, 0);
    assert.equal(runCli(dir, ["bogus"]).status, 2);
    assert.equal(runCli(dir, ["set", "x", "{bad"]).status, 2);
    assert.equal(runCli(dir, ["set", "x", "1", "--ttl-ms", "0"]).status, 2);
    assert.equal(runCli(dir, ["--unknown", "stats"]).status, 2);
  });
});
