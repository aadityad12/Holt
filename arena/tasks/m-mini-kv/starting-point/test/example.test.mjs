import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openStore } from "../src/store.mjs";

test("persists keys across reopen and supports delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "kv-example-"));
  try {
    const store1 = openStore(dir);
    store1.set("alpha", { count: 1 });
    store1.set("beta", "hello");
    assert.deepEqual(store1.get("alpha"), { count: 1 });
    assert.equal(store1.delete("beta"), true);

    const store2 = openStore(dir);
    assert.deepEqual(store2.get("alpha"), { count: 1 });
    assert.equal(store2.get("beta"), undefined);
    assert.deepEqual(store2.list(), ["alpha"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
