import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isSessionId } from "@holt/shared";
import { type Providers, chatKind, chatLaunch } from "../sessions/providers.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";
import type { StoredRecipe } from "./recipes.js";
import type { ArenaRunResult, ArenaRunner } from "./runner.js";
import { copyHiddenTests, createTaskWorkspace, loadArenaTask } from "./tasks.js";

const CLI = "/opt/holt/agent-cli/bin";
const CHECK_SECONDS = 60;

interface AgentRunnerOptions {
  providers: Providers;
  /** A root:holt private deployment tree containing tasks and reference solutions. */
  taskRoot?: string;
  stagingRoot?: string;
  launch?: (id: string) => ReturnType<typeof launchArena>;
}

function launchArena(id: string) {
  return spawn(SUDO_PATH, ["-n", "-u", "agent", AGENTCTL_PATH, "arena-run", id], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: "/usr/bin:/bin" },
  });
}

function cliBinary(tool: string): string {
  return tool === "gemini" ? "agy" : tool;
}

function recipeProblem(providers: Providers, recipe: StoredRecipe): string | null {
  const tool = recipe.tool;
  if (tool !== "claude" && tool !== "codex" && tool !== "gemini")
    return "Arena supports Claude Code, Codex and Gemini";
  const provider = providers.get(recipe.provider_account);
  if (provider === undefined) return "Provider account is not configured";
  const launch = chatLaunch(provider);
  const bin = cliBinary(tool);
  if (
    !launch.ok ||
    launch.kind !== tool ||
    ![bin, `${CLI}/${bin}`].includes(launch.command) ||
    launch.args.some((arg, index, args) => {
      const flag = /^(--model|--effort)(?:=[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?$/;
      return (
        !flag.test(arg) &&
        !(
          /^(--model|--effort)$/.test(args[index - 1] ?? "") &&
          /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(arg)
        )
      );
    })
  )
    return "Provider must use the installed CLI with only model or effort defaults";

  if ([...providers.values()].filter((item) => chatKind(item) === tool).length > 1) {
    return "Arena needs one provider name per installed CLI login";
  }
  if (recipe.model === "default") return "Arena recipes must identify a model";
  if (recipe.helper_agents.length > 0 && tool !== "claude") {
    return tool === "codex"
      ? "Holt's managed Codex policy disables helper agents"
      : "Arena helper agents are only supported for Claude Code setups";
  }
  for (const helper of recipe.helper_agents) {
    if (
      (helper.tool !== undefined && helper.tool !== tool) ||
      (helper.provider_account !== undefined && helper.provider_account !== recipe.provider_account)
    )
      return "Helpers must use the parent CLI and provider account";
    if (["default", "inherit"].includes(helper.model)) return "Helpers must identify a model";
  }
  for (const setup of [recipe, ...recipe.helper_agents]) {
    const supported = provider.models?.find((model) => model.id === setup.model);
    if (provider.models !== undefined && supported === undefined)
      return "Recipe or helper model is absent from the configured provider catalog";
    if (setup.effort && supported && !supported.supported_efforts.includes(setup.effort))
      return "Recipe or helper effort is absent from the configured model catalog";
  }
  const paths = new Set(recipe.skill_files.map((file) => file.path));
  for (const path of paths) {
    const parts = path.split("/");
    if (
      parts.length < 2 ||
      !/^[a-z0-9][a-z0-9_-]*$/.test(parts[0] ?? "") ||
      parts[0] === "synced" ||
      !paths.has(`${parts[0]}/SKILL.md`) ||
      parts.some(
        (part, index) =>
          Buffer.byteLength(part) > 255 ||
          (index < parts.length - 1 && paths.has(parts.slice(0, index + 1).join("/"))),
      )
    )
      return "Skill files must belong to a named directory with a SKILL.md";
  }
  return null;
}

async function trustedTree(path: string, group: number): Promise<void> {
  const info = await lstat(path);
  if (info.uid !== 0 || info.gid !== group || (info.mode & 0o027) !== 0) {
    throw new Error("Arena task tree must be private to root and Holt");
  }
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await trustedTree(join(path, name), group);
  } else if (!info.isFile() || info.nlink !== 1) {
    throw new Error("Arena task tree contains an unsupported file");
  }
}

/**
 * Lets group agent read a staged tree. The setgid bit that gave it that group goes: the
 * broker copies the modes, and its service (RestrictSUIDSGID=yes) may not set one.
 */
export async function shareStarter(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, (info.mode & 0o700) | 0o050);
    for (const name of await readdir(path)) await shareStarter(join(path, name));
  } else if (info.isFile()) {
    await chmod(path, (info.mode & 0o700) | 0o040 | ((info.mode & 0o100) >> 3));
  } else {
    throw new Error("Unexpected starter file");
  }
}

/** Construct once after acquiring the server's startup lock. */
export function createArenaAgentRunner(options: AgentRunnerOptions): ArenaRunner {
  const staging = options.stagingRoot ?? "/srv/holt/arena-input";
  const taskRoot = resolve(options.taskRoot ?? "/opt/holt/app/arena");
  const launch = options.launch ?? launchArena;
  const unavailable = (recipe: StoredRecipe) => {
    const problem = recipeProblem(options.providers, recipe);
    if (problem !== null || options.launch !== undefined) return problem;
    if (!existsSync(join(CLI, cliBinary(recipe.tool)))) return "The provider CLI is unavailable";
    if (!existsSync("/usr/bin/bwrap")) return "Bubblewrap is unavailable";
    return null;
  };
  const cleanStaging = async () => {
    const info = await lstat(staging);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o027) !== 0) {
      throw new Error("Unsafe Arena staging root");
    }
    for (const entry of await readdir(staging)) {
      if (isSessionId(entry)) await rm(join(staging, entry), { recursive: true, force: true });
    }
  };
  const initialized = cleanStaging().catch(() => false);

  return {
    unavailable,
    async run({ sessionId, task, recipe }, signal) {
      const result: ArenaRunResult = {
        outcome: "failed",
        failure: "start_failed",
        startedAt: new Date().toISOString(),
        endedAt: "",
        questions: 0,
        stops: 0,
        check: null,
      };
      const stage = join(staging, sessionId);
      let owned = false;
      let failure = "start_failed";
      let broker: ReturnType<typeof launchArena> | undefined;
      let exited: Promise<number | null> | undefined;
      let ceiling: ReturnType<typeof setTimeout> | undefined;
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        broker?.stdin.destroy();
      };

      try {
        if (signal.aborted) throw new Error("Aborted");
        if (
          !isSessionId(sessionId) ||
          unavailable(recipe) !== null ||
          (await initialized) === false
        ) {
          failure = "unavailable";
          throw new Error("Unavailable");
        }
        failure = "task_permissions";
        if (task.dir !== join(taskRoot, "tasks", task.id))
          throw new Error("Task outside private tree");
        const group = process.getgid?.() ?? -1;
        await trustedTree(taskRoot, group);
        const current = await loadArenaTask(task.dir);
        if (current.version !== task.version) throw new Error("Task version changed");
        failure = "start_failed";
        await mkdir(stage, { mode: 0o750 });
        owned = true;
        await chmod(stage, 0o2750);
        const starter = join(stage, "starter");
        await createTaskWorkspace(current, starter);
        await shareStarter(starter);
        if (signal.aborted) throw new Error("Aborted");

        broker = launch(sessionId);
        broker.stdin.on("error", () => cancel());
        const publish = (value: unknown) => broker?.stdin.write(`${JSON.stringify(value)}\n`);
        exited = new Promise((done) => {
          broker?.once("error", () => undefined);
          broker?.once("close", done);
        });
        signal.addEventListener("abort", cancel, { once: true });
        ceiling = setTimeout(
          cancel,
          (current.manifest.time_limit_seconds + CHECK_SECONDS + 90) * 1000,
        );
        ceiling.unref();
        if (signal.aborted) cancel();
        if (broker.stdout === null) throw new Error("Broker has no output");
        publish({
          tool: recipe.tool,
          model: recipe.model,
          effort: recipe.effort ?? null,
          instructions: current.instructions,
          prompt: recipe.prompt ?? "",
          skills: recipe.skill_files,
          helpers: recipe.helper_agents.map((helper) => ({
            name: helper.name,
            description: helper.role ?? helper.name,
            model: helper.model,
            effort: helper.effort ?? null,
            prompt: helper.prompt ?? helper.role ?? helper.name,
          })),
          seconds: current.manifest.time_limit_seconds,
        });

        let ended: "finished" | "timed_out" | undefined;
        for await (const line of createInterface({ input: broker.stdout, crlfDelay: Infinity })) {
          const event: unknown = JSON.parse(line);
          if (event === null || typeof event !== "object" || !("type" in event)) break;
          if (event.type === "question") result.questions += 1;
          else if (event.type === "stop") result.stops += 1;
          else if (event.type === "failed") {
            failure = ended === undefined ? "agent_failed" : "check_failed";
            if (
              "reason" in event &&
              (event.reason === "login_unavailable" ||
                event.reason === "login_too_close_to_expiry" ||
                event.reason === "sandbox_unavailable" ||
                event.reason === "hidden_tests")
            )
              failure = event.reason;
            break;
          } else if (
            (event.type === "finished" || event.type === "timed_out") &&
            ended === undefined
          ) {
            if (cancelled) break;
            ended = event.type;
            failure = "hidden_tests";
            const hidden = join(stage, "hidden");
            await mkdir(hidden, { mode: 0o750 });
            await chmod(hidden, 0o2750);
            await trustedTree(taskRoot, group);
            const gradingTask = await loadArenaTask(current.dir);
            if (gradingTask.version !== current.version) throw new Error("Task version changed");
            await copyHiddenTests(gradingTask, hidden);
            await shareStarter(hidden);
            failure = "check_failed";
            publish({ check: current.manifest.check_command, seconds: CHECK_SECONDS });
          } else if (
            event.type === "check" &&
            ended !== undefined &&
            "code" in event &&
            (event.code === null ||
              (typeof event.code === "number" &&
                Number.isInteger(event.code) &&
                event.code >= 0 &&
                event.code <= 255))
          ) {
            result.check = { passed: event.code === 0, exitCode: event.code };
            if ((await exited) !== 0 || cancelled) throw new Error("Broker failed");
            result.outcome = ended;
            result.failure = null;
            break;
          } else break;
        }
        if (result.check === null) throw new Error("Arena did not complete");
      } catch {
        result.outcome = "failed";
        result.failure = signal.aborted ? "aborted" : failure;
        result.check = null;
      } finally {
        signal.removeEventListener("abort", cancel);
        clearTimeout(ceiling);
        broker?.stdin.destroy();
        await exited;
        if (owned) {
          try {
            await rm(stage, { recursive: true, force: true });
          } catch {
            if (result.outcome === "failed") {
              result.failure = "cleanup_failed";
            }
          }
        }
        result.endedAt = new Date().toISOString();
      }
      return result;
    },
  };
}
