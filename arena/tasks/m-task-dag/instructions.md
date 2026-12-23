# Task Dependency DAG Planner and Concurrent Scheduler

Implement a multi-module task DAG engine (`src/graph.mjs`, `src/scheduler.mjs`, and `src/cli.mjs`) in this Node 22 ESM project using only built-in Node modules (no dependencies, no network).

## Exports in `src/graph.mjs`

### `GraphError`

An `Error` subclass with `code` (`string`) and optional `details` (`object`):

- `INVALID_GRAPH`: root input is not `{ tasks: [...] }`, or a task entry is malformed (`id` must be a non-empty string with no whitespace; `deps` if present must be an array of strings; `duration_ms` if present must be a finite positive number `> 0`).
- `DUPLICATE_TASK`: two tasks share the same `id` (`details: { id }`).
- `UNKNOWN_DEPENDENCY`: a task depends on an `id` not in `tasks` (`details: { task, dependency }`).
- `CYCLE`: the graph contains a dependency cycle (`details: { cycle: string[] }`).
- `UNKNOWN_TASK`: `selectSubgraph` was asked for a target not in the graph (`details: { id }`).

### `buildGraph(input)`

Validates `input` (`{ tasks: Array<{ id: string, deps?: string[], duration_ms?: number }> }`) and returns a normalized graph object:

- `tasks`: `Map<string, { id: string, deps: string[], duration_ms: number }>`
  - `deps` is deduplicated and sorted lexicographically (UTF-16 code unit order).
  - `duration_ms` defaults to `1`.
- Cycle detection rule:
  - A self-dependency (`a` depends on `a`) is a `CYCLE` with `details.cycle = ["a", "a"]`.
  - Any cycle must throw `GraphError("CYCLE", ...)` with `details.cycle` formatted as a closed dependency cycle `[n0, n1, ..., nk, n0]` where each `ni` depends on `n(i+1)` (or equivalently, traversing from task to dependency forms the cycle), rotated so `n0` is the lexicographically smallest node in the cycle. For example, if `a` depends on `b`, `b` depends on `c`, and `c` depends on `a`, `details.cycle` is `["a", "b", "c", "a"]`.

### `selectSubgraph(graph, targets)`

Given a graph from `buildGraph` and a non-empty array of target task IDs:

- Throw `GraphError("UNKNOWN_TASK", ...)` if any target ID is not in `graph.tasks`.
- Throw `GraphError("INVALID_GRAPH", ...)` if `targets` is not a non-empty array.
- Return a new normalized graph containing only the target tasks and all of their transitive dependencies.

### `computeStages(graph)`

Returns an array of parallel execution waves (`string[][]`):

- Wave `0` contains all tasks with zero dependencies.
- Wave `k` (`k > 0`) contains all tasks whose dependencies all appear in waves `< k` (and at least one dependency is in wave `k - 1`).
- Every wave is sorted lexicographically by task `id`.
- An empty graph (`tasks.size === 0`) returns `[]`.

### `criticalPath(graph)`

Computes the longest-duration dependency path (from a zero-dependency root to a sink, ordered dependency-first: `[root, ..., leaf]`):

- Returns `{ total_ms: number, path: string[] }`.
- For an empty graph, returns `{ total_ms: 0, path: [] }`.
- Break equal-duration ties deterministically by comparing candidate paths lexicographically (`path.join("\0")`, smaller wins).

## Exports in `src/scheduler.mjs`

### `runPlan(graph, runner, options = {})`

Executes the tasks in `graph` asynchronously using `runner(task)` (an async function that resolves on success or rejects on failure):

Options:

- `maxConcurrency?: number` (integer `>= 1`, default `Infinity`). Throw `RangeError` if not a positive integer (when finite).
- `failFast?: boolean` (default `false`).

Execution rules:

1. A task becomes ready once every task in its `deps` has finished with status `"ok"`.
2. Whenever fewer than `maxConcurrency` tasks are currently running and ready tasks exist (and execution has not stopped due to `failFast`), launch ready tasks in lexicographical order of `id`. Never exceed `maxConcurrency` simultaneous running `runner` calls.
3. If `runner(task)` resolves with value `output`:
   - Record `{ id, status: "ok", output, start_order }`.
4. If `runner(task)` rejects with `err`:
   - Record `{ id, status: "failed", error: err instanceof Error ? err.message : String(err), start_order }`.
   - Every downstream task that transitively depends on a failed task cannot run and must end with `{ id, status: "skipped", skipped_by: string[] }` where `skipped_by` is the sorted list of direct dependencies that failed or were skipped.
   - If `failFast: true`, stop launching any new tasks after the first failure; let already-running tasks settle, and mark every remaining unstarted task that is not transitively blocked by a failed task as `{ id, status: "cancelled" }`.
5. `start_order` is a 1-based integer assigned in the exact order tasks were dispatched to `runner`.
6. Return:

```js
{
  ok: boolean, // true iff every task has status "ok"
  results: Record<string, TaskResult>, // keyed by task id
  summary: {
    ok: number,
    failed: number,
    skipped: number,
    cancelled: number,
  },
}
```

## CLI in `src/cli.mjs`

Run via:

```bash
node src/cli.mjs <validate|plan|critical-path> <graph.json> [--target <id>]...
```

Behavior:

- `--target <id>` may be repeated to prune the graph via `selectSubgraph` before running the subcommand.
- `validate`: outputs `{"ok":true,"task_count":<n>}\n` and exits `0`.
- `plan`: outputs `{"stages":[[...],...]}\n` and exits `0`.
- `critical-path`: outputs `{"total_ms":<n>,"path":[...]}\n` and exits `0`.
- On a `GraphError`, print `{"error":err.message,"code":err.code,"details":err.details ?? null}\n` to `stderr` and exit `1`.
- On bad CLI arguments, unknown subcommand, or unreadable/invalid JSON file, print an error to `stderr` and exit `2`.

## Running the visible tests

```bash
node --test
```
