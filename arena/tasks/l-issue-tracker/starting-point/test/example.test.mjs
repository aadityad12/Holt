import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { matchesQuery, parseQuery } from "../src/query.mjs";
import { openTracker } from "../src/store.mjs";

test("creates, queries, and persists issues", () => {
  const dir = mkdtempSync(join(tmpdir(), "tracker-example-"));
  try {
    const tracker = openTracker(dir, { now: () => new Date("2026-01-10T12:00:00Z") });
    const a = tracker.create({
      title: "Fix login timeout",
      priority: "high",
      labels: ["bug", "auth"],
    });
    const b = tracker.create({ title: "Update docs", priority: "low", labels: ["docs"] });

    assert.equal(a.id, 1);
    assert.equal(b.id, 2);
    assert.deepEqual(a.labels, ["auth", "bug"]);

    const ast = parseQuery('status:open priority:>=high "login"');
    assert.equal(matchesQuery(a, ast), true);
    assert.equal(matchesQuery(b, ast), false);

    const reopened = openTracker(dir);
    assert.equal(reopened.list({ query: "label:bug" }).total, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
