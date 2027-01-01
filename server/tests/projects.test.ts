import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  startSessionRequestSchema,
  type SessionDto,
  type StartGeneralChatRequest,
} from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatModelRegistry } from "../src/chat/models.js";
import { ChatService } from "../src/chat/service.js";
import { repoModesOf } from "../src/scout/sync.js";
import { loadProviders } from "../src/sessions/providers.js";
import type { SessionManager } from "../src/sessions/manager.js";
import { ProjectService } from "../src/projects/service.js";
import { AgentctlError } from "../src/workspaces/agentctl.js";
import { auditClone } from "../src/workspaces/audit-clone.js";
import { auditWorkspaces } from "../src/workspaces/report.js";
import { startFullApp, type FullApp } from "./boundaries/full-app.js";
import { FakeChatLauncher } from "./chat-helpers.js";
import { makeTempDir } from "./helpers.js";
import { withSessions, type SessionSetup } from "./session-helpers.js";

const OWNER = { actor: "owner:phone" };
const HOSTILE = `<img src=x onerror="window.hostile=true">`;
const PROVIDERS = {
  claude: {
    argv: ["claude"],
    prompt: "/contribute {key}",
    supports_read_only: true,
    read_only_args: [],
  },
  codex: { argv: ["codex"], prompt: "", supports_read_only: false, read_only_args: [] },
};
const COPY = /\/copy-[0-9a-f]{8}$/;

let serial = 0;
function opening(extra: Partial<StartGeneralChatRequest> = {}): StartGeneralChatRequest {
  serial += 1;
  return {
    source: "general",
    provider: "claude",
    model: "sonnet",
    effort: null,
    request_id: `66b915d8-a6d9-482b-8802-${String(serial).padStart(12, "0")}`,
    message: "Hello, agent.",
    ...extra,
  };
}

/** A session manager with chats, on the database of `s`: as Holt is after a start. */
function boot(s: SessionSetup, options: Parameters<SessionSetup["restart"]>[0] = {}) {
  const configured = loadProviders(PROVIDERS);
  const models = new ChatModelRegistry(s.h.db, configured);
  const launcher = new FakeChatLauncher();
  const chat = new ChatService({
    db: s.h.db,
    launcher,
    audit: () => ({ ok: true, id: 1 }),
    sessions: {
      get: (id) => manager.get(id),
      attachViewer: (id, viewer) => manager.attachViewer(id, viewer),
      detachViewer: (id, viewer) => {
        manager.detachViewer(id, viewer);
      },
    },
    models,
  });
  const manager: SessionManager = s.restart({
    chat,
    chatModels: models,
    providers: configured,
    ...options,
  });
  const projects = new ProjectService({
    db: s.h.db,
    workspaces: s.workspaces,
    agentctl: s.clones.runner,
    audit: () => ({ ok: true, id: 1 }),
  });
  const start = async (request: StartGeneralChatRequest): Promise<SessionDto> => {
    const outcome = await manager.startGeneral(request, OWNER);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.session;
  };
  const dirOf = (id: string) => manager.publishInfo(id)!.dir;
  return { manager, chat, launcher, projects, start, dirOf };
}

async function repoProject({ projects }: ReturnType<typeof boot>, repo = "o/r"): Promise<string> {
  const made = await projects.create({ repo }, OWNER);
  if (!made.ok) throw new Error(made.error);
  return made.project.id;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a chat in a project", () => {
  it("is called what it was begun for, else by the first line of its message", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const title = "Fix #12: Widget";
        expect((await b.start(opening({ title }))).title).toBe(title);
        expect((await b.start(opening({ message: "First line.\nSecond." }))).title).toBe(
          "First line.",
        );
        for (const bad of ["  ", "x".repeat(200)]) {
          expect(startSessionRequestSchema.safeParse(opening({ title: bad })).success).toBe(false);
        }
      },
      { sessions: { max_sessions: 5 } },
    );
  });

  it("works in the main folder, and the next ones in copies of their own, also at once", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const project_id = await repoProject(b);
        const chats = await Promise.all([1, 2, 3].map(() => b.start(opening({ project_id }))));
        const dirs = chats.map(({ id }) => b.dirOf(id));
        expect(dirs[0]).toBe(join(s.contribDir, "o__r"));
        expect(dirs[1]).toMatch(COPY);
        expect(dirs[2]).toMatch(COPY);
        expect(new Set(dirs).size).toBe(3);
        expect(chats.map((chat) => chat.separate_copy)).toEqual([false, true, true]);
        expect(chats[1]).toMatchObject({
          key: null,
          repo: null,
          mode: "draft",
          status: "running",
          project: { id: project_id, name: "o/r", repo: "o/r" },
        });
        // Each runner is told its folder, and none has the variables of a pick.
        expect(b.launcher.processes.map((process) => process.dir)).toEqual(
          expect.arrayContaining(dirs),
        );
        for (const process of b.launcher.processes) {
          expect(process.general).toBe(true);
          expect(Object.keys(process.config.env).sort()).toEqual([
            "HOLT_SESSION_ID",
            "HOLT_SESSION_TOKEN",
          ]);
          expect(process.sent("user_message")).toHaveLength(1);
        }
        // The main folder is taken again once its chat has ended.
        await b.manager.stop(chats[0]!.id, OWNER);
        const first = chats[0]!.id;
        expect(b.manager.get(first)).not.toHaveProperty("folder_busy");
        const next = await b.start(opening({ project_id }));
        expect(b.dirOf(next.id)).toBe(dirs[0]);
        // Which then keeps the ended one from going on, as that says.
        expect(b.manager.get(first)).toMatchObject({ can_continue: true, folder_busy: true });
        expect(await b.manager.continueChat(first, OWNER)).toMatchObject({
          ok: false,
          status: 409,
        });
        for (const { id } of [chats[1]!, next]) {
          expect(b.manager.get(id)).not.toHaveProperty("folder_busy");
        }
      },
      { sessions: { max_sessions: 5 } },
    );
  });

  it("shares no folder with a pick, whichever starts first", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const project_id = await repoProject(b);
        s.addItem("o/r#7");
        s.addItem("o/r#8");
        const chat = await b.start(opening({ project_id }));
        const pick = await b.manager.start({ key: "o/r#7", provider: "claude" }, OWNER);
        expect(pick).toMatchObject({
          ok: true,
          session: { separate_copy: true, project: { id: project_id } },
        });
        await b.manager.stop(chat.id, OWNER);
        const [next, other] = await Promise.all([
          b.manager.start({ key: "o/r#8", provider: "claude" }, OWNER),
          b.start(opening({ project_id })),
        ]);
        expect(next).toMatchObject({ ok: true });
        const active = s
          .sessionRows()
          .filter((row) => row["status"] === "running")
          .map((row) => row["dir"]);
        expect(active).toHaveLength(3);
        expect(new Set(active).size).toBe(3);
        expect(active).toContain(b.dirOf(other.id));
      },
      { sessions: { max_sessions: 5 } },
    );
  });

  it("is refused two active sessions in one folder by the database itself", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const first = await b.start(opening({ project_id }));
      const second = await b.start(opening({ project_id }));
      expect(() =>
        s.h.db
          .prepare("UPDATE agent_sessions SET dir = upper(?) WHERE id = ?")
          .run(b.dirOf(first.id), second.id),
      ).toThrow(/UNIQUE/);
    });
  });

  it("starts among uncommitted changes, where a pick is refused", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const project_id = await repoProject(b);
        s.addItem("o/r#7");
        expect(await b.manager.start({ key: "o/r#7", provider: "claude" }, OWNER)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect((await b.start(opening({ project_id }))).separate_copy).toBe(false);
      },
      { clones: { dirty: true } },
    );
  });

  it("starts once for one request, and chooses a folder again after a failed start", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const main = await b.start(opening({ project_id }));
      const request = opening({ project_id });
      s.clones.runner.cloneCopy.mockRejectedValueOnce(new AgentctlError("no network"));
      const failed = await b.manager.startGeneral(request, OWNER);
      expect(failed).toMatchObject({ ok: false, status: 502, error: "no network" });
      expect(s.workspaces.projects.allCopies()).toEqual([]);

      await b.manager.stop(main.id, OWNER);
      const [one, two] = await Promise.all([b.start(request), b.start(request)]);
      expect(one.id).toBe(two.id);
      expect(b.dirOf(one.id)).toBe(join(s.contribDir, "o__r"));
      expect(b.launcher.last.sent("user_message")).toHaveLength(1);
      expect(b.launcher.processes).toHaveLength(2);
    });
  });

  it("refuses a project that is not there or is being removed", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      expect(
        await b.manager.startGeneral(opening({ project_id: "project-00000000" }), OWNER),
      ).toMatchObject({ ok: false, status: 404 });
      const lock = s.workspaces.hold(join(s.contribDir, "o__r"));
      expect(await b.manager.startGeneral(opening({ project_id }), OWNER)).toMatchObject({
        ok: false,
        status: 409,
        error: "o/r is being cleaned up; try again shortly",
      });
      lock.release();
      await b.start(opening({ project_id }));
      expect(s.sessionRows()).toHaveLength(1);
    });
  });

  it("does not take a chat for dead while its folder is being cloned", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      let cloned!: () => void;
      s.clones.runner.clone.mockImplementationOnce(
        () => new Promise((resolve) => (cloned = () => resolve("cloned"))),
      );
      const starting = b.start(opening({ project_id }));
      await vi.waitFor(() => expect(cloned).toBeDefined());
      await b.manager.tick();
      const id = b.manager.list()[0]!.id;
      expect(b.manager.get(id)!.status).toBe("starting");
      const watching = b.manager.attachViewer(id, "phone");
      cloned();
      expect((await starting).status).toBe("running");
      expect(await watching).toMatchObject({ ok: true, session: { status: "running" } });
    });
  });

  it("goes on after a restart, once, with its folder prepared again", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      b.launcher.autoIdle = false;
      const main = await b.start(opening({ project_id }));
      const copy = await b.start(opening({ project_id }));
      b.chat.closeAll();

      const again = boot(s);
      s.clones.runner.cloneCopy.mockClear();
      await again.manager.recover();
      await vi.waitFor(() => expect(again.launcher.processes).toHaveLength(2));
      await vi.waitFor(() => expect(again.manager.get(copy.id)!.status).toBe("running"));
      expect(again.dirOf(main.id)).toBe(b.dirOf(main.id));
      expect(again.dirOf(copy.id)).toBe(b.dirOf(copy.id));
      expect(s.clones.runner.cloneCopy).toHaveBeenCalledOnce();
      for (const process of again.launcher.processes) {
        await vi.waitFor(() => expect(process.sent("user_message")).toHaveLength(1));
      }
      again.chat.closeAll();
    });
  });

  it("lets an idle chat rest for the next one in a folder without a repository", async () => {
    await withSessions(async (s) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const b = boot(s, {
        work: {
          list: () => [],
          visible: () => [],
          current: () => true,
          stop: async () => ({ ok: true, result: "gone" }),
        },
      });
      const made = await b.projects.create({ name: "Pantry" }, OWNER);
      if (!made.ok) throw new Error(made.error);
      const project_id = made.project.id;
      const first = await b.start(opening({ project_id }));
      expect(first.agent_state).toBe("working");
      // Working: refused, with the chat that is in the way, and nothing is stopped.
      now += 60_000;
      const refused = await b.manager.startGeneral(opening({ project_id }), OWNER);
      expect(refused).toMatchObject({ ok: false, status: 409, blockers: [{ id: first.id }] });
      b.launcher.last.say({ type: "result", duration: 1, turns: 1 });
      b.launcher.last.say({ type: "status", state: "idle" });
      now += 60_000;
      const request = opening({ project_id });
      const [second, again] = await Promise.all([b.start(request), b.start(request)]);
      expect(again.id).toBe(second.id);
      expect(b.manager.get(first.id)).toMatchObject({ status: "ended", end_reason: "idle" });
      expect(b.manager.get(first.id)).not.toHaveProperty("agent_state", "idle");
      // The first one wants the folder back while the second works.
      expect(await b.manager.continueChat(first.id, OWNER)).toMatchObject({
        ok: false,
        status: 409,
        blockers: [{ id: second.id }],
      });
      b.launcher.last.say({ type: "result", duration: 1, turns: 1 });
      b.launcher.last.say({ type: "status", state: "idle" });
      now += 60_000;
      const both = [1, 2].map(() => b.manager.continueChat(first.id, OWNER));
      for (const outcome of await Promise.all(both)) expect(outcome).toMatchObject({ ok: true });
      expect(b.manager.get(second.id)).toMatchObject({ status: "ended", end_reason: "idle" });
      expect(b.launcher.processes).toHaveLength(3);
    });
  });

  it("takes its title from the first line, without the mark of a quote", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const made = await b.start(opening({ message: "> An article about caches\n\nSaved." }));
      expect(made.title).toBe("An article about caches");
    });
  });

  it("names the folder, and not the full list, when both are in the way", async () => {
    await withSessions(
      async (s) => {
        const b = boot(s);
        const made = await b.projects.create({ name: "Pantry" }, OWNER);
        if (!made.ok) throw new Error(made.error);
        const project_id = made.project.id;
        const first = await b.start(opening({ project_id }));
        await b.start(opening());
        expect(await b.manager.startGeneral(opening({ project_id }), OWNER)).toMatchObject({
          ok: false,
          status: 409,
          blockers: [{ id: first.id }],
        });
      },
      { sessions: { max_sessions: 2 } },
    );
  });

  it("reviews a pull request in a copy at its commit, Read only, also when the folder is free", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const review = { key: "O/R#12", head: "a".repeat(40), base: "main" };
      const chat = await b.start(opening({ project_id, review }));
      expect(chat).toMatchObject({ review, permission: "read", separate_copy: true });
      const dir = b.dirOf(chat.id);
      expect(dir).toMatch(COPY);
      expect(s.clones.runner.cloneCopy).toHaveBeenCalledExactlyOnceWith(
        "o/r",
        dir.split("/").at(-1),
        {
          number: 12,
          commit: review.head,
          base: "main",
        },
      );
      expect(b.manager.publishInfo(chat.id)!.review).toEqual(review);
    });
  });

  it("reviews the same commit when a start that failed is tried again", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const review = { key: "o/r#12", head: "a".repeat(40), base: "main" };
      const request = opening({ project_id, review });
      s.clones.runner.cloneCopy.mockRejectedValueOnce(new AgentctlError("no network"));
      expect(await b.manager.startGeneral(request, OWNER)).toMatchObject({ ok: false });
      await b.start({ ...request, review: { ...review, head: "b".repeat(40) } });
      expect(s.clones.runner.cloneCopy.mock.calls.map(([, , pull]) => pull?.commit)).toEqual([
        review.head,
        review.head,
      ]);
    });
  });

  it("refuses to review a pull request of another project, or in no project", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const review = { key: "o/other#12", head: "a".repeat(40), base: "main" };
      for (const request of [opening({ project_id, review }), opening({ review })]) {
        expect(await b.manager.startGeneral(request, OWNER)).toMatchObject({
          ok: false,
          status: 400,
        });
      }
      expect(s.clones.runner.cloneCopy).not.toHaveBeenCalled();
      for (const bad of [{ head: "main" }, { key: "o/r" }, { base: "" }, { more: 1 }]) {
        const body = opening({ project_id, review: { ...review, ...bad } });
        expect(startSessionRequestSchema.safeParse(body).success, JSON.stringify(bad)).toBe(false);
      }
    });
  });

  it("holds one chat at a time when the project has no repository", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const made = await b.projects.create({ name: HOSTILE }, OWNER);
      expect(made).toMatchObject({ ok: true, project: { name: HOSTILE, repo: null } });
      if (!made.ok) return;
      const { id: project_id, dir } = made.project;
      expect(dir).toBe(join(s.contribDir, project_id));
      expect(s.clones.runner.createFolder).toHaveBeenCalledWith(project_id);
      const chat = await b.start(opening({ project_id }));
      expect(b.dirOf(chat.id)).toBe(dir);
      const second = await b.manager.startGeneral(opening({ project_id }), OWNER);
      expect(second).toMatchObject({ ok: false, status: 409 });
      expect(JSON.stringify(s.h.db.prepare("SELECT * FROM audit").all())).not.toContain("hostile");
      expect(s.clones.runner.clone).not.toHaveBeenCalled();
    });
  });
});

describe("the rules of a project's repository", () => {
  it.each([
    [["draft", "pair"], "pair"],
    [["guide"], "pair"],
    [["pair", undefined, "own", "draft"], "own"],
  ])("%j make a chat in it %s, which waits for its viewer", async (modes, mode) => {
    await withSessions(async (s) => {
      s.scout.modes.set("o/r", modes);
      const b = boot(s);
      const project_id = await repoProject(b, "O/R");
      const chat = await b.start(opening({ project_id }));
      expect(chat).toMatchObject({ mode, status: "pending_attach" });
      expect(b.launcher.processes).toHaveLength(0);
      expect(await b.manager.attachViewer(chat.id, "phone")).toMatchObject({ ok: true });
      expect(b.launcher.last.config.mode).toBe(mode);
      await vi.waitFor(() => expect(b.launcher.last.sent("user_message")).toHaveLength(1));
      b.manager.detachViewer(chat.id, "phone");
      expect(b.manager.get(chat.id)!.unattended_since).not.toBeNull();
    });
  });

  it("refuses for `own` a provider that cannot be held to reading", async () => {
    await withSessions(async (s) => {
      s.scout.modes.set("o/r", ["own"]);
      const b = boot(s);
      const project_id = await repoProject(b);
      const codex = { provider: "codex", model: "default" };
      const refused = await b.manager.startGeneral(opening({ project_id, ...codex }), OWNER);
      expect(refused).toMatchObject({ ok: false, status: 400 });
      expect(s.sessionRows()).toEqual([]);
      // Without the project the same request is an ordinary private chat.
      expect((await b.start(opening(codex))).project).toBeNull();
    });
  });

  it("refuses when the data has not been read, or has a mode nobody knows", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      s.scout.synced = false;
      expect(await b.manager.startGeneral(opening({ project_id }), OWNER)).toMatchObject({
        ok: false,
        status: 503,
      });
      s.scout.synced = true;
      s.scout.modes.set("o/r", ["loose"]);
      expect(await b.manager.startGeneral(opening({ project_id }), OWNER)).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(s.sessionRows()).toEqual([]);
    });
  });

  it("watches the session's own folder for changes in an `own` project", async () => {
    await withSessions(async (s) => {
      s.scout.modes.set("o/r", ["own"]);
      const b = boot(s);
      const project_id = await repoProject(b);
      const chats = [
        await b.start(opening({ project_id })),
        await b.start(opening({ project_id })),
      ];
      const copyId = b.dirOf(chats[1]!.id).split("/").at(-1)!;
      s.clones.runner.commands.length = 0;
      await b.manager.attachViewer(chats[1]!.id, "phone");
      expect(s.clones.runner.commands).toEqual([["workspace-status", copyId]]);
      s.clones.state.status.dirty = true;
      await b.manager.stop(chats[1]!.id, OWNER);
      expect(b.manager.get(chats[1]!.id)!.own_changed).toBe(true);
      expect(b.manager.get(chats[0]!.id)!.own_changed).toBe(false);
    });
  });

  it("reads the policy of the repository, each briefing, and else the item's first mode", () => {
    const item = (key: string, extra: object) => ({ key, slug: key, ...extra });
    const modes = repoModesOf({
      projects: { repos: [{ repo: "O/R", ai_mode: "own" }, { repo: 7 }, null, "x"] },
      inbox: [
        {
          items: [
            item("o/r#1", { mode: "draft", briefing: { mode: "pair" } }),
            item("p/q#1", { mode: "pair" }),
            item("p/q#2", {}),
          ],
        },
      ] as never,
    });
    expect([...modes]).toEqual([
      ["o/r", ["own", "pair"]],
      ["p/q", ["pair", undefined]],
    ]);
  });
});

describe("projects", () => {
  it("lists, renames and removes one, and keeps its folder", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      expect(b.projects.rename(id, "My fork", OWNER)).toMatchObject({
        ok: true,
        project: { name: "My fork" },
      });
      const chat = await b.start(opening({ project_id: id }));
      const no = { deleteFiles: false, confirmed: false };
      expect(await b.projects.remove(id, no, OWNER)).toMatchObject({ ok: false, status: 409 });
      await b.manager.stop(chat.id, OWNER);
      expect(await b.projects.remove(id, no, OWNER)).toEqual({ ok: true });
      expect(b.projects.list()).toEqual([]);
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      // Its chats still say where they were, and adding it again brings it back.
      expect(b.manager.get(chat.id)!.project).toMatchObject({ id, name: "My fork" });
      expect(await repoProject(b)).toBe(id);
    });
  });

  it("deletes the folders only when asked, and unsaved work only when confirmed", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      const main = await b.start(opening({ project_id: id }));
      const copy = await b.start(opening({ project_id: id }));
      const files = { deleteFiles: true, confirmed: false };
      expect(await b.projects.remove(id, files, OWNER)).toMatchObject({ status: 409 });
      await b.manager.stop(main.id, OWNER);
      // Still one in the copy.
      expect(await b.projects.remove(id, files, OWNER)).toMatchObject({ status: 409 });
      await b.manager.stop(copy.id, OWNER);
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      s.clones.state.status.dirty = true;
      expect(await b.projects.remove(id, files, OWNER)).toMatchObject({
        ok: false,
        status: 409,
        unsaved: true,
      });
      expect(b.projects.list()).toHaveLength(1);
      expect(await b.projects.remove(id, { ...files, confirmed: true }, OWNER)).toEqual({
        ok: true,
      });
      expect(s.clones.runner.removeFolder.mock.calls.slice(-2)).toEqual([
        [b.dirOf(copy.id).split("/").at(-1), true],
        ["o/r", true],
      ]);
      expect(s.workspaces.projects.allCopies()).toEqual([]);
      expect(s.workspaces.clone("o/r")).toBeUndefined();
    });
  });

  it("starts nothing in a project while it is being removed", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      let during: unknown;
      s.clones.runner.removeFolder.mockImplementationOnce(async () => {
        during = await b.manager.startGeneral(opening({ project_id: id }), OWNER);
        return "deleted";
      });
      await b.projects.remove(id, { deleteFiles: true, confirmed: false }, OWNER);
      expect(during).toMatchObject({ ok: false, status: 409 });
    });
  });

  it("never deletes the clone of another repository that has the same folder name", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      s.clones.runner.workspaceStatus.mockResolvedValueOnce({
        ...s.clones.state.status,
        origin_url: "https://github.com/x/y",
      });
      expect(
        await b.projects.remove(id, { deleteFiles: true, confirmed: true }, OWNER),
      ).toMatchObject({ ok: false, status: 409 });
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      expect(b.projects.list()).toHaveLength(1);
    });
  });

  it("leaves nothing behind when the folder or the clone cannot be made", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      s.clones.runner.createFolder.mockRejectedValueOnce(new AgentctlError("disk full"));
      s.clones.runner.clone.mockRejectedValueOnce(new AgentctlError("no such repository"));
      expect(await b.projects.create({ name: "Notes" }, OWNER)).toMatchObject({ status: 502 });
      expect(await b.projects.create({ repo: "o/missing" }, OWNER)).toMatchObject({ status: 502 });
      expect(b.projects.list()).toEqual([]);
    });
  });

  it("says of each copy whether it holds unsaved work, and deletes it on request", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      const main = await b.start(opening({ project_id: id }));
      const chat = await b.start(opening({ project_id: id }));
      const copyId = b.dirOf(chat.id).split("/").at(-1)!;
      expect(await b.projects.copies(id)).toMatchObject([
        { id: copyId, state: "clean", in_use: true, session_id: chat.id },
      ]);
      expect(await b.projects.deleteCopy(id, copyId, true, OWNER)).toMatchObject({ status: 409 });
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      await b.manager.stop(chat.id, OWNER);
      for (const unsaved of [
        { dirty: true },
        { unpushed_branches: ["fix\u202e"] },
        { detached_unpushed: true },
        { stashed: true },
      ]) {
        s.clones.runner.workspaceStatus.mockResolvedValueOnce({
          ...s.clones.state.status,
          ...unsaved,
        });
        expect(await b.projects.copies(id)).toMatchObject([{ state: "unsaved", in_use: false }]);
      }
      s.clones.runner.workspaceStatus.mockRejectedValueOnce(new AgentctlError("down"));
      expect(await b.projects.copies(id)).toMatchObject([{ state: "unknown", branch: null }]);
      s.clones.state.status.stashed = true;
      expect(await b.projects.deleteCopy(id, copyId, false, OWNER)).toMatchObject({
        unsaved: true,
      });
      expect(await b.projects.deleteCopy(id, copyId, true, OWNER)).toEqual({ ok: true });
      expect(await b.projects.copies(id)).toEqual([]);
      const other = await repoProject(b, "p/q");
      expect(await b.projects.deleteCopy(other, copyId, true, OWNER)).toMatchObject({
        status: 404,
      });
      await b.manager.stop(main.id, OWNER);
    });
  });
});

describe("cleaning up after a chat in a project", () => {
  async function twoStopped(s: SessionSetup) {
    const b = boot(s);
    const project_id = await repoProject(b);
    const main = await b.start(opening({ project_id }));
    const copy = await b.start(opening({ project_id }));
    await b.manager.stop(main.id, OWNER);
    await b.manager.stop(copy.id, OWNER);
    return { ...b, main, copy };
  }

  it("never touches the main folder, and deletes a copy with nothing in it", async () => {
    await withSessions(async (s) => {
      const { main, copy } = await twoStopped(s);
      expect((await s.cleanup(main.id)).statusCode).toBe(200);
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
      expect((await s.cleanup(copy.id)).statusCode).toBe(200);
      expect(s.clones.runner.removeFolder).toHaveBeenCalledOnce();
      expect(s.clones.runner.deleteScratch).not.toHaveBeenCalled();
      expect(s.workspaces.projects.allCopies()).toEqual([]);
    });
  });

  it.each(["work", "error"])("keeps a copy that holds %s", async (what) => {
    await withSessions(async (s) => {
      const { copy } = await twoStopped(s);
      if (what === "error") {
        s.clones.runner.removeFolder.mockRejectedValueOnce(new AgentctlError("down"));
      } else {
        s.clones.state.status.unpushed_branches = ["fix"];
      }
      const done = await s.cleanup(copy.id, { deleteFiles: true });
      expect(done.statusCode).toBe(200);
      expect(done.json().history.outcome_note).toContain("copy was kept");
      expect(s.workspaces.projects.allCopies()).toHaveLength(1);
      expect(s.clones.runner.removeFolder.mock.calls.every(([, confirmed]) => !confirmed)).toBe(
        true,
      );
    });
  });

  it("cleans up a pick in its copy while another session works in the main folder", async () => {
    await withSessions(async (s) => {
      s.addItem("o/r#7");
      s.addItem("o/r#8", { status: "claimed" });
      await s.startSession("o/r#7");
      const pick = await s.startSession("o/r#8");
      await s.manager.stop(pick.id, OWNER);
      s.clones.runner.commands.length = 0;
      s.clones.state.status.stashed = true;
      expect((await s.cleanup(pick.id)).json().error).toContain("has stashed work");
      expect(s.workspaces.projects.allCopies()).toHaveLength(1);
      s.clones.state.status.stashed = false;
      const done = await s.cleanup(pick.id);
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json().history.outcome_note).toContain("separate copy deleted");
      expect(s.clones.runner.switchDefault).not.toHaveBeenCalled();
      expect(s.clones.runner.commands.map(([, target]) => target)).not.toContain("o/r");
      expect(existsSync(join(s.briefingsDir, "o__r__8"))).toBe(false);
      expect(existsSync(join(s.briefingsDir, "o__r__7"))).toBe(true);
    });
  });

  it("keeps a copy with unsaved work even when a clean up is forced", async () => {
    await withSessions(async (s) => {
      s.addItem("o/r#7");
      s.addItem("o/r#8", { status: "claimed" });
      await s.startSession("o/r#7");
      const pick = await s.startSession("o/r#8");
      await s.manager.stop(pick.id, OWNER);
      s.clones.state.status.dirty = true;
      expect((await s.cleanup(pick.id)).statusCode).toBe(409);
      const forced = await s.cleanup(pick.id, { force: true, confirmKey: "o/r#8" });
      expect(forced.json().history.outcome_note).toContain("separate copy kept");
      expect(s.workspaces.projects.allCopies()).toHaveLength(1);
    });
  });

  it("keeps clean copies intact when removing a project whose main clone has unsaved work", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      const main = await b.start(opening({ project_id: id }));
      const copy = await b.start(opening({ project_id: id }));
      await b.manager.stop(main.id, OWNER);
      await b.manager.stop(copy.id, OWNER);
      const origStatus = s.clones.runner.workspaceStatus.getMockImplementation();
      s.clones.runner.workspaceStatus.mockImplementation(async (target: string) => {
        const base = origStatus ? await origStatus(target) : { ...s.clones.state.status };
        return target === "o/r" ? { ...base, dirty: true } : { ...base, dirty: false };
      });
      const refused = await b.projects.remove(id, { deleteFiles: true, confirmed: false }, OWNER);
      expect(refused).toMatchObject({ ok: false, status: 409, unsaved: true });
      expect(s.clones.runner.removeFolder).not.toHaveBeenCalled();
      expect(s.workspaces.projects.allCopies()).toHaveLength(1);
    });
  });

  it("checks chat attachment confirmation before discarding briefing or dispatching unpair", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      s.addItem("o/r#7", { status: "claimed" });
      const pick = await b.manager.start({ key: "o/r#7", provider: "claude", kind: "chat" }, OWNER);
      if (!pick.ok) throw new Error(pick.error);
      await b.manager.stop(pick.session.id, OWNER);
      s.clones.runner.deleteAttachments = vi
        .fn()
        .mockResolvedValueOnce("has_files")
        .mockResolvedValueOnce("deleted");
      const first = await s.cleanup(pick.session.id);
      expect(first.statusCode).toBe(409);
      expect(first.json().error).toContain("attached files");
      // Briefing and GitHub pairing remain untouched so confirmed retry succeeds without 409 pending unpair.
      expect(existsSync(join(s.briefingsDir, "o__r__7"))).toBe(true);
      const retry = await s.cleanup(pick.session.id, { deleteFiles: true });
      expect(retry.statusCode, retry.body).toBe(200);
    });
  });

  it("cleans up a pick whose copy the owner has deleted", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const id = await repoProject(b);
      s.addItem("o/r#7");
      s.addItem("o/r#8", { status: "claimed" });
      await s.startSession("o/r#7");
      const pick = await s.startSession("o/r#8");
      await s.manager.stop(pick.id, OWNER);
      const copyId = s.manager.publishInfo(pick.id)!.dir.split("/").at(-1)!;
      expect(await b.projects.deleteCopy(id, copyId, false, OWNER)).toEqual({ ok: true });
      const done = await s.cleanup(pick.id);
      expect(done.statusCode, done.body).toBe(200);
    });
  });
});

describe("the owner shell and the clone audit", () => {
  it("open the folder a session works in, and check copies and plain folders too", async () => {
    await withSessions(async (s) => {
      const b = boot(s);
      const project_id = await repoProject(b);
      const main = await b.start(opening({ project_id }));
      const copy = await b.start(opening({ project_id }));
      const plain = await b.projects.create({ name: "Notes" }, OWNER);
      if (!plain.ok) throw new Error(plain.error);
      const copyDir = b.dirOf(copy.id);
      expect(b.manager.folder(main.id)).toEqual({ repo: "o/r", dir: b.dirOf(main.id) });
      expect(b.manager.folder(copy.id)).toEqual({ repo: "o/r", dir: copyDir });
      const scratch = await b.start(opening());
      expect(b.manager.folder(scratch.id)).toBeUndefined();
      // Only what is there now: the fake makes no folders.
      expect(s.workspaces.clones().map(({ dir }) => dir)).toEqual([b.dirOf(main.id)]);
      mkdirSync(copyDir);
      mkdirSync(plain.project.dir);
      expect(s.workspaces.clones().slice(1)).toEqual([
        { repo: "o/r", dir: copyDir },
        { repo: plain.project.id, dir: plain.project.dir, plain: true },
      ]);
    });
  });

  it("let a plain project folder be no clone, and still find traps below it", async () => {
    const root = makeTempDir();
    const dir = join(root, "project-0a1b2c3d");
    mkdirSync(join(dir, "tool", ".git", "hooks"), { recursive: true });
    expect((await auditClone(dir, { plain: true })).findings).toEqual([]);
    expect((await auditClone(dir)).findings).toMatchObject([{ kind: "git_dir" }]);
    expect(await auditWorkspaces(root)).toMatchObject([{ findings: [] }]);
    writeFileSync(join(dir, "tool", ".git", "hooks", "pre-commit"), "x");
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".git", "hooks", "pre-push"), "x");
    expect((await auditClone(dir, { plain: true })).findings.map(({ kind }) => kind)).toEqual([
      "hook",
      "hook",
    ]);
  });
});

describe("the project routes", () => {
  async function app(options: Parameters<typeof startFullApp>[0] = {}) {
    const full: FullApp = await startFullApp({ providers: PROVIDERS, ...options });
    const { cookie } = await full.pair();
    const send = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
      full.inject({ method, url, ...(payload === undefined ? {} : { payload }) }, cookie);
    return { full, cookie, send };
  }

  it("add, list, rename and remove a project, and start a chat with files in it", async () => {
    const { full, send } = await app();
    const made = await send("POST", "/api/projects", { name: ` ${HOSTILE} ` });
    expect(made.statusCode, made.body).toBe(201);
    const { id } = made.json().project;
    expect(made.json().project.name).toBe(HOSTILE);
    const cloned = await send("POST", "/api/projects", { repo: "o/r" });
    expect(cloned.statusCode).toBe(201);
    expect((await send("GET", "/api/projects")).json().projects).toHaveLength(2);
    expect(
      (await send("PATCH", `/api/projects/${id}`, { name: "Notes" })).json().project.name,
    ).toBe("Notes");

    const started = await send(
      "POST",
      "/api/sessions",
      opening({ project_id: cloned.json().project.id }),
    );
    expect(started.statusCode, started.body).toBe(201);
    expect(started.json().session.project.repo).toBe("o/r");
    expect(full.chat.last.dir).toBe("/srv/agent/oss-contrib/o__r");
    const session = started.json().session.id as string;
    // Publishing still needs a pick, and nothing on the box is looked at for it.
    expect((await send("GET", `/api/publish/preview?session=${session}`)).statusCode).toBe(409);
    expect(full.publishRuns.inspected).toEqual([]);

    expect((await send("POST", `/api/projects/${id}/remove`, {})).json()).toEqual({ ok: true });
    const audit = JSON.stringify(full.audit());
    expect(audit).toContain("project.create");
    expect(audit).not.toContain("hostile");
    expect(audit).not.toContain("Notes");
    expect(full.logs()).not.toContain("hostile");
  });

  it("refuse names and ids that are not plain, and unknown fields", async () => {
    const { full, send } = await app();
    for (const body of [
      {},
      { name: " " },
      { name: "a\u202eb" },
      { name: "a\nb" },
      { name: "x".repeat(81) },
      { repo: "o/r", name: "both" },
      { repo: "../etc" },
      { repo: "-o/r" },
      { repo: "https://github.com/o/r" },
      { repo: "o/r", dir: "/etc" },
    ]) {
      const refused = await send("POST", "/api/projects", body);
      expect(refused.statusCode, JSON.stringify(body)).toBe(400);
    }
    for (const id of ["project-0", "copy-0a1b2c3d", "..%2f..%2fetc"]) {
      expect((await send("POST", `/api/projects/${id}/remove`, {})).statusCode).toBe(400);
      expect((await send("GET", `/api/projects/${id}/copies`)).statusCode).toBe(404);
    }
    expect(
      (await send("POST", "/api/projects/project-0a1b2c3d/copies/x/delete", {})).statusCode,
    ).toBe(400);
    expect(full.clones.runner.clone).not.toHaveBeenCalled();
    expect(full.clones.runner.createFolder).not.toHaveBeenCalled();
    expect(full.clones.runner.removeFolder).not.toHaveBeenCalled();
  });

  it("need a signed-in browser of the same origin", async () => {
    const { full, cookie } = await app();
    expect((await full.inject({ url: "/api/projects" })).statusCode).toBe(401);
    const foreign = await full.inject(
      {
        method: "POST",
        url: "/api/projects",
        headers: { origin: "https://evil.example" },
        payload: { name: "x" },
      },
      cookie,
    );
    expect(foreign.statusCode).toBe(403);
    expect(full.clones.runner.createFolder).not.toHaveBeenCalled();
  });
});
