# Arena

Arena compares agent setups head to head on fixed tasks. The single-run runner takes a stored recipe and a versioned task, executes one unattended turn, and returns its outcome, question and stop counts, and check result. Match scheduling and API integration are separate.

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

The runner resolves `provider_account` to a configured provider name and uses the installed Claude Code or Codex CLI with that tool's `agent` OAuth login. Configure one provider name per installed CLI login. The recipe sets the model and effort and appends its prompt to the task instructions. Skill paths are relative to the CLI's personal skills directory, so each skill has a named folder with a `SKILL.md` and optional supporting files. Claude Code reads these from `~/.claude/skills` and receives the helper definitions in a JSON file via `--agents`. Codex reads skills from `~/.agents/skills`. The runner refuses Codex recipes with helpers because Holt's managed chat policy disables Codex multi-agent tools. Claude helpers use the parent provider account. Claude records helper usage under `projects/-workspace/<session-id>/subagents/`. The usage collector reads those files and Codex's dated session rollouts from the directory for that run.

Holt stages the deterministic starting point and sends the recipe through `agentctl arena-run <session-id>` to the chat broker. The broker copies the starter as `agent`, then uses bubblewrap to give the run a private mount namespace, PID namespace, home, and temporary directory. The CLI sees its own logs and keeps the normal draft guard and permission policy. Arena refuses approval requests, answers every supported user-input question with “Use your best judgment and continue with the task as written.”, and records answered questions, refused approvals, CLI interruptions, and deadlines. Claude Code retains network access. Codex's app server retains provider access and its command sandbox continues to restrict network access.

The run uses an access-only snapshot of the file-backed OAuth login. Codex 0.172.0 saves `auth.json` by atomic rename. Claude Code 2.1.332 can remove its credential file during logout, which was checked with a fake login. Arena does not rely on either CLI's refresh write behavior. The snapshot omits the real refresh grant and the live login directory stays outside the sandbox. An unreadable or unsupported login produces `login_unavailable`. Arena refuses with `login_too_close_to_expiry` unless the access token has more than the run time limit plus ten minutes remaining. Renew through the ordinary CLI login when needed. The provider can still revoke an access token during a run.

When the run's PID namespace has ended, Holt stages the hidden tests and the broker installs them with `copyHiddenTests`. Grading starts in a fresh namespace with a read-only workspace, a clean home and temporary directory, and no network, CLI login, or run logs. Check commands resolve from `/usr/bin` and receive a fixed environment with Git hooks and fsmonitor disabled. Checks have up to 60 seconds and can use `/tmp` for files they need to write. Output goes to `/dev/null`. The result comes from the check's exit status. Write check code with the assumption that any candidate code imported into its process shares that process's authority.

Install the task tree with the private permissions in [Operations](operations.md#install), including on upgrades. The runner refuses a task tree with unsafe ownership or permissions. The starter tasks, hidden tests, and reference solutions are public on GitHub, and a network-capable setup could look them up. The isolation covers local filesystem and PID visibility between Arena runs. Host processes already running under `agent` can still access agent-owned files outside these namespaces. The working sandbox shares host networking, and the runs share host resources. Local namespaces cannot prevent deliberate communication over the network, resource contention, or tampering by a host process with the same UID. The broker removes scratch files after every run and sweeps abandoned scratch on restart. Per-run usage logs are kept for collection and pruned on broker startup after seven days.

### Installed runner smoke test

Deploy and provision using the install steps, then restart `holt-chat`, `holt-usage` and `holt` to apply their unit changes. Run `deploy/verify-boundary.sh` on the host. With no Arena runs active, the following runs one S task with each installed CLI through the chat broker and spends provider usage. Substitute a model offered by the account if needed. A fresh login may be required.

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
