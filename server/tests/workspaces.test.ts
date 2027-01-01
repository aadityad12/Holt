import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { workspacesResponseSchema, type WorkspaceStatus } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import type { AuditRow } from "../src/audit.js";
import { runCli } from "../src/cli.js";
import { listRoutes } from "../src/http.js";
import { startServer } from "../src/runtime.js";
import { PENDING_TIMEOUT_MS } from "../src/dispatch/pending.js";
import { ActiveWorkStore } from "../src/workspaces/active-work.js";
import {
  AgentctlError,
  CLONE_TIMEOUT_MS,
  createAgentctlRunner,
  STATUS_TIMEOUT_MS,
  type AgentctlRunner,
  type ExecFileFn,
} from "../src/workspaces/agentctl.js";
import {
  dirtyMessage,
  WorkspaceDirtyError,
  WorkspaceManager,
  type StartWorkRequest,
  type WorkspaceManagerOptions,
} from "../src/workspaces/manager.js";
import { cloneFolderName, isWorkspaceRepo } from "../src/workspaces/repo.js";
import { ORIGIN, START, withActions, type Harness } from "./dispatch-helpers.js";
import { allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { git, makeClone } from "./workspace-helpers.js";

const REPO = "o/r";
const KEY = "o/r#7";
const MESSAGE =
  "The clone for o/r has uncommitted changes or an unpushed branch. Open the owner shell to deal with it.";

const CLEAN: WorkspaceStatus = {
  exists: true,
  origin_url: "https://github.com/o/r",
  branch: "main",
  dirty: false,
  unpushed_branches: [],
  default_branch: "main",
  size_kb: 120,
};

function fakeRunner(status: Partial<WorkspaceStatus> = {}) {
  const state = { status: { ...CLEAN, ...status } };
  /** Set by a test to report one origin whatever project is asked about. */
  const pinned = "origin_url" in status;
  const runner = {
    clone: vi.fn<AgentctlRunner["clone"]>(async () => "cloned"),
    // A clone of the project asked about, unless the test says otherwise.
    workspaceStatus: vi.fn<AgentctlRunner["workspaceStatus"]>(async (repo) =>
      pinned || repo.startsWith("copy-") || state.status.origin_url !== CLEAN.origin_url
        ? state.status
        : { ...state.status, origin_url: `https://github.com/${repo}` },
    ),
    switchDefault: vi.fn<AgentctlRunner["switchDefault"]>(async () => undefined),
    cloneCopy: vi.fn<AgentctlRunner["cloneCopy"]>(async () => "cloned"),
    createFolder: vi.fn<AgentctlRunner["createFolder"]>(async () => undefined),
    removeFolder: vi.fn<AgentctlRunner["removeFolder"]>(async () => "deleted"),
  };
  return { runner, state };
}

interface Setup {
  h: Harness;
  manager: WorkspaceManager;
  runner: ReturnType<typeof fakeRunner>["runner"];
  state: ReturnType<typeof fakeRunner>["state"];
  contribDir: string;
  start: (overrides?: Partial<StartWorkRequest>) => ReturnType<WorkspaceManager["startWork"]>;
  activeRows: () => Record<string, unknown>[];
  audited: () => AuditRow[];
  /** Ends the pending pair, as its finished run would, so the item is free. */
  finishPending: () => void;
}

async function withWorkspaces(
  test: (s: Setup) => Promise<void>,
  options: {
    runner?: AgentctlRunner;
    enabled?: readonly string[];
    dispatcher?: WorkspaceManagerOptions["dispatcher"];
  } = {},
): Promise<void> {
  const fake = fakeRunner();
  const contribDir = makeTempDir();
  let manager: WorkspaceManager | undefined;
  await withActions(
    async (h) => {
      await test({
        h,
        manager: manager!,
        runner: fake.runner,
        state: fake.state,
        contribDir,
        start: (overrides = {}) =>
          manager!.startWork({
            key: KEY,
            repo: REPO,
            suggestionStatus: "ready",
            actor: "owner:phone",
            peer: "100.64.0.2",
            ...overrides,
          }),
        activeRows: () =>
          h.db.prepare("SELECT * FROM active_work ORDER BY repo").all() as Record<
            string,
            unknown
          >[],
        audited: () =>
          h.db
            .prepare("SELECT * FROM audit WHERE action LIKE 'workspace.%' ORDER BY id")
            .all() as AuditRow[],
        finishPending: () => {
          for (const row of h.store.unfinished()) h.store.finish(row.id, "succeeded", null);
        },
      });
    },
    {
      ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
      workspaces: ({ db, dispatcher, audit }) => {
        manager = new WorkspaceManager({
          db,
          runner: options.runner ?? fake.runner,
          dispatcher: options.dispatcher ?? dispatcher,
          audit,
          sessions: new ActiveWorkStore(db, () => START),
          contribDir,
          now: () => START,
        });
        return { manager };
      },
    },
  );
}

const dispatched = (h: Harness): { key: string; action: string }[] =>
  h.github.mock.calls.map(
    (call) =>
      (JSON.parse(String(call[1].body)) as { inputs: { key: string; action: string } }).inputs,
  );

describe("ensureWorkspace", () => {
  it("clones, reads the status and records a clean clone", async () => {
    await withWorkspaces(async ({ manager, runner, contribDir }) => {
      const result = await manager.ensureWorkspace(REPO);
      expect(result).toEqual({
        status: CLEAN,
        workspace: {
          repo: REPO,
          dir: join(contribDir, "o__r"),
          created_at: "2026-12-01T00:00:00.000Z",
          last_used_at: "2026-12-01T00:00:00.000Z",
        },
      });
      expect(runner.clone.mock.calls).toEqual([[REPO]]);
      expect(runner.workspaceStatus.mock.calls).toEqual([[REPO]]);
    });
  });

  it("keeps created_at and moves last_used_at when the project is used again", async () => {
    await withWorkspaces(async ({ h, manager }) => {
      await manager.ensureWorkspace(REPO);
      h.db.prepare("UPDATE workspaces SET created_at = 'before', last_used_at = 'before'").run();
      const { workspace } = await manager.ensureWorkspace(REPO);
      expect(workspace).toMatchObject({
        created_at: "before",
        last_used_at: "2026-12-01T00:00:00.000Z",
      });
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM workspaces").get()).toEqual({ n: 1 });
    });
  });

  it.each([
    ["a dirty clone", { dirty: true }, undefined],
    ["an unpushed branch", { unpushed_branches: ["fix/1"] }, undefined],
    ["a branch other than the expected one", { unpushed_branches: ["fix/1"] }, "fix/2"],
    ["another unpushed branch besides it", { unpushed_branches: ["fix/1", "fix/2"] }, "fix/1"],
    ["a dirty tree on the expected branch", { dirty: true, unpushed_branches: ["a"] }, "a"],
  ])("refuses %s with the plain message", async (_label, status, expected) => {
    await withWorkspaces(async ({ manager, state }) => {
      Object.assign(state.status, status);
      const refused = manager.ensureWorkspace(REPO, expected);
      await expect(refused).rejects.toBeInstanceOf(WorkspaceDirtyError);
      await expect(manager.ensureWorkspace(REPO, expected)).rejects.toMatchObject({
        status: 409,
        message: MESSAGE,
      });
      expect(dirtyMessage(REPO)).toBe(MESSAGE);
    });
  });

  it("allows the expected branch to be unpushed", async () => {
    await withWorkspaces(async ({ manager, state }) => {
      state.status.unpushed_branches = ["fix/1"];
      await expect(manager.ensureWorkspace(REPO, "fix/1")).resolves.toMatchObject({
        status: { unpushed_branches: ["fix/1"] },
      });
    });
  });

  it.each(["../x", "a b/c", "o/r;rm", "o/r/extra", "", "o/..", "-o/r"])(
    "refuses %j without calling agentctl",
    async (repo) => {
      await withWorkspaces(async ({ manager, runner }) => {
        await expect(manager.ensureWorkspace(repo)).rejects.toMatchObject({ status: 400 });
        expect(runner.clone).not.toHaveBeenCalled();
        expect(runner.workspaceStatus).not.toHaveBeenCalled();
      });
    },
  );

  it("reports a failed agentctl and a clone that is not there", async () => {
    await withWorkspaces(async ({ h, manager, runner, state }) => {
      runner.clone.mockRejectedValueOnce(new AgentctlError("agentctl clone failed: no network"));
      await expect(manager.ensureWorkspace(REPO)).rejects.toMatchObject({
        status: 502,
        message: "agentctl clone failed: no network",
      });
      state.status.exists = false;
      await expect(manager.ensureWorkspace(REPO)).rejects.toMatchObject({ status: 502 });
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM workspaces").get()).toEqual({ n: 0 });
      runner.clone.mockRejectedValueOnce(new Error("bug"));
      await expect(manager.ensureWorkspace(REPO)).rejects.toThrow("bug");
    });
  });

  it("keeps one clone when a project is spelled in another case", async () => {
    await withWorkspaces(async ({ h, manager, runner, contribDir }) => {
      await manager.ensureWorkspace(REPO);
      const { workspace } = await manager.ensureWorkspace("O/R");
      expect(workspace).toMatchObject({ repo: REPO, dir: join(contribDir, "o__r") });
      expect(runner.clone.mock.calls).toEqual([[REPO], [REPO]]);
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM workspaces").get()).toEqual({ n: 1 });
    });
  });

  it("does not count a refused start as use of the clone", async () => {
    await withWorkspaces(async ({ h, manager, state }) => {
      await manager.ensureWorkspace(REPO);
      h.db.prepare("UPDATE workspaces SET last_used_at = 'before', dir = '/kept'").run();
      state.status.dirty = true;
      await expect(manager.ensureWorkspace(REPO)).rejects.toBeInstanceOf(WorkspaceDirtyError);
      expect(h.db.prepare("SELECT dir, last_used_at FROM workspaces").all()).toEqual([
        { dir: "/kept", last_used_at: "before" },
      ]);
      state.status.dirty = false;
      const { workspace } = await manager.ensureWorkspace(REPO);
      expect(workspace).toMatchObject({ dir: "/kept", last_used_at: "2026-12-01T00:00:00.000Z" });
    });
  });

  it("keeps names and folders unique without regard to case", async () => {
    await withWorkspaces(async ({ h }) => {
      const insert = h.db.prepare(
        "INSERT INTO workspaces (repo, dir, created_at, last_used_at) VALUES (?, ?, 't', 't')",
      );
      insert.run("o/r", "/c/o__r");
      expect(() => insert.run("O/R", "/c/other")).toThrow(/UNIQUE/);
      expect(() => insert.run("o/other", "/c/O__R")).toThrow(/UNIQUE/);
    });
  });

  it("takes one project's clone in turn, whatever the case, and others at once", async () => {
    await withWorkspaces(async ({ manager, runner }) => {
      let finish: () => void = () => {};
      const slow = new Promise<void>((resolve) => (finish = resolve));
      runner.clone.mockImplementationOnce(async () => {
        await slow;
        return "cloned";
      });
      const first = manager.ensureWorkspace(REPO);
      const second = manager.ensureWorkspace("O/R");
      await manager.ensureWorkspace("o/other");
      expect(runner.clone.mock.calls).toEqual([[REPO], ["o/other"]]);
      finish();
      await Promise.all([first, second]);
      expect(runner.clone.mock.calls).toEqual([[REPO], ["o/other"], [REPO]]);
    });
  });

  it("does not let two projects share one folder", async () => {
    await withWorkspaces(async ({ manager, runner }) => {
      await manager.ensureWorkspace("a__b/c");
      runner.clone.mockClear();
      await expect(manager.ensureWorkspace("a/b__c")).rejects.toMatchObject({ status: 409 });
      expect(runner.clone).not.toHaveBeenCalled();
    });
  });

  it("takes turns for two projects that would share a folder", async () => {
    await withWorkspaces(async ({ h, manager, runner }) => {
      let finish: () => void = () => {};
      const slow = new Promise<void>((resolve) => (finish = resolve));
      runner.clone.mockImplementationOnce(async () => {
        await slow;
        return "cloned";
      });
      const first = manager.ensureWorkspace("a__b/c");
      const second = expect(manager.ensureWorkspace("A/B__C")).rejects.toMatchObject({
        name: "WorkspaceError",
        status: 409,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(runner.clone.mock.calls).toEqual([["a__b/c"]]);
      finish();
      await first;
      await second;
      expect(runner.clone.mock.calls).toEqual([["a__b/c"]]);
      expect(h.db.prepare("SELECT repo FROM workspaces").all()).toEqual([{ repo: "a__b/c" }]);
    });
  });

  it("answers 409 when the folder is taken by the time it is recorded", async () => {
    await withWorkspaces(async ({ h, manager, runner, contribDir }) => {
      runner.workspaceStatus.mockImplementationOnce(async () => {
        h.db
          .prepare("INSERT INTO workspaces VALUES ('p/q', ?, 't', 't')")
          .run(join(contribDir, "o__r"));
        return CLEAN;
      });
      await expect(manager.ensureWorkspace(REPO)).rejects.toMatchObject({
        name: "WorkspaceError",
        status: 409,
      });
    });
  });

  it("records the folder as agentctl found it spelled", async () => {
    await withWorkspaces(async ({ manager, state, contribDir }) => {
      await manager.ensureWorkspace(REPO);
      state.status.dir_name = "O__R";
      const { workspace } = await manager.ensureWorkspace(REPO);
      expect(workspace.dir).toBe(join(contribDir, "O__R"));
      // A name that is not this project's folder is not taken.
      state.status.dir_name = "../elsewhere";
      expect((await manager.ensureWorkspace(REPO)).workspace.dir).toBe(workspace.dir);
    });
  });

  it("lists and records a folder renamed only in case since it was recorded", async () => {
    await withWorkspaces(async ({ h, manager, state, contribDir }) => {
      await manager.ensureWorkspace(REPO);
      state.status.dir_name = "O__R";
      const dir = join(contribDir, "O__R");
      mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
      writeFileSync(join(dir, ".git", "hooks", "pre-push"), "x");
      const [listed] = await manager.listWorkspaces();
      expect(listed!.dir).toBe(dir);
      expect(listed!.audit_findings).toContainEqual(
        expect.objectContaining({ kind: "hook", path: join(dir, ".git", "hooks", "pre-push") }),
      );
      expect(h.db.prepare("SELECT dir FROM workspaces").get()).toEqual({ dir });
    });
  });

  it("keeps the recorded folder when agentctl names an unrelated one", async () => {
    await withWorkspaces(async ({ manager, state, contribDir }) => {
      await manager.ensureWorkspace(REPO);
      state.status.dir_name = "x__y";
      const [listed] = await manager.listWorkspaces();
      expect(listed!.dir).toBe(join(contribDir, "o__r"));
    });
  });

  it("records a folder of another spelling the first time too", async () => {
    await withWorkspaces(async ({ manager, state, contribDir }) => {
      state.status.dir_name = "O__R";
      expect((await manager.ensureWorkspace(REPO)).workspace.dir).toBe(join(contribDir, "O__R"));
    });
  });

  it("never runs git clone when the folder exists (through the real agentctl)", async () => {
    const root = makeTempDir();
    makeClone(join(root, "o__r"));
    const log = join(makeTempDir(), "git.log");
    const driver = join(makeTempDir(), "driver.py");
    // Loads deploy/files/agentctl with the test's folder and a runner that notes
    // each git command and runs all but a clone.
    writeFileSync(
      driver,
      [
        "import importlib.machinery, importlib.util, subprocess, sys",
        "path, root, log, *argv = sys.argv[1:]",
        "loader = importlib.machinery.SourceFileLoader('agentctl', path)",
        "module = importlib.util.module_from_spec(importlib.util.spec_from_loader('agentctl', loader))",
        "sys.dont_write_bytecode = True",
        "loader.exec_module(module)",
        "def runner(command, timeout, **options):",
        "    open(log, 'a').write(' '.join(command) + '\\n')",
        "    if 'clone' in command:",
        "        return subprocess.CompletedProcess(command, 0, '', '')",
        "    return module.run_command(command, timeout, **options)",
        "sys.exit(module.main(argv, runner=runner, root=root))",
      ].join("\n"),
    );
    const agentctl = fileURLToPath(new URL("../../deploy/files/agentctl", import.meta.url));
    const exec: ExecFileFn = async (_file, args) =>
      promisify(execFile)("python3", ["-I", driver, agentctl, root, log, ...args.slice(4)]);
    await withWorkspaces(
      async ({ manager }) => {
        const { status } = await manager.ensureWorkspace(REPO);
        expect(status).toMatchObject({ exists: true, dirty: false, unpushed_branches: [] });
        const commands = readFileSync(log, "utf8");
        expect(commands).toContain(" status --porcelain");
        expect(commands).not.toMatch(/ clone /);
      },
      { runner: createAgentctlRunner({ execFile: exec }) },
    );
  });
});

/** A dispatch that waits until it is let go, to run something meanwhile. */
function holdDispatch(h: Harness, status = 204) {
  let letGo: () => void = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  let reached: () => void = () => {};
  const sent = new Promise<void>((resolve) => (reached = resolve));
  h.answer(async () => {
    reached();
    await held;
    return new Response(null, { status });
  });
  return { sent, letGo };
}

describe("startWork", () => {
  it("dispatches pair once, before any session exists", async () => {
    await withWorkspaces(async ({ h, start, activeRows, runner }) => {
      let rowsAtDispatch: unknown[] | undefined;
      h.answer(async () => {
        rowsAtDispatch = activeRows();
        return new Response(null, { status: 204 });
      });
      const outcome = await start();
      expect(outcome).toMatchObject({
        ok: true,
        pair_dispatched: true,
        session: { id: expect.stringMatching(/^work-[0-9a-f]{8}$/), key: KEY, repo: REPO },
        workspace: { repo: REPO },
        status: CLEAN,
      });
      // The project is held before the scout is told, and not yet active.
      expect(rowsAtDispatch).toMatchObject([{ repo: REPO, key: KEY, state: "reserved" }]);
      expect(dispatched(h)).toEqual([expect.objectContaining({ key: KEY, action: "pair" })]);
      expect(runner.clone).toHaveBeenCalledOnce();
      expect(activeRows()).toMatchObject([
        { repo: REPO, key: KEY, session_id: outcome.ok ? outcome.session.id : "", state: "active" },
      ]);
    });
  });

  it.each(["suggested", "ready", "approved"])("pairs a %s item", async (suggestionStatus) => {
    await withWorkspaces(async ({ h, start }) => {
      expect(await start({ suggestionStatus })).toMatchObject({ ok: true, pair_dispatched: true });
      expect(dispatched(h)).toHaveLength(1);
    });
  });

  it.each(["claimed", "snoozed", ""])(
    "starts a %j item without dispatching pair",
    async (suggestionStatus) => {
      await withWorkspaces(async ({ h, start, activeRows }) => {
        expect(await start({ suggestionStatus })).toMatchObject({
          ok: true,
          pair_dispatched: false,
        });
        expect(h.github).not.toHaveBeenCalled();
        expect(activeRows()).toHaveLength(1);
      });
    },
  );

  it("creates no session when GitHub refuses pair", async () => {
    await withWorkspaces(async ({ h, start, activeRows, audited }) => {
      h.answer(async () => new Response(null, { status: 422 }));
      expect(await start()).toEqual({
        ok: false,
        status: 502,
        error: "GitHub refused the request (422)",
      });
      expect(activeRows()).toEqual([]);
      expect(audited()).toMatchObject([{ action: "workspace.refused", result: "error" }]);
    });
  });

  it("creates no session when pair is not enabled", async () => {
    await withWorkspaces(
      async ({ start, activeRows }) => {
        expect(await start()).toEqual({ ok: false, status: 400, error: "bad action" });
        expect(activeRows()).toEqual([]);
      },
      { enabled: ["later"] },
    );
  });

  it("sends nothing to the scout for a clone that is not free", async () => {
    await withWorkspaces(async ({ h, start, state, activeRows, audited }) => {
      state.status.dirty = true;
      expect(await start()).toEqual({ ok: false, status: 409, error: MESSAGE });
      expect(h.github).not.toHaveBeenCalled();
      expect(activeRows()).toEqual([]);
      expect(audited()).toMatchObject([{ action: "workspace.refused", result: "refused" }]);
    });
  });

  it("answers 409 to a second start of an item, naming the first session", async () => {
    await withWorkspaces(async ({ h, start, runner, activeRows }) => {
      const first = await start();
      const id = first.ok ? first.session.id : "";
      runner.clone.mockClear();
      for (const overrides of [{}, { key: "O/R#07", repo: "O/R" }]) {
        const second = await start(overrides);
        expect(second).toMatchObject({
          ok: false,
          status: 409,
          error: `o/r#7 already has an active session: ${id}`,
          session: { id, key: KEY },
        });
      }
      expect(runner.clone).not.toHaveBeenCalled();
      expect(h.github).toHaveBeenCalledOnce();
      expect(activeRows()).toHaveLength(1);
      expect(await start({ key: "o/other#1", repo: "o/other" })).toMatchObject({ ok: true });
    });
  });

  it("gives another item of a busy project its own copy, also when both start at once", async () => {
    await withWorkspaces(async ({ h, start, runner, activeRows, manager, contribDir }) => {
      const main = join(contribDir, "o__r");
      const [first, second] = await Promise.all([start(), start({ key: "o/r#8" })]);
      expect(first).toMatchObject({ ok: true, session: { dir: main }, workspace: { dir: main } });
      const [copy] = manager.projects.allCopies();
      expect(copy!.dir).toMatch(/\/copy-[0-9a-f]{8}$/);
      expect(second).toMatchObject({ ok: true, session: { dir: copy!.dir }, workspace: copy });
      expect(runner.clone).toHaveBeenCalledOnce();
      expect(runner.cloneCopy).toHaveBeenCalledExactlyOnceWith(REPO, copy!.dir.split("/").at(-1));
      // Another spelling of the name is the same project, and gets one more copy.
      expect(await start({ key: "O/R#9", repo: "O/R" })).toMatchObject({ ok: true });
      expect(manager.projects.allCopies()).toHaveLength(2);
      expect(manager.projects.list()).toHaveLength(1);
      expect(h.github).toHaveBeenCalledTimes(3);
      expect(new Set(activeRows().map((row) => row["dir"])).size).toBe(3);
    });
  });

  it("deletes the copy of a start that failed, and keeps one with work in it", async () => {
    await withWorkspaces(async ({ start, runner, manager }) => {
      await start();
      runner.cloneCopy.mockRejectedValueOnce(new AgentctlError("no network"));
      expect(await start({ key: "o/r#8" })).toMatchObject({ ok: false, status: 502 });
      expect(runner.removeFolder).toHaveBeenCalledOnce();
      expect(runner.removeFolder.mock.calls[0]![1]).toBe(false);
      expect(manager.projects.allCopies()).toEqual([]);

      runner.cloneCopy.mockRejectedValueOnce(new AgentctlError("no network"));
      runner.removeFolder.mockResolvedValueOnce("has_work");
      expect(await start({ key: "o/r#8" })).toMatchObject({ ok: false });
      expect(manager.projects.allCopies()).toHaveLength(1);
    });
  });

  it("frees the project again after a refused or failed start", async () => {
    await withWorkspaces(async ({ start, runner }) => {
      runner.clone.mockRejectedValueOnce(new Error("bug"));
      await expect(start()).rejects.toThrow("bug");
      expect(await start()).toMatchObject({ ok: true });
    });
  });

  it.each([
    [{ key: "o/r" }, "bad key"],
    [{ key: "o/other#7" }, "the key is not an item of that repository"],
    [{ repo: "o/r/extra" }, "the key is not an item of that repository"],
  ])("refuses %j before doing anything", async (overrides, error) => {
    await withWorkspaces(async ({ h, start, runner }) => {
      expect(await start(overrides)).toEqual({ ok: false, status: 400, error });
      expect(runner.clone).not.toHaveBeenCalled();
      expect(h.github).not.toHaveBeenCalled();
    });
  });

  it("registers the work under the session id the caller gives", async () => {
    await withWorkspaces(async ({ start, activeRows }) => {
      expect(await start({ sessionId: "agent-1" })).toMatchObject({
        ok: true,
        session: { id: "agent-1", key: KEY, repo: REPO },
      });
      expect(activeRows()).toMatchObject([{ session_id: "agent-1" }]);
    });
  });

  it.each(["", "-a", "a b", "a;b", "a.b", "a".repeat(65)])(
    "refuses the session id %j before doing anything",
    async (sessionId) => {
      await withWorkspaces(async ({ h, start, runner, activeRows }) => {
        expect(await start({ sessionId })).toEqual({
          ok: false,
          status: 400,
          error: "bad session id",
        });
        expect(runner.clone).not.toHaveBeenCalled();
        expect(h.github).not.toHaveBeenCalled();
        expect(activeRows()).toEqual([]);
      });
    },
  );

  it("refuses a session id in use, active or still starting, before pair is sent", async () => {
    await withWorkspaces(async ({ h, start, activeRows }) => {
      const other = { key: "o/other#1", repo: "o/other", sessionId: "agent-1" };
      const taken = { ok: false, status: 409, error: "session id agent-1 is already in use" };
      const [first, meanwhile] = await Promise.all([start({ sessionId: "agent-1" }), start(other)]);
      expect(first).toMatchObject({ ok: true });
      expect(meanwhile).toEqual(taken);
      expect(await start(other)).toEqual(taken);
      expect(h.github).toHaveBeenCalledOnce();
      expect(activeRows()).toHaveLength(1);
    });
  });

  it("holds the project against work registered while pair is on its way", async () => {
    await withWorkspaces(async ({ h, start, activeRows, contribDir }) => {
      const dispatch = holdDispatch(h);
      const starting = start({ sessionId: "first" });
      await dispatch.sent;
      const sessions = new ActiveWorkStore(h.db);
      expect(
        sessions.register({ id: "second", key: "o/r#8", repo: "O/R", dir: `${contribDir}/O__R` }),
      ).toBe(false);
      dispatch.letGo();
      expect(await starting).toMatchObject({ ok: true });
      expect(activeRows()).toMatchObject([{ session_id: "first", state: "active" }]);
    });
  });

  it("sends no pair when the project is taken while the clone is prepared", async () => {
    await withWorkspaces(async ({ h, start, runner, activeRows, contribDir }) => {
      runner.clone.mockImplementationOnce(async () => {
        const dir = join(contribDir, "o__r");
        new ActiveWorkStore(h.db).register({ id: "other", key: "o/r#8", repo: REPO, dir });
        return "exists";
      });
      expect(await start()).toMatchObject({ ok: false, status: 409, session: { id: "other" } });
      expect(h.github).not.toHaveBeenCalled();
      expect(activeRows()).toMatchObject([{ session_id: "other" }]);
    });
  });

  it("leaves nothing reserved when the dispatch throws", async () => {
    await withWorkspaces(
      async ({ start, activeRows }) => {
        await expect(start()).rejects.toThrow("dispatcher bug");
        expect(activeRows()).toEqual([]);
      },
      {
        dispatcher: {
          dispatchAction: async () => {
            throw new Error("dispatcher bug");
          },
        },
      },
    );
  });

  it("reports a start whose reservation was released while pair was on its way", async () => {
    await withWorkspaces(async ({ h, start, activeRows }) => {
      const dispatch = holdDispatch(h);
      const starting = start({ sessionId: "first" });
      await dispatch.sent;
      new ActiveWorkStore(h.db).release(KEY, "first");
      dispatch.letGo();
      expect(await starting).toMatchObject({ ok: false, status: 409 });
      expect(activeRows()).toEqual([]);
    });
  });

  it.each([
    ["no answer", () => Promise.reject(new Error("socket hang up"))],
    ["a server error", async () => new Response(null, { status: 502 })],
  ])(
    "holds the folder and the item after %s to pair, until the item is dropped",
    async (_label, reply) => {
      await withWorkspaces(async ({ h, manager, start, activeRows, finishPending }) => {
        h.answer(reply);
        expect(await start({ sessionId: "first" })).toMatchObject({
          ok: false,
          status: 502,
          session: { id: "first", key: KEY },
        });
        expect(activeRows()).toMatchObject([{ state: "reserved", pending_id: "1" }]);
        h.answer(async () => new Response(null, { status: 204 }));
        expect(await start()).toMatchObject({ ok: false, status: 409 });
        // Still pending: nothing more can be sent for the item yet.
        expect(await manager.dropWork({ key: KEY, actor: "owner" })).toMatchObject({ status: 409 });
        // Its run was found and succeeded, so the project stays held.
        finishPending();
        expect(await start()).toMatchObject({ ok: false, status: 409 });
        expect(await manager.dropWork({ key: "o/r#007", actor: "owner" })).toMatchObject({
          ok: true,
          released: { id: "first", key: KEY },
        });
        expect(activeRows()).toEqual([]);
      });
    },
  );

  it.each(["failed", "timed out"])(
    "frees the project when an unconfirmed pair has %s",
    async (end) => {
      await withWorkspaces(async ({ h, start, activeRows }) => {
        h.answer(() => Promise.reject(new Error("socket hang up")));
        await start({ sessionId: "first" });
        expect(activeRows()).toHaveLength(1);
        if (end === "failed") {
          h.store.finish(1, "failed", "workflow failure");
        } else {
          h.advance(PENDING_TIMEOUT_MS);
          h.store.sweep();
        }
        const sessions = new ActiveWorkStore(h.db);
        expect(sessions.findByKey(KEY)).toBeUndefined();
        expect(activeRows()).toEqual([]);
        h.answer(async () => new Response(null, { status: 204 }));
        expect(await start({ key: "o/r#8" })).toMatchObject({ ok: true });
      });
    },
  );

  it("clears a stale reservation on drop, even when unpair is refused", async () => {
    await withWorkspaces(async ({ h, manager, start, activeRows }) => {
      h.answer(() => Promise.reject(new Error("socket hang up")));
      await start();
      h.store.finish(1, "failed", "workflow failure");
      h.answer(async () => new Response(null, { status: 422 }));
      expect(await manager.dropWork({ key: KEY, actor: "owner" })).toMatchObject({ ok: false });
      expect(activeRows()).toEqual([]);
    });
  });

  it.each([
    ["GitHub refuses it", 422, undefined],
    ["it is not allowed", 204, ["later"]],
  ])("frees the project at once when pair fails for good: %s", async (_label, status, enabled) => {
    await withWorkspaces(
      async ({ h, start, activeRows }) => {
        h.answer(async () => new Response(null, { status }));
        const outcome = await start();
        expect(outcome).toMatchObject({ ok: false });
        expect(outcome).not.toHaveProperty("session");
        expect(activeRows()).toEqual([]);
        expect(h.store.unfinished()).toEqual([]);
      },
      enabled === undefined ? {} : { enabled },
    );
  });

  it("reports no session when an unconfirmed pair's reservation was released", async () => {
    await withWorkspaces(async ({ h, start, activeRows }) => {
      const dispatch = holdDispatch(h, 502);
      const starting = start({ sessionId: "first" });
      await dispatch.sent;
      new ActiveWorkStore(h.db).release(KEY, "first");
      dispatch.letGo();
      const outcome = await starting;
      expect(outcome).toMatchObject({ ok: false, status: 502 });
      expect(outcome).not.toHaveProperty("session");
      expect(activeRows()).toEqual([]);
    });
  });

  it.each([
    [
      { id: "agent-1", key: "o/other#1", repo: "o/other", dir: "/c/o__other" },
      { ok: false, status: 409, error: "session id agent-1 is already in use" },
    ],
    [
      { id: "other", key: KEY, repo: "o/other", dir: "/c/o__other" },
      { ok: false, status: 409, error: `${KEY} already has an active session: other` },
    ],
  ])("says why %j stops the reservation", async (work, refusal) => {
    await withWorkspaces(async ({ h, start, runner }) => {
      runner.clone.mockImplementationOnce(async () => {
        new ActiveWorkStore(h.db).register(work);
        return "exists";
      });
      expect(await start({ sessionId: "agent-1" })).toMatchObject(refusal);
      expect(h.github).not.toHaveBeenCalled();
    });
  });

  it("holds one pending action for an item however its name is spelled", async () => {
    await withWorkspaces(async ({ h, manager, start, activeRows }) => {
      await start();
      // The pair is still pending.
      const other = { key: "O/R#7", action: "later" };
      expect(await h.dispatcher.dispatchAction(other, { actor: "owner" })).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(await manager.dropWork({ key: "O/R#7", actor: "owner" })).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(h.github).toHaveBeenCalledOnce();
      expect(activeRows()).toHaveLength(1);
    });
  });

  it("sends unpair with the key the work was started with", async () => {
    await withWorkspaces(async ({ h, manager, start, finishPending, activeRows }) => {
      await start();
      finishPending();
      expect(await manager.dropWork({ key: "O/R#7", actor: "owner" })).toMatchObject({ ok: true });
      expect(dispatched(h).at(-1)).toMatchObject({ key: KEY, action: "unpair" });
      expect(activeRows()).toEqual([]);
    });
  });

  it.each([
    ["another project", "https://github.com/a/b__c"],
    ["no origin that counts", null],
    ["another host", "https://example.com/a__b/c"],
  ])("records and sends nothing for a clone of %s", async (_label, origin_url) => {
    await withWorkspaces(async ({ h, start, state, activeRows, audited }) => {
      // `a__b/c` and `a/b__c` have the same folder; nothing is recorded yet.
      state.status.origin_url = origin_url;
      expect(await start({ key: "a__b/c#1", repo: "a__b/c" })).toEqual({
        ok: false,
        status: 409,
        error:
          "The clone in the folder for a__b/c does not have that project as its origin. " +
          "Open the owner shell to deal with it.",
      });
      expect(h.db.prepare("SELECT * FROM workspaces").all()).toEqual([]);
      expect(h.github).not.toHaveBeenCalled();
      expect(activeRows()).toEqual([]);
      expect(audited()).toMatchObject([{ action: "workspace.refused" }]);
    });
  });

  it.each(["https://github.com/O/R", "https://GitHub.com/o/r.git"])(
    "takes %s for the project's own address",
    async (origin_url) => {
      await withWorkspaces(async ({ start, state }) => {
        state.status.origin_url = origin_url;
        expect(await start()).toMatchObject({ ok: true });
      });
    },
  );

  it("records the start with every detail kept", async () => {
    await withWorkspaces(async ({ start, audited }) => {
      const outcome = await start();
      const [row] = audited();
      expect(row).toMatchObject({
        action: "workspace.start",
        actor: "owner:phone",
        peer: "100.64.0.2",
        target: KEY,
        result: "ok",
      });
      expect(JSON.parse(row!.detail)).toEqual({
        key: KEY,
        session_id: outcome.ok ? outcome.session.id : "",
        pair_dispatched: true,
      });
    });
  });
});

describe("dropWork", () => {
  const drop = { key: KEY, actor: "owner:phone" };

  it("dispatches unpair once and frees the project", async () => {
    await withWorkspaces(async ({ h, manager, start, finishPending, activeRows, audited }) => {
      const first = await start();
      finishPending();
      const outcome = await manager.dropWork(drop);
      expect(outcome).toMatchObject({
        ok: true,
        released: { id: first.ok ? first.session.id : "", key: KEY },
      });
      expect(dispatched(h).map((sent) => sent.action)).toEqual(["pair", "unpair"]);
      expect(activeRows()).toEqual([]);
      expect(audited().at(-1)).toMatchObject({ action: "workspace.drop", result: "ok" });
      expect(audited().at(-1)!.detail).not.toContain("_dropped");
      expect(await start({ key: "o/r#8" })).toMatchObject({ ok: true });
    });
  });

  it("keeps the work active when the dispatch is refused", async () => {
    await withWorkspaces(async ({ h, manager, start, finishPending, activeRows, audited }) => {
      await start();
      // The pair is still pending, so the item takes no second action.
      expect(await manager.dropWork(drop)).toMatchObject({ ok: false, status: 409 });
      expect(audited().at(-1)).toMatchObject({ action: "workspace.drop", result: "refused" });
      finishPending();
      h.answer(async () => new Response(null, { status: 422 }));
      expect(await manager.dropWork(drop)).toMatchObject({ ok: false, status: 502 });
      expect(audited().at(-1)).toMatchObject({ action: "workspace.drop", result: "error" });
      expect(activeRows()).toHaveLength(1);
    });
  });

  it("unpairs an item with no active work, and leaves another item's work alone", async () => {
    await withWorkspaces(async ({ h, manager, start, activeRows }) => {
      await start();
      expect(await manager.dropWork({ key: "o/r#8", actor: "owner" })).toEqual({
        ok: true,
        released: undefined,
      });
      expect(dispatched(h).at(-1)).toMatchObject({ key: "o/r#8", action: "unpair" });
      expect(activeRows()).toMatchObject([{ key: KEY }]);
    });
  });

  it("does not delete work started while its unpair is on the way", async () => {
    await withWorkspaces(async ({ h, manager, start, runner, activeRows }) => {
      const dispatch = holdDispatch(h);
      const dropping = manager.dropWork(drop);
      await dispatch.sent;
      const starting = start({ suggestionStatus: "claimed", sessionId: "later" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(runner.clone).not.toHaveBeenCalled();
      dispatch.letGo();
      expect(await dropping).toEqual({ ok: true, released: undefined });
      expect(await starting).toMatchObject({ ok: true });
      expect(activeRows()).toMatchObject([{ session_id: "later" }]);
    });
  });

  it("ends only the session that was active when it was asked to", async () => {
    await withWorkspaces(async ({ h, manager, start, activeRows }) => {
      await start({ suggestionStatus: "claimed", sessionId: "first" });
      const dispatch = holdDispatch(h);
      const dropping = manager.dropWork(drop);
      await dispatch.sent;
      // Replaced by other code, which does not wait its turn here.
      const sessions = new ActiveWorkStore(h.db);
      sessions.release(KEY, "first");
      sessions.register({ id: "second", key: KEY, repo: REPO, dir: "/c/o__r" });
      dispatch.letGo();
      expect(await dropping).toEqual({ ok: true, released: undefined });
      expect(activeRows()).toMatchObject([{ session_id: "second" }]);
    });
  });

  it("refuses a bad key, and a drop while the project is still starting", async () => {
    await withWorkspaces(async ({ h, manager, start }) => {
      expect(await manager.dropWork({ key: "nope", actor: "owner" })).toMatchObject({
        status: 400,
      });
      const starting = start();
      expect(await manager.dropWork(drop)).toMatchObject({ ok: false, status: 409 });
      await starting;
      expect(dispatched(h).map((sent) => sent.action)).toEqual(["pair"]);
    });
  });
});

describe("GET /api/workspaces", () => {
  it("lists each workspace with its status, session, size and findings", async () => {
    await withWorkspaces(async ({ h, manager, start, runner, state, contribDir }) => {
      expect((await h.request({ url: "/api/workspaces" })).json()).toEqual({ workspaces: [] });
      const clone = makeClone(join(contribDir, "o__r"));
      writeFileSync(join(clone, ".git", "hooks", "pre-push"), "x");
      const started = await start();
      await manager.ensureWorkspace("o/unreadable");
      state.status.size_kb = 321;

      const response = await h.request({ url: "/api/workspaces" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const [first, second] = workspacesResponseSchema.parse(response.json()).workspaces;
      expect(first).toMatchObject({
        repo: REPO,
        dir: clone,
        size_kb: 321,
        status: { branch: "main" },
        active_session: { id: started.ok ? started.session.id : "", key: KEY },
        audit_findings: [{ kind: "hook" }],
      });
      // Not on disk for this process: not checked, which is not the same as clean.
      expect(second).toMatchObject({
        repo: "o/unreadable",
        active_session: null,
        audit_findings: null,
      });

      runner.workspaceStatus.mockRejectedValue(new AgentctlError("down"));
      const broken = await h.request({ url: "/api/workspaces" });
      expect(broken.json().workspaces[0]).toMatchObject({ status: null, size_kb: null });
    });
  });

  it("shares one reading between requests that overlap", async () => {
    await withWorkspaces(async ({ h, manager, runner }) => {
      await manager.ensureWorkspace(REPO);
      runner.workspaceStatus.mockClear();
      const [first, second] = await Promise.all([
        manager.listWorkspaces(),
        manager.listWorkspaces(),
      ]);
      expect(second).toBe(first);
      expect(runner.workspaceStatus).toHaveBeenCalledOnce();
      await h.request({ url: "/api/workspaces" });
      expect(runner.workspaceStatus).toHaveBeenCalledTimes(2);
    });
  });

  it("needs a session and refuses a foreign Origin", async () => {
    await withWorkspaces(async ({ h, runner }) => {
      const anonymous = await h.app.inject({ url: "/api/workspaces" });
      expect(anonymous.statusCode).toBe(401);
      const foreign = await h.request({
        url: "/api/workspaces",
        headers: { origin: "https://evil.example" },
      });
      expect(foreign.statusCode).toBe(403);
      const own = await h.request({ url: "/api/workspaces", headers: { origin: ORIGIN } });
      expect(own.statusCode).toBe(200);
      expect(runner.workspaceStatus).not.toHaveBeenCalled();
    });
  });

  it("is registered by the running server, behind sign-in", async () => {
    const root = makeTempDir();
    const server = await startServer(makeConfig(root), {
      env: {},
      logStream: createLogCapture().stream,
      identity: allowEveryone,
      agentctl: fakeRunner().runner,
    });
    try {
      expect(listRoutes(server.app)).toContainEqual({ method: "GET", url: "/api/workspaces" });
      expect((await server.app.inject({ url: "/api/workspaces" })).statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });
});

describe("the agentctl runner", () => {
  function recording(stdout: string) {
    return vi.fn<ExecFileFn>(async () => ({ stdout }));
  }

  it("runs sudo with an argument list, a time limit and a minimal environment", async () => {
    const exec = recording("cloned\n");
    await expect(createAgentctlRunner({ execFile: exec }).clone("o/r")).resolves.toBe("cloned");
    expect(exec.mock.calls).toEqual([
      [
        "/usr/bin/sudo",
        ["-n", "-u", "agent", "/usr/local/libexec/holt/agentctl", "clone", "o/r"],
        {
          timeout: CLONE_TIMEOUT_MS,
          maxBuffer: expect.any(Number),
          env: { PATH: "/usr/bin:/bin" },
        },
      ],
    ]);
    const status = recording(JSON.stringify(CLEAN));
    await expect(
      createAgentctlRunner({ execFile: status }).workspaceStatus("o/r"),
    ).resolves.toEqual(CLEAN);
    expect(status.mock.calls[0]![1].slice(4)).toEqual(["workspace-status", "o/r"]);
    expect(status.mock.calls[0]![2].timeout).toBe(STATUS_TIMEOUT_MS);
  });

  it("names copies and project folders by their id alone", async () => {
    const calls: string[][] = [];
    const runner = (printed: string) =>
      createAgentctlRunner({
        execFile: async (_file, args) => {
          calls.push(args.slice(4));
          return { stdout: `${printed}\n` };
        },
      });
    await runner("cloned").cloneCopy("o/r", "copy-0a1b2c3d");
    await runner("cloned").cloneCopy("o/r", "copy-0a1b2c3d", {
      number: 12,
      commit: "a".repeat(40),
      base: "main",
    });
    await runner("created").createFolder("project-0a1b2c3d");
    await runner(JSON.stringify(CLEAN)).workspaceStatus("copy-0a1b2c3d");
    expect(await runner("has_work").removeFolder("copy-0a1b2c3d", false)).toBe("has_work");
    expect(await runner("busy").removeFolder("project-0a1b2c3d", false)).toBe("busy");
    expect(await runner("deleted").removeFolder("o/r", true)).toBe("deleted");
    expect(calls).toEqual([
      ["clone-copy", "o/r", "copy-0a1b2c3d"],
      ["clone-copy", "o/r", "copy-0a1b2c3d", "12", "a".repeat(40), "main"],
      ["project-create", "project-0a1b2c3d"],
      ["workspace-status", "copy-0a1b2c3d"],
      ["folder-remove", "copy-0a1b2c3d"],
      ["folder-remove", "project-0a1b2c3d"],
      ["folder-remove", "o/r", "--delete-files"],
    ]);
    calls.length = 0;
    const any = runner("deleted");
    for (const bad of ["copy-0A1B2C3D", "copy-0a1b2c3", "../x", "--delete-files", ""]) {
      await expect(any.cloneCopy("o/r", bad)).rejects.toBeInstanceOf(AgentctlError);
      await expect(any.createFolder(bad)).rejects.toBeInstanceOf(AgentctlError);
      await expect(any.removeFolder(bad, true)).rejects.toBeInstanceOf(AgentctlError);
    }
    expect(calls).toEqual([]);
    await expect(runner("gone").removeFolder("o/r", false)).rejects.toBeInstanceOf(AgentctlError);
    await expect(runner("x").createFolder("project-0a1b2c3d")).rejects.toThrow("could not be made");
  });

  it("runs nothing for a bad repository name", async () => {
    const exec = recording("cloned");
    const runner = createAgentctlRunner({ execFile: exec });
    for (const repo of ["../x", "a b/c", "o/r;rm", "o/r/extra", ""]) {
      await expect(runner.clone(repo)).rejects.toBeInstanceOf(AgentctlError);
      await expect(runner.workspaceStatus(repo)).rejects.toBeInstanceOf(AgentctlError);
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it("refuses output it does not understand", async () => {
    for (const printed of ["", "done", "[]", '{"exists":true}']) {
      const runner = createAgentctlRunner({ execFile: recording(printed) });
      await expect(runner.clone("o/r")).rejects.toBeInstanceOf(AgentctlError);
      await expect(runner.workspaceStatus("o/r")).rejects.toBeInstanceOf(AgentctlError);
    }
  });

  it.each([
    [
      { stderr: "agentctl: git clone failed with status 128\nusage: agentctl ping\n" },
      "agentctl clone failed: agentctl: git clone failed with status 128",
    ],
    [{ killed: true, stderr: "x" }, "agentctl clone failed: it did not finish in time"],
    [{}, "agentctl clone failed: boom"],
  ])("says why a failed call failed (%j)", async (fields, message) => {
    const runner = createAgentctlRunner({
      execFile: async () => {
        throw Object.assign(new Error("boom"), fields);
      },
    });
    await expect(runner.clone("o/r")).rejects.toMatchObject({ message });
  });

  it("uses execFile and no shell when nothing is injected", () => {
    const source = readFileSync(new URL("../src/workspaces/agentctl.ts", import.meta.url), "utf8");
    expect(source).toMatch(/import \{[^}]*\bexecFile\b[^}]*\} from "node:child_process"/);
    expect(source).not.toMatch(/\bexec\(["'`]|shell:|execSync|spawnSync/);
  });

  it.each(["o/r", "ggml-org/llama.cpp", "o/.github"])("accepts %j, as agentctl does", (name) => {
    expect(isWorkspaceRepo(name)).toBe(true);
  });

  it.each(["o/.", "./r", "o/-r", `o/${"r".repeat(101)}`, "o/r\n", 7])(
    "refuses %j, as agentctl does",
    (name) => {
      expect(isWorkspaceRepo(name)).toBe(false);
    },
  );

  it("names the clone folder", () => {
    expect(cloneFolderName("o/r")).toBe("o__r");
  });
});

describe("holt-admin workspaces audit", () => {
  async function run(args: string[], euid?: number) {
    const out = createLogCapture();
    const err = createLogCapture();
    // No config, database or credentials: HOLT_CONFIG points at nothing.
    const code = await runCli(["workspaces", ...args], {
      env: { HOLT_CONFIG: "/nonexistent/config.toml" },
      euid,
      stdout: out.stream,
      stderr: err.stream,
    });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  it("passes clean clones and exits 0", async () => {
    const dir = makeTempDir();
    makeClone(join(dir, "b__two"));
    makeClone(join(dir, "a__one"));
    writeFileSync(join(dir, "notes.txt"), "not a clone");
    expect(await run(["audit", "--dir", dir])).toEqual({
      code: 0,
      stdout: "PASS a__one\nPASS b__two\n",
      stderr: "",
    });
  });

  it("prints each finding's path, key and detail, and exits 1", async () => {
    const dir = makeTempDir();
    makeClone(join(dir, "a__clean"));
    const bad = makeClone(join(dir, "b__bad"));
    git(bad, "config", "core.fsmonitor", "/tmp/x");
    const hook = join(bad, ".git", "hooks", "pre-push");
    writeFileSync(hook, "x");
    chmodSync(hook, 0o755);
    const result = await run(["audit", `--dir=${dir}`]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      "PASS a__clean\n" +
        "FAIL b__bad: 2 finding(s)\n" +
        `  hook ${hook}: an executable hook\n` +
        `  config ${join(bad, ".git", "config")} core.fsmonitor: runs a program on almost every command\n`,
    );
  });

  it("fails a symlink among the clones, and a .git at the top", async () => {
    const dir = makeTempDir();
    symlinkSync(makeClone(), join(dir, "o__link"));
    mkdirSync(join(dir, ".git"));
    const result = await run(["audit", "--dir", dir]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("FAIL .git: 1 finding(s)");
    expect(result.stdout).toContain("is a symlink, not a clone");
  });

  it.each(["HEAD", "commondir", "config"])(
    "fails a %s file that could make the folder of the clones a repository",
    async (name) => {
      const dir = makeTempDir();
      makeClone(join(dir, "a__one"));
      writeFileSync(join(dir, name), "ref: refs/heads/main\n");
      const result = await run(["audit", "--dir", dir]);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("PASS a__one\n");
      expect(result.stdout).toContain(`FAIL ${name}: 1 finding(s)\n`);
      expect(result.stdout).toContain("for a bare repository");
    },
  );

  it.each(["", "/"])("refuses a folder of clones that is a symlink (%j)", async (slash) => {
    const real = makeTempDir();
    makeClone(join(real, "a__one"));
    const link = join(makeTempDir(), "link");
    symlinkSync(real, link);
    const result = await run(["audit", "--dir", `${link}${slash}`]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("is not a real directory");
  });

  it("says when there are no clones, also as root", async () => {
    const dir = makeTempDir();
    expect(await run(["audit", "--dir", dir], 0)).toEqual({
      code: 0,
      stdout: `no clones in ${dir}\n`,
      stderr: "",
    });
  });

  it("does not take a folder it cannot read for clean", async () => {
    const result = await run(["audit", "--dir", join(makeTempDir(), "missing")]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("holt-admin workspaces audit:");
    expect(result.stderr).toContain("Run it as your own login user");
  });

  it.each([
    [["audit", "--dir"]],
    [["audit", "--dir="]],
    [["audit", "extra"]],
    [["audit", "--fix"]],
    [["scan"]],
    [[]],
  ])("answers %j with the usage", async (args) => {
    const result = await run(args);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("workspaces audit [--dir <path>]");
  });
});

describe("the active work table", () => {
  it("holds one row per folder and per key", async () => {
    await withWorkspaces(async ({ h }) => {
      const store = new ActiveWorkStore(h.db);
      const work = { id: "a", key: "o/r#1", repo: "o/r", dir: "/c/o__r" };
      expect(store.register(work)).toBe(true);
      expect(store.register({ ...work, id: "b", key: "o/r#2", dir: "/c/O__R" })).toBe(false);
      expect(store.register({ id: "a", key: "p/q#1", repo: "p/q", dir: "/c/p__q" })).toBe(false);
      expect(store.findByDir("/c/O__r")).toEqual(work);
      expect(store.findByKey("O/r#01")).toEqual(work);
      // Another item of the same repository, in a copy.
      expect(store.register({ id: "c", key: "o/r#2", repo: "o/r", dir: "/c/copy-00000001" })).toBe(
        true,
      );
      expect(store.release("o/r#2", "a")).toBeUndefined();
      expect(store.release("o/r#1", "b")).toBeUndefined();
      expect(store.release("O/R#1", "a")).toMatchObject({ id: "a" });
      expect(store.findByDir("/c/o__r")).toBeUndefined();
    });
  });

  it("links the reservation before sending pair so a crash mid-send still reconciles", async () => {
    await withWorkspaces(async ({ h, start, activeRows }) => {
      // Simulate process exit while GitHub fetch is in flight: dispatchAction never settles.
      let releaseFetch!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      let sent!: () => void;
      const reachedGitHub = new Promise<void>((resolve) => {
        sent = resolve;
      });
      h.github.mockImplementationOnce(async () => {
        sent();
        await inFlight;
        return new Response(null, { status: 500 });
      });
      const pending = start();
      await reachedGitHub;

      // Before GitHub ever answers, active_work already references the pending row.
      const rows = activeRows();
      expect(rows).toMatchObject([{ repo: REPO, state: "reserved" }]);
      expect(rows[0]!.pending_id).not.toBeNull();

      // After a restart, the timed-out pending action clears the reservation automatically.
      h.db
        .prepare("UPDATE pending_actions SET status = 'timed_out' WHERE id = ?")
        .run(Number(rows[0]!.pending_id));
      expect(new ActiveWorkStore(h.db).findByKey(KEY)).toBeUndefined();

      releaseFetch();
      await pending;
    });
  });

  it("checks exact branch identity before sanitizing branch names for display", async () => {
    await withWorkspaces(async ({ manager, state }) => {
      const longExpected = `${"m".repeat(254)}…`;
      state.status.branch = "fix/\u202ebranch";
      state.status.unpushed_branches = ["m".repeat(300)];
      // A 300-char branch truncates to longExpected for display, but is NOT the same ref.
      await expect(manager.ensureWorkspace(REPO, longExpected)).rejects.toThrow(
        /uncommitted changes or an unpushed branch/,
      );
      // Passing the exact raw ref succeeds and still sanitizes the returned display fields.
      const prepared = await manager.ensureWorkspace(REPO, "m".repeat(300));
      expect(prepared.status.branch).toBe("fix/\ufffdbranch");
      expect(prepared.status.unpushed_branches).toEqual([longExpected]);
      const listed = await manager.listWorkspaces();
      expect(listed[0]!.status?.branch).toBe("fix/\ufffdbranch");
      expect(listed[0]!.status?.unpushed_branches).toEqual([longExpected]);
    });
  });
});
