import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { arenaCreateTaskRequestSchema, type ArenaCreateTaskRequest } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCommitReader, type CommitFiles, type ReadCommit } from "../src/arena/own-tasks.js";
import { ArenaTaskError, requirePrivateTaskTree } from "../src/arena/tasks.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { buildApp } from "../src/http.js";
import {
  ACTOR,
  auditOf,
  createSampleTask,
  evidence,
  finished,
  makeRecipe,
  openHarness,
  play,
  runnerOf,
  start,
} from "./arena-fixtures.js";
import { allowEveryone } from "./helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const COMMIT = "c".repeat(40);
const open: ReturnType<typeof openHarness>[] = [];

afterEach(async () => {
  for (const h of open.splice(0)) {
    await h.service.shutdown();
    h.db.close();
  }
});

const file = (path: string, executable = false) => ({
  path,
  executable,
  content: Buffer.from(`of ${path}\n`),
});
const start_ = (files = [file("src/a.js"), file("run.sh", true)]): CommitFiles => ({
  commit: COMMIT,
  files,
  skipped: 2,
});

function wanted(overrides: Partial<ArenaCreateTaskRequest> = {}): ArenaCreateTaskRequest {
  return arenaCreateTaskRequestSchema.parse({
    title: "Fix the parser",
    summary: "The parser drops the last line.",
    tier: "M",
    kind: "debugging",
    time_limit_seconds: 600,
    project_id: "project-1",
    start_at: "main",
    instructions: "Make it keep the last line.",
    check_command: ["node", "--test", "check.test.js"],
    hidden_files: [{ path: "check.test.js", content: "// the SECRET check\n" }],
    ...overrides,
  });
}

function harness(
  readCommit: ReadCommit = () => Promise.resolve(start_()),
  options: Parameters<typeof openHarness>[0] = {},
) {
  const h = openHarness({
    projectDir: (id) => (id === "project-1" ? "/srv/project-1" : undefined),
    readCommit,
    ...options,
  });
  open.push(h);
  createSampleTask(h.tasksDir, "s-demo");
  h.service.createRecipe("setup-a", makeRecipe(), ACTOR);
  const root = join(h.dataDir, "arena", "tasks");
  const make = async (overrides: Partial<ArenaCreateTaskRequest> = {}) => {
    const made = await h.service.createTask(wanted(overrides), ACTOR);
    if (!made.ok) throw new Error(made.message);
    return made.detail.task;
  };
  return { h, root, make };
}

describe("a task from a project", () => {
  it("keeps the commit in the format of the starters, private to Holt", async () => {
    const readCommit = vi.fn<ReadCommit>(() => Promise.resolve(start_()));
    const { h, root, make } = harness(readCommit);
    const task = await make();
    expect(readCommit).toHaveBeenCalledWith("/srv/project-1", "main");
    expect(task).toMatchObject({
      title: "Fix the parser",
      source: "own",
      has_check: true,
      cases: null,
      tier: "M",
    });
    expect(task.id).toMatch(/^own-[0-9a-f]{16}$/);
    const dir = join(root, task.id);
    expect(readFileSync(join(dir, "starting-point", "src", "a.js"), "utf8")).toBe("of src/a.js\n");
    expect(lstatSync(join(dir, "starting-point", "run.sh")).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(dir, "task.json")).mode & 0o777).toBe(0o600);
    await expect(requirePrivateTaskTree(dir)).resolves.toBeUndefined();

    // Listed with the starters, smallest first.
    expect((await h.service.listTasks()).map(({ id, source }) => [id, source])).toEqual([
      ["s-demo", "starter"],
      [task.id, "own"],
    ]);
    const detail = await h.service.getTask(task.id);
    expect(detail).toEqual({
      task,
      instructions: "Make it keep the last line.",
      files: ["run.sh", "src/a.js"],
      skipped: 2,
    });
    expect(JSON.stringify(detail)).not.toMatch(/SECRET|check\.test/);
    expect(auditOf(h, "arena.task_create")).toMatchObject([
      {
        target: task.id,
        detail: JSON.stringify({
          task_version: task.version,
          project_id: "project-1",
          file_count: 2,
          has_check: true,
        }),
      },
    ]);

    // It is there after a restart too.
    const again = openHarness({ db: h.db, dataDir: h.dataDir, tasksDir: h.tasksDir });
    expect(await again.service.getTask(task.id)).toEqual(detail);
  });

  it("runs like any other, and its results outlive it", async () => {
    const seen: string[] = [];
    const { h, make } = harness(undefined, {
      runner: runnerOf(({ task }) => {
        seen.push(task.hiddenTestsDir ?? "none");
        return finished({ check: null, evidence: evidence() });
      }),
    });
    const task = await make({ check_command: null, hidden_files: [] });
    expect(task.has_check).toBe(false);
    const match = await play(h, ["setup-a"], 1, task.id);
    expect(seen).toEqual(["none"]);
    expect(match.contenders[0]).toMatchObject({ ungraded_runs: 1, counted_runs: 0 });
    expect(await h.service.deleteTask(task.id, ACTOR)).toEqual({ ok: true });
    expect(await h.service.getTask(task.id)).toBeUndefined();
    expect(h.service.getMatch(match.id)!.runs).toHaveLength(1);
    expect((await h.service.results()).groups).toMatchObject([
      { task_id: task.id, task_title: null, setups: [{ runs: 1 }] },
    ]);
  });

  it("is refused with a reason, and leaves nothing behind", async () => {
    let start_at: CommitFiles | Error = start_();
    const { h, root } = harness(() =>
      start_at instanceof Error ? Promise.reject(start_at) : Promise.resolve(start_at),
    );
    const refused = async (overrides: Partial<ArenaCreateTaskRequest>, answer: object) =>
      expect(await h.service.createTask(wanted(overrides), ACTOR)).toMatchObject(answer);
    await refused({ project_id: "gone" }, { status: 404, error: "project_not_found" });
    const invalid = { status: 400, error: "invalid_task" };
    for (const path of ["../out.js", "/etc/x", ".git/hooks/x", "a//b"]) {
      await refused({ hidden_files: [{ path, content: "" }] }, invalid);
    }
    await refused(
      {
        hidden_files: [
          { path: "x", content: "" },
          { path: "x", content: "" },
        ],
      },
      { ...invalid, message: "Two of the files have the same path." },
    );
    // Hidden files would never be used without a check.
    await refused({ check_command: null }, invalid);
    // A hidden file may not replace one the agent sees.
    await refused({ hidden_files: [{ path: "src/a.js", content: "" }] }, invalid);
    start_at = start_([]);
    await refused({}, invalid);
    start_at = new ArenaTaskError(["The project has no branch, tag or commit of that name."]);
    await refused({}, { ...invalid, message: start_at.message });
    start_at = new Error("agentctl: secret detail");
    await refused(
      {},
      {
        status: 503,
        error: "project_unreadable",
        message: "Holt could not copy this project's files.",
      },
    );
    expect(readdirSync(root)).toEqual([]);
    expect(auditOf(h, "arena.task_create")).toEqual([]);
  });

  it("is not kept without its audit entry", async () => {
    let isBroken = false;
    const { h, root, make } = harness(undefined, {
      audit: () => (isBroken ? { ok: false } : { ok: true }) as never,
    });
    const task = await make();
    isBroken = true;
    const refused = { status: 503, error: "audit_unavailable" };
    expect(await h.service.createTask(wanted(), ACTOR)).toMatchObject(refused);
    expect(await h.service.deleteTask(task.id, ACTOR)).toMatchObject(refused);
    expect(readdirSync(root)).toEqual([task.id]);
  });

  it("can be deleted only when it is the owner's and not in use", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { h, make } = harness(undefined, {
      runner: runnerOf(() => held.then(() => finished())),
    });
    const task = await make();
    expect(await h.service.deleteTask("s-demo", ACTOR)).toMatchObject({
      status: 409,
      error: "starter_task",
    });
    expect(await h.service.deleteTask("own-0000000000000000", ACTOR)).toMatchObject({
      status: 404,
    });
    await start(h, ["setup-a"], 1, task.id);
    expect(await h.service.deleteTask(task.id, ACTOR)).toMatchObject({
      status: 409,
      error: "task_in_use",
    });
    release();
    await h.service.waitForIdle();
    expect(await h.service.deleteTask(task.id, ACTOR)).toEqual({ ok: true });
    expect(auditOf(h, "arena.task_delete")).toMatchObject([{ target: task.id }]);
  });

  it("does not hide the others when one is damaged", async () => {
    const { h, root, make } = harness();
    const task = await make();
    const bad = join(root, "own-1111111111111111");
    mkdirSync(bad);
    writeFileSync(join(bad, "task.json"), "{");
    mkdirSync(join(root, ".new-own-2222222222222222"));
    expect((await h.service.listTasks()).map(({ id }) => id)).toEqual(["s-demo", task.id]);
  });
});

describe("requirePrivateTaskTree", () => {
  it("refuses what others can read or could have linked", async () => {
    const { root, make } = harness();
    const { id } = await make();
    const path = join(root, id, "instructions.md");
    chmodSync(path, 0o640);
    await expect(requirePrivateTaskTree(join(root, id))).rejects.toThrow(ArenaTaskError);
    chmodSync(path, 0o600);
    await expect(requirePrivateTaskTree(join(root, id))).resolves.toBeUndefined();
    chmodSync(dirname(path), 0o710);
    await expect(requirePrivateTaskTree(join(root, id))).rejects.toThrow(ArenaTaskError);
    // Not this server's own.
    await expect(requirePrivateTaskTree("/etc/hostname")).rejects.toThrow(ArenaTaskError);
  });
});

describe("reading a commit through agentctl", () => {
  const answering = (answer: unknown) => {
    const run = vi.fn(() => Promise.resolve(JSON.stringify(answer)));
    return { run, read: createCommitReader(run) };
  };

  it("takes its files, and counts the paths a task cannot have", async () => {
    const data = Buffer.from([0, 255, 10]).toString("base64");
    const { run, read } = answering({
      state: "ok",
      commit: COMMIT,
      files: [
        { path: "a.bin", executable: true, data },
        { path: "a\\b", executable: false, data },
      ],
      skipped: 1,
    });
    expect(await read("/srv/p", "main")).toEqual({
      commit: COMMIT,
      files: [{ path: "a.bin", executable: true, content: Buffer.from([0, 255, 10]) }],
      skipped: 2,
    });
    expect(run).toHaveBeenCalledWith(["commit-files", "/srv/p", "main"]);
  });

  it.each([
    ["clone_missing", /no git repository/],
    ["commit_missing", /no branch, tag or commit/],
    ["too_large", /too much for a task/],
  ])("says why it cannot: %s", async (state, message) => {
    const reading = answering({ state }).read("/srv/p", "main");
    await expect(reading).rejects.toThrow(ArenaTaskError);
    await expect(answering({ state }).read("/srv/p", "main")).rejects.toThrow(message);
  });

  it("does not trust another answer", async () => {
    await expect(answering({ state: "ok" }).read("/srv/p", "main")).rejects.toThrow();
  });
});

describe("the routes", () => {
  it("answer the signed-in owner, and never the agent", async () => {
    const { h, make } = harness(undefined, {
      runner: runnerOf(() => finished({ evidence: evidence() })),
    });
    h.service.createRecipe("setup-b", makeRecipe(), ACTOR);
    let isAgent = false;
    const app = buildApp({
      db: h.db,
      logger: h.logger,
      signIn: { publicOrigin: ORIGIN, identity: allowEveryone, audit: h.audit },
      arena: { service: h.service, isAgentRequest: () => isAgent },
    });
    await app.ready();
    try {
      const { code } = createPairingCode(h.db, h.audit, "admin:test", {});
      const base = { "x-forwarded-for": "100.64.0.2", origin: ORIGIN };
      const paired = await app.inject({
        method: "POST",
        url: "/api/pair",
        headers: base,
        payload: { code: formatPairingCode(code), device_label: "laptop" },
      });
      const cookie = String(paired.headers["set-cookie"]).split(";")[0]!;
      const call = (
        method: "GET" | "POST" | "DELETE",
        url: string,
        payload?: object,
        headers = {},
      ) =>
        app.inject({
          method,
          url: `/api/arena/${url}`,
          headers: { ...base, cookie, ...headers },
          // As the page does: whatever changes something sends JSON.
          ...(method === "GET" ? {} : { payload: payload ?? {} }),
        });

      const own = await make();
      const match = await play(h, ["setup-a", "setup-b"]);
      const routes = [
        ["GET", `tasks/${own.id}`],
        ["POST", "tasks", wanted()],
        ["DELETE", `tasks/${own.id}`],
        ["GET", `runs/${match.runs[0]!.id}/evidence`],
        ["GET", `matches/${match.id}/ballot`],
        ["POST", "ballots/ballot-0000000000000000/vote", { vote: "tie" }],
        ["DELETE", `matches/${match.id}`],
      ] as const;
      for (const [method, url, payload] of routes) {
        isAgent = true;
        const agent = await call(method, url, payload);
        isAgent = false;
        expect([agent.statusCode, agent.headers["cache-control"]], url).toEqual([403, "no-store"]);
        const evil = { origin: "https://evil.example" };
        expect((await call(method, url, payload, evil)).statusCode, url).toBe(403);
        expect((await call(method, url, payload, { cookie: "" })).statusCode, url).toBe(401);
      }

      const status = async (...args: Parameters<typeof call>) => {
        const answer = await call(...args);
        expect(answer.headers["cache-control"]).toBe("no-store");
        return [answer.statusCode, answer.json<{ error?: string }>().error];
      };
      expect(await status("GET", `tasks/${own.id}`)).toEqual([200, undefined]);
      expect(await status("GET", "tasks/nope")).toEqual([404, "task_not_found"]);
      expect(await status("GET", "tasks/..%2F..")).toEqual([404, "task_not_found"]);
      expect(await status("POST", "tasks", { ...wanted(), extra: 1 })).toEqual([
        400,
        "invalid_task",
      ]);
      expect(await status("POST", "tasks", { ...wanted(), start_at: "--all" })).toEqual([
        400,
        "invalid_task",
      ]);
      expect(await status("POST", "tasks", { ...wanted(), project_id: "x" })).toEqual([
        404,
        "project_not_found",
      ]);
      expect(await status("POST", "tasks", wanted())).toEqual([201, undefined]);
      const largest = Array.from({ length: 16 }, (_, index) => ({
        path: `t${index}`,
        content: '"\n'.repeat(128 * 1024),
      }));
      expect(await status("POST", "tasks", wanted({ hidden_files: largest }))).toEqual([
        201,
        undefined,
      ]);
      expect(await status("DELETE", "tasks/s-demo")).toEqual([409, "starter_task"]);
      expect(await status("DELETE", `tasks/${own.id}`)).toEqual([200, undefined]);

      const run = match.runs[0]!;
      expect(await status("GET", `runs/${run.id}/evidence`)).toEqual([200, null]);
      expect(await status("GET", "runs/run-0/evidence")).toEqual([404, "evidence_not_found"]);
      expect(await status("GET", "matches/match-0/ballot")).toEqual([404, "match_not_found"]);
      const shown = await call("GET", `matches/${match.id}/ballot`);
      const { ballot } = shown.json<{ ballot: { id: string } }>();
      const vote = `ballots/${ballot.id}/vote`;
      expect(await status("POST", vote, { vote: "both" })).toEqual([400, "invalid_vote"]);
      expect(await status("POST", vote, { vote: "left" })).toEqual([200, undefined]);
      expect(await status("POST", vote, { vote: "left" })).toEqual([409, "already_voted"]);
      expect(await status("DELETE", `matches/${match.id}`)).toEqual([200, undefined]);
      expect(await status("DELETE", `matches/${match.id}`)).toEqual([404, "match_not_found"]);
    } finally {
      await app.close();
    }
  });
});
