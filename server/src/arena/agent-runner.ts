import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { arenaRunEvidenceSchema, isSafeModelName, isSessionId } from "@holt/shared";
import { z } from "zod";
import { type Providers, chatKind, chatLaunch } from "../sessions/providers.js";
import { AGENTCTL_PATH, SUDO_PATH } from "../workspaces/agentctl.js";
import { type ReadinessOptions, createReadiness } from "./ready.js";
import { type StoredRecipe, recipeRunProblems } from "./recipes.js";
import type { ArenaRunRequest, ArenaRunResult, ArenaRunner } from "./runner.js";
import { copyHiddenTests, createTaskWorkspace, loadArenaTask } from "./tasks.js";

const CLI = "/opt/holt/agent-cli/bin";
const CHECK_SECONDS = 60;
const STAGE_SECONDS = 60;
/** What a run gets beyond its time limit and its check, to start, to stop and to be read. */
const SPARE_SECONDS = 180;
const CLEANUP_MS = 30_000;
const RELAY_END_MS = 3000;
/** More than the evidence of a run at its largest, with every character escaped. */
const MAX_RELAY_BYTES = 32 * 1024 * 1024;

const evidenceSchema = arenaRunEvidenceSchema.omit({ run_id: true });
const count = z.number().int().nonnegative();
/** Loose, as the evidence is held to its own schema: a run counts without it. */
const eventSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.enum(["finished", "timed_out", "failed"]),
    reason: z
      .enum([
        "agent_failed",
        "hidden_tests",
        "login_too_close_to_expiry",
        "login_unavailable",
        "sandbox_unavailable",
        "usage_limit",
      ])
      .optional()
      .catch(undefined),
    questions: count.catch(0),
    refusals: count.catch(0),
    stops: count.catch(0),
    duration_ms: count.nullable().catch(null),
    changes: z.strictObject({ files: count, added: count, removed: count }).nullable().catch(null),
  }),
  z.looseObject({ type: z.literal("check"), code: count.max(255).nullable(), passed: count }),
]);

/** What the server hands the runner of Arena matches. */
export type ArenaRunnerParts = Pick<ReadinessOptions, "providers" | "documents" | "launcher">;

interface AgentRunnerOptions extends ArenaRunnerParts {
  /** A root:holt private deployment tree containing tasks and reference solutions. */
  taskRoot?: string;
  stagingRoot?: string;
  launch?: (id: string) => ReturnType<typeof launchArena>;
  /** How long a run may take beyond its time limit. Tests shorten it. */
  spareSeconds?: number;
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

/** Whether arguments set a model and an effort at most. */
function hasModelDefaultsOnly(args: readonly string[]): boolean {
  const parts = args.flatMap((arg) => /^(--[a-z]+)=(.*)$/s.exec(arg)?.slice(1) ?? [arg]);
  return (
    parts.length % 2 === 0 &&
    parts.every((part, index) =>
      index % 2 === 0 ? ["--model", "--effort"].includes(part) : isSafeModelName(part),
    )
  );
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
    !hasModelDefaultsOnly(launch.args)
  )
    return "Provider must use the installed CLI with only model or effort defaults";

  if ([...providers.values()].filter((item) => chatKind(item) === tool).length > 1) {
    return "Arena needs one provider name per installed CLI login";
  }
  if (recipe.model === "default") return "Arena recipes must identify a model";
  const [problem] = recipeRunProblems(recipe);
  if (problem !== undefined) return `This setup cannot run: ${problem}`;
  if (recipe.helper_agents.some(({ model }) => ["default", "inherit"].includes(model)))
    return "Helpers must identify a model";
  for (const setup of [recipe, ...recipe.helper_agents]) {
    const supported = provider.models?.find((model) => model.id === setup.model);
    if (provider.models !== undefined && supported === undefined)
      return "Recipe or helper model is absent from the configured provider catalog";
    if (setup.effort && supported && !supported.supported_efforts.includes(setup.effort))
      return "Recipe or helper effort is absent from the configured model catalog";
  }
  return null;
}

/** Refuses a tree that `uid` does not own alone. A `group` may read it too. */
async function trustedTree(path: string, uid: number, group?: number): Promise<void> {
  const info = await lstat(path);
  const isPrivate =
    group === undefined ? (info.mode & 0o077) === 0 : info.gid === group && !(info.mode & 0o027);
  if (info.uid !== uid || !isPrivate) throw new Error("Arena task tree is not private");
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await trustedTree(join(path, name), uid, group);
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

/** Ends the relay and does not wait for one that stays: it belongs to root, so a signal may fail. */
async function endRelay(relay: ReturnType<typeof launchArena>, exited: Promise<unknown>) {
  relay.stdin.destroy();
  for (const signal of ["SIGTERM", "SIGKILL", undefined] as const) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hasEnded = await Promise.race([
      exited.then(() => true),
      new Promise<false>((done) => (timer = setTimeout(done, RELAY_END_MS, false))),
    ]);
    clearTimeout(timer);
    if (hasEnded) return;
    if (signal !== undefined) relay.kill(signal);
  }
  relay.stdout.destroy();
  relay.unref();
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
  const initialized = cleanStaging().then(
    () => true,
    () => false,
  );

  /** The starter tasks are root's; the owner's own tasks are this user's. */
  const loadTrusted = async ({ dir, id, version }: ArenaRunRequest["task"]) => {
    if (dir === join(taskRoot, "tasks", id)) await trustedTree(taskRoot, 0, process.getgid?.());
    else await trustedTree(dir, process.getuid?.() ?? -1);
    const task = await loadArenaTask(dir);
    if (task.version !== version) throw new Error("Task version changed");
    return task;
  };

  return {
    unavailable,
    notReady: createReadiness(options),
    async run({ sessionId, task, recipe, onPhase }, signal) {
      const result: ArenaRunResult = {
        outcome: "failed",
        failure: null,
        startedAt: new Date().toISOString(),
        endedAt: "",
        durationMs: null,
        questions: 0,
        refusals: 0,
        stops: 0,
        check: null,
        changes: null,
        evidence: null,
      };
      const stage = join(staging, sessionId);
      let failure = "start_failed";
      let owned = false;
      /** The files being staged. Stopped or not, they are removed only once this has ended. */
      let staged: Promise<void> = Promise.resolve();
      let relay: ReturnType<typeof launchArena> | undefined;
      let exited: Promise<unknown> = Promise.resolve();

      // Whatever hangs, the owner's stop or the time limit ends the wait for it.
      let overdue = false;
      let end!: () => void;
      const ended = new Promise<never>((_, reject) => {
        end = () => reject(new Error("The run was ended"));
      });
      ended.catch(() => undefined);
      let ceiling: ReturnType<typeof setTimeout> | undefined;
      const allow = (seconds: number) => {
        clearTimeout(ceiling);
        ceiling = setTimeout(() => {
          overdue = true;
          end();
        }, seconds * 1000);
      };
      let isOver = false;
      const goOn = () => {
        if (isOver || signal.aborted) throw new Error("The run was ended");
      };

      const converse = async () => {
        if (!isSessionId(sessionId) || unavailable(recipe) !== null || !(await initialized)) {
          failure = "unavailable";
          throw new Error("Unavailable");
        }
        failure = "task_permissions";
        const current = await loadTrusted(task);
        const { check_command: command, time_limit_seconds: seconds } = current.manifest;
        failure = "start_failed";
        goOn();
        staged = (async () => {
          await mkdir(stage, { mode: 0o750 });
          owned = true;
          await chmod(stage, 0o2750);
          const starter = join(stage, "starter");
          goOn();
          await createTaskWorkspace(current, starter);
          goOn();
          await shareStarter(starter);
        })();
        await staged;
        goOn();

        const broker = launch(sessionId);
        relay = broker;
        broker.on("error", () => undefined);
        broker.stdin.on("error", () => undefined);
        exited = new Promise((done) => {
          broker.once("close", done);
          broker.once("error", () => broker.pid === undefined && done(undefined));
        });
        let size = 0;
        broker.stdout.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RELAY_BYTES) end();
        });
        const publish = (value: unknown) => broker.stdin.write(`${JSON.stringify(value)}\n`);
        allow(seconds + CHECK_SECONDS + (options.spareSeconds ?? SPARE_SECONDS));
        result.startedAt = new Date().toISOString();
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
          seconds,
        });
        onPhase?.("working");

        let outcome: "finished" | "timed_out" | undefined;
        for await (const line of createInterface({ input: broker.stdout, crlfDelay: Infinity })) {
          goOn();
          const event = eventSchema.parse(JSON.parse(line));
          if (event.type === "check") {
            if (outcome === undefined) break;
            const { output, output_cut, cases } = event;
            const seen = evidenceSchema.safeParse({
              ...result.evidence,
              check_output: output,
              check_output_cut: output_cut,
              cases,
            });
            if (seen.success) result.evidence = seen.data;
            const { code, passed } = event;
            result.check = { passed: code === 0, exitCode: code, casesPassed: passed };
            result.outcome = outcome;
            return;
          }
          if (outcome === undefined) {
            result.endedAt = new Date().toISOString();
            result.questions = event.questions;
            result.refusals = event.refusals;
            result.stops = event.stops;
            result.durationMs = event.duration_ms;
            result.changes = event.changes;
            const { diff, diff_cut, answer, steps, steps_cut, error } = event;
            const left = { diff, diff_cut, answer, steps, steps_cut, error };
            const seen = evidenceSchema.safeParse({
              ...left,
              check_output: "",
              check_output_cut: false,
              cases: [],
            });
            if (seen.success) result.evidence = seen.data;
          }
          if (event.type === "failed") {
            failure = event.reason ?? (outcome === undefined ? "agent_failed" : failure);
            break;
          }
          if (outcome !== undefined) break;
          outcome = event.type;
          if (command === undefined) {
            result.outcome = outcome;
            return;
          }
          failure = "hidden_tests";
          const gradingTask = await loadTrusted(task);
          const hasHidden = gradingTask.hiddenTestsDir !== null;
          if (hasHidden) {
            goOn();
            staged = (async () => {
              const hidden = join(stage, "hidden");
              await mkdir(hidden, { mode: 0o750 });
              await chmod(hidden, 0o2750);
              await copyHiddenTests(gradingTask, hidden);
              goOn();
              await shareStarter(hidden);
            })();
            await staged;
          }
          failure = "check_failed";
          publish({ check: command, seconds: CHECK_SECONDS, hidden: hasHidden });
          onPhase?.("checking");
        }
        throw new Error("Arena did not complete");
      };

      signal.addEventListener("abort", end, { once: true });
      allow(STAGE_SECONDS);
      try {
        if (signal.aborted) end();
        await Promise.race([ended, converse()]);
      } catch {
        result.outcome = "failed";
        result.failure = signal.aborted ? "aborted" : overdue ? "overdue" : failure;
        result.check = null;
      } finally {
        isOver = true;
        signal.removeEventListener("abort", end);
        clearTimeout(ceiling);
        if (relay !== undefined) await endRelay(relay, exited);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const isClean = await Promise.race([
          staged
            .catch(() => undefined)
            .then(() => (owned ? rm(stage, { recursive: true, force: true }) : undefined))
            .then(
              () => true,
              () => false,
            ),
          new Promise<false>((done) => (timer = setTimeout(done, CLEANUP_MS, false))),
        ]);
        clearTimeout(timer);
        if (!isClean && result.outcome === "failed") result.failure = "cleanup_failed";
        result.endedAt ||= new Date().toISOString();
      }
      return result;
    },
  };
}
