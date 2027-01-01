/**
 * Holt with made-up data: the real server (startServer, its migrations, services and routes)
 * in a fresh temporary folder, with the parts in fakes.ts at its edges, behind the listener in
 * listener.ts. Nothing here is part of a release, and nothing in Holt can turn it on.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import { createAudit } from "../../server/src/audit.js";
import { formatPairingCode } from "../../server/src/auth/codes.js";
import { createPairingCode } from "../../server/src/auth/pairing.js";
import { configSchema, type HoltConfig } from "../../server/src/config.js";
import { createLogger } from "../../server/src/logger.js";
import { startServer, type RunningServer } from "../../server/src/runtime.js";
import { RunsPoller } from "../../server/src/scout/runs.js";
import { ScoutSync } from "../../server/src/scout/sync.js";
import { DEMO_PACE, ScriptedChatLauncher, type PaceOptions } from "./chat-runner.js";
import { createClock, type Clock } from "./clock.js";
import {
  demoArenaRunner,
  changesOfPull,
  createDemoAgentctl,
  demoAvailability,
  demoChangesInspector,
  demoChatWork,
  demoCloneInspector,
  demoFileEditor,
  demoIdentity,
  demoImageFetch,
  demoLatex,
  demoOwnerctl,
  demoPublishChecks,
  demoPullReader,
  demoSessionRunner,
  emptyUsageReader,
  refuseFetch,
  refusePage,
  refusePty,
} from "./fakes.js";
import { startDemoListener, type DemoListener } from "./listener.js";
import { loadSeed, type Seed } from "./seed.js";
import { seedAfterStart, seedBeforeStart } from "./seeding.js";

/** The origin Holt is configured with. `.invalid` names nothing, so nothing can reach it. */
export const DEMO_PUBLIC_ORIGIN = "https://holt-demo.invalid";

/** The accounts of a real install. The demo never runs as one of them. */
export const REFUSED_USERS: ReadonlySet<string> = new Set(["root", "holt", "agent"]);

/** Why the demo may not run as this user, or undefined when it may. */
export function userProblem(user: { uid: number; username: string }): string | undefined {
  if (user.uid === 0 || REFUSED_USERS.has(user.username)) {
    return `the demo does not run as ${user.username}: run it as your own user, in a clone of Holt`;
  }
  return undefined;
}

export interface DemoOptions {
  /** The built web app (web/dist built with VITE_HOLT_DEMO=1). */
  webDistDir: string;
  /** 0, the default, for any free port. */
  port?: number;
  /** Where Holt's warnings and errors go. Defaults to standard error. */
  logStream?: Writable;
  /** How fast scripted answers come. */
  pace?: PaceOptions;
  /** The seed files. Defaults to demo/seed. */
  seedDir?: string;
  now?: number;
}

export interface RunningDemo {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** Signs a browser in and opens Holt. */
  signInUrl: string;
  /** The temporary folder that holds everything; removed by `close`. */
  dir: string;
  server: RunningServer;
  listener: DemoListener;
  seed: Seed;
  clock: Clock;
  /** Stops everything and removes the folder. */
  close: () => Promise<void>;
}

function demoConfig(dir: string, seed: Seed): HoltConfig {
  return configSchema.parse({
    public_origin: DEMO_PUBLIC_ORIGIN,
    data_dir: join(dir, "data"),
    log_level: "error",
    listen: { web_socket: join(dir, "web.sock"), agent_socket: join(dir, "agent.sock") },
    scout: seed.scout.config,
    sessions: {
      max_sessions: 6,
      briefings_dir: join(dir, "briefings"),
      archive_dir: join(dir, "archive"),
      approval_timeout_minutes: 1440,
    },
    publish: { unix_user: seed.owner.unix_user, oss_scout_dir: join(dir, "oss-scout") },
    providers: seed.providers,
  });
}

/** Starts the demo. Throws, and leaves nothing behind, when it cannot. */
export async function startDemo(options: DemoOptions): Promise<RunningDemo> {
  const problem = userProblem(userInfo());
  if (problem !== undefined) throw new Error(problem);
  const clock = createClock(options.now);
  const seed = loadSeed(options.seedDir);
  const dir = mkdtempSync(join(tmpdir(), "holt-demo-"));
  let server: RunningServer | undefined;
  let listener: DemoListener | undefined;
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    for (const name of ["data", "briefings", "archive", "briefings-source"]) {
      mkdirSync(join(dir, name), { mode: 0o700 });
    }
    const config = demoConfig(dir, seed);
    const logStream = options.logStream ?? process.stderr;
    const files = seedBeforeStart({ config, dir, seed, clock });

    /** The pull request that each copy made for a review stands at. */
    const reviewed = new Map<string, string>();
    const changesOf = (folder: string) => {
      const key = reviewed.get(basename(folder));
      const pull = seed.pulls.find((entry) => entry.key === key);
      return pull === undefined ? files.changes(folder) : changesOfPull(pull);
    };
    const chatWork = demoChatWork();
    const scoutSync = new ScoutSync({
      config: config.scout,
      dataDir: config.data_dir,
      runGit: async () => {
        throw new Error("Demo: there is no git here.");
      },
    });
    const chatLauncher = new ScriptedChatLauncher(files.scripts, options.pace ?? DEMO_PACE);
    chatLauncher.setDocumentDelayMs(0);
    server = await startServer(config, {
      env: { NODE_ENV: "development" },
      logStream,
      identity: demoIdentity,
      webDistDir: options.webDistDir,
      scoutSync,
      runsPoller: new RunsPoller({
        config: config.scout,
        credential: undefined,
        fetchFn: refuseFetch,
        logger: createLogger("error"),
      }),
      availability: demoAvailability(files.availability, clock.iso("20m")),
      imageFetch: demoImageFetch,
      pullReader: demoPullReader(
        seed.pulls,
        String(seed.picks.dashboard["login"]),
        clock,
        seed.picks.group.flatMap((group) => group.items),
      ),
      agentctl: createDemoAgentctl((copyId, key) => reviewed.set(copyId, key)),
      sessionRunner: demoSessionRunner,
      createArenaRunner: () => demoArenaRunner,
      chatLauncher,
      chatWork: chatWork.chatWork,
      latexCompiler: demoLatex,
      publicFetch: refusePage,
      ptyFactory: refusePty,
      ownerPtyFactory: refusePty,
      cloneInspector: demoCloneInspector(files.preview),
      changesInspector: demoChangesInspector(changesOf),
      fileEditor: demoFileEditor(changesOf, seed.files),
      publishChecks: demoPublishChecks,
      ownerctlRunner: demoOwnerctl,
      usageReader: emptyUsageReader,
      ntfyFetch: refuseFetch,
      briefingsSourceDir: join(dir, "briefings-source"),
      agentSocketGroup: null,
    });
    const running = server;
    const audit = createAudit({ db: running.db, logger: createLogger("error") });
    /** Pairs a device as `holt-admin pair` and the pairing page do, and returns its cookie. */
    const signIn = async (
      label: string,
      scope: "full" | "usage:push" = "full",
    ): Promise<string> => {
      const made = createPairingCode(
        running.db,
        audit,
        "demo",
        {},
        Date.now(),
        scope === "full" ? { scope } : { scope, deviceLabel: label },
      );
      const answer = await running.app.inject({
        method: "POST",
        url: "/api/pair",
        headers: { origin: DEMO_PUBLIC_ORIGIN, "content-type": "application/json" },
        payload: JSON.stringify({
          code: formatPairingCode(made.code),
          ...(scope === "full" ? { device_label: label } : { scope }),
        }),
      });
      const cookie = answer.headers["set-cookie"];
      if (answer.statusCode !== 200 || cookie === undefined) {
        throw new Error(`the demo could not sign in (${answer.statusCode})`);
      }
      return Array.isArray(cookie) ? cookie[0]! : cookie;
    };
    try {
      await seedAfterStart({
        server: running,
        dataDir: config.data_dir,
        seed,
        clock,
        origin: DEMO_PUBLIC_ORIGIN,
        signIn: () => signIn(seed.owner.device),
        pushSignIn: (label) => signIn(label, "usage:push"),
        setRunningWork: (entries) => chatWork.set(entries),
      });
    } finally {
      chatLauncher.setDocumentDelayMs(300);
    }
    listener = await startDemoListener({
      app: running.app,
      publicOrigin: DEMO_PUBLIC_ORIGIN,
      port: options.port ?? 0,
      signIn: () => signIn("browser"),
    });
    const open = listener;
    let closing: Promise<void> | undefined;
    return {
      origin: open.origin,
      signInUrl: open.signInUrl,
      dir,
      server: running,
      listener: open,
      seed,
      clock,
      close: () =>
        (closing ??= (async () => {
          try {
            await open.close();
            await running.close();
          } finally {
            remove();
          }
        })()),
    };
  } catch (error) {
    await listener?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    remove();
    throw error;
  }
}
