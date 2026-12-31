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
- `skill_files` (optional, default `[]`): up to 32 entries (`path` + `content`), at most 256 KiB per file and 1 MiB total. Every `path` must be a unique relative POSIX path with no leading or trailing `/`, no backslashes, no control characters, and no `.`, `..`, or `.git` segments. It starts with the skill's folder, which has a `SKILL.md` and is not `synced`.
- `helper_agents` (optional, default `[]`): up to 16 entries with unique `name`s (`/^[a-z][a-z0-9_-]{0,63}$/`), required `model`, and optional `role`, `tool`, `effort`, `provider_account`, and `prompt`. Only Claude Code setups can have helpers, and a helper's `tool` and `provider_account` must be the setup's own.

`recipeRunProblems` refuses setups that could never run when they are saved, with the field named. One stored before that rule stays readable.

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
  "summary": "Write a parser for .env files that checks them against a schema, and a command for it.",
  "tier": "S",
  "kind": "bulk-implementation",
  "time_limit_seconds": 300,
  "starting_point": "starting-point",
  "instructions": "instructions.md",
  "hidden_tests": "hidden-tests",
  "check_command": ["node", "--test", "--test-reporter=tap", "test/hidden/check.test.mjs"],
  "cases": 5
}
```

Validation rules:

- Unknown fields are rejected (`z.strictObject`).
- `id`: `/^[a-z0-9][a-z0-9_-]{0,63}$/`, matching the folder name when loaded through `loadArenaTasks`.
- `summary`: one plain sentence on the work, up to 300 characters.
- `tier`: `"S"`, `"M"` or `"L"`.
- `kind`: one of `ARENA_TASK_KINDS` in `@holt/shared`.
- `time_limit_seconds`: integer from `30` to `7200`.
- `starting_point`, `instructions`, and `hidden_tests`: safe relative POSIX paths inside the task folder that do not overlap each other and contain no `.`, `..`, or `.git` segments.
- `check_command`: non-empty argument list (never run through a shell); `check_command[0]` must be a bare program name (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`). A task without one is not graded: the owner compares the results, and has no `hidden_tests` or `cases`.
- `cases` (optional): how many top-level tests the check reports. The score is out of them, so the check must list them (`--test-reporter=tap`).
- `source` (own tasks only): the commit the starting point is from, and how many of its files were left out.
- No file inside `hidden_tests` may have the path of a file or folder in `starting_point`, or lie below one of its files.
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

**What the agent may do.** The same for Claude Code, Codex and Gemini: a command or tool runs where a chat with Full access would run it unasked, and Holt's guard looks at every call. What Full access puts to the owner is refused and counted (`refusals`), because nobody is there to ask. The agent is told why, so that it can go on in another way, and the step says it on its first line. A question gets “Use your best judgment and continue with the task as written.” and is counted too (`questions`). `stops` counts the interruptions and the time limit. All three tools have the network. Codex cannot start its own sandbox inside Arena's, so in Arena it runs with its `externalSandbox` policy and asks Holt about every command; the runner ends the run if Codex reports anything else. That policy is allowed only by `/usr/local/lib/holt/arena/codex/requirements.toml`, which `provision.sh` makes from the requirements of chats and only `holt-arena.service` sees. The [threat model](threat-model.md) says what this gives up.

**Whether a tool can start.** `notReady` asks the broker through `agentctl arena-ready <tool>`, for an estimate and before each run. The answer is `ready`, `sandbox_unavailable` or `login_unavailable`. Asking spends nothing. Holt does not look at when a sign-in ends.

**The sign-in.** A run uses the same sign-in as chats, and the tool renews it itself as it does there. For Claude Code and Codex the broker mounts the live `~/.claude` or `~/.codex` of `agent` at `/login`, writable, and covers everything that is in it when the run starts, except the sign-in and its locks. The tool finds it through `CLAUDE_SECURESTORAGE_CONFIG_DIR`, or through links in its own `~/.codex`. For Gemini, which renews in memory, only the sign-in files in `~/.gemini/antigravity-cli` are mounted, read-only. A run gets the sign-in of its own tool only. An agent can read it, send it away or damage it; see the [threat model](threat-model.md). Holt's own Gemini hook file is mounted read-only, as it is for chats.

Before each run and each check of whether a tool can start, the broker makes the missing files and folders in it that a later chat takes instructions from or runs (`STEERING` in `deploy/files/arena_broker.py`): an empty folder, `{}`, or an empty file. You will therefore see an empty `CLAUDE.md` or `config.toml` there; you can fill it in. If one of them is a link, Arena does not start that tool, because a run could replace the link. After an update of Claude Code or Codex, look for new names.

`provision.sh` makes both folders, so a sign-in after `holt-arena` started works at once. If you delete and make one of them again, restart `holt-arena`: it still has the old one.

**The end of a run.** At the time limit the tool is told to stop and has 8 seconds to write down its usage. After 15 seconds the broker kills it. Usage that a tool never wrote down stays unknown.

**What is kept of a run** (`ArenaRunEvidenceDto`). All of it is untrusted text, cut to the sizes in `shared/src/arena.ts` and without control codes. The broker takes out the tokens of the sign-in as they were before and after the run, also what is left of a cut one. Output that is too long or broken cuts it and never fails the run.

- The diff: made after the agent has ended and before the hidden tests are there, in a sandbox without network or login. Both trees go into a new git repository, so the agent's `.git`, attributes and settings have no say. What the starting point's own `.gitignore` ignores is left out, and a file over 1 MiB is only named. If the diff cannot be made in 30 seconds, the run counts without it.
- The steps: the agent's messages, its tool calls with their main argument, refusals and errors, each with the seconds since the start. Of more than 400 the middle ones go.
- The agent's last message, the error a broken run ended with, and what the check printed.

**The check.** When the run's PID namespace has ended, Holt stages the hidden tests and the broker installs them with `copyHiddenTests`. Grading starts in a fresh namespace with a clean home and temporary directory, and no CLI login or run logs. The check of your own task has the network; that of a starter task has not. Holt decides that by where the task is kept, never by what it says. The check may write in the workspace, which is thrown away, but not over the hidden tests. Check commands resolve from `/usr/bin` and receive a fixed environment with Git hooks and fsmonitor disabled. Checks have up to 60 seconds. The end of the output is kept, and the cases are read from its top-level TAP lines (`ok 1 - name`). A skipped or TODO test is not a passed one, and the line Node prints for a file that ran no test, which names the file, is no case. A run passes when the exit status is 0 and every one of the task's `cases` passed. Write check code with the assumption that any candidate code imported into its process shares that process's authority. A task without `check_command` is not graded.

**Failure codes.** `usage_limit`, `login_unavailable`, `sandbox_unavailable`, `agent_failed` (the tool broke; the evidence has its message), `hidden_tests`, `check_failed`, `start_failed`, `task_permissions`, `unavailable`, `overdue` (the broker did not answer in time), `cleanup_failed` and `aborted`.

Install the task tree with the private permissions in [Operations](operations.md#install), including on upgrades. The runner refuses a task tree with unsafe ownership or permissions; one of the owner's own tasks must be private to `holt`. The starter tasks, hidden tests, and reference solutions are public on GitHub, and a network-capable setup could look them up. The isolation covers local filesystem and PID visibility between Arena runs. Host processes already running under `agent` can still access agent-owned files outside these namespaces. The working sandbox shares host networking, and the runs share host resources. Local namespaces cannot prevent deliberate communication over the network, resource contention, or tampering by a host process with the same UID. The broker removes scratch files after every run and sweeps abandoned scratch on restart. Per-run usage logs are kept for collection and removed after seven days, when a run or the broker starts.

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

| ID                    | Tier | Kind                  | Cases | Summary                                                                                                  |
| --------------------- | ---- | --------------------- | ----: | -------------------------------------------------------------------------------------------------------- |
| `s-env-template`      | S    | `bulk-implementation` |    16 | Read .env files, check them against a schema with types, and report problems from a command line.        |
| `s-semver-range`      | S    | `bulk-implementation` |    16 | Parse and compare SemVer 2.0.0 versions, match them against ranges, and pick the best match from a CLI.  |
| `s-log-rollup`        | S    | `bulk-implementation` |    14 | Turn a JSONL request log into per-route counts, error rates, and percentiles as JSON or Markdown.        |
| `s-tests-cron`        | S    | `test-writing`        |    14 | Write a thorough Node test suite for a cron expression parser and next-run calculator.                   |
| `m-task-dag`          | M    | `bulk-implementation` |    17 | Validate a task dependency graph, plan parallel waves and the critical path, and run tasks concurrently. |
| `m-mini-kv`           | M    | `bulk-implementation` |    17 | Build an embedded key-value store with checksummed WAL logs, TTL expiry, atomic snapshots, and recovery. |
| `m-debug-ledger`      | M    | `debugging`           |    16 | Fix reported bugs in a multi-currency expense ledger without breaking existing behavior.                 |
| `m-refactor-pipeline` | M    | `refactor`            |    15 | Split a monolithic markdown-and-template processor into composable stages with isolated state.           |
| `m-review-fileshare`  | M    | `code-review`         |    12 | Review a pull request diff for a file-sharing service and report real defects in `review.json`.          |
| `l-issue-tracker`     | L    | `bulk-implementation` |    38 | Build an issue tracker with persistent storage, a query language, import/export, an HTTP API, and a CLI. |

## Writing a new task

1. Create `arena/tasks/<id>/` with `task.json`, `instructions.md`, `starting-point/`, and `hidden-tests/`.
2. Keep `starting-point/` as plain files (no `.git`, no `node_modules`), with clear exported stubs, a `package.json` (`"type": "module"`), and visible example tests in `test/example.test.mjs`.
3. Write `instructions.md` so every behavior and edge case tested by `hidden-tests/` is explicitly stated.
4. Put hidden tests in `hidden-tests/test/hidden/check.test.mjs` (never overlapping any file in `starting-point/`), including a syntax check (`node --check`), end-to-end CLI execution checks, and edge-case tests.
5. Add a reference solution under `arena/reference-solutions/<id>/` containing the files that solve the task.
6. Run `pnpm --filter @holt/server test` — `server/tests/arena-starter-tasks.test.ts` automatically discovers every task in `arena/tasks/` and verifies that the untouched starting point fails `check_command` while the reference solution passes both `check_command` and `node --test`.

## Your own tasks

A task can also come from one of your projects: a commit to start from, what to do, and
maybe a check. `POST /api/arena/tasks` makes one and `DELETE /api/arena/tasks/:id` removes
it; its results stay. Each is a folder in the format above under
`<data_dir>/arena/tasks/own-<16 hex>/`, readable only by `holt`, and is listed with the
starter tasks. A task never changes: make a new one instead.

- **The starting point** is what is committed at `start_at` (a branch, tag or commit), not
  what lies in the folder. `agentctl commit-files` reads it from git's objects as `agent`:
  nothing is checked out, so no hook, filter, conversion or Git LFS of the project runs. Links
  and submodules are left out and counted (`skipped`). More than 5,000 files or 16 MB is refused.
- **The check** is a program and its arguments, with up to 16 hidden files of up to 256 KiB each. A
  hidden file cannot replace a file of the starting point.
- **Without a check** nothing says passed or failed: such runs are `ungraded`, and only your
  the owner compares the results.
- `requirePrivateTaskTree` in `tasks.ts` is what the runner asks before it uses such a folder:
  all of it must belong to the server's user and be closed to everybody else.

## Matches (`server/src/arena/match.ts`, `store.ts`, `runner.ts`)

A match runs one task version with one or more recipe versions for `N` repeats (default `1`, maximum `50`). Only one match runs at a time; starting a second while one is running returns `409 Conflict`.

### Scheduling and shared limits

- **Account isolation:** Every recipe occupies its `provider_account` plus any `provider_account` named by its `helper_agents`. Runs that share any account never overlap. Runs with disjoint accounts run side by side.
- **Fair interleaving:** Runs are queued by repeat across setups (`repeat 1: A, B; repeat 2: A, B; ...`) rather than running all repeats of one setup before the next.
- **Shared session limit:** Active Arena runs count toward `sessions.max_sessions` alongside Work sessions and Applier drafts. When capacity is full, queued Arena runs wait for a free slot rather than exceeding the limit.
- **Ready first:** Before each run Holt asks whether the tool can start (`runner.notReady`). If not, the run ends `failed` with `not_ready` and the reason, and so do the other runs of that setup, without asking again. Other setups go on.
- **Cancel and restart:** Cancelling a match aborts active runs and marks queued and active runs `cancelled`. After a server restart, any match or run left in progress becomes `interrupted`; it is never silently repeated and never counted as passed or failed.
- **Deleting:** An ended match can be deleted with its runs and what they left. Usage records stay.
- **No runner configured:** Holt sets up the runner in production only (`NODE_ENV=production`, which the systemd unit sets). Without it, all read endpoints and recipe edits still work, while `POST /api/arena/matches` refuses with `503`.

### What a run counts as

`arenaRunVerdict` in `@holt/shared` is the one rule, for results, summaries and estimates:

| Verdict    | Run                                            | In the pass rate | Measured |
| ---------- | ---------------------------------------------- | ---------------- | -------- |
| `passed`   | finished, its check passed                     | yes              | yes      |
| `failed`   | finished, its check failed; or out of time     | yes              | yes      |
| `ungraded` | finished, the task has no check                | no               | yes      |
| `broken`   | Holt or the tool failed (`status` is `failed`) | no               | no       |
| `stopped`  | cancelled or interrupted                       | no               | no       |
| `active`   | queued or running                              | no               | no       |

"Measured" runs are in the medians of tokens, cost, time and the rest. The others are counted
under `excluded`.

**The score** of a run is the share of the task's `cases` that its check reported as passed, and
it passes with all of them and an exit status of 0. The status alone is not enough: code that
ends the test program early reports nothing and scores 0. A task without `cases` scores 1 if the
run passed and 0 if not. A run out of time never passes: it scores the cases it finished, or 0
without a list. The count travels apart from the evidence, so a run scores the same when that
cannot be kept.

### What a run leaves

The change as a diff, the agent's last message, its steps, the check's cases and output, and
why it broke go into `<data_dir>/arena/runs/<run id>.json` (`0600`, not in the database and not
in its backup). Secrets are taken out first. A file that is damaged reads as none. If it cannot
be written, the run counts all the same. What a run does at the moment (`phase`) is kept in memory
only. The tables `arena_matches` and `arena_runs` hold ids, versions, accounts, times, counts,
check results and limit readings, and no text.

### Estimate confirmation

Before starting a match, call `POST /api/arena/estimate`. An estimate is the median of the earlier measured runs of exactly this task version and recipe version. `sample_count` says how many there are. The cost is the median of those with a known cost, `cost_sample_count` of them. With none it is `unknown`, never a guess. `limit_5h_percent_per_run` is the median share of the 5-hour limit, null when no run has one. It also asks each tool of the match once whether it is ready, side by side, and says what is wrong as `unavailable_reason`.

The response includes an `estimate_hash` over the versions, the repeats and the numbers; that share and whether a tool is ready are no part of it. `POST /api/arena/matches` must echo it. If the task version or the earlier runs changed before confirmation, the server refuses with `409 Conflict` and returns the updated estimate.

### Waiting for left over quota

With **Use quota up** turned on in Usage → Limits, a confirmed match can wait instead of starting: `POST /api/arena/waiting` takes the same body as `POST /api/arena/matches`, with the same `estimate_hash`, and `DELETE /api/arena/waiting/:id` takes it off the list. `GET /api/arena/matches` has the list as `waiting`, each with what stood in the way. The list is the table `arena_waiting` (migrations 0033 and 0039), pins the task and recipe versions, keeps the estimate you confirmed, and holds at most 10 matches. If the tokens or the cost have grown by more than a quarter since, the match does not start and says `changed`. When a match starts and what it must fit in is in [Saving quota](operations.md#saving-quota); it keeps its id.

### Measurements per run

- **Tokens and API-equivalent dollars:** Read from `usage_events` by the run's `holt-<8 hex>` session id using the price catalog (`prices/models.toml`). Unknown prices stay `null` (`unknown`), never `0`. The events carry the app `arena`.
- **Percent of plan (`5h` and `7d`):** The last limit reading before the run against the first one after its last use. That one may come minutes later, so it is filled in then. An account belongs to the subscription of its provider in `config.toml`, whatever its name. The value is blank, with a reason code, whenever it would mislead:
  - `missing_before_reading` / `missing_after_reading` — no reading before, or none after yet
  - `stale_before_reading` / `stale_after_reading` — the reading is too far from the run
  - `window_reset` — the subscription window reset between readings
  - `other_account_usage` — a chat, a draft, an overlapping run or anything else used the same subscription between the readings. An earlier Arena run is no other use if it had ended by the reading before, or if the reading after its own last use still said the same
  - `multiple_accounts` — the recipe spans multiple provider accounts
  - `unsupported_provider` — the setup's tool has no tracked limit readings
  - `run_not_finished` — the run was cancelled, interrupted, or broke
- **Other counts:** files and lines changed, wall-clock duration of the agent (`duration_ms`), `questions`, `refusals` and `stops`.

### Results and statistical rules (`server/src/arena/results.ts`)

Results are grouped strictly by `(task_id, task_version)`. Two versions of a task are never mixed. Every reported metric carries its own sample count `n`.

Pairwise comparisons reuse `server/src/eval/stats.ts`:

- **Under 10 runs per setup:** `"too few to compare"`, and no setup is named as better.
- **10 to 29 runs per setup:** `"inconclusive"`, and no setup is named as better.
- **30 or more runs per setup:** `"difference found in this sample"` only for a metric whose 95% interval for the difference excludes zero (see below). Otherwise `"inconclusive"`.

The interval of a difference is put together from the 95% intervals of the two setups (Newcombe's
method, also known as MOVER): Wilson for the pass rate, Student's t for the mean score, and for the
medians of the others the two runs, by rank, that hold the median 95% of the time. That last one
assumes nothing about how the values are spread. None of it draws at random, so the same runs always
give the same answer, and at once.

**Rankings** put setups in order over the tasks of one kind and tier, by the current version of
each task. Every task weighs the same, however many runs it has. Rows only compare over the
same tasks, so the least-run tasks are left out until at least two setups have run all the
rest; setups that lack one of those are listed as `missing`. The order is the mean score, then the
pass rate. A value is `null` unless it is known for each of the tasks; tasks without a check have no
part in score and pass rate. There is no ranking while no two setups share a task, nor when
the results are asked for one task.

## HTTP API (`/api/arena`)

All routes require owner sign-in, refuse foreign `Origin` headers (`403`) and agent-socket requests (`403`), and set `cache-control: no-store`. Changes are recorded in the [audit log](operations.md#audit-log) with ids and counts only.

- `GET /api/arena/tasks` — list the tasks, smallest first (never hidden-test names, hidden-test contents, or reference solutions).
- `GET /api/arena/tasks/:id` — one task with its instructions and the paths of its starting point.
- `POST /api/arena/tasks` — make a task from a project.
- `DELETE /api/arena/tasks/:id` — delete one of your own tasks. Refused (`409`) for a starter task and while a match runs it.
- `GET /api/arena/recipes` — list the latest version of every setup recipe.
- `GET /api/arena/recipes/:id` — read one recipe and all of its stored versions.
- `POST /api/arena/recipes` — create a recipe at version `1`.
- `PUT /api/arena/recipes/:id` — save a new immutable version of an existing recipe.
- `POST /api/arena/estimate` — calculate an estimate and confirmation `estimate_hash`. A setup may name its `recipe_version`; otherwise it is the latest.
- `POST /api/arena/matches` — start a match after confirming `estimate_hash`.
- `GET /api/arena/matches` — list matches newest first, each with its setups' counts and score.
- `GET /api/arena/matches/:id` — get one match and all of its runs with measurements.
- `POST /api/arena/matches/:id/cancel` — cancel a running match.
- `DELETE /api/arena/matches/:id` — delete an ended match.
- `GET /api/arena/runs/:id/evidence` — what one run left.
- `GET /api/arena/results` — results, comparisons and rankings (optional `task_id` and `task_version` query filters).

## Web pages (`web/src/arena/`)

- `/arena` has one next step until there is a match: a task, a model or the first match. Without a setup, nothing else leads to a new match. Then it shows the results of one task, or of a kind of task over several: what was seen, the numbers, then the matches they come from. It starts with the task of the last match that ended with a result. It says "better" only where the server's comparison names a `better_setup` on the score, which is the number shown. Where the pass rate names another setup, it says both and no winner. Otherwise it says what was seen, with "Early result" or "No clear difference" and the number of runs below. The chart, tokens, limits and how the numbers are made are folded. An address that asks for a task without results says so and shows no other task's.
- `/arena/new` chooses the task, the setups and the runs for each: one, unless you ask for more. The choices are in the address, with the version of each setup. "Add a model" makes a setup of a model and an effort alone, and is open where there is no setup yet. "Compare a variation", while one setup is chosen, changes one skill, the extra instructions or the model, saves that as a setup of its own and chooses both. The original stays as it is, and a setup that is already the same is used again. Nothing starts while that form is open. Above the estimate is how two chosen setups differ. Those of different tools are never called alike but for the model, because the tools differ too. Start sends the estimate's `estimate_hash`; what stands in the way of it is beside it.
- `/arena/:id` shows one match, and speaks of that match only. Who works on what comes first while it runs, then a line of numbers for each setup, with what went against it: out of time, refused commands, no files changed. A setup that was refused something and changed nothing is named above, because its result may not show what it can do. Of one run each, it counts the tests that passed. Below 10 runs each, it is called an early result. Below, two setups stand beside each other by name: the code, the answer or the tests of the same run of both. With three setups or more, each side has a list to choose from. Where the page is narrow, one side shows at a time, with one list of all setups. Where no file changed, the last message is in place of the code. The address holds the choice (`left`, `right`, `run`, `tab`, `side`). A run that broke, is not done or left nothing says so in its place, and no other run is shown for it. Broken runs are named above, with a retry for each setup. It asks for new data while the match runs, and after a cancel until the last run has ended. A match that is over leads to the same one again and to a variation of its best setup. Total cost, usage and deleting are under Match details.
- `/arena/:id/runs/:runId` shows one run: its code, answer, tests, steps and usage. Failed tests come first. Previous and Next stay within the runs of one setup. A refused step says why, with the command folded, and a long step shows its start. The shares of the plan show only where there is a reading. The answer is Markdown as in chats: HTML in it is text, an image is its description, and only `https` links and those within Holt work. All else an agent wrote is plain text.
- `/arena/tasks` lists the tasks, your own first. A task's page shows its instructions, how it is checked and its last matches. `/arena/tasks/new` makes a task from a commit of a project, compared by you or checked by a command.
- `/arena/setups` lists the setups. A setup has a model, an effort, extra instructions, skills and, for Claude, helpers. Saving a change makes a new version. Whether a setup can run the chosen task is said on `/arena/new`.
