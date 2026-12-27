import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionDto, WorkspaceStatus } from "@holt/shared";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { Readable } from "node:stream";
import { vi } from "vitest";
import type { AuditRow } from "../src/audit.js";
import type { HoltConfig } from "../src/config.js";
import { createBriefingExporter } from "../src/sessions/briefing.js";
import { SessionCleanup, type ScoutPullRequest } from "../src/sessions/cleanup.js";
import { HistoryStore } from "../src/sessions/history.js";
import { SessionManager, type SessionManagerOptions } from "../src/sessions/manager.js";
import { loadProviders } from "../src/sessions/providers.js";
import type { SessionRunner, StartRequest, TmuxSessionInfo } from "../src/sessions/runner.js";
import type { SessionServices } from "../src/sessions/routes.js";
import { ActiveWorkStore } from "../src/workspaces/active-work.js";
import { PendingStore } from "../src/dispatch/pending.js";
import { AgentctlError, type AgentctlRunner } from "../src/workspaces/agentctl.js";
import { WorkspaceManager } from "../src/workspaces/manager.js";
import { ORIGIN, withActions, type Harness } from "./dispatch-helpers.js";
import { makeConfig, makeTempDir } from "./helpers.js";

export const KEY = "o/r#7";
export const SLUG = "o__r__7";

/** An agent that does what the config says, with no tmux. */
export class FakeSessionRunner implements SessionRunner {
  readonly sessions = new Map<string, TmuxSessionInfo>();
  readonly starts: StartRequest[] = [];
  failStart: string | undefined;
  failStop: string | undefined;
  failList: string | undefined;
  failStatus = false;
  /** While set, a start waits for it, as one that takes a while does. */
  private gate: Promise<void> | undefined;

  /** Makes starts wait until the returned function is called. */
  holdStarts(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.gate = undefined;
      release();
    };
  }

  start = vi.fn(async (request: StartRequest): Promise<void> => {
    await this.gate;
    if (this.failStart !== undefined) {
      throw new AgentctlError(this.failStart);
    }
    this.starts.push(request);
    this.sessions.set(request.id, { name: request.id, state: "running", exit_code: null });
  });

  stop = vi.fn(async (id: string): Promise<void> => {
    this.commands.push(["stop", id]);
    if (this.failStop !== undefined) {
      throw new AgentctlError(this.failStop);
    }
    this.sessions.delete(id);
  });

  list = vi.fn(async (): Promise<TmuxSessionInfo[]> => {
    if (this.failList !== undefined) {
      throw new AgentctlError(this.failList);
    }
    return [...this.sessions.values()];
  });

  status = vi.fn(async (id: string): Promise<TmuxSessionInfo> => {
    if (this.failStatus) {
      throw new AgentctlError("tmux failed");
    }
    return this.sessions.get(id) ?? { name: id, state: "missing", exit_code: null };
  });

  capture = vi.fn<(id: string) => Promise<string>>(async () => "");

  /** Every agentctl subcommand this fake was asked to run, in order. */
  readonly commands: string[][] = [];
  /** Raw transcripts, named by the eight hex digits. */
  transcriptDir = "";

  exportTranscript = vi.fn(async (id: string): Promise<string | null> => {
    const id8 = id.startsWith("holt-") ? id.slice(5) : id;
    this.commands.push(["export-transcript", id8]);
    try {
      return readFileSync(join(this.transcriptDir, `${id8}.raw`), "utf8");
    } catch {
      return null;
    }
  });

  deleteTranscript = vi.fn(async (id: string): Promise<void> => {
    const id8 = id.startsWith("holt-") ? id.slice(5) : id;
    this.commands.push(["delete-transcript", id8]);
    try {
      unlinkSync(join(this.transcriptDir, `${id8}.raw`));
    } catch {
      // Already gone.
    }
  });

  /** The agent of a session ends by itself. */
  exit(id: string, code: number | null): void {
    this.sessions.set(id, { name: id, state: "dead", exit_code: code });
  }
}

export const CLEAN: WorkspaceStatus = {
  exists: true,
  origin_url: "https://github.com/o/r",
  branch: "main",
  dirty: false,
  unpushed_branches: [],
  head: "a".repeat(40),
  branch_heads: { main: "a".repeat(40) },
  porcelain_sha256: "0".repeat(64),
  default_branch: "main",
  size_kb: 120,
};

/** The clones: always there, as `status` says. */
export function fakeClones(initial: Partial<WorkspaceStatus> & { dirty_paths?: string[] } = {}) {
  const state = { status: { ...CLEAN, ...initial } };
  const commands: string[][] = [];
  const attachments = new Map<string, Buffer>();
  /** The separate copies that are there, with their repository. */
  const copies = new Map<string, string>();
  const runner = {
    deleteScratch: vi.fn<NonNullable<AgentctlRunner["deleteScratch"]>>(async () => "deleted"),
    putAttachment: vi.fn<NonNullable<AgentctlRunner["putAttachment"]>>(
      async (sessionId, storedName, sourcePath) => {
        const key = `${sessionId}/${storedName}`;
        if (attachments.has(key)) return "exists";
        attachments.set(key, readFileSync(sourcePath));
        return "stored";
      },
    ),
    getAttachment: vi.fn<NonNullable<AgentctlRunner["getAttachment"]>>(
      async (sessionId, storedName) => {
        const data = attachments.get(`${sessionId}/${storedName}`);
        return data === undefined ? undefined : Readable.from([data]);
      },
    ),
    deleteAttachments: vi.fn<NonNullable<AgentctlRunner["deleteAttachments"]>>(
      async (sessionId, confirmed) => {
        const keys = [...attachments.keys()].filter((k) => k.startsWith(`${sessionId}/`));
        if (keys.length === 0) return "deleted";
        if (!confirmed) return "has_files";
        for (const key of keys) attachments.delete(key);
        return "deleted";
      },
    ),
    clone: vi.fn<AgentctlRunner["clone"]>(async () => "cloned"),
    workspaceStatus: vi.fn<AgentctlRunner["workspaceStatus"]>(async (repo) => {
      commands.push(["workspace-status", repo]);
      if (repo.startsWith("copy-") && !copies.has(repo)) {
        return { ...CLEAN, exists: false, origin_url: null, branch: null };
      }
      return {
        ...state.status,
        origin_url: `https://github.com/${copies.get(repo) ?? repo}`,
      };
    }),
    cloneCopy: vi.fn<AgentctlRunner["cloneCopy"]>(async (repo, copyId) => {
      copies.set(copyId, repo);
      return "cloned";
    }),
    createFolder: vi.fn<AgentctlRunner["createFolder"]>(async () => undefined),
    removeFolder: vi.fn<AgentctlRunner["removeFolder"]>(async (target, confirmed) => {
      commands.push(["folder-remove", target, ...(confirmed ? ["--delete-files"] : [])]);
      const { dirty, unpushed_branches, stashed } = state.status;
      const work = dirty || unpushed_branches.length > 0 || stashed === true;
      if (work && !confirmed) return "has_work";
      copies.delete(target);
      return "deleted";
    }),
    switchDefault: vi.fn<AgentctlRunner["switchDefault"]>(async (dir) => {
      commands.push(["switch-default", dir]);
    }),
    commands,
    attachments,
  };
  return { runner, state, copies };
}

export const PROVIDERS: HoltConfig["providers"] = {
  claude: {
    argv: ["claude"],
    prompt: "/contribute {key}",
    supports_read_only: true,
    read_only_args: ["--disallowedTools=Edit,Write,MultiEdit,NotebookEdit"],
  },
  codex: { argv: ["codex"], prompt: "", supports_read_only: false, read_only_args: [] },
  yolo: {
    argv: ["claude", "--dangerously-skip-permissions"],
    prompt: "",
    supports_read_only: true,
    read_only_args: [],
  },
  looseown: {
    argv: ["claude"],
    prompt: "",
    supports_read_only: true,
    read_only_args: ["--permission-mode", "bypassPermissions"],
  },
};

export interface SessionSetup {
  h: Harness;
  /** The clock that `h.advance` moves. */
  now: () => number;
  manager: SessionManager;
  runner: FakeSessionRunner;
  clones: ReturnType<typeof fakeClones>;
  items: Map<string, Record<string, unknown>>;
  /** The scout's briefings folder, and where they are exported to. */
  sourceDir: string;
  briefingsDir: string;
  contribDir: string;
  unattended: SessionDto[];
  /** Adds an item of the scout data, with a briefing folder for it. */
  addItem: (
    key: string,
    extra?: Record<string, unknown>,
    briefingJson?: Record<string, unknown>,
  ) => void;
  /** `POST /api/sessions` as the signed-in owner. */
  post: (body: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
  get: (url: string) => Promise<LightMyRequestResponse>;
  stopRequest: (id: string) => Promise<LightMyRequestResponse>;
  rows: (action: string) => AuditRow[];
  sessionRows: () => Record<string, unknown>[];
  activeWork: () => Record<string, unknown>[];
  /** A second manager on the same database, as after a restart. */
  restart: (overrides?: Partial<SessionManagerOptions>) => SessionManager;
  archiveDir: string;
  pullRequests: ScoutPullRequest[];
  /** `synced: false` is a scout with no snapshot; `inFlight` maps a slug to its row's status. */
  scout: { synced: boolean; inFlight: Map<string, string>; modes: Map<string, unknown[]> };
  workspaces: WorkspaceManager;
  /** `POST /api/sessions/:id/cleanup` as the signed-in owner. */
  cleanup: (id: string, body?: unknown) => Promise<LightMyRequestResponse>;
  /** Starts a session through the manager as the owner and returns its id. */
  startSession: (key?: string, provider?: string) => Promise<SessionDto>;
}

export interface SessionSetupOptions {
  sessions?: Partial<HoltConfig["sessions"]>;
  chat?: SessionManagerOptions["chat"];
  providers?: HoltConfig["providers"];
  isAgentRequest?: SessionServices["isAgentRequest"];
  clones?: Partial<WorkspaceStatus>;
  revokeHookToken?: (sessionId: string) => Promise<void>;
  taskKinds?: readonly string[];
  /** What the chats left running, for the manager and the cleanup. */
  work?: SessionManagerOptions["work"];
}

/** Writes a briefing folder the way the scout does, with files that must not be exported. */
export function writeBriefing(
  sourceDir: string,
  slug: string,
  briefing: Record<string, unknown> = { summary: "s" },
): void {
  const folder = join(sourceDir, slug);
  mkdirSync(join(folder, "followups", "2026-12-14"), { recursive: true });
  writeFileSync(join(folder, "briefing.json"), JSON.stringify(briefing));
  writeFileSync(join(folder, "draft.patch"), "diff --git a/x b/x\n");
  writeFileSync(join(folder, "pr.json"), '{"title":"t"}');
  writeFileSync(join(folder, "post.md"), "post\n");
  writeFileSync(join(folder, "followups", "2026-12-14", "followup.json"), '{"kind":"small"}');
  writeFileSync(join(folder, "followups", "2026-12-14", "change.patch"), "diff --git a/y b/y\n");
  // None of these belongs to a session.
  writeFileSync(join(folder, "state.json"), '{"secret":"state"}');
  writeFileSync(join(folder, "notes.txt"), "private\n");
  writeFileSync(join(sourceDir, "state.json"), '{"secret":"root state"}');
}

export async function withSessions(
  test: (s: SessionSetup) => Promise<void>,
  options: SessionSetupOptions = {},
): Promise<void> {
  const fake = fakeClones(options.clones);
  const runner = new FakeSessionRunner();
  const archiveDir = join(makeTempDir(), "archive");
  mkdirSync(archiveDir, { recursive: true });
  runner.transcriptDir = join(makeTempDir(), "transcripts");
  mkdirSync(runner.transcriptDir, { recursive: true });
  const pullRequests: ScoutPullRequest[] = [];
  const scout = {
    synced: true,
    inFlight: new Map<string, string>(),
    modes: new Map<string, unknown[]>(),
  };
  const contribDir = makeTempDir();
  const sourceDir = join(makeTempDir(), "briefings");
  mkdirSync(sourceDir);
  const briefingsDir = join(makeTempDir(), "out");
  mkdirSync(briefingsDir);
  const items = new Map<string, Record<string, unknown>>();
  const unattended: SessionDto[] = [];
  let manager: SessionManager | undefined;
  let clock: (() => number) | undefined;
  let workspaces: WorkspaceManager | undefined;
  let build: ((overrides?: Partial<SessionManagerOptions>) => SessionManager) | undefined;
  await withActions(
    async (h) => {
      const request = (init: InjectOptions & { url: string }) => h.request(init);
      await test({
        h,
        now: () => clock!(),
        manager: manager!,
        runner,
        clones: fake,
        items,
        sourceDir,
        briefingsDir,
        contribDir,
        unattended,
        // The mode of a project is in its `briefing.json`, which is what the agent
        // reads; the item's snapshot of the briefing says the same, as the scout writes
        // them together. `briefingJson` writes the file as given instead, and leaves
        // `extra` as it is: the snapshot then may be stale.
        addItem: (key, extra = {}, briefingJson) => {
          const slug = key.replace("/", "__").replace("#", "__");
          if (briefingJson !== undefined) {
            items.set(slug, { key, slug, status: "ready", ...extra });
            writeBriefing(sourceDir, slug, briefingJson);
            return;
          }
          const { mode, ...rest } = extra;
          const snapshot = rest["briefing"];
          const modeOfSnapshot =
            typeof snapshot === "object" && snapshot !== null
              ? (snapshot as Record<string, unknown>)["mode"]
              : undefined;
          const written = "mode" in extra ? mode : modeOfSnapshot;
          const mark = mode === undefined ? {} : { briefing: { mode } };
          items.set(slug, { key, slug, status: "ready", ...mark, ...rest });
          const hasMode = "mode" in extra || modeOfSnapshot !== undefined;
          writeBriefing(
            sourceDir,
            slug,
            hasMode ? { summary: "s", mode: written } : { summary: "s" },
          );
        },
        post: (body, headers = {}) =>
          request({
            method: "POST",
            url: "/api/sessions",
            headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
            payload: typeof body === "string" ? body : JSON.stringify(body),
          }),
        get: (url) => request({ url }),
        stopRequest: (id) =>
          request({
            method: "POST",
            url: `/api/sessions/${id}/stop`,
            headers: { origin: ORIGIN, "content-type": "application/json" },
            payload: "{}",
          }),
        rows: (action) =>
          h.db
            .prepare("SELECT * FROM audit WHERE action = ? ORDER BY id")
            .all(action) as AuditRow[],
        sessionRows: () =>
          h.db.prepare("SELECT * FROM agent_sessions ORDER BY started_at, id").all() as Record<
            string,
            unknown
          >[],
        activeWork: () =>
          h.db.prepare("SELECT * FROM active_work ORDER BY repo").all() as Record<
            string,
            unknown
          >[],
        restart: (overrides) => build!(overrides),
        archiveDir,
        pullRequests,
        scout,
        workspaces: workspaces!,
        cleanup: (id, body = {}) =>
          request({
            method: "POST",
            url: `/api/sessions/${id}/cleanup`,
            headers: { origin: ORIGIN, "content-type": "application/json" },
            payload: JSON.stringify(body),
          }),
        startSession: async (key = KEY, provider = "claude") => {
          const outcome = await manager!.start({ key, provider }, { actor: "owner:phone" });
          if (!outcome.ok) {
            throw new Error(`start refused: ${outcome.error}`);
          }
          return outcome.session;
        },
      });
    },
    {
      sessions: ({ db, dispatcher, audit, now }) => {
        clock = now;
        const config = makeConfig(contribDir, {
          sessions: { briefings_dir: briefingsDir, archive_dir: archiveDir, ...options.sessions },
          providers: options.providers ?? PROVIDERS,
        });
        const registry = new ActiveWorkStore(db, now);
        const folders = new WorkspaceManager({
          db,
          runner: fake.runner,
          dispatcher,
          audit,
          sessions: registry,
          contribDir,
          now,
        });
        workspaces = folders;
        const exporter = createBriefingExporter({ sourceRoot: sourceDir, destRoot: briefingsDir });
        build = (overrides = {}) =>
          new SessionManager({
            db,
            runner,
            workspaces: folders,
            registry,
            agentctl: fake.runner,
            items: {
              item: (slug) => items.get(slug),
              repoModes: (repo) =>
                scout.synced ? (scout.modes.get(repo.toLowerCase()) ?? []) : undefined,
            },
            exporter,
            audit,
            config: config.sessions,
            providers: loadProviders(config.providers),
            contribDir,
            now,
            onUnattended: (session) => {
              unattended.push(session);
            },
            ...(options.chat === undefined ? {} : { chat: options.chat }),
            ...(options.work === undefined ? {} : { work: options.work }),
            ...overrides,
          });
        manager = build();
        const history = new HistoryStore(db, archiveDir, now);
        const cleanup = new SessionCleanup({
          db,
          history,
          manager,
          workspaces: folders,
          agentctl: fake.runner,
          runner,
          pending: new PendingStore(db, now),
          scout: {
            item: (slug) => items.get(slug),
            pullRequests: () => (scout.synced ? pullRequests : undefined),
            inFlightStatus: (slug) => scout.inFlight.get(slug),
          },
          dispatcher,
          exporter,
          audit,
          archiveDir,
          now,
          ...(options.taskKinds === undefined ? {} : { taskKinds: options.taskKinds }),
          ...(options.work === undefined
            ? {}
            : { hasWork: (id: string) => options.work!.list(id).length > 0 }),
          ...(options.revokeHookToken === undefined
            ? {}
            : { revokeHookToken: options.revokeHookToken }),
        });
        return {
          manager,
          cleanup,
          history,
          ...(options.taskKinds === undefined ? {} : { evaluationTaskKinds: options.taskKinds }),
          ...(options.isAgentRequest === undefined
            ? {}
            : { isAgentRequest: options.isAgentRequest }),
        };
      },
    },
  );
}
