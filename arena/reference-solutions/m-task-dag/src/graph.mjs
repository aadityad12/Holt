export class GraphError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "GraphError";
    this.code = code;
    this.details = details;
  }
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeCycle(nodes) {
  // nodes is [n0, n1, ..., n_{k-1}] where each node depends on the next (wrapping around)
  let minIdx = 0;
  for (let i = 1; i < nodes.length; i += 1) {
    if (cmpStr(nodes[i], nodes[minIdx]) < 0) {
      minIdx = i;
    }
  }
  const rotated = [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)];
  rotated.push(rotated[0]);
  return rotated;
}

function detectCycle(tasks) {
  const ids = [...tasks.keys()].sort(cmpStr);
  // 0 = unvisited, 1 = visiting, 2 = done
  const state = new Map();
  const stack = [];
  const stackIndex = new Map();

  function dfs(id) {
    state.set(id, 1);
    stackIndex.set(id, stack.length);
    stack.push(id);

    const task = tasks.get(id);
    for (const dep of task.deps) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const start = stackIndex.get(dep);
        return canonicalizeCycle(stack.slice(start));
      }
      if (depState === 0) {
        const found = dfs(dep);
        if (found !== null) return found;
      }
    }

    stack.pop();
    stackIndex.delete(id);
    state.set(id, 2);
    return null;
  }

  for (const id of ids) {
    if ((state.get(id) ?? 0) === 0) {
      const found = dfs(id);
      if (found !== null) return found;
    }
  }
  return null;
}

export function buildGraph(input) {
  if (input === null || typeof input !== "object" || !Array.isArray(input.tasks)) {
    throw new GraphError("INVALID_GRAPH", "Input must be an object with a tasks array");
  }

  const tasks = new Map();
  for (const raw of input.tasks) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new GraphError("INVALID_GRAPH", "Each task must be an object");
    }
    if (typeof raw.id !== "string" || raw.id.length === 0 || /\s/.test(raw.id)) {
      throw new GraphError(
        "INVALID_GRAPH",
        "Task id must be a non-empty string with no whitespace",
      );
    }
    if (tasks.has(raw.id)) {
      throw new GraphError("DUPLICATE_TASK", `Duplicate task id "${raw.id}"`, { id: raw.id });
    }
    let deps = [];
    if (raw.deps !== undefined) {
      if (
        !Array.isArray(raw.deps) ||
        !raw.deps.every((d) => typeof d === "string" && d.length > 0)
      ) {
        throw new GraphError("INVALID_GRAPH", `Task "${raw.id}" has invalid deps`);
      }
      deps = [...new Set(raw.deps)].sort(cmpStr);
    }
    let duration_ms = 1;
    if (raw.duration_ms !== undefined) {
      if (
        typeof raw.duration_ms !== "number" ||
        !Number.isFinite(raw.duration_ms) ||
        raw.duration_ms <= 0
      ) {
        throw new GraphError("INVALID_GRAPH", `Task "${raw.id}" has invalid duration_ms`);
      }
      duration_ms = raw.duration_ms;
    }
    tasks.set(raw.id, { id: raw.id, deps, duration_ms });
  }

  for (const task of tasks.values()) {
    for (const dep of task.deps) {
      if (!tasks.has(dep)) {
        throw new GraphError(
          "UNKNOWN_DEPENDENCY",
          `Task "${task.id}" depends on unknown task "${dep}"`,
          { task: task.id, dependency: dep },
        );
      }
    }
  }

  const cycle = detectCycle(tasks);
  if (cycle !== null) {
    throw new GraphError("CYCLE", `Dependency cycle detected: ${cycle.join(" -> ")}`, { cycle });
  }

  return { tasks };
}

export function selectSubgraph(graph, targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new GraphError("INVALID_GRAPH", "targets must be a non-empty array");
  }
  const keep = new Set();
  const queue = [];
  for (const target of targets) {
    if (typeof target !== "string" || !graph.tasks.has(target)) {
      throw new GraphError("UNKNOWN_TASK", `Unknown target task "${String(target)}"`, {
        id: target,
      });
    }
    if (!keep.has(target)) {
      keep.add(target);
      queue.push(target);
    }
  }
  while (queue.length > 0) {
    const id = queue.shift();
    for (const dep of graph.tasks.get(id).deps) {
      if (!keep.has(dep)) {
        keep.add(dep);
        queue.push(dep);
      }
    }
  }

  const tasks = new Map();
  for (const id of [...keep].sort(cmpStr)) {
    const task = graph.tasks.get(id);
    tasks.set(id, { id: task.id, deps: [...task.deps], duration_ms: task.duration_ms });
  }
  return { tasks };
}

export function computeStages(graph) {
  if (graph.tasks.size === 0) return [];
  const depth = new Map();

  function getDepth(id) {
    if (depth.has(id)) return depth.get(id);
    const task = graph.tasks.get(id);
    let d = 0;
    for (const dep of task.deps) {
      d = Math.max(d, getDepth(dep) + 1);
    }
    depth.set(id, d);
    return d;
  }

  const waves = [];
  for (const id of graph.tasks.keys()) {
    const d = getDepth(id);
    while (waves.length <= d) waves.push([]);
    waves[d].push(id);
  }
  for (const wave of waves) {
    wave.sort(cmpStr);
  }
  return waves;
}

export function criticalPath(graph) {
  if (graph.tasks.size === 0) return { total_ms: 0, path: [] };
  const memo = new Map();

  function bestTo(id) {
    if (memo.has(id)) return memo.get(id);
    const task = graph.tasks.get(id);
    if (task.deps.length === 0) {
      const res = { total_ms: task.duration_ms, path: [id] };
      memo.set(id, res);
      return res;
    }
    let best = null;
    for (const dep of task.deps) {
      const prev = bestTo(dep);
      const candidate = {
        total_ms: prev.total_ms + task.duration_ms,
        path: [...prev.path, id],
      };
      if (
        best === null ||
        candidate.total_ms > best.total_ms ||
        (candidate.total_ms === best.total_ms &&
          cmpStr(candidate.path.join("\0"), best.path.join("\0")) < 0)
      ) {
        best = candidate;
      }
    }
    memo.set(id, best);
    return best;
  }

  let overall = null;
  for (const id of [...graph.tasks.keys()].sort(cmpStr)) {
    const candidate = bestTo(id);
    if (
      overall === null ||
      candidate.total_ms > overall.total_ms ||
      (candidate.total_ms === overall.total_ms &&
        cmpStr(candidate.path.join("\0"), overall.path.join("\0")) < 0)
    ) {
      overall = candidate;
    }
  }
  return overall;
}
