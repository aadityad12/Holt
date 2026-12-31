# Arena

Arena compares agent setups head to head on fixed tasks. This document describes setup recipes, the task folder format, workspace copying and hidden-test injection, the single-run runner, starter tasks, the match engine, measurements, statistical rules, and the HTTP API.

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
      "path": "orchestrate/SKILL.md",
      "content": "---\nname: orchestrate\ndescription: Plan and delegate implementation.\n---\nKeep changes focused and run tests.\n"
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

## Running and grading

Arena has a service of its own because each run gets a `/proc` with only its own processes. The kernel refuses that mount while parts of the service's own `/proc` are covered, as `ProtectKernelTunables=yes` in `holt-chat.service` does. `holt-arena.service` leaves out that one setting and is otherwise as strict as the chat service or stricter. `provision.sh` restarts it after a change only while `holt` is stopped, as during an upgrade; otherwise it prints the command, because a restart ends the running matches.

The runner resolves `provider_account` to a configured provider name and uses the installed Claude Code, Codex or Gemini CLI with that tool's `agent` OAuth login. Configure one provider name per installed CLI login. The recipe sets the model and effort and appends its prompt to the task instructions. Skill paths are relative to the CLI's personal skills directory, so each skill has a named folder with a `SKILL.md` and optional supporting files. Claude Code reads these from `~/.claude/skills` and receives the helper definitions in a JSON file via `--agents`. Codex reads skills from `~/.agents/skills`. Only Claude Code setups can have helpers. Claude helpers use the parent provider account. Claude records helper usage under `projects/-workspace/<session-id>/subagents/`. The usage collector reads those files and Codex's dated session rollouts from the directory for that run.

Holt stages the deterministic starting point and sends the recipe through `agentctl arena-run <session-id>` to the Arena broker (`holt-arena.service`). The broker copies the starter as `agent`, then uses bubblewrap to give the run a private mount namespace, PID namespace, home, and temporary directory.

**What the agent may do.** The same for Claude Code, Codex and Gemini: a command or tool runs where a chat with Full access would run it unasked, and Holt's guard looks at every call. What Full access puts to the owner is refused and counted (`refusals`), because nobody is there to ask. A question gets “Use your best judgment and continue with the task as written.” and is counted too (`questions`). `stops` counts the interruptions and the time limit. All three tools have the network. Codex cannot start its own sandbox inside Arena's, so in Arena it runs with its `externalSandbox` policy and asks Holt about every command; the runner ends the run if Codex reports anything else. That policy is allowed only by `/usr/local/lib/holt/arena/codex/requirements.toml`, which `provision.sh` makes from the requirements of chats and only `holt-arena.service` sees. The [threat model](threat-model.md) says what this gives up.

**Whether a tool can start.** `notReady` asks the broker through `agentctl arena-ready <tool> <seconds>`. The answer is `ready`, or one of three codes: `sandbox_unavailable`, `login_unavailable`, or `login_too_close_to_expiry` with the seconds that are left. A run gets a copy of the sign-in without its refresh token, and the live login directory stays outside the sandbox, so the access token has to last for the time limit and ten minutes more. When it does not, Holt renews it outside Arena first: Claude Code with one short message to Haiku, Codex by asking its app server about the account, without a model. The tools renew a sign-in only shortly before it ends, so Holt may answer with the time to come back instead. Gemini has no renewal; use it in a chat. The provider can still revoke an access token during a run.

For Gemini the broker copies only the JSON files directly in `~/.gemini`, `antigravity`, `antigravity-cli` and `config` there, without `hooks.json` and `mcp_config.json`. A file that is no JSON, or an access token without a readable end, counts as `login_unavailable`. Holt's own hook file is mounted read-only in the run, as it is for chats.

**The end of a run.** At the time limit the tool is told to stop and has 8 seconds to write down its usage. After 15 seconds the broker kills it. Usage that a tool never wrote down stays unknown.

**What is kept of a run** (`ArenaRunEvidenceDto`). All of it is untrusted text, cut to the sizes in `shared/src/arena.ts` and without control codes. Output that is too long or broken cuts it and never fails the run.

- The diff: made after the agent has ended and before the hidden tests are there, in a sandbox without network or login. Both trees go into a new git repository, so the agent's `.git`, attributes and settings have no say. What the starting point's own `.gitignore` ignores is left out, and a file over 1 MiB is only named. If the diff cannot be made in 30 seconds, the run counts without it.
- The steps: the agent's messages, its tool calls with their main argument, refusals and errors, each with the seconds since the start. Of more than 400 the middle ones go.
- The agent's last message, the error a broken run ended with, and what the check printed.

**The check.** When the run's PID namespace has ended, Holt stages the hidden tests and the broker installs them with `copyHiddenTests`. Grading starts in a fresh namespace with a clean home and temporary directory, and no network, CLI login, or run logs. The check may write in the workspace, which is thrown away, but not over the hidden tests. Check commands resolve from `/usr/bin` and receive a fixed environment with Git hooks and fsmonitor disabled. Checks have up to 60 seconds. The verdict is the exit status; the end of the output is kept, and the cases are read from its top-level TAP lines (`ok 1 - name`). Write check code with the assumption that any candidate code imported into its process shares that process's authority. A task without `check_command` is not graded.

**Failure codes.** `usage_limit`, `login_unavailable`, `login_too_close_to_expiry`, `sandbox_unavailable`, `agent_failed` (the tool broke; the evidence has its message), `hidden_tests`, `check_failed`, `start_failed`, `task_permissions`, `unavailable`, `overdue` (the broker did not answer in time), `cleanup_failed` and `aborted`.

Install the task tree with the private permissions in [Operations](operations.md#install), including on upgrades. The runner refuses a task tree with unsafe ownership or permissions; one of the owner's own tasks must be private to `holt`. The starter tasks, hidden tests, and reference solutions are public on GitHub, and a network-capable setup could look them up. The isolation covers local filesystem and PID visibility between Arena runs. Host processes already running under `agent` can still access agent-owned files outside these namespaces. The working sandbox shares host networking, and the runs share host resources. Local namespaces cannot prevent deliberate communication over the network, resource contention, or tampering by a host process with the same UID. The broker removes scratch files after every run and sweeps abandoned scratch on restart. Per-run usage logs are kept for collection and pruned on broker startup after seven days.

### Installed runner smoke test

Deploy and provision using the install steps, then restart `holt-arena`, `holt-usage` and `holt` to apply their unit changes. Run `deploy/verify-boundary.sh` on the host: it has `holt-arena` itself start the sandboxes. With no Arena runs active, the following runs one S task with each installed CLI through the Arena broker and spends provider usage. Substitute a model offered by the account if needed. A fresh login may be required.

```bash
sudo systemd-run --quiet --wait --pipe --collect -p User=holt -p SupplementaryGroups=agent \
  /usr/bin/node --input-type=module - <<'JS'
import { randomBytes } from "node:crypto";
import { createArenaAgentRunner } from "/opt/holt/app/server/dist/arena/agent-runner.js";
import { loadArenaTask } from "/opt/holt/app/server/dist/arena/tasks.js";
const tools = ["claude", "codex"];
const providers = new Map(tools.map((name) => [name, {
  name, argv: [name], prompt: "", supportsReadOnly: false, readOnlyArgs: [],
}]));
const runner = createArenaAgentRunner({ providers });
const task = await loadArenaTask("/opt/holt/app/arena/tasks/s-env-template");
for (const tool of tools) {
  const sessionId = "holt-" + randomBytes(4).toString("hex");
  const recipe = {
    tool, provider_account: tool, model: tool === "claude" ? "opus" : "gpt-5.4",
    prompt: tool === "claude" ? "Delegate the implementation to the coder helper." : "",
    skill_files: [],
    helper_agents: tool === "claude" ? [{ name: "coder", model: "haiku", role: "Implement the task" }] : [],
  };
  console.log(sessionId, await runner.run({ sessionId, task, recipe }, new AbortController().signal));
}
JS
```

For each printed session ID, drop the `holt-` prefix and read the usage counters with `sudo -u holt sudo -n -u agent /usr/local/libexec/holt/agentctl usage-read <id8> ''`. Check for records for both runs and a Haiku record for the delegated Claude turn. Confirm an ordinary chat with each CLI still signs in and runs after the smoke test.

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
- **No runner configured:** Holt sets up the runner in production only (`NODE_ENV=production`, which the systemd unit sets). Without it, all read endpoints and recipe edits still work, while `POST /api/arena/matches` refuses with `503`.

### Estimate confirmation

Before starting a match, call `POST /api/arena/estimate`. Estimates are computed strictly from earlier `finished` runs of the exact same task version and recipe version. When there are none (or usage is unpriced), the estimate reports `unknown` instead of guessing.

The estimate response includes a deterministic `estimate_hash`. `POST /api/arena/matches` must echo that `estimate_hash`. If the task version, earlier runs, or availability changed before confirmation, the server refuses with `409 Conflict` and returns the updated estimate.

### Waiting for left over quota

With **Use quota up** turned on in Usage → Limits, a confirmed match can wait instead of starting: `POST /api/arena/waiting` takes the same body as `POST /api/arena/matches`, with the same `estimate_hash`, and `DELETE /api/arena/waiting/:id` takes it off the list. `GET /api/arena/matches` has the list as `waiting`, each with what stood in the way. The list is the table `arena_waiting` (migration 0033), pins the task and recipe versions, and holds at most 10 matches. When a match starts and what it must fit in is in [Saving quota](operations.md#saving-quota); it keeps its id.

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
- **Other counts:** Wall-clock duration of the agent (`duration_ms`), `questions`, `refusals`, and `stops`.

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

## Web pages (`web/src/arena/`)

- `/arena` shows what the results say about one task, a chart, and the matches with the running one first. It names a winner only where the server's comparison does (`better_setup` on the pass rate, from 30 runs of each setup). Below that it says how many runs are missing.
- `/arena/:id` shows one match: each setup's hidden-test results, cost, time and runs. It asks for new data while the match runs, and a running match can be cancelled.
- `/arena/new` chooses the task, the setups and the runs for each, then shows the server's estimate. The match starts only from that second step, with the estimate's `estimate_hash`.
- `/arena/setups/new` adds a setup: a model, its effort and extra instructions. Skill files, helper agents and new versions of a setup go through the API.
