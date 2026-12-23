function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function runPlan(graph, runner, options = {}) {
  const maxConcurrency = options.maxConcurrency ?? Infinity;
  if (maxConcurrency !== Infinity && (!Number.isInteger(maxConcurrency) || maxConcurrency < 1)) {
    throw new RangeError("maxConcurrency must be a positive integer or Infinity");
  }
  const failFast = options.failFast === true;

  const allIds = [...graph.tasks.keys()].sort(cmpStr);
  const results = {};
  const dependents = new Map();
  const remainingDeps = new Map();
  const failedDeps = new Map();

  for (const id of allIds) {
    dependents.set(id, []);
    failedDeps.set(id, new Set());
  }
  for (const id of allIds) {
    const deps = graph.tasks.get(id).deps;
    remainingDeps.set(id, deps.length);
    for (const dep of deps) {
      dependents.get(dep).push(id);
    }
  }

  const ready = allIds.filter((id) => remainingDeps.get(id) === 0);
  const running = new Set();
  const started = new Set();
  let startCounter = 0;
  let hasFailed = false;

  function propagateSkip(sourceId) {
    const queue = [sourceId];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const child of dependents.get(current)) {
        failedDeps.get(child).add(current);
        if (results[child] === undefined && !running.has(child) && !started.has(child)) {
          results[child] = {
            id: child,
            status: "skipped",
            skipped_by: [...failedDeps.get(child)].sort(cmpStr),
          };
          queue.push(child);
        } else if (results[child]?.status === "skipped") {
          results[child].skipped_by = [...failedDeps.get(child)].sort(cmpStr);
        }
      }
    }
  }

  await new Promise((resolve) => {
    function maybeFinish() {
      if (running.size === 0) {
        if (failFast && hasFailed) {
          for (const id of allIds) {
            if (results[id] === undefined) {
              results[id] = { id, status: "cancelled" };
            }
          }
        }
        resolve();
      }
    }

    function dispatch() {
      ready.sort(cmpStr);
      while (!(failFast && hasFailed) && running.size < maxConcurrency && ready.length > 0) {
        const id = ready.shift();
        if (results[id] !== undefined) continue;
        started.add(id);
        running.add(id);
        startCounter += 1;
        const order = startCounter;
        const task = graph.tasks.get(id);

        Promise.resolve()
          .then(() => runner(task))
          .then(
            (output) => {
              running.delete(id);
              results[id] = { id, status: "ok", output, start_order: order };
              for (const child of dependents.get(id)) {
                const left = remainingDeps.get(child) - 1;
                remainingDeps.set(child, left);
                if (left === 0 && results[child] === undefined) {
                  ready.push(child);
                }
              }
              dispatch();
              maybeFinish();
            },
            (err) => {
              running.delete(id);
              hasFailed = true;
              results[id] = {
                id,
                status: "failed",
                error: err instanceof Error ? err.message : String(err),
                start_order: order,
              };
              propagateSkip(id);
              dispatch();
              maybeFinish();
            },
          );
      }
      maybeFinish();
    }

    dispatch();
  });

  const summary = { ok: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const id of allIds) {
    summary[results[id].status] += 1;
  }

  return {
    ok: summary.failed === 0 && summary.skipped === 0 && summary.cancelled === 0,
    results,
    summary,
  };
}
