import { createServer, type Server } from "node:http";
import { isActiveSessionStatus, TERMINAL_MAX_VIEWERS } from "@holt/shared";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DestinationStream } from "pino";
import { Applier } from "./applier/applier.js";
import { createLatexCompiler, type LatexCompiler } from "./applier/latex/compiler.js";
import { ArenaService } from "./arena/match.js";
import { InboxService } from "./inbox/service.js";
import type { ArenaRunner } from "./arena/runner.js";
import { createAudit } from "./audit.js";
import {
  ConfigError,
  devTcpProblems,
  missingScoutKeys,
  scoutSource,
  type HoltConfig,
} from "./config.js";
import {
  createCredentialStatus,
  loadCredentials,
  type Credentials,
  type FetchLike,
} from "./credentials.js";
import { assertDataDirUsable, openDatabase, resolveDataDir, type Db } from "./db.js";
import { ACT_CONTRACT, effectiveActions } from "./dispatch/contract.js";
import { ActionDispatcher } from "./dispatch/dispatcher.js";
import type { TextCheckOptions } from "./dispatch/text-gate.js";
import { PendingStore, PendingTracker } from "./dispatch/pending.js";
import { NightlyDispatchStore, RunAgainDispatcher, RunAgainTracker } from "./dispatch/run-again.js";
import { buildAgentApp } from "./events/routes.js";
import { AgentEventService } from "./events/service.js";
import { SessionTokens } from "./events/tokens.js";
import { buildApp, rejectClientError, type HoltApp } from "./http.js";
import type { IdentityCheck } from "./identity/identity.js";
import { createTailnetIdentity } from "./identity/tailscale.js";
import {
  checkLocalBrowser,
  createLocalBrowserListeners,
  listenOnLocalBrowser,
  localBrowserFds,
  takeListenVariables,
} from "./local-browser.js";
import { createHoltMetrics, isoTimestampToUnixSeconds } from "./holt-metrics.js";
import { createLogger } from "./logger.js";
import { migrate } from "./migrate.js";
import { notifyReady, type ExecFn } from "./notify.js";
import { createLimitAlerts } from "./limits/alerts.js";
import { QuotaSaver } from "./limits/quota.js";
import { NtfyNotifier } from "./notify/ntfy.js";
import { ChatWork, endedNote, type WorkSpawn, type WorkStopFn } from "./chat/work.js";
import { OwnerShellChecks } from "./owner-shell/checks.js";
import { OwnerShellHub } from "./owner-shell/hub.js";
import { readPublishBase } from "./publish/briefing.js";
import {
  createChangesInspector,
  createCloneInspector,
  type CloneInspector,
} from "./publish/inspect.js";
import { createOwnerctlRunner, type OwnerctlRunner } from "./publish/runner.js";
import { ProjectService } from "./projects/service.js";
import { ProviderReadinessService } from "./providers/readiness.js";
import { createProviderVerifier } from "./providers/verify.js";
import { createPublicFetch, type PublicFetch } from "./public-fetch.js";
import { PublishService, type PublishServiceOptions } from "./publish/service.js";
import { createOwnerShellPtyFactory } from "./owner-shell/pty.js";
import type { RunsService, ScoutSyncService } from "./scout/routes.js";
import { createFileEditor, type FileEditor } from "./workspaces/editor.js";
import { PullFollower } from "./scout/pulls/service.js";
import { PullReader, type PullSource } from "./scout/pulls/reader.js";
import { IssueAvailability, type AvailabilityService } from "./scout/availability.js";
import { RunsPoller } from "./scout/runs.js";
import { scoutNotice } from "./scout/notice.js";
import { DATA_REPO_DIR, hasScoutData, ScoutSync } from "./scout/sync.js";
import { ApprovalService, TERMINAL_WAIT_MS } from "./approvals/service.js";
import { ChatAttachmentService } from "./chat/attachments.js";
import { ChatModelRegistry } from "./chat/models.js";
import { Helpers } from "./chat/helpers.js";
import { Peers } from "./chat/peers.js";
import { ChatService } from "./chat/service.js";
import { createChatLauncher, type ChatLauncher } from "./chat/process.js";
import { createBriefingExporter } from "./sessions/briefing.js";
import { SessionManager } from "./sessions/manager.js";
import { PrivateDocumentSessions } from "./sessions/private-documents.js";
import { chatKind, describeProvider, loadProviders, type Providers } from "./sessions/providers.js";
import { listRunningExperiments, markExperimentSettingChanged } from "./eval/experiments.js";
import { rebuildOutcomes, rebuildSessionOutcome } from "./eval/outcomes.js";
import { SessionCleanup } from "./sessions/cleanup.js";
import { HistoryStore } from "./sessions/history.js";
import { createSessionRunner, type SessionRunner } from "./sessions/runner.js";
import { TerminalHub } from "./terminal/hub.js";
import { createNodePtyFactory, type PtyFactory } from "./terminal/pty.js";
import {
  acquireSocketLock,
  AGENT_GROUP,
  AGENT_SOCKET_MODE,
  assertDistinctSocketFiles,
  closeServer,
  listenOnUnixSocket,
  lookupGroupId,
  removeStaleSocket,
  type SocketLock,
} from "./sockets.js";
import { getVersion } from "./version.js";
import { recordDocumentUsage } from "./usage/document-usage.js";
import { createAgentctlUsageReader, UsageCollector, type UsageReader } from "./usage/ingest.js";
import { loadPriceCatalog, type PriceCatalog } from "./usage/prices.js";
import { existingWebDistDir } from "./web-static.js";
import { ActiveWorkStore } from "./workspaces/active-work.js";
import { createAgentctlRunner, type AgentctlRunner } from "./workspaces/agentctl.js";
import { WorkspaceManager } from "./workspaces/manager.js";

/**
 * The most time shutdown may take from the signal to the end of cleanup. The
 * systemd unit allows 15 seconds (TimeoutStopSec), so this leaves margin.
 */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** The part of the total kept for closing sockets and the database after the drain. */
export const CLEANUP_RESERVE_MS = 1_000;

/** How often jobs that wait for room in a subscription are looked at again. */
const QUOTA_CHECK_MS = 60_000;

/**
 * Splits a total shutdown budget into the time open requests may take and the
 * time kept back for cleanup. Short budgets (tests) keep a tenth for cleanup.
 */
export function splitShutdownBudget(totalMs: number): { drainMs: number; cleanupMs: number } {
  const cleanupMs = Math.min(CLEANUP_RESERVE_MS, Math.floor(totalMs / 10));
  return { drainMs: totalMs - cleanupMs, cleanupMs };
}

export interface RunningServer {
  app: HoltApp;
  /** The router of the agent socket: `POST /internal/agent-event` and nothing else. */
  agentApp: HoltApp;
  /** Sends the phone notifications. */
  notifier: NtfyNotifier;
  db: Db;
  /** The development TCP listener, `127.0.0.1:<port>`, when enabled. */
  devTcpAddress: string | undefined;
  /**
   * Stops accepting connections, waits for open requests, records
   * `server.stop` in the audit log and closes the database. `signal` is the
   * signal that asked for the stop, for the audit row. Calling it again
   * returns the same promise.
   */
  close: (options?: CloseOptions) => Promise<void>;
}

export interface CloseOptions {
  signal?: string;
}

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  /** Where log lines go. Defaults to stdout. */
  logStream?: DestinationStream;
  migrationsDir?: string;
  /** Total time shutdown may take, drain and cleanup together. Defaults to SHUTDOWN_TIMEOUT_MS. */
  shutdownTimeoutMs?: number;
  /** Runs systemd-notify once the server listens. Defaults to execFile; tests inject one. */
  notifyExec?: ExecFn;
  /**
   * Reads the credential files before anything else is created. The
   * process entrypoint sets this. In-process tests leave it unset and pass no
   * credential directory, so they do not need the files.
   */
  requireCredentials?: boolean;
  /** Credentials already loaded. When set, the directory is not read again. */
  credentials?: Credentials;
  /**
   * Decides whether a caller is the owner. Defaults to the tailnet check for
   * `owner.tailscale_login`. Tests inject a fake.
   */
  identity?: IdentityCheck;
  /** Built web/dist directory to serve. Defaults to existingWebDistDir(). */
  webDistDir?: string;
  /**
   * Starts the periodic scout data sync and the runs poller once the server
   * listens. The process entrypoint sets this. In-process tests leave it unset,
   * so they run no git and call no GitHub API.
   */
  startBackground?: boolean;
  /** Replaces the scout data sync. Tests inject one. */
  scoutSync?: ScoutSyncService;
  /** Replaces the runs poller. Tests inject one. */
  runsPoller?: RunsService;
  /** Replaces the check that a pick's issue is still free. Tests inject one. */
  availability?: AvailabilityService;
  /** Replaces what reads the followed pull requests from GitHub. Tests inject one. */
  pullReader?: PullSource;
  /** Replaces public GitHub image requests for offline use. */
  imageFetch?: FetchLike;
  /** Replaces the calls to `agentctl` for the clones. Tests inject one. */
  agentctl?: AgentctlRunner;
  /** Replaces the calls to `agentctl` for the tmux sessions. Tests inject one. */
  sessionRunner?: SessionRunner;
  /** Replaces the runner process of a chat session. Tests inject one. */
  chatLauncher?: ChatLauncher;
  /** Replaces the relay and the Stop of what chats left running. Tests inject them. */
  chatWork?: { spawn?: WorkSpawn; stop?: WorkStopFn; retryMs?: number };
  /** Compiles LaTeX. Defaults to the socket of holt-latex.socket; tests inject one. */
  latexCompiler?: LatexCompiler;
  /** Reads a page on the web for a link the owner added. Tests inject one. */
  publicFetch?: PublicFetch;
  /** Replaces the wait for an answer to a request for approval, in milliseconds. Tests only. */
  approvalTimeoutMs?: number;
  /** Replaces the PTY that attaches a terminal to a tmux session. Tests inject one. */
  ptyFactory?: PtyFactory;
  /** Replaces the PTY of the owner shell. Tests inject one. */
  ownerPtyFactory?: PtyFactory;
  /** Replaces `agentctl publish-preview`. Tests inject one. */
  cloneInspector?: CloneInspector;
  /** Replaces `agentctl changes`, which the Changes view reads. Tests inject one. */
  changesInspector?: ReturnType<typeof createChangesInspector>;
  /** Replaces the `agentctl file-*` commands, which the editor uses. Tests inject one. */
  fileEditor?: FileEditor;
  /** Replace what Publish checks in a clone and in its text (git traps, the scout's checker). */
  publishChecks?: Pick<PublishServiceOptions, "auditClone" | "checkText">;
  /** Replaces `sudo -u <owner> ownerctl publish`. Tests inject one. */
  ownerctlRunner?: OwnerctlRunner;
  /** Replaces `agentctl usage-read`. Tests inject one. */
  usageReader?: UsageReader;
  /** Replaces the pricing TOML catalog. Tests inject one. */
  priceCatalog?: PriceCatalog;
  /**
   * Builds the runner for Arena matches. Called once, after the start-up lock is
   * held, because the real one clears its staging folder. Without it, Arena reads
   * work and match creation is refused. The entrypoint sets it in production only.
   */
  createArenaRunner?: (options: { providers: Providers }) => ArenaRunner;
  /** Where Arena task folders live. Defaults to the repo's `arena/tasks`. */
  arenaTasksDir?: string;
  /** Where the scout's briefings are read from. Defaults to `<data_dir>/data-repo/briefings`. */
  briefingsSourceDir?: string;
  /** Replaces the requests to ntfy. Tests inject one. */
  ntfyFetch?: FetchLike;
  /**
   * The Unix group that owns the agent socket, which the service user must
   * belong to. In production it defaults to `agent`, which must exist. Outside
   * production it defaults to none (`null`): the socket keeps the service's
   * own group.
   */
  agentSocketGroup?: string | null;
}

interface ShutdownParts {
  app: { close: () => PromiseLike<unknown>; server: Server };
  db: Db;
  extraServers: Server[];
  /**
   * Stops timers, git commands and polls. Called first, so a request waiting
   * for a sync is answered and can drain.
   */
  stopBackground?: () => Promise<unknown>;
  /** The start-up lock for the web socket, released last. */
  lock?: SocketLock;
  /** How long open requests may keep running before they are closed. */
  timeoutMs: number;
  /** How long to wait for the servers to finish closing after that. Defaults to CLEANUP_RESERVE_MS. */
  cleanupMs?: number;
  log: { warn: (fields: object, message: string) => void };
  /**
   * Called once, after the servers are closed (or given up on) and just
   * before the database closes. `forced` is true when open requests had to
   * be cut off. Must not throw.
   */
  beforeDbClose?: (outcome: { forced: boolean; busyTimeoutMs: number }) => void;
}

/**
 * Stop accepting connections, give open requests up to `timeoutMs` to finish,
 * then force-close what is left. Closing the servers and waiting for the
 * final audit write share the remaining cleanup budget.
 */
export async function shutdown(parts: ShutdownParts): Promise<void> {
  const {
    app,
    db,
    extraServers,
    lock,
    timeoutMs,
    cleanupMs = CLEANUP_RESERVE_MS,
    log,
    beforeDbClose,
    stopBackground,
  } = parts;
  const deadline = performance.now() + timeoutMs + cleanupMs;
  const remainingCleanupMs = () =>
    Math.max(0, Math.min(cleanupMs, Math.floor(deadline - performance.now())));
  // The web server is bound by hand (see sockets.ts), and the development
  // listener is not Fastify's at all. Close them explicitly, and below drop
  // their connections, instead of relying on what app.close() does.
  const servers = [app.server, ...extraServers];
  const background = stopBackground?.();
  const closing = Promise.all([app.close(), ...servers.map(closeServer), background]);

  // A keep-alive connection turns idle only after its last response, so keep
  // closing idle ones until the servers have stopped.
  const sweep = setInterval(() => {
    for (const server of servers) {
      server.closeIdleConnections();
    }
  }, 50);

  const cleanup = new AbortController();
  let forced = false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([closing.then(() => "closed" as const), timedOut]);
    if (outcome === "timeout") {
      forced = true;
      log.warn({ timeoutMs }, "open requests did not finish in time; closing them");
      for (const server of servers) {
        server.closeAllConnections();
      }
      // Sockets are destroyed, so the servers close at once. Do not let a
      // stuck close hold up the database close and the exit.
      await Promise.race([
        closing,
        sleep(remainingCleanupMs(), undefined, { signal: cleanup.signal }),
      ]);
    }
  } finally {
    clearInterval(sweep);
    clearTimeout(timer);
    cleanup.abort();
    try {
      if (db.open) {
        try {
          beforeDbClose?.({ forced, busyTimeoutMs: remainingCleanupMs() });
        } finally {
          db.close();
        }
      }
    } finally {
      // Last, so no new instance can bind the socket path while this one is
      // still closing it. Closing the lock's handle cannot wait on anyone.
      lock?.release();
    }
  }
}

/**
 * The group id the agent socket is given, or undefined for none. In production
 * the socket belongs to the `agent` group, which must exist: without it the
 * agent could not reach the socket, and the hooks would fail quietly. Outside
 * production (tests, a development machine) the socket keeps the service's own
 * group unless a group is asked for.
 */
function resolveAgentSocketGroup(
  env: NodeJS.ProcessEnv,
  options: StartOptions,
): number | undefined {
  const name =
    options.agentSocketGroup === undefined
      ? env["NODE_ENV"] === "production"
        ? AGENT_GROUP
        : null
      : options.agentSocketGroup;
  if (name === null) {
    return undefined;
  }
  const id = lookupGroupId(name);
  if (id === undefined) {
    throw new ConfigError([
      `listen.agent_socket: the Unix group "${name}" does not exist, so the agent could not reach the socket (run deploy/provision.sh)`,
    ]);
  }
  return id;
}

function assertDevTcpAllowed(config: HoltConfig, env: NodeJS.ProcessEnv): void {
  const problems = devTcpProblems(config.listen.dev_tcp, env);
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
}

/**
 * The credential files, when this start must have them. A missing file throws
 * before the lock and the database, so a restart cannot paper over it (the
 * process exits 78). Tests that do not require credentials and do not set
 * CREDENTIALS_DIRECTORY start without them.
 */
function resolveCredentials(
  env: NodeJS.ProcessEnv,
  options: StartOptions,
  scoutConnected: boolean,
): Credentials | undefined {
  if (options.credentials !== undefined) {
    return options.credentials;
  }
  const dir = env["CREDENTIALS_DIRECTORY"];
  if (options.requireCredentials !== true && env["NODE_ENV"] !== "production" && !dir?.trim()) {
    return undefined;
  }
  return loadCredentials(env, scoutConnected);
}

/**
 * Checks the config against the filesystem (the sockets are distinct files,
 * the data directory is usable), reads the credential files when this start
 * requires them, takes the start-up lock and checks the web socket, then opens
 * and migrates the database, then listens on the web socket (mode 0600) and,
 * in development only, on 127.0.0.1. Never listens on any other address.
 *
 * When systemd started the process as a Type=notify service (NOTIFY_SOCKET is
 * set), it is told once every listener is up.
 *
 * The lock and the socket check come first, so a second instance fails with
 * "already running" before it touches the database: it never migrates under
 * the running one. The lock is held until `close()`.
 */
export async function startServer(
  config: HoltConfig,
  options: StartOptions = {},
): Promise<RunningServer> {
  const env = options.env ?? process.env;
  assertDevTcpAllowed(config, env);
  assertDistinctSocketFiles(config.listen.web_socket, config.listen.agent_socket);
  const listenVariables = takeListenVariables(env);
  const localBrowser = config.local_browser.enabled
    ? { fds: localBrowserFds(listenVariables), settings: checkLocalBrowser(config) }
    : undefined;
  // What needs Scout is given this one value, and does nothing when it is undefined.
  const scout = scoutSource(config.scout);
  // Before the lock or the database: a missing credential must not create either.
  const credentials = resolveCredentials(env, options, scout !== undefined);

  const startedAtMs = Date.now();
  const logger = createLogger(config.log_level, options.logStream);
  logger.info("starting");

  // Preflight, before the lock, the database or any migration. The service has
  // no ExecStartPre (systemd would retry a failing one, see holt.service), so
  // everything that decides whether the server can run is checked here. A
  // ConfigError exits 78, which the unit never restarts. The socket directory
  // and the socket itself are checked by the lock and the bind below.
  const agentGroup = resolveAgentSocketGroup(env, options);
  const dataDir = resolveDataDir(config.data_dir);
  assertDataDirUsable(dataDir);
  const lock = acquireSocketLock(config.listen.web_socket);
  const extraServers: Server[] = [];
  let db: Db | undefined;
  let app: HoltApp | undefined;
  let agentApp: HoltApp | undefined;
  let stopBackground: (() => Promise<unknown>) | undefined;

  try {
    await removeStaleSocket(config.listen.web_socket);
    await removeStaleSocket(config.listen.agent_socket);
    db = openDatabase(dataDir);
    const result =
      options.migrationsDir === undefined ? migrate(db) : migrate(db, options.migrationsDir);
    if (result.applied.length > 0) {
      logger.info({ applied: result.applied, version: result.version }, "applied migrations");
    }

    const notConnected =
      scout === undefined
        ? { missing: missingScoutKeys(config.scout), had_data: hasScoutData(dataDir) }
        : undefined;
    if (notConnected !== undefined) {
      const { fault, text } = scoutNotice(notConnected);
      logger[fault ? "warn" : "info"](text);
    }

    // After the migrations, so the audit table exists. A failed audit write is
    // logged and does not stop the server: start and stop are not actions
    // that need a record before they may happen.
    const audit = createAudit({ db, logger });

    const identity =
      options.identity ?? createTailnetIdentity({ ownerLogin: config.owner.tailscale_login });
    const credentialStatus = createCredentialStatus({
      credentials,
      scout,
      ntfy: config.ntfy,
      log: logger,
    });
    const webDistDir = options.webDistDir ?? existingWebDistDir();
    const priceCatalog = options.priceCatalog ?? loadPriceCatalog();
    const evaluationDb = db;
    const scoutSync =
      options.scoutSync ??
      new ScoutSync({
        config: scout,
        dataDir,
        env,
        logger,
        onEvaluationSync: (snapshot) => rebuildOutcomes(evaluationDb, priceCatalog, snapshot),
      });
    const metrics = createHoltMetrics({
      db,
      wsViewers: () => terminals.totalViewers() + chat.totalViewers(),
      sessionsRunning: () => sessions.activeCount(),
      documentRunsRunning: () => documentSessions.activeCount(),
      lastSyncTimestampSeconds: () => isoTimestampToUnixSeconds(scoutSync.status().last_ok_at),
      priceCatalog,
    });
    const runsPoller =
      options.runsPoller ??
      new RunsPoller({ config: scout, credential: credentials?.githubDispatch, logger });
    const availability =
      options.availability ??
      (scout === undefined || credentials?.githubRead === undefined
        ? undefined
        : new IssueAvailability({
            credential: credentials.githubRead,
            ownerLogin: () => scoutSync.summary().login,
            logger,
          }));
    const pullReader =
      options.pullReader ??
      (scout === undefined || credentials?.githubRead === undefined
        ? undefined
        : new PullReader({
            credential: credentials.githubRead,
            ownerLogin: () => scoutSync.summary().login,
          }));
    const pulls =
      pullReader === undefined
        ? undefined
        : new PullFollower({
            db,
            reader: pullReader,
            audit,
            ownerLogin: () => scoutSync.summary().login,
            scout: () => scoutSync.summary(),
            modes: (repo) => scoutSync.repoModes(repo),
            sessionRepo: (id) => {
              const folder = sessions.folder(id);
              return folder?.plain === true ? undefined : folder?.repo;
            },
            logger,
          });
    const pendingStore = new PendingStore(db);
    const pendingTracker = new PendingTracker({
      store: pendingStore,
      runs: runsPoller,
      sync: scoutSync,
      audit,
      logger,
    });
    const textCheck: TextCheckOptions = {
      directory: config.publish.oss_scout_dir,
      disclosureOf: (key) => scoutSync.disclosureFor?.(key) ?? null,
    };
    const dispatcher = new ActionDispatcher({
      store: pendingStore,
      audit,
      allowed: effectiveActions(config.actions.enabled),
      dataRepo: scout?.data_repo,
      credential: credentials?.githubDispatch,
      textCheck,
      onDispatched: () => {
        pendingTracker.expect();
      },
      onOutcome: (action, outcomeResult) => {
        metrics.recordDispatch(action, outcomeResult);
      },
      logger,
    });
    const clones = options.agentctl ?? createAgentctlRunner();
    const activeWork = new ActiveWorkStore(db);
    const workspaces = new WorkspaceManager({
      db,
      runner: clones,
      dispatcher,
      audit,
      sessions: activeWork,
      logger,
    });
    const notifier = new NtfyNotifier({
      baseUrl: config.ntfy.base_url,
      topic: config.ntfy.topic,
      publicOrigin: config.public_origin,
      token: credentials?.ntfyToken,
      logger,
      ...(options.ntfyFetch === undefined ? {} : { fetchFn: options.ntfyFetch }),
    });
    const providers = loadProviders(config.providers);
    for (const provider of providers.values()) {
      const { problems } = describeProvider(provider);
      for (const problem of problems) {
        logger.warn({ provider: provider.name }, problem);
      }
    }
    const history = new HistoryStore(db, config.sessions.archive_dir);
    const sessionRunner = options.sessionRunner ?? createSessionRunner();
    const exporter = createBriefingExporter({
      sourceRoot: options.briefingsSourceDir ?? join(dataDir, DATA_REPO_DIR, "briefings"),
      destRoot: config.sessions.briefings_dir,
      // A sync never swaps or resets the copy in the middle of a read.
      withCopy: (read) => (scoutSync.withCopy ? scoutSync.withCopy(read) : read()),
    });
    // The chat asks the session manager for viewers and the manager asks the chat
    // for runners, so the manager is reached through a function.
    const approvals: ApprovalService = new ApprovalService({
      db,
      audit,
      timeoutMs: options.approvalTimeoutMs ?? config.sessions.approval_timeout_minutes * 60_000,
      notify: (request) => {
        notifier.notifyInBackground(request);
      },
      keyOf: (id) => sessions.get(id)?.key ?? undefined,
      respond: (approval, answer) => chat.respondPermission(approval, answer),
      canRespond: (approval) => chat.canRespond(approval),
      stopAsking: (approval, { actor, peer }) =>
        chat.stopAsking(approval.session_id, { actor, peer }),
      changed: (approval) => {
        chat.broadcastApproval(approval);
      },
      logger,
    });
    const chatLauncher = options.chatLauncher ?? createChatLauncher({ logger });
    const usageDb = db;
    const documentSessions = new PrivateDocumentSessions(
      chatLauncher,
      providers,
      () => sessions.atCapacity(),
      (app, usage) => {
        try {
          const summary = recordDocumentUsage(usageDb, priceCatalog, app, usage);
          if (summary !== undefined) metrics.recordUsageIngest(summary);
        } catch {
          logger.warn({}, "could not record private document usage");
        }
      },
      () => chatModels.providers(),
    );
    const kindOf = (name: string) => {
      const provider = providers.get(name);
      return provider === undefined ? undefined : chatKind(provider);
    };
    const quota = QuotaSaver.open({
      db,
      audit,
      kindOf,
      logger,
    });
    const applier = Applier.open({
      dataDir,
      db,
      sessions: documentSessions,
      latex: options.latexCompiler ?? createLatexCompiler(),
      readPage: options.publicFetch ?? createPublicFetch(),
      audit,
      quota,
    });
    const inbox = InboxService.open({ db, sessions: documentSessions, audit, quota });
    const chatModels = new ChatModelRegistry(db, providers);
    const providerReadiness = new ProviderReadinessService({
      providers,
      models: chatModels,
      verifyRunner: createProviderVerifier({
        providers,
        models: chatModels,
        launcher: chatLauncher,
        logger,
        agentctl: clones,
        sessionExists: (id) => sessions.get(id) !== undefined,
      }),
    });
    const chatAttachments = new ChatAttachmentService({
      db,
      uploadsDir: join(dataDir, "uploads"),
      agentctl: clones,
      audit,
      logger,
    });
    const chat: ChatService = new ChatService({
      db,
      ...(config.sessions.helpers ? { helpers: () => helpers } : {}),
      ...(config.sessions.project_chats ? { peers: () => peers } : {}),
      launcher: chatLauncher,
      audit,
      approvals,
      models: chatModels,
      providerReadiness,
      attachments: chatAttachments,
      onModelChange: (sessionId) => {
        markExperimentSettingChanged(usageDb, sessionId);
      },
      onPause: (sessionId, reason) => {
        sessions.setPaused(sessionId, reason);
      },
      sessions: {
        get: (id) => sessions.get(id),
        attachViewer: (id, viewer) => sessions.attachViewer(id, viewer),
        detachViewer: (id, viewer) => {
          sessions.detachViewer(id, viewer);
        },
      },
      logger,
    });
    const helpers: Helpers = new Helpers({
      db,
      models: chatModels,
      sessions: {
        get: (id) => sessions.get(id),
        addHelper: (parentId, request) => sessions.addHelper(parentId, request),
        runHelper: (id) => sessions.runHelper(id),
        stop: (id, context, reason) => sessions.stop(id, context, reason),
      },
      chat,
      logger,
    });
    const sessionChanges = {
      folder: (id: string) => sessions.folder(id),
      inspect: options.changesInspector ?? createChangesInspector(),
      base: async (id: string) => {
        const pullBase = await pulls?.baseOfChat(id);
        if (pullBase != null) return pullBase;
        const info = sessions.publishInfo(id);
        return info?.mode === "draft" && info.briefingDir !== null
          ? readPublishBase(info.briefingDir)
          : null;
      },
    };
    const peers: Peers = new Peers({
      db,
      audit,
      sessions: { get: (id) => sessions.get(id) },
      chat,
      changes: sessionChanges,
      logger,
    });
    const chatWork = new ChatWork({
      db,
      isChat: (id) => sessions.get(id)?.kind === "chat",
      turnStartedAt: (id) => chat.turnStartedAt(id),
      onEnded: (ended) => {
        try {
          chat.note(ended.sessionId, endedNote(ended, Date.now()));
        } catch (error) {
          logger.warn({ err: error }, "the end of a chat's work could not be noted");
        }
        const session = sessions.get(ended.sessionId);
        notifier.notifyInBackground({
          kind: "work_ended",
          sessionId: ended.sessionId,
          chat: true,
          ...(session?.key == null ? {} : { key: session.key }),
        });
      },
      ...options.chatWork,
      logger,
    });
    const sessions: SessionManager = new SessionManager({
      db,
      runner: sessionRunner,
      chat,
      chatModels,
      attachments: chatAttachments,
      taskKinds: config.evaluations.task_kinds,
      documentRunCount: () => documentSessions.activeCount(),
      arenaRunCount: () => arena?.activeRunCount() ?? 0,
      approvals,
      workspaces,
      registry: activeWork,
      agentctl: clones,
      items: scoutSync,
      ownerLogin: () => scoutSync.summary().login,
      ...(availability === undefined ? {} : { availability }),
      exporter,
      audit,
      config: config.sessions,
      providers,
      ...(quota === undefined ? {} : { reserveFor: (id) => quota.reserveFor(id) }),
      onUnattendedLong: (session, progress) => {
        notifier.notifyInBackground({
          kind: "unattended",
          sessionId: session.id,
          chat: session.kind === "chat",
          progress,
          ...(session.key === null ? {} : { key: session.key }),
        });
      },
      onPaused: (session, paused) => {
        notifier.notifyInBackground({
          kind: "paused",
          sessionId: session.id,
          chat: true,
          paused,
          ...(session.key === null ? {} : { key: session.key }),
        });
      },
      work: {
        list: (id) => chatWork.list(id),
        visible: (id) => chatWork.visible(id),
        current: () => chatWork.current(),
        stop: (id, workId) => chatWork.stop(id, workId),
      },
      onFinished: (session) => {
        notifier.notifyInBackground({
          kind: "finished",
          sessionId: session.id,
          chat: session.kind === "chat",
          ...(session.key === null ? {} : { key: session.key }),
        });
        if (session.key !== null) {
          try {
            rebuildSessionOutcome(
              evaluationDb,
              priceCatalog,
              scoutSync.evaluationSnapshot?.(),
              session.id,
            );
          } catch (error) {
            logger.warn(
              { err: error, sessionId: session.id },
              "outcome update after finish failed",
            );
          }
        }
      },
      onStartToFirstOutput: (observation) => {
        metrics.recordStartToFirstOutput(observation);
      },
      logger,
    });
    const sessionTokens = new SessionTokens(db);
    const cleanup = new SessionCleanup({
      db,
      history,
      manager: sessions,
      workspaces,
      agentctl: clones,
      attachments: chatAttachments,
      runner: sessionRunner,
      pending: pendingStore,
      scout: scoutSync,
      dispatcher,
      exporter,
      audit,
      archiveDir: config.sessions.archive_dir,
      taskKinds: config.evaluations.task_kinds,
      hasWork: (id) => chatWork.has(id),
      onCleaned: (sessionId) => {
        try {
          rebuildSessionOutcome(
            evaluationDb,
            priceCatalog,
            scoutSync.evaluationSnapshot?.(),
            sessionId,
          );
        } catch (error) {
          logger.warn({ err: error, sessionId }, "outcome update after cleanup failed");
        }
      },
      revokeHookToken: async (id) => {
        sessionTokens.revoke(id);
      },
    });
    const terminals = new TerminalHub({
      factory: options.ptyFactory ?? createNodePtyFactory(),
      sessions,
      capture: (name) => sessionRunner.capture(name),
      audit,
      ringBytes: config.terminal.ring_bytes,
      maxViewers: TERMINAL_MAX_VIEWERS,
      onFirstOutput: (sessionId) => {
        sessions.noteFirstOutput(sessionId);
      },
      onInputToEcho: (durationSeconds) => {
        metrics.recordInputToEcho(durationSeconds);
      },
      logger,
    });
    const ownerShell = {
      checks: new OwnerShellChecks({
        config: config.owner_shell,
        clones: workspaces,
        sessionFolder: (id) => sessions.folder(id),
        logger,
      }),
      hub: new OwnerShellHub({
        factory:
          options.ownerPtyFactory ?? createOwnerShellPtyFactory(config.owner_shell.unix_user),
        audit,
        unixUser: config.owner_shell.unix_user,
        ringBytes: config.terminal.ring_bytes,
        logger,
      }),
      audit,
    };
    const publish = {
      service: new PublishService({
        config,
        sessions,
        inspector: options.cloneInspector ?? createCloneInspector(),
        runner: options.ownerctlRunner ?? createOwnerctlRunner(),
        pulls,
        audit,
        logger,
        ...options.publishChecks,
      }),
    };
    const nightlyStore = new NightlyDispatchStore(db);
    const runAgainTracker = new RunAgainTracker({
      store: nightlyStore,
      runs: runsPoller,
      sync: scoutSync,
      toolRepo: config.scout.tool_repo,
      audit,
      logger,
    });
    const runAgainDispatcher = new RunAgainDispatcher({
      store: nightlyStore,
      audit,
      toolRepo: scout?.tool_repo,
      credential: credentials?.githubDispatch,
      onDispatched: () => {
        runAgainTracker.expect();
      },
      logger,
    });
    const limitAlerts = createLimitAlerts({
      db,
      notifier,
      logger,
      onSent: metrics.recordLimitAlert,
    });
    const usageCollector = new UsageCollector({
      db,
      reader: options.usageReader ?? createAgentctlUsageReader(),
      catalog: priceCatalog,
      onLimits: limitAlerts,
      onIngest: (summary) => {
        metrics.recordUsageIngest(summary);
      },
      logger,
    });
    const arena: ArenaService | undefined = ArenaService.open({
      db,
      dataDir,
      catalog: priceCatalog,
      audit,
      hasCapacity: () => sessions.hasCapacity(),
      quota,
      kindOf,
      projectDir: (id) => workspaces.projects.get(id)?.dir,
      collectUsage: (sessionId, provider) => usageCollector.pollSessionById(sessionId, provider),
      logger,
      ...(options.createArenaRunner === undefined
        ? {}
        : { runner: options.createArenaRunner({ providers }) }),
      ...(options.arenaTasksDir === undefined ? {} : { tasksDir: options.arenaTasksDir }),
    });
    // What was asked before this start cannot be answered: the runners and the hooks that
    // asked ended with the last run. Nothing is approved; the requests are closed.
    try {
      approvals.expireOrphans("Holt restarted");
    } catch (error) {
      logger.warn({ err: error }, "requests for approval of an earlier run could not be closed");
    }
    // Local only until a runs poll happens, so it runs with or without the background work.
    pendingTracker.start();
    runAgainTracker.start();
    const quotaTimer = setInterval(() => quota?.tick(), QUOTA_CHECK_MS);
    quotaTimer.unref();
    stopBackground = () => {
      clearInterval(quotaTimer);
      chatWork.close();
      usageCollector.stop();
      sessions.stopBackground();
      approvals.close();
      pendingTracker.stop();
      runAgainTracker.stop();
      return Promise.all([
        scoutSync.stop(),
        pulls?.stop(),
        runsPoller.stop(),
        agentApp?.close(),
        arena?.shutdown(),
        documentSessions.close().then(() => Promise.all([applier?.drain(), inbox?.drain()])),
      ]);
    };
    app = buildApp({
      db,
      logger,
      startedAtMs,
      signIn: {
        publicOrigin: config.public_origin,
        identity,
        audit,
        localBrowserEnabled: localBrowser !== undefined,
      },
      providerReadiness,
      onboarding: {
        config,
        ntfyEnabled: () => notifier.enabled,
      },
      credentialStatus,
      scout: {
        sync: scoutSync,
        runs: runsPoller,
        dataRepo: config.scout.data_repo,
        notConnected,
        ...(availability === undefined ? {} : { availability }),
        ...(pulls === undefined ? {} : { pulls }),
        ...(options.imageFetch === undefined ? {} : { imageFetch: options.imageFetch }),
        ...(config.submit_url === "" ? {} : { submitUrl: config.submit_url }),
        act: {
          snoozeDays: ACT_CONTRACT.snooze_days,
          enabledActions: scout === undefined ? [] : [...effectiveActions(config.actions.enabled)],
        },
        nightlyDispatch: () => nightlyStore.current(),
      },
      ...(applier === undefined ? {} : { applier }),
      ...(inbox === undefined ? {} : { inbox }),
      actions: { dispatcher, store: pendingStore, textCheck },
      workspaces: { manager: workspaces },
      projects: {
        service: new ProjectService({ workspaces, agentctl: clones, db, audit, logger }),
        chatRules: (repo) => sessions.chatRules(repo),
      },
      sessions: {
        manager: sessions,
        changes: sessionChanges,
        files: {
          folder: (id) => sessions.folder(id),
          editor: options.fileEditor ?? createFileEditor(),
          ownerEdits: (id, edit) => sessions.ownerEdits(id, edit),
        },
        cleanup,
        history,
        evaluationTaskKinds: config.evaluations.task_kinds,
        runningExperiments: () => listRunningExperiments(usageDb),
      },
      chat: { service: chat },
      approvals: { service: approvals, sessionExists: (id) => sessions.get(id) !== undefined },
      terminal: {
        hub: terminals,
        onReconnectReplay: (durationSeconds) => {
          metrics.recordReconnectReplay(durationSeconds);
        },
      },
      metrics: { registry: metrics.registry },
      ownerShell,
      publish,
      usage: {
        db,
        catalog: priceCatalog,
        audit,
        ...(quota === undefined ? {} : { quota }),
        onLimits: limitAlerts,
        onIngest: (summary) => {
          metrics.recordUsageIngest(summary);
        },
      },
      ...(arena === undefined ? {} : { arena: { service: arena } }),
      evaluations: {
        db,
        audit,
        catalog: priceCatalog,
        chatModels,
        taskKinds: config.evaluations.task_kinds,
        rebuild: () =>
          rebuildOutcomes(evaluationDb, priceCatalog, scoutSync.evaluationSnapshot?.()),
      },
      runAgain: { dispatcher: runAgainDispatcher },
      ...(webDistDir !== undefined ? { webDistDir } : {}),
    });
    agentApp = buildAgentApp({
      logger,
      tokens: sessionTokens,
      events: new AgentEventService({
        db,
        audit,
        hasViewers: (id) => sessions.viewerCount(id) > 0,
        notify: (request) => {
          notifier.notifyInBackground(request);
        },
      }),
      approvals: {
        service: approvals,
        sessionOf: (id) => {
          const session = sessions.get(id);
          return session === undefined
            ? undefined
            : { kind: session.kind ?? "terminal", active: isActiveSessionStatus(session.status) };
        },
        waitMs: TERMINAL_WAIT_MS,
      },
    });
    extraServers.push(agentApp.server);
    await app.ready();
    await agentApp.ready();
    // Before anything listens, so the first request already sees the saved data.
    // Local files and git only: it does not wait on the network.
    await scoutSync.loadCached();

    await listenOnUnixSocket(app.server, config.listen.web_socket);
    logger.info({ socket: config.listen.web_socket }, "listening on unix socket");
    // The agent's group may connect to this one, and it serves the agent hooks only.
    await listenOnUnixSocket(agentApp.server, config.listen.agent_socket, {
      mode: AGENT_SOCKET_MODE,
      ...(agentGroup === undefined ? {} : { group: agentGroup }),
    });
    logger.info({ socket: config.listen.agent_socket }, "listening on the agent unix socket");

    if (localBrowser !== undefined) {
      const listeners = createLocalBrowserListeners(app, localBrowser.settings, audit);
      extraServers.push(...listeners);
      const addresses = new Set<string>();
      for (const [index, server] of listeners.entries()) {
        addresses.add(await listenOnLocalBrowser(server, localBrowser.fds[index]!));
      }
      if (addresses.size !== listeners.length) {
        throw new ConfigError([
          "local_browser: holt-local.socket must listen on IPv4 and IPv6 loopback",
        ]);
      }
      logger.info("listening on the local browser sockets");
    }

    let devTcpAddress: string | undefined;
    if (config.listen.dev_tcp !== "") {
      const port = Number(config.listen.dev_tcp.split(":")[1]);
      // The same app, so the same request rules. Any local process can connect
      // here, so nothing it sends may stand for the tailnet peer the rules
      // read from X-Forwarded-For: the header is removed, and with no forwarded
      // peer address the identity rule refuses every request but /healthz.
      const tcp = createServer((request, response) => {
        delete request.headers["x-forwarded-for"];
        app?.routing(request, response);
      });
      tcp.on("clientError", (error, socket) => {
        rejectClientError(logger, error, socket);
      });
      extraServers.push(tcp);
      await new Promise<void>((resolve, reject) => {
        tcp.once("error", reject);
        tcp.listen({ host: "127.0.0.1", port }, () => {
          tcp.off("error", reject);
          resolve();
        });
      });
      devTcpAddress = config.listen.dev_tcp;
      logger.warn({ address: devTcpAddress }, "development TCP listener enabled");
    }

    // Every listener is up, so the server has started. Before readiness, so
    // that a stop systemd sends once the start job returns is recorded after it.
    audit({
      actor: "system",
      action: "server.start",
      result: "ok",
      detail: {
        version: getVersion(),
        schema_version: result.version,
        migrations_applied: result.applied.length,
      },
    });

    await notifyReady(env, logger, options.notifyExec);

    // After readiness: neither waits on the network, and neither delays start-up.
    if (options.startBackground === true) {
      scoutSync.start();
      runsPoller.start();
      pulls?.start();
      // Sessions that were running when Holt stopped are found again and watched.
      try {
        await sessions.recover();
      } catch (error) {
        logger.warn({ err: error }, "running sessions could not be listed");
      }
      sessions.startBackground();
      chatWork.start();
      usageCollector.start();
    } else if (options.chatWork?.spawn !== undefined) {
      chatWork.start();
    }

    const runningApp = app;
    const runningAgentApp = agentApp;
    const runningDb = db;
    const stopRunning = stopBackground;
    const { drainMs, cleanupMs } = splitShutdownBudget(
      options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS,
    );
    let closing: Promise<void> | undefined;
    return {
      app: runningApp,
      agentApp: runningAgentApp,
      notifier,
      db: runningDb,
      devTcpAddress,
      close: (closeOptions = {}) =>
        (closing ??= shutdown({
          app: runningApp,
          db: runningDb,
          extraServers,
          lock,
          timeoutMs: drainMs,
          cleanupMs,
          log: runningApp.log,
          stopBackground: stopRunning,
          beforeDbClose: ({ forced, busyTimeoutMs }) => {
            runningDb.pragma(`busy_timeout = ${busyTimeoutMs}`);
            const detail: Record<string, unknown> = {
              forced,
              uptime_seconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
            };
            if (closeOptions.signal !== undefined) {
              detail["signal"] = closeOptions.signal;
            }
            audit({ actor: "system", action: "server.stop", result: "ok", detail });
          },
        })),
    };
  } catch (error) {
    await stopBackground?.().catch(() => undefined);
    await app?.close().catch(() => undefined);
    // The web server is bound by hand: close it explicitly, whatever app.close() did.
    if (app !== undefined) {
      await closeServer(app.server);
    }
    for (const server of extraServers) {
      await closeServer(server);
    }
    try {
      if (db?.open === true) {
        db.close();
      }
    } finally {
      lock.release();
    }
    throw error;
  }
}
