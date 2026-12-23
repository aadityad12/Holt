import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "../../src/store.mjs";
import { computeRecordHash, CorruptionError, formatWalLine, readWal } from "../../src/wal.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("source files pass node --check", () => {
  for (const rel of ["src/wal.mjs", "src/store.mjs", "src/cli.mjs"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, rel)]);
  }
});

test("TTL expiration, prefix listing, and compaction preserve sequence and live data", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-kv-ttl-"));
  try {
    let clock = 1000;
    const store = openStore(dir, { now: () => clock });

    store.set("app:b", 2);
    store.set("app:a", 1, { ttlMs: 500 });
    store.set("other:x", "keep");
    assert.throws(() => store.set("bad", 1, { ttlMs: 0 }), RangeError);
    assert.throws(() => store.set("", 1), TypeError);
    assert.throws(() => store.set("k", undefined), TypeError);

    assert.deepEqual(store.list({ prefix: "app:" }), ["app:a", "app:b"]);
    assert.equal(store.get("app:a"), 1);

    // Advance clock past TTL boundary (expires_at === 1500, expired when now >= 1500)
    clock = 1500;
    assert.equal(store.get("app:a"), undefined);
    assert.deepEqual(store.list({ prefix: "app:" }), ["app:b"]);
    assert.equal(store.delete("app:a"), false);

    const compacted = store.compact();
    assert.equal(compacted.seq, 4);
    assert.equal(compacted.live_keys, 2);
    assert.equal(store.stats().wal_records, 0);
    assert.equal(readFileSync(join(dir, "wal.jsonl"), "utf8"), "");

    // Reopen after compaction and verify seq continues monotonically
    const reopened = openStore(dir, { now: () => clock });
    assert.equal(reopened.get("app:a"), undefined);
    assert.equal(reopened.get("app:b"), 2);
    assert.equal(reopened.get("other:x"), "keep");
    const next = reopened.set("app:c", 3);
    assert.equal(next.seq, 5);
    assert.deepEqual(reopened.list(), ["app:b", "app:c", "other:x"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovers from a torn trailing WAL line and rejects mid-log corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-kv-crash-"));
  try {
    const store = openStore(dir);
    store.set("k1", "v1");
    store.set("k2", "v2");

    // Simulate a crash mid-write on the final line
    appendFileSync(join(dir, "wal.jsonl"), '{"seq":3,"op":"set","key":"k3","val');

    const recovered = openStore(dir);
    assert.equal(recovered.get("k1"), "v1");
    assert.equal(recovered.get("k2"), "v2");
    assert.equal(recovered.get("k3"), undefined);
    assert.equal(recovered.stats().recovered_truncated, true);
    assert.equal(recovered.stats().seq, 2);

    // Writing after recovery works cleanly and reopens without truncation flag
    const res = recovered.set("k3", "v3");
    assert.equal(res.seq, 3);
    const clean = openStore(dir);
    assert.equal(clean.get("k3"), "v3");
    assert.equal(clean.stats().recovered_truncated, false);

    // Corrupt a middle line (bad checksum) and ensure CorruptionError is thrown
    const walPath = join(dir, "wal.jsonl");
    const lines = readFileSync(walPath, "utf8").trim().split("\n");
    const tampered = JSON.parse(lines[0]);
    tampered.value = "hacked";
    lines[0] = JSON.stringify(tampered);
    writeFileSync(walPath, `${lines.join("\n")}\n`);

    assert.throws(() => readWal(walPath), CorruptionError);
    assert.throws(() => openStore(dir), CorruptionError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeRecordHash and formatWalLine follow exact hash specification", () => {
  const rec = { seq: 1, op: "set", key: "hello", value: [1, 2], expires_at: null };
  const hash = computeRecordHash(rec);
  // Fixed values worked out from the specification, not by the code under test.
  assert.equal(hash, "f607a4c586dd4162");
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
  assert.equal(parsed.hash, hash);
});

test("CLI runs set, get, del, list, compact, stats, and returns proper exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-kv-cli-"));
  try {
    const run = (args) =>
      spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "--dir", dir, ...args], {
        encoding: "utf8",
      });

    const s1 = run(["set", "user:1", '{"name":"Ada"}']);
    assert.equal(s1.status, 0, s1.stderr);
    assert.equal(JSON.parse(s1.stdout).seq, 1);

    const s2 = run(["set", "user:2", '"Grace"', "--ttl-ms", "60000"]);
    assert.equal(s2.status, 0, s2.stderr);

    const g1 = run(["get", "user:1"]);
    assert.equal(g1.status, 0, g1.stderr);
    assert.deepEqual(JSON.parse(g1.stdout), { found: true, value: { name: "Ada" } });

    const missing = run(["get", "nope"]);
    assert.equal(missing.status, 1);
    assert.deepEqual(JSON.parse(missing.stdout), { found: false });

    const listed = run(["list", "--prefix", "user:"]);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout), { keys: ["user:1", "user:2"] });

    const del = run(["del", "user:2"]);
    assert.equal(del.status, 0, del.stderr);
    assert.deepEqual(JSON.parse(del.stdout), { deleted: true });

    const compacted = run(["compact"]);
    assert.equal(compacted.status, 0, compacted.stderr);
    assert.deepEqual(JSON.parse(compacted.stdout), { seq: 3, live_keys: 1 });

    const st = run(["stats"]);
    assert.equal(st.status, 0, st.stderr);
    assert.deepEqual(JSON.parse(st.stdout), {
      seq: 3,
      live_keys: 1,
      wal_records: 0,
      recovered_truncated: false,
    });

    const badJson = run(["set", "x", "{bad"]);
    assert.equal(badJson.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
