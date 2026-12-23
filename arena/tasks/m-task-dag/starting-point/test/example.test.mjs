import assert from "node:assert/strict";
import test from "node:test";
import { buildGraph, computeStages, criticalPath } from "../src/graph.mjs";
import { runPlan } from "../src/scheduler.mjs";

test("plans waves and critical path for a small DAG", async () => {
  const graph = buildGraph({
    tasks: [
      { id: "lint", duration_ms: 10 },
      { id: "build", duration_ms: 40 },
      { id: "test", deps: ["build", "lint"], duration_ms: 25 },
    ],
  });

  assert.deepEqual(computeStages(graph), [["build", "lint"], ["test"]]);
  assert.deepEqual(criticalPath(graph), { total_ms: 65, path: ["build", "test"] });

  const run = await runPlan(graph, async (task) => `ran:${task.id}`);
  assert.equal(run.ok, true);
  assert.deepEqual(run.summary, { ok: 3, failed: 0, skipped: 0, cancelled: 0 });
});
