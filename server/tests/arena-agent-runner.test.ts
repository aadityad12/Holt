import { spawn } from "node:child_process";
import { chmod, cp, mkdir, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createArenaAgentRunner, shareStarter } from "../src/arena/agent-runner.js";
import { RecipeStore } from "../src/arena/recipes.js";
import * as tasks from "../src/arena/tasks.js";
import { loadArenaTask } from "../src/arena/tasks.js";
import type { Provider } from "../src/sessions/providers.js";
import { makeTempDir } from "./helpers.js";

const provider = (name: string, tool: string): Provider => ({
  name,
  argv: [tool],
  prompt: "",
  supportsReadOnly: false,
  readOnlyArgs: [],
});

/** A folder whose files look like root's, as the starter tasks are. */
let rootOwned: string | undefined;
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const lstat = async (path: string) => {
    const info = await fs.lstat(path);
    if (rootOwned !== undefined && path.startsWith(rootOwned)) info.uid = 0;
    return info;
  };
  return { ...fs, lstat };
});

async function fixture() {
  const dir = makeTempDir();
  const stagingRoot = join(dir, "staging");
  await mkdir(stagingRoot, { mode: 0o750 });
  const launch = vi.fn(() => {
    throw new Error("unexpected launch");
  });
  const providers = new Map([
    ["claude-test", provider("claude-test", "claude")],
    ["codex-test", provider("codex-test", "codex")],
    ["gemini-test", provider("gemini-test", "agy")],
  ]);
  const recipe = new RecipeStore(dir).create("setup", {
    name: "Fixture",
    tool: "claude",
    model: "opus",
    provider_account: "claude-test",
  });
  return {
    runner: createArenaAgentRunner({ providers, stagingRoot, launch }),
    recipe,
    launch,
  };
}

describe("Arena staging", () => {
  it("shares a tree with the group without a setgid bit, which the broker's service refuses to copy", async () => {
    const root = join(makeTempDir(), "starter");
    const folder = join(root, "src");
    await mkdir(folder, { recursive: true });
    await chmod(root, 0o2755);
    await chmod(folder, 0o2755);
    await writeFile(join(folder, "plain"), "");
    await writeFile(join(folder, "run"), "");
    await chmod(join(folder, "plain"), 0o644);
    await chmod(join(folder, "run"), 0o755);
    await shareStarter(root);
    const mode = async (path: string) => (await stat(path)).mode & 0o7777;
    expect(await mode(root)).toBe(0o750);
    expect(await mode(folder)).toBe(0o750);
    expect(await mode(join(folder, "plain"))).toBe(0o640);
    expect(await mode(join(folder, "run"))).toBe(0o750);
    await symlink("/etc", join(root, "link"));
    await expect(shareStarter(root)).rejects.toThrow("Unexpected starter file");
  });
});

describe("Arena recipe availability", () => {
  it("maps the recipe's account to the configured CLI without dropping fields", async () => {
    const { runner, recipe } = await fixture();
    expect(runner.unavailable(recipe)).toBeNull();
    expect(runner.unavailable({ ...recipe, provider_account: "absent" })).toMatch(/not configured/);
    expect(runner.unavailable({ ...recipe, provider_account: "codex-test" })).toMatch(
      /installed CLI/,
    );
    expect(
      runner.unavailable({
        ...recipe,
        tool: "codex",
        provider_account: "codex-test",
        helper_agents: [{ name: "review", model: "gpt-test" }],
      }),
    ).toMatch(/only Claude Code setups can have helpers/);
    expect(
      runner.unavailable({
        ...recipe,
        tool: "gemini",
        provider_account: "gemini-test",
        helper_agents: [{ name: "review", model: "gemini-4-neon" }],
      }),
    ).toMatch(/only Claude Code setups can have helpers/);
    expect(
      runner.unavailable({
        ...recipe,
        helper_agents: [{ name: "review", model: "haiku", provider_account: "other" }],
      }),
    ).toMatch(/must be the same as the setup's/);
    expect(
      runner.unavailable({
        ...recipe,
        skill_files: [{ path: "review/details.md", content: "# Details" }],
      }),
    ).toMatch(/SKILL.md/);
  });

  it("takes the model defaults a chat takes, and no other argument", () => {
    const reason = (...args: string[]) =>
      createArenaAgentRunner({
        providers: new Map([
          ["claude-test", { ...provider("claude-test", "claude"), argv: ["claude", ...args] }],
        ]),
        launch: vi.fn(),
        stagingRoot: "/nonexistent",
      }).unavailable({
        tool: "claude",
        model: "opus",
        provider_account: "claude-test",
        skill_files: [],
        helper_agents: [],
      } as unknown as Parameters<ReturnType<typeof createArenaAgentRunner>["unavailable"]>[0]);
    expect(reason("--model", "vendor:claude-opus[1m]", "--effort=high")).toBeNull();
    expect(reason("--model=claude-opus-5-6[1m]")).toBeNull();
    for (const args of [["--model"], ["--model", "$(id)"], ["--add-dir", "x"], ["opus"]]) {
      expect(reason(...args)).not.toBeNull();
    }
  });

  it("refuses a task outside the private deployment and a pre-aborted run", async () => {
    const { runner, recipe, launch } = await fixture();
    const task = await loadArenaTask(
      new URL("../../arena/tasks/s-env-template", import.meta.url).pathname,
    );
    const request = { task, recipe, sessionId: "holt-abcdef01" };
    expect(await runner.run(request, new AbortController().signal)).toMatchObject({
      outcome: "failed",
      failure: "task_permissions",
      check: null,
    });
    expect(await runner.run(request, AbortSignal.abort())).toMatchObject({
      outcome: "failed",
      failure: "aborted",
      check: null,
    });
    expect(launch).not.toHaveBeenCalled();
  });
});

/** A relay that reads the recipe, then runs `script` with `say`, `hear` and `quit`. */
const RELAY = `
const lines = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const hear = async () => { const { value } = await lines.next(); return value && JSON.parse(value); };
const { existsSync, readFileSync } = require("node:fs");
const stage = process.argv[1];
const left = { duration_ms: 1500, questions: 1, refusals: 2, stops: 0, answer: "Done.", steps: [{ at: 1.5, kind: "text", text: "Done." }],
  steps_cut: false, error: null, diff: "+x", diff_cut: false, changes: { files: 1, added: 1, removed: 0 } };
(async () => { const recipe = await hear(); `;

async function run(
  script: string,
  {
    keepCheck = true,
    keepHidden = true,
    isStarter = false,
    spareSeconds = 20,
    signal = new AbortController().signal,
  } = {},
) {
  const dir = makeTempDir();
  const stagingRoot = join(dir, "staging");
  await mkdir(stagingRoot, { mode: 0o750 });
  // Private to this user, as the owner's own tasks are.
  const taskRoot = join(dir, "tasks-of-root");
  const taskDir = join(isStarter ? join(taskRoot, "tasks") : join(dir, "own"), "s-env-template");
  rootOwned = isStarter ? taskRoot : undefined;
  await cp(new URL("../../arena/tasks/s-env-template", import.meta.url).pathname, taskDir, {
    recursive: true,
  });
  const close = async (path: string): Promise<void> => {
    const isFolder = (await stat(path)).isDirectory();
    await chmod(path, isFolder ? 0o700 : 0o600);
    if (isFolder) for (const name of await readdir(path)) await close(join(path, name));
  };
  await close(isStarter ? taskRoot : taskDir);
  const task = await loadArenaTask(taskDir);
  const original = tasks.loadArenaTask;
  vi.spyOn(tasks, "loadArenaTask").mockImplementation(async (path) => {
    const loaded = await original(path);
    return {
      ...loaded,
      manifest: { ...loaded.manifest, ...(keepCheck ? {} : { check_command: undefined }) },
      hiddenTestsDir: keepHidden ? loaded.hiddenTestsDir : null,
    } as unknown as typeof loaded;
  });
  const pids: number[] = [];
  const phases: string[] = [];
  const runner = createArenaAgentRunner({
    providers: new Map([["claude-test", provider("claude-test", "claude")]]),
    stagingRoot,
    ...(isStarter ? { taskRoot } : {}),
    spareSeconds: spareSeconds - task.manifest.time_limit_seconds - 60,
    launch: (id) => {
      const relay = spawn(
        process.execPath,
        ["-e", `${RELAY}${script} })();`, join(stagingRoot, id)],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      pids.push(relay.pid!);
      return relay;
    },
  });
  const recipe = new RecipeStore(dir).create("setup", {
    name: "Fixture",
    tool: "claude",
    model: "opus",
    provider_account: "claude-test",
  });
  const result = await runner.run(
    { task, recipe, sessionId: "holt-abcdef01", onPhase: (phase) => phases.push(phase) },
    signal,
  );
  vi.restoreAllMocks();
  // Whatever happened, nothing is left behind.
  expect(await readdir(stagingRoot)).toEqual([]);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  return { result, phases };
}

describe("an Arena run", () => {
  it("brings back what the run left, and grades it", async () => {
    const { result, phases } = await run(`
      if (existsSync(stage + "/hidden")) process.exit(1);
      say({ type: "finished", ...left });
      const check = await hear();
      if (!check.hidden || !existsSync(stage + "/hidden") || check.seconds !== 60) process.exit(1);
      say({ type: "check", code: 1, passed: 3, output: "not ok 1 - a\\n", output_cut: true, cases: [{ name: "a", passed: false }] });`);
    expect(result).toMatchObject({
      outcome: "finished",
      failure: null,
      questions: 1,
      refusals: 2,
      stops: 0,
      durationMs: 1500,
      check: { passed: false, exitCode: 1, casesPassed: 3 },
      changes: { files: 1, added: 1, removed: 0 },
      evidence: {
        diff: "+x",
        answer: "Done.",
        steps: [{ at: 1.5, kind: "text", text: "Done." }],
        check_output: "not ok 1 - a\n",
        check_output_cut: true,
        cases: [{ name: "a", passed: false }],
      },
    });
    expect(phases).toEqual(["working", "checking"]);
    expect(Date.parse(result.endedAt)).toBeGreaterThanOrEqual(Date.parse(result.startedAt));
  });

  it("does not grade a task without a check, and says when a check has no hidden tests", async () => {
    const ungraded = await run('say({ type: "timed_out", ...left, stops: 1 }); await hear();', {
      keepCheck: false,
      keepHidden: false,
    });
    expect(ungraded.result).toMatchObject({
      outcome: "timed_out",
      failure: null,
      check: null,
      stops: 1,
      evidence: { diff: "+x", cases: [] },
    });
    expect(ungraded.phases).toEqual(["working"]);
    const { result } = await run(
      `say({ type: "finished", ...left });
      const { hidden } = await hear();
      say({ type: "check", code: hidden || existsSync(stage + "/hidden") ? 1 : 0, passed: 0, output: "", output_cut: false, cases: [] });`,
      { keepHidden: false },
    );
    expect(result.check).toEqual({ passed: true, exitCode: 0, casesPassed: 0 });
  });

  it("opens the network for the check of the owner's own task, and not of a starter task", async () => {
    const script = `say({ type: "finished", ...left });
      const { network } = await hear();
      if (typeof network !== "boolean") process.exit(1);
      say({ type: "check", code: 0, passed: network ? 1 : 0, output: "", output_cut: false, cases: [] });`;
    expect((await run(script)).result.check?.casesPassed).toBe(1);
    expect((await run(script, { isStarter: true })).result).toMatchObject({
      failure: null,
      check: { casesPassed: 0 },
    });
  });

  it("keeps the story of a broken run and a fixed code for why", async () => {
    const { result } = await run(
      'say({ type: "failed", reason: "usage_limit", ...left, error: "You\'ve hit your limit" });',
    );
    expect(result).toMatchObject({
      outcome: "failed",
      failure: "usage_limit",
      check: null,
      refusals: 2,
      evidence: { error: "You've hit your limit", diff: "+x" },
    });
    const { result: hostile } = await run('say({ type: "failed", reason: "<b>secret</b>" });');
    expect(hostile).toMatchObject({ failure: "agent_failed", evidence: null, changes: null });
  });

  it("counts a run whose evidence breaks the contract, without it", async () => {
    const { result } = await run(`
      say({ type: "finished", ...left, diff: "x".repeat(400_001), changes: { files: -1 }, questions: "many" });
      await hear();
      say({ type: "check", code: 0, passed: 2, output: 7, output_cut: false, cases: [] });`);
    expect(result).toMatchObject({
      outcome: "finished",
      check: { passed: true, casesPassed: 2 },
      evidence: null,
      changes: null,
      questions: 0,
    });
  });

  it.each([
    ["dies", "process.exit(0);", "start_failed"],
    ["talks nonsense", 'console.log("hello"); await hear();', "start_failed"],
    [
      "grades before the agent ended",
      'say({ type: "check", code: 0, passed: 0 }); await hear();',
      "start_failed",
    ],
    [
      "dies while grading",
      'say({ type: "finished", ...left }); await hear(); process.exit(0);',
      "check_failed",
    ],
    [
      "reports a check that is none",
      'say({ type: "finished", ...left }); await hear(); say({ type: "check", code: "0", passed: 0 }); await hear();',
      "check_failed",
    ],
    [
      "does not say how many cases passed",
      'say({ type: "finished", ...left }); await hear(); say({ type: "check", code: 0 }); await hear();',
      "check_failed",
    ],
    [
      "floods",
      'const mb = "x".repeat(1024 * 1024); process.stdout.on("error", () => process.exit()); for (let i = 0; i < 40; i += 1) process.stdout.write(mb); await hear();',
      "start_failed",
    ],
  ])("fails when the relay %s", async (_, script, failure) => {
    const { result } = await run(script);
    expect(result).toMatchObject({ outcome: "failed", failure, check: null });
  });

  it("ends a relay that neither answers nor goes", { timeout: 20_000 }, async () => {
    const stay = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
    const { result } = await run(stay, { spareSeconds: 1 });
    expect(result).toMatchObject({ outcome: "failed", failure: "overdue", check: null });
  });

  it("leaves and shares nothing when it is stopped while the files are staged", async () => {
    const controller = new AbortController();
    let starter = "";
    vi.spyOn(tasks, "createTaskWorkspace").mockImplementationOnce(async (_task, path) => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await mkdir(path, { recursive: true, mode: 0o700 });
      await writeFile(join(path, "private"), "");
      starter = path;
      return undefined as never;
    });
    const { result } = await run("", { signal: controller.signal });
    expect(result).toMatchObject({ outcome: "failed", failure: "aborted" });
    // The copy had ended before the run did, so nothing comes after the cleanup.
    expect(starter).not.toBe("");
    await expect(stat(join(starter, ".."))).rejects.toThrow("ENOENT");
  });

  it("ends at once when the owner stops the match", async () => {
    const controller = new AbortController();
    const running = run(
      "setInterval(() => {}, 1000); process.stdin.on('end', () => process.exit());",
      {
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 500);
    expect((await running).result).toMatchObject({ outcome: "failed", failure: "aborted" });
  });
});
