import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const GRAPH_URL = pathToFileURL(join(ROOT, "src/graph.mjs")).href;
const SCHED_URL = pathToFileURL(join(ROOT, "src/scheduler.mjs")).href;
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

let graphPromise;
let schedPromise;
const loadGraph = () => (graphPromise ??= import(GRAPH_URL));
const loadScheduler = () => (schedPromise ??= import(SCHED_URL));

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "arena-dag-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
}

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

const flush = () => new Promise((r) => setImmediate(r));

test("buildGraph normalizes tasks, deduplicates and sorts deps, and defaults duration_ms to 1", async () => {
  const { buildGraph } = await loadGraph();
  const graph = buildGraph({
    tasks: [
      { id: "b" },
      { id: "a", duration_ms: 15 },
      { id: "c", deps: ["b", "a", "b"], duration_ms: 2.5 },
    ],
  });

  assert.ok(graph.tasks instanceof Map);
  assert.equal(graph.tasks.size, 3);
  assert.deepEqual(graph.tasks.get("b"), { id: "b", deps: [], duration_ms: 1 });
  assert.deepEqual(graph.tasks.get("c"), { id: "c", deps: ["a", "b"], duration_ms: 2.5 });
});

test("buildGraph throws GraphError(INVALID_GRAPH) on malformed input, ids, deps, or durations", async () => {
  const { buildGraph, GraphError } = await loadGraph();
  const badInputs = [
    null,
    {},
    { tasks: "nope" },
    { tasks: [{ id: "" }] },
    { tasks: [{ id: "has space" }] },
    { tasks: [{ id: "a", deps: "b" }] },
    { tasks: [{ id: "a", deps: [123] }] },
    { tasks: [{ id: "a", duration_ms: 0 }] },
    { tasks: [{ id: "a", duration_ms: -5 }] },
    { tasks: [{ id: "a", duration_ms: Number.POSITIVE_INFINITY }] },
  ];
  for (const input of badInputs) {
    assert.throws(
      () => buildGraph(input),
      (err) => err instanceof GraphError && err.code === "INVALID_GRAPH",
    );
  }
});

test("buildGraph throws DUPLICATE_TASK and UNKNOWN_DEPENDENCY with details", async () => {
  const { buildGraph, GraphError } = await loadGraph();
  assert.throws(
    () => buildGraph({ tasks: [{ id: "dup" }, { id: "dup" }] }),
    (err) =>
      err instanceof GraphError && err.code === "DUPLICATE_TASK" && err.details?.id === "dup",
  );
  assert.throws(
    () => buildGraph({ tasks: [{ id: "child", deps: ["ghost"] }] }),
    (err) =>
      err instanceof GraphError &&
      err.code === "UNKNOWN_DEPENDENCY" &&
      err.details?.task === "child" &&
      err.details?.dependency === "ghost",
  );
});

test("buildGraph detects self-cycles and canonicalizes multi-node cycles to smallest id", async () => {
  const { buildGraph, GraphError } = await loadGraph();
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
          { id: "root" },
          { id: "c", deps: ["a"] },
          { id: "a", deps: ["b"] },
          { id: "b", deps: ["c"] },
          { id: "tail", deps: ["c"] },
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

test("selectSubgraph prunes to transitive dependencies of multiple targets without mutating source", async () => {
  const { buildGraph, selectSubgraph } = await loadGraph();
  const graph = buildGraph({
    tasks: [
      { id: "base" },
      { id: "left", deps: ["base"] },
      { id: "right", deps: ["base"] },
      { id: "top", deps: ["left"] },
      { id: "unused" },
    ],
  });

  const sub = selectSubgraph(graph, ["top", "right"]);
  assert.deepEqual([...sub.tasks.keys()].sort(), ["base", "left", "right", "top"]);
  assert.equal(graph.tasks.size, 5);
});

test("selectSubgraph throws GraphError on empty targets or unknown target id", async () => {
  const { buildGraph, selectSubgraph, GraphError } = await loadGraph();
  const graph = buildGraph({ tasks: [{ id: "a" }] });

  assert.throws(
    () => selectSubgraph(graph, []),
    (err) => err instanceof GraphError && err.code === "INVALID_GRAPH",
  );
  assert.throws(
    () => selectSubgraph(graph, "a"),
    (err) => err instanceof GraphError && err.code === "INVALID_GRAPH",
  );
  assert.throws(
    () => selectSubgraph(graph, ["missing"]),
    (err) =>
      err instanceof GraphError && err.code === "UNKNOWN_TASK" && err.details?.id === "missing",
  );
});

test("computeStages groups uneven-depth DAGs into sorted parallel waves and handles empty graphs", async () => {
  const { buildGraph, computeStages } = await loadGraph();
  assert.deepEqual(computeStages(buildGraph({ tasks: [] })), []);

  const graph = buildGraph({
    tasks: [
      { id: "r2" },
      { id: "r1" },
      { id: "m1", deps: ["r1"] },
      { id: "m2", deps: ["m1"] },
      { id: "join", deps: ["r2", "m2"] },
    ],
  });
  assert.deepEqual(computeStages(graph), [["r1", "r2"], ["m1"], ["m2"], ["join"]]);
});

test("criticalPath finds longest duration path and breaks ties lexicographically", async () => {
  const { buildGraph, criticalPath } = await loadGraph();
  assert.deepEqual(criticalPath(buildGraph({ tasks: [] })), { total_ms: 0, path: [] });

  // Longer duration with fewer hops beats shorter duration with more hops
  const weighted = buildGraph({
    tasks: [
      { id: "s1", duration_ms: 10 },
      { id: "s2", deps: ["s1"], duration_ms: 10 },
      { id: "s3", deps: ["s2"], duration_ms: 10 },
      { id: "heavy", duration_ms: 50 },
    ],
  });
  assert.deepEqual(criticalPath(weighted), { total_ms: 50, path: ["heavy"] });

  // Tie broken lexicographically by path.join("\0")
  const tied = buildGraph({
    tasks: [
      { id: "base", duration_ms: 10 },
      { id: "mid-b", deps: ["base"], duration_ms: 20 },
      { id: "mid-a", deps: ["base"], duration_ms: 20 },
      { id: "top", deps: ["mid-a", "mid-b"], duration_ms: 5 },
    ],
  });
  assert.deepEqual(criticalPath(tied), { total_ms: 35, path: ["base", "mid-a", "top"] });
});

test("runPlan executes a DAG respecting dependencies, outputs, and 1-based start_order", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();
  const graph = buildGraph({
    tasks: [
      { id: "a" },
      { id: "b", deps: ["a"] },
      { id: "c", deps: ["a"] },
      { id: "d", deps: ["b", "c"] },
    ],
  });

  const done = new Set();
  const res = await runPlan(graph, async (task) => {
    for (const dep of task.deps) {
      assert.ok(done.has(dep), `${task.id} started before dependency ${dep} finished`);
    }
    await Promise.resolve();
    done.add(task.id);
    return `out:${task.id}`;
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.summary, { ok: 4, failed: 0, skipped: 0, cancelled: 0 });
  assert.equal(res.results.a.start_order, 1);
  assert.equal(res.results.b.start_order, 2);
  assert.equal(res.results.c.start_order, 3);
  assert.equal(res.results.d.start_order, 4);
  assert.equal(res.results.d.output, "out:d");
});

test("runPlan enforces maxConcurrency and dispatches ready tasks in lexicographical order", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();
  const graph = buildGraph({
    tasks: [{ id: "d" }, { id: "b" }, { id: "a" }, { id: "c" }],
  });

  const gates = { a: deferred(), b: deferred(), c: deferred(), d: deferred() };
  let inFlight = 0;
  let peak = 0;
  const started = [];

  const runPromise = runPlan(
    graph,
    async (task) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      started.push(task.id);
      const val = await gates[task.id].promise;
      inFlight -= 1;
      return val;
    },
    { maxConcurrency: 2 },
  );

  await flush();
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(inFlight, 2);

  gates.b.resolve("B");
  await flush();
  assert.deepEqual(started, ["a", "b", "c"]);

  gates.a.resolve("A");
  gates.c.resolve("C");
  gates.d.resolve("D");

  const res = await runPromise;
  assert.equal(res.ok, true);
  assert.equal(peak, 2);
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  assert.equal(res.results.a.start_order, 1);
  assert.equal(res.results.b.start_order, 2);
  assert.equal(res.results.c.start_order, 3);
  assert.equal(res.results.d.start_order, 4);
});

test("runPlan rejects invalid maxConcurrency with RangeError", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();
  const graph = buildGraph({ tasks: [{ id: "a" }] });

  for (const bad of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(() => runPlan(graph, async () => {}, { maxConcurrency: bad }), RangeError);
  }
});

test("runPlan handles empty graphs and non-Error rejections", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();

  const emptyRes = await runPlan(buildGraph({ tasks: [] }), async () => "x");
  assert.equal(emptyRes.ok, true);
  assert.deepEqual(emptyRes.results, {});
  assert.deepEqual(emptyRes.summary, { ok: 0, failed: 0, skipped: 0, cancelled: 0 });

  const failRes = await runPlan(buildGraph({ tasks: [{ id: "x" }] }), async () => {
    throw "raw-failure-string";
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.results.x.status, "failed");
  assert.equal(failRes.results.x.error, "raw-failure-string");
  assert.equal(failRes.results.x.start_order, 1);
});

test("runPlan propagates skipped status and accumulates sorted multi-parent skipped_by", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();
  const graph = buildGraph({
    tasks: [
      { id: "p1" },
      { id: "p2" },
      { id: "ok_parent" },
      { id: "mid", deps: ["p1"] },
      { id: "join", deps: ["mid", "p2", "ok_parent"] },
      { id: "leaf", deps: ["join"] },
    ],
  });

  const g1 = deferred();
  const g2 = deferred();
  const runPromise = runPlan(
    graph,
    async (task) => {
      if (task.id === "p1") return g1.promise;
      if (task.id === "p2") return g2.promise;
      return "ok";
    },
    { failFast: false },
  );

  // p1 fails first (skipping mid -> join -> leaf), then p2 fails later (adding p2 to join's skipped_by)
  g1.reject(new Error("p1 boom"));
  await flush();
  g2.reject(new Error("p2 boom"));

  const res = await runPromise;
  assert.equal(res.ok, false);
  assert.equal(res.results.ok_parent.status, "ok");
  assert.equal(res.results.mid.status, "skipped");
  assert.deepEqual(res.results.mid.skipped_by, ["p1"]);
  assert.equal(res.results.join.status, "skipped");
  assert.deepEqual(res.results.join.skipped_by, ["mid", "p2"]);
  assert.equal(res.results.leaf.status, "skipped");
  assert.deepEqual(res.results.leaf.skipped_by, ["join"]);
  assert.deepEqual(res.summary, { ok: 1, failed: 2, skipped: 3, cancelled: 0 });
});

test("runPlan with failFast lets in-flight tasks settle, skips blocked, and cancels unstarted", async () => {
  const { buildGraph } = await loadGraph();
  const { runPlan } = await loadScheduler();
  const graph = buildGraph({
    tasks: [
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "after_a", deps: ["a"] },
      { id: "after_b", deps: ["b"] },
    ],
  });

  const ga = deferred();
  const gb = deferred();
  const runPromise = runPlan(
    graph,
    async (task) => {
      if (task.id === "a") return ga.promise;
      if (task.id === "b") return gb.promise;
      return "should-not-run";
    },
    { maxConcurrency: 2, failFast: true },
  );

  await flush();
  // Both a and b are running; fail a while b is still in flight
  ga.reject(new Error("early fail"));
  await flush();
  // Now let in-flight b finish cleanly
  gb.resolve("b-done");

  const res = await runPromise;
  assert.equal(res.ok, false);
  assert.equal(res.results.a.status, "failed");
  assert.equal(res.results.b.status, "ok");
  assert.equal(res.results.b.output, "b-done");
  assert.equal(res.results.after_a.status, "skipped");
  assert.deepEqual(res.results.after_a.skipped_by, ["a"]);
  assert.equal(res.results.c.status, "cancelled");
  assert.equal(res.results.after_b.status, "cancelled");
  assert.deepEqual(res.summary, { ok: 1, failed: 1, skipped: 1, cancelled: 2 });
});

test("CLI runs validate, plan, and critical-path with repeated --target flags", () => {
  withTempDir((dir) => {
    const graphPath = join(dir, "graph.json");
    writeFileSync(
      graphPath,
      JSON.stringify({
        tasks: [
          { id: "a", duration_ms: 5 },
          { id: "b", deps: ["a"], duration_ms: 15 },
          { id: "c", deps: ["a"], duration_ms: 8 },
          { id: "unused", duration_ms: 999 },
        ],
      }),
    );

    const val = runCli(["validate", graphPath, "--target", "b", "--target", "c"]);
    assert.equal(val.status, 0, val.stderr);
    assert.deepEqual(JSON.parse(val.stdout), { ok: true, task_count: 3 });

    const plan = runCli(["plan", graphPath, "--target", "b", "--target", "c"]);
    assert.equal(plan.status, 0, plan.stderr);
    assert.deepEqual(JSON.parse(plan.stdout), { stages: [["a"], ["b", "c"]] });

    const cp = runCli(["critical-path", graphPath, "--target", "b"]);
    assert.equal(cp.status, 0, cp.stderr);
    assert.deepEqual(JSON.parse(cp.stdout), { total_ms: 20, path: ["a", "b"] });
  });
});

test("CLI writes structured GraphError JSON to stderr and exits 1", () => {
  withTempDir((dir) => {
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
    const cyc = runCli(["validate", cycPath]);
    assert.equal(cyc.status, 1);
    assert.equal(cyc.stdout, "");
    const errObj = JSON.parse(cyc.stderr);
    assert.equal(errObj.code, "CYCLE");
    assert.deepEqual(errObj.details.cycle, ["x", "y", "x"]);
  });
});

test("CLI exits 2 on unknown command, bad flags, or invalid/unreadable JSON", () => {
  withTempDir((dir) => {
    const badPath = join(dir, "bad.json");
    writeFileSync(badPath, "{bad");
    const goodPath = join(dir, "good.json");
    writeFileSync(goodPath, JSON.stringify({ tasks: [{ id: "a" }] }));

    // A command that always fails has not checked anything.
    assert.equal(runCli(["validate", goodPath]).status, 0);
    assert.equal(runCli(["bogus", badPath]).status, 2);
    assert.equal(runCli(["validate"]).status, 2);
    assert.equal(runCli(["validate", badPath]).status, 2);
    assert.equal(runCli(["validate", join(dir, "missing.json")]).status, 2);
    assert.equal(runCli(["validate", badPath, "--target"]).status, 2);
  });
});
