# Arena

Arena compares agent setups head to head on fixed tasks. This document describes setup recipes, the task folder format, workspace copying and hidden-test injection, starter tasks, the match engine, measurements, statistical rules, and the HTTP API.

## Setup recipes (`server/src/arena/recipes.ts`)

A setup recipe describes how an agent setup works: its tool, model, effort level, provider account, optional prompt and skill files, and optional helper agents with their own models.

### Schema

Recipes are validated with strict Zod schemas (`z.strictObject`), so unknown fields are rejected at every level.

```json
{
  "name": "Opus orchestrator with Haiku coder",
  "description": "Plans in Opus and hands leaf modules to a Haiku helper.",
  "tool": "claude",
  "model": "opus",
  "effort": "high",
  "provider_account": "claude-personal",
  "prompt": "Plan the modules before editing files.",
  "skill_files": [
    {
      "path": "skills/orchestrate.md",
      "content": "# Orchestrate\nKeep changes focused and run tests.\n"
    }
  ],
  "helper_agents": [
    {
      "name": "coder",
      "role": "Implements leaf modules",
      "model": "haiku",
      "effort": "medium",
      "prompt": "Implement the requested module without unrelated changes."
    }
  ]
}
```

Field rules:

- `name` (required): non-empty display name, up to 120 characters, no control characters.
- `description` (optional): up to 1000 characters, no NUL bytes.
- `tool` (required): lowercase identifier matching `/^[a-z][a-z0-9_-]{0,31}$/` (for example `claude`, `codex`, `pi`).
- `model` (required): safe model name validated by `isSafeModelName` from `@holt/shared` (never starts with `-`, no whitespace or shell metacharacters).
- `effort` (optional, nullable): one of `low`, `medium`, `high`, `xhigh`, `max`, or `null` / omitted for the model's default.
- `provider_account` (required): lowercase identifier matching `/^[a-z][a-z0-9_-]{0,63}$/` identifying which provider account the setup uses.
- `prompt` (optional): inline prompt text, up to 64 KiB UTF-8, no NUL bytes.
- `skill_files` (optional, default `[]`): up to 32 entries (`path` + `content`), at most 256 KiB per file and 1 MiB total. Every `path` must be a unique relative POSIX path with no leading or trailing `/`, no backslashes, no control characters, and no `.`, `..`, or `.git` segments.
- `helper_agents` (optional, default `[]`): up to 16 entries with unique `name`s (`/^[a-z][a-z0-9_-]{0,63}$/`), required `model`, and optional `role`, `tool`, `effort`, `provider_account`, and `prompt`.

### Immutable versioned storage

`RecipeStore` stores recipes under `<data_dir>/arena/recipes/<id>/`:

- `<data_dir>/arena/recipes/<id>/v1.json`
- `<data_dir>/arena/recipes/<id>/v2.json`

Each stored file adds `schema_version` (`1`), `id`, `version` (`1, 2, ...`), `created_at` (UTC ISO-8601), and `content_hash` (a deterministic SHA-256 hex digest over the canonicalized recipe specification).

A stored version is never modified in place:

- `store.create(id, input)` writes `v1.json` with mode `0400` and fails if the recipe already exists.
- `store.update(id, input)` writes `v<latest + 1>.json` via a temporary file and `linkSync` (which refuses `EEXIST`), leaving every earlier version untouched.
- Reads open directories and files with `O_NOFOLLOW`, reject symlinks, validate the full stored schema, and verify `id`, `version`, and `content_hash`.

## Task format (`server/src/arena/tasks.ts`)

Each task is a self-contained folder under `arena/tasks/<id>/`:

```text
arena/tasks/<id>/
  task.json           # Task manifest (strict Zod validation)
  instructions.md     # Problem specification shown to the agent
  starting-point/     # Plain project files (no nested .git)
  hidden-tests/       # Hidden test files copied in only after a run ends
```

### Manifest (`task.json`)

```json
{
  "schema_version": 1,
  "id": "s-env-template",
  "title": "Env file parser and schema validator CLI",
  "tier": "S",
  "kind": "bulk-implementation",
  "time_limit_seconds": 300,
  "starting_point": "starting-point",
  "instructions": "instructions.md",
  "hidden_tests": "hidden-tests",
  "check_command": ["node", "--test", "test/hidden/check.test.mjs"]
}
```

Validation rules:

- Unknown fields are rejected (`z.strictObject`).
- `id`: `/^[a-z0-9][a-z0-9_-]{0,63}$/`, matching the folder name when loaded through `loadArenaTasks`.
- `tier`: `"S"` or `"M"`.
- `kind`: `"bulk-implementation"`.
- `time_limit_seconds`: integer from `30` to `7200`.
- `starting_point`, `instructions`, and `hidden_tests`: safe relative POSIX paths inside the task folder that do not overlap each other and contain no `.`, `..`, or `.git` segments.
- `check_command`: non-empty argument list (never run through a shell); `check_command[0]` must be a bare program name (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`).
- No relative file path inside `hidden_tests` may collide with a file in `starting_point`.
- Symlinks, special files (FIFOs, sockets, devices), and `.git` directories anywhere inside a task folder are refused.

### Deterministic task version hash

`hashTaskFolder(taskDir)` (and `loadArenaTask(taskDir).version`) computes a deterministic SHA-256 hex digest over the entire task folder:

1. Walks the folder with `O_NOFOLLOW`, refusing any symlink, special file, `.git` entry, or escaping path.
2. Sorts every entry (directories and regular files) in UTF-8 byte order (`Buffer.compare`) of its POSIX relative path.
3. Feeds unambiguous length-prefixed records into SHA-256:
   - Header: `holt-arena-task-v1\0`
   - Directory: `D\0<pathByteLen>:<pathUtf8>\0`
   - Regular file: `F\0<pathByteLen>:<pathUtf8>\0<0|1>\0<contentByteLen>:<contentBytes>\0` (where `<0|1>` records whether any executable bit `0o111` is set).

Changing any file's content, adding or removing a file, renaming a file, or toggling an executable bit produces a new version hash.

### Workspace creation and hidden-test injection

Two copy functions manage run workspaces:

1. `createTaskWorkspace(task, destDir)` copies only `starting-point/` into a fresh empty directory (never `hidden-tests/`, `task.json`, `instructions.md`, or any reference solution), preserving executable bits. It then initializes a git repository on branch `main` and creates the initial commit with a fixed identity (`Holt Arena <arena@holt.local>`) and date (`2025-01-01T00:00:00Z`) using `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`, so the initial commit SHA is reproducible across machines.
2. `copyHiddenTests(task, workspaceDir)` copies `hidden-tests/` into a finished workspace after a run ends. Because the finished workspace was written by an untrusted agent, every path component is opened one step at a time through `/proc/self/fd/<dirFd>/<name>` with `O_NOFOLLOW`. It pre-checks every target path before writing and refuses if the workspace root or any intermediate directory is a symlink or non-directory, or if any leaf destination is a symlink, directory, special file, or hard link (`nlink > 1`). If the agent pre-created a plain regular file (`nlink === 1`) at a hidden-test path, it is safely unlinked inside the pinned directory handle and recreated with `O_CREAT | O_EXCL | O_NOFOLLOW`.

## Starter tasks

Starter tasks live in `arena/tasks/`, with matching reference solutions stored separately in `arena/reference-solutions/<id>/` (outside `starting-point/` and never copied into run workspaces). Each starter task is a self-contained Node 22 ESM project using only the built-in test runner (`node --test`), with no `npm install` and no network access.

| ID               | Tier | Kind                  | Summary                                                                                        |
| ---------------- | ---- | --------------------- | ---------------------------------------------------------------------------------------------- |
| `s-env-template` | S    | `bulk-implementation` | `.env` file parser, typed schema validator, and CLI                                            |
| `s-semver-range` | S    | `bulk-implementation` | Strict SemVer 2.0.0 parser, comparator, range matcher, and CLI                                 |
| `s-log-rollup`   | S    | `bulk-implementation` | JSONL request-log filter, percentile rollup aggregator, Markdown formatter, and CLI            |
| `m-task-dag`     | M    | `bulk-implementation` | Multi-module task DAG validator, wave planner, critical path, concurrent scheduler, and CLI    |
| `m-mini-kv`      | M    | `bulk-implementation` | Append-only WAL key-value store with checksums, TTL, atomic snapshots, crash recovery, and CLI |

## Writing a new task

1. Create `arena/tasks/<id>/` with `task.json`, `instructions.md`, `starting-point/`, and `hidden-tests/`.
2. Keep `starting-point/` as plain files (no `.git`, no `node_modules`), with clear exported stubs, a `package.json` (`"type": "module"`), and visible example tests in `test/example.test.mjs`.
3. Write `instructions.md` so every behavior and edge case tested by `hidden-tests/` is explicitly stated.
4. Put hidden tests in `hidden-tests/test/hidden/check.test.mjs` (never overlapping any file in `starting-point/`), including a syntax check (`node --check`), end-to-end CLI execution checks, and edge-case tests.
5. Add a reference solution under `arena/reference-solutions/<id>/` containing the files that solve the task.
6. Run `pnpm --filter @holt/server test` — `server/tests/arena-starter-tasks.test.ts` automatically discovers every task in `arena/tasks/` and verifies that the untouched starting point fails `check_command` while the reference solution passes both `check_command` and `node --test`.

## Matches (`server/src/arena/match.ts`, `store.ts`, `runner.ts`)

A match runs one task version against two or more recipe versions for `N` repeats (default `3`, maximum `50`). Only one match runs at a time; starting a second while one is running returns `409 Conflict`.

### Scheduling and shared limits

- **Account isolation:** Every recipe occupies its `provider_account` plus any `provider_account` named by its `helper_agents`. Runs that share any account never overlap. Runs with disjoint accounts run side by side.
- **Fair interleaving:** Runs are queued by repeat across setups (`repeat 1: A, B; repeat 2: A, B; ...`) rather than running all repeats of one setup before the next.
- **Shared session limit:** Active Arena runs count toward `sessions.max_sessions` alongside Work sessions and Applier drafts. When capacity is full, queued Arena runs wait for a free slot rather than exceeding the limit.
- **Cancel and restart:** Cancelling a match aborts active runs and marks queued and active runs `cancelled`. After a server restart, any match or run left in progress becomes `interrupted`; it is never silently repeated and never counted as passed or failed.
- **Database storage (`0019_arena.sql`):** `arena_matches` and `arena_runs` store only ids, version hashes, accounts, timings, check results, question/stop counts, and limit readings — never prompt text, instructions, transcripts, or agent output.
- **No runner configured:** When Holt starts without an `ArenaRunner`, all read endpoints and recipe edits still work, while `POST /api/arena/matches` refuses with `503`.

### Estimate confirmation

Before starting a match, call `POST /api/arena/estimate`. Estimates are computed strictly from earlier `finished` runs of the exact same task version and recipe version. When there are none (or usage is unpriced), the estimate reports `unknown` instead of guessing.

The estimate response includes a deterministic `estimate_hash`. `POST /api/arena/matches` must echo that `estimate_hash`. If the task version, earlier runs, or availability changed before confirmation, the server refuses with `409 Conflict` and returns the updated estimate.

### Measurements per run

- **Tokens and API-equivalent dollars:** Read from `usage_events` by the run's `holt-<8 hex>` session id using the price catalog (`prices/models.toml`). Unknown prices stay `null` (`unknown`), never `0`.
- **Percent of plan (`5h` and `7d`):** Computed from `limit_snapshots` before and after the run, and left blank with a reason code whenever attribution would be misleading:
  - `missing_before_reading` / `missing_after_reading` — no snapshot before or after (the normal case for Claude, where readings are entered by hand)
  - `stale_before_reading` / `stale_after_reading` — snapshot is older than the freshness bound
  - `window_reset` — the subscription window reset between readings
  - `other_account_usage` — another usage event, Work session, Applier draft, or overlapping run used the same provider during the span
  - `multiple_accounts` — the recipe spans multiple provider accounts
  - `unsupported_provider` — the setup's tool has no tracked limit snapshots
  - `run_not_finished` — the run was cancelled, interrupted, or failed before finishing
- **Other counts:** Wall-clock duration (`duration_ms`), `questions`, and `stops`.

### Results and statistical rules (`server/src/arena/results.ts`)

Results are grouped strictly by `(task_id, task_version)`. Two versions of a task are never mixed. `interrupted`, `cancelled`, and in-progress runs are excluded and counted visibly. Every reported metric carries its own sample count `n`.

Pairwise comparisons reuse `server/src/eval/stats.ts`:

- **Under 10 runs per setup:** `"too few to compare"`, and no setup is named as better.
- **10 to 29 runs per setup:** `"inconclusive"`, and no setup is named as better.
- **30 or more runs per setup:** `"difference found in this sample"` only for a metric whose 95% interval for the difference excludes zero (Newcombe-Wilson for pass rate; percentile bootstrap for continuous medians). Otherwise `"inconclusive"`.

## HTTP API (`/api/arena`)

All routes require owner sign-in, refuse foreign `Origin` headers (`403`) and agent-socket requests (`403`), and set `cache-control: no-store`. Match creation, cancellation, and recipe changes are recorded in the audit log with ids and counts only.

- `GET /api/arena/tasks` — list available tasks (`id`, `title`, `tier`, `kind`, `time_limit_seconds`, `version`; never hidden-test names, hidden-test contents, or reference solutions).
- `GET /api/arena/recipes` — list the latest version of every setup recipe.
- `GET /api/arena/recipes/:id` — read one recipe and all of its stored versions.
- `POST /api/arena/recipes` — create a recipe at version `1`.
- `PUT /api/arena/recipes/:id` — save a new immutable version of an existing recipe.
- `POST /api/arena/estimate` — calculate an estimate and confirmation `estimate_hash`.
- `POST /api/arena/matches` — start a match after confirming `estimate_hash`.
- `GET /api/arena/matches` — list matches newest first.
- `GET /api/arena/matches/:id` — get one match and all of its runs with measurements.
- `POST /api/arena/matches/:id/cancel` — cancel a running match.
- `GET /api/arena/results` — get grouped results and comparisons (optional `task_id` and `task_version` query filters).
