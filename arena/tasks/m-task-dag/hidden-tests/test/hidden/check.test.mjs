import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildGraph,
  computeStages,
  criticalPath,
  GraphError,
  selectSubgraph,
} from "../../src/graph.mjs";
import { runPlan } from "../../src/scheduler.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("source files pass node --check", () => {
  for (const rel of ["src/graph.mjs", "src/scheduler.mjs", "src/cli.mjs"]) {
    execFileSync(process.execPath, ["--check", join(ROOT, rel)]);
  }
});

test("buildGraph rejects invalid graphs, duplicates, unknown deps, and detects canonical cycles", () => {
  assert.throws(
    () => buildGraph({ tasks: [{ id: "bad id" }] }),
    (err) => {
      return err instanceof GraphError && err.code === "INVALID_GRAPH";
    },
  );
  assert.throws(
    () => buildGraph({ tasks: [{ id: "a", duration_ms: 0 }] }),
    (err) => {
      return err instanceof GraphError && err.code === "INVALID_GRAPH";
    },
  );
  assert.throws(
    () => buildGraph({ tasks: [{ id: "a" }, { id: "a" }] }),
    (err) => {
      return err instanceof GraphError && err.code === "DUPLICATE_TASK" && err.details?.id === "a";
    },
  );
  assert.throws(
    () => buildGraph({ tasks: [{ id: "a", deps: ["missing"] }] }),
    (err) => {
      return err instanceof GraphError && err.code === "UNKNOWN_DEPENDENCY";
    },
  );
  assert.throws(
    () => buildGraph({ tasks: [{ id: "self", deps: ["self"] }] }),
    (err) => {
      assert.ok(err instanceof GraphError);
      assert.equal(err.code, "CYCLE");
      assert.deepEqual(err.details?.cycle, ["self", "self"]);
      return true;
    },
  );
  assert.throws(
    () =>
      buildGraph({
        tasks: [
          { id: "c", deps: ["a"] },
          { id: "a", deps: ["b"] },
          { id: "b", deps: ["c"] },
          { id: "root" },
        ],
      }),
    (err) => {
      assert.ok(err instanceof GraphError);
      assert.equal(err.code, "CYCLE");
      assert.deepEqual(err.details?.cycle, ["a", "b", "c", "a"]);
      return true;
    },
  );
});

test("selectSubgraph, computeStages, and criticalPath handle diamonds and tie-breaking", () => {
  const graph = buildGraph({
    tasks: [
      { id: "base", duration_ms: 10 },
      { id: "mid-b", deps: ["base", "base"], duration_ms: 20 },
      { id: "mid-a", deps: ["base"], duration_ms: 20 },
      { id: "top", deps: ["mid-a", "mid-b"], duration_ms: 5 },
      { id: "unrelated", duration_ms: 500 },
    ],
  });

  // Deduplicated deps
  assert.deepEqual(graph.tasks.get("mid-b").deps, ["base"]);

  const sub = selectSubgraph(graph, ["top"]);
  assert.deepEqual([...sub.tasks.keys()].sort(), ["base", "mid-a", "mid-b", "top"]);
  assert.deepEqual(computeStages(sub), [["base"], ["mid-a", "mid-b"], ["top"]]);
  // Tie between base->mid-a->top and base->mid-b->top broken lexicographically
  assert.deepEqual(criticalPath(sub), { total_ms: 35, path: ["base", "mid-a", "top"] });

  assert.throws(
    () => selectSubgraph(graph, ["nope"]),
    (err) => {
      return err instanceof GraphError && err.code === "UNKNOWN_TASK";
    },
  );
  assert.deepEqual(computeStages(buildGraph({ tasks: [] })), []);
  assert.deepEqual(criticalPath(buildGraph({ tasks: [] })), { total_ms: 0, path: [] });
});

test("runPlan enforces maxConcurrency, deterministic dispatch order, skip propagation, and failFast", async () => {
  const graph = buildGraph({
    tasks: [
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "d", deps: ["a"] },
      { id: "e", deps: ["d"] },
    ],
  });

  // Concurrency cap = 2, continue-on-error (failFast: false)
  let inFlight = 0;
  let peak = 0;
  const started = [];
  const resContinue = await runPlan(
    graph,
    async (task) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      started.push(task.id);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      if (task.id === "a") throw new Error("boom");
      return task.id.toUpperCase();
    },
    { maxConcurrency: 2, failFast: false },
  );

  assert.equal(peak, 2);
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.equal(resContinue.ok, false);
  assert.equal(resContinue.results.a.status, "failed");
  assert.equal(resContinue.results.b.status, "ok");
  assert.equal(resContinue.results.c.status, "ok");
  assert.equal(resContinue.results.d.status, "skipped");
  assert.deepEqual(resContinue.results.d.skipped_by, ["a"]);
  assert.equal(resContinue.results.e.status, "skipped");
  assert.deepEqual(resContinue.results.e.skipped_by, ["d"]);
  assert.deepEqual(resContinue.summary, { ok: 2, failed: 1, skipped: 2, cancelled: 0 });

  // failFast: true with maxConcurrency: 1 stops before starting independent tasks b and c
  const resFast = await runPlan(
    graph,
    async (task) => {
      if (task.id === "a") throw new Error("fail early");
      return "ok";
    },
    { maxConcurrency: 1, failFast: true },
  );
  assert.equal(resFast.ok, false);
  assert.equal(resFast.results.a.status, "failed");
  assert.equal(resFast.results.d.status, "skipped");
  assert.equal(resFast.results.e.status, "skipped");
  assert.equal(resFast.results.b.status, "cancelled");
  assert.equal(resFast.results.c.status, "cancelled");
  assert.deepEqual(resFast.summary, { ok: 0, failed: 1, skipped: 2, cancelled: 2 });

  await assert.rejects(() => runPlan(graph, async () => {}, { maxConcurrency: 0 }), RangeError);
});

test("CLI supports validate, plan, critical-path, --target, and error exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "arena-dag-cli-"));
  try {
    const graphPath = join(dir, "graph.json");
    writeFileSync(
      graphPath,
      JSON.stringify({
        tasks: [
          { id: "a", duration_ms: 5 },
          { id: "b", deps: ["a"], duration_ms: 15 },
          { id: "c", duration_ms: 100 },
        ],
      }),
    );

    const val = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "validate", graphPath, "--target", "b"],
      { encoding: "utf8" },
    );
    assert.equal(val.status, 0, val.stderr);
    assert.deepEqual(JSON.parse(val.stdout), { ok: true, task_count: 2 });

    const plan = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "plan", graphPath, "--target", "b"],
      { encoding: "utf8" },
    );
    assert.equal(plan.status, 0, plan.stderr);
    assert.deepEqual(JSON.parse(plan.stdout), { stages: [["a"], ["b"]] });

    const cp = spawnSync(
      process.execPath,
      [join(ROOT, "src/cli.mjs"), "critical-path", graphPath, "--target", "b"],
      { encoding: "utf8" },
    );
    assert.equal(cp.status, 0, cp.stderr);
    assert.deepEqual(JSON.parse(cp.stdout), { total_ms: 20, path: ["a", "b"] });

    const cycPath = join(dir, "cycle.json");
    writeFileSync(
      cycPath,
      JSON.stringify({
        tasks: [
          { id: "x", deps: ["y"] },
          { id: "y", deps: ["x"] },
        ],
      }),
    );
    const cyc = spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "validate", cycPath], {
      encoding: "utf8",
    });
    assert.equal(cyc.status, 1);
    const errObj = JSON.parse(cyc.stderr);
    assert.equal(errObj.code, "CYCLE");
    assert.deepEqual(errObj.details.cycle, ["x", "y", "x"]);

    const badCmd = spawnSync(process.execPath, [join(ROOT, "src/cli.mjs"), "bogus", graphPath], {
      encoding: "utf8",
    });
    assert.equal(badCmd.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
