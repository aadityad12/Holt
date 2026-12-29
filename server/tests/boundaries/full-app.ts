/**
 * The whole server as `startServer` builds it, with every feature turned on and
 * nothing real behind it: a fake tailscaled, a fake GitHub (the global
 * `fetch`), a fake git, fake `agentctl` and tmux, and fake PTYs. Its two Unix
 * sockets live in a temp directory.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { afterEach, vi } from "vitest";
import type { HoltConfig } from "../../src/config.js";
import { createAudit, type AuditRow } from "../../src/audit.js";
import { formatPairingCode } from "../../src/auth/codes.js";
import { createPairingCode } from "../../src/auth/pairing.js";
import { Secret, type Credentials, type FetchLike } from "../../src/credentials.js";
import { ACT_CONTRACT } from "../../src/dispatch/contract.js";
import { listRoutes } from "../../src/http.js";
import { createTailnetIdentity } from "../../src/identity/tailscale.js";
import { createLogger } from "../../src/logger.js";
import { startServer, type RunningServer } from "../../src/runtime.js";
import type { GitRunner } from "../../src/scout/git.js";
import type { AvailabilityService } from "../../src/scout/availability.js";
import { RunsPoller } from "../../src/scout/runs.js";
import { ScoutSync } from "../../src/scout/sync.js";
import type { PriceCatalog } from "../../src/usage/prices.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody, type FakeLocalApi } from "../fake-localapi.js";
import { createLogCapture, makeConfig, makeTempDir } from "../helpers.js";
import { fakeClones, FakeSessionRunner, writeBriefing } from "../session-helpers.js";
import { FakePtyFactory } from "../terminal-helpers.js";
import { createSpeechClient } from "../../src/dictation/speech-client.js";
import { FakeChatLauncher } from "../chat-helpers.js";
import { FakeLatexCompiler } from "../latex-helpers.js";
import { PublicFetchError, type PublicFetch } from "../../src/public-fetch.js";
import { BOUNDARY_PROVIDERS } from "./providers.js";

export const ORIGIN = "https://holt.example.ts.net";
/** Tailnet addresses the fake tailscaled knows about, and one it does not. */
export const PHONE = "100.64.0.2";
export const STRANGER = "100.64.0.3";
export const TAGGED = "100.64.0.4";
export const BOX_PEER = "100.64.0.1";
export const SAME_NODE = "100.64.0.5";
export const UNKNOWN_PEER = "100.64.0.9";

export interface FullAppOptions {
  /** The modes the scout data gives a repository, by its name in lower case. */
  repoModes?: Record<string, unknown[]>;
  /** Values that must never come back out, used as the three credentials. */
  credentials?: { githubRead: string; githubDispatch: string; ntfyToken: string };
  /** What GitHub and ntfy answer. The default answers every call with 204. */
  fetch?: FetchLike;
  git?: GitRunner;
  /** The check that an issue is still free. By default every issue is. */
  availability?: AvailabilityService;
  /** Items the scout data holds, by slug. */
  items?: Record<string, Record<string, unknown>>;
  /** The mode in the briefing of an item, by slug. Without one, the project is `draft`. */
  modes?: Record<string, string>;
  /** Providers added to the boundary tests' own. */
  providers?: HoltConfig["providers"];
  /** Settings of the sessions (poll and check intervals, timeouts). */
  sessions?: Partial<HoltConfig["sessions"]>;
  /** How long a request for approval waits for the owner, in milliseconds. */
  approvalTimeoutMs?: number;
  priceCatalog?: PriceCatalog;
}

export interface FullApp {
  server: RunningServer;
  /** Holt's data folder, where apps keep their own files. */
  dataDir: string;
  routes: readonly { method: string; url: string }[];
  localApi: FakeLocalApi;
  webSocket: string;
  agentSocket: string;
  runner: FakeSessionRunner;
  /** The runners of the chat sessions. */
  chat: FakeChatLauncher;
  /** Stands in for the LaTeX compiler's socket. */
  latex: FakeLatexCompiler;
  /** Stands in for the web when a link is read. By default nothing answers. */
  publicFetch: ReturnType<typeof vi.fn<PublicFetch>>;
  clones: ReturnType<typeof fakeClones>;
  terminalPty: FakePtyFactory;
  ownerPty: FakePtyFactory;
  scoutSync: ScoutSync;
  /**
   * What Publish would have run: the preview and record calls of the fake clone
   * inspector, and the requests to the fake `ownerctl`. A refused request leaves
   * both empty. Nothing real is ever run: no sudo, no agentctl, no gh.
   */
  publishRuns: { inspected: string[]; owner: string[] };
  /** Polls only when a test asks: the background work is not started. */
  runsPoller: RunsPoller;
  github: ReturnType<typeof vi.fn<FetchLike>>;
  /** Makes a pairing code, as `holt-admin pair` does. */
  pairingCode: () => string;
  /** Pairs the owner's phone and returns its `Cookie` header value. */
  pair: () => Promise<{ cookie: string; response: LightMyRequestResponse }>;
  /**
   * Pairs a laptop with a `usage:push` session, as `holt-admin pair --scope
   * usage:push --label <label>` and `holt usage pair` do, and returns its cookie.
   */
  pushPair: (label?: string) => Promise<{ cookie: string; response: LightMyRequestResponse }>;
  /**
   * A request from the owner's phone. Headers given here replace the usual
   * ones, and a header given as `undefined` is left off the request, so
   * `{ origin: undefined }` sends no `Origin` at all.
   */
  inject: (
    init: InjectOptions & { url: string },
    cookie?: string,
  ) => Promise<LightMyRequestResponse>;
  logs: () => string;
  audit: () => AuditRow[];
}

const EVERY_ISSUE_FREE: AvailabilityService = {
  check: async (keys) =>
    keys.map((key) => ({
      key,
      state: "free" as const,
      reason: "Open.",
      url: null,
      checked_at: "2026-12-23T00:00:00.000Z",
    })),
  note: () => undefined,
};

const running: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of running.splice(0).reverse()) {
    await stop();
  }
  vi.unstubAllGlobals();
});

function fakeWebDist(root: string): string {
  const dist = join(root, "web");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Holt</title>\n");
  writeFileSync(join(dist, "assets", "app.js"), "export {};\n");
  return dist;
}

export async function startFullApp(options: FullAppOptions = {}): Promise<FullApp> {
  const root = makeTempDir();
  const localApi = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${STRANGER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
      [`${TAGGED}:0`]: whoisBody(undefined, { stableId: "nTAGGED", tags: ["tag:ci"] }),
      [`${BOX_PEER}:0`]: whoisBody(OWNER_LOGIN, { stableId: "nBOX" }),
      [`${SAME_NODE}:0`]: whoisBody(OWNER_LOGIN, { stableId: "nBOX" }),
    },
  });
  const github = vi.fn<FetchLike>(
    options.fetch ?? (async () => new Response(null, { status: 204 })),
  );
  vi.stubGlobal("fetch", github);

  const dataDir = join(root, "data");
  const briefingsSourceDir = join(root, "source");
  const briefingsDir = join(root, "briefings");
  const archiveDir = join(root, "archive");
  const transcripts = join(root, "transcripts");
  for (const dir of [dataDir, briefingsSourceDir, briefingsDir, archiveDir, transcripts]) {
    mkdirSync(dir);
  }
  const config = makeConfig(dataDir, {
    listen: { web_socket: join(root, "web.sock"), agent_socket: join(root, "agent.sock") },
    owner: { tailscale_login: OWNER_LOGIN },
    owner_shell: { enabled: true, unix_user: "boundary" },
    sessions: { briefings_dir: briefingsDir, archive_dir: archiveDir, ...options.sessions },
    providers: { ...BOUNDARY_PROVIDERS, ...options.providers },
    actions: { enabled: ACT_CONTRACT.actions },
    ntfy: { base_url: "https://ntfy.example", topic: "holt-test" },
  });
  const capture = createLogCapture();
  const env = { NODE_ENV: "test", PATH: process.env["PATH"] };

  const scoutSync = new ScoutSync({
    config: config.scout,
    dataDir,
    env,
    runGit:
      options.git ??
      (async () => {
        throw new Error("there is no git in this test");
      }),
  });
  const items = options.items ?? {};
  scoutSync.item = (slug) => items[slug] as ReturnType<ScoutSync["item"]>;
  // As after a sync that found no open pull request, so a session can be cleaned up.
  scoutSync.pullRequests = () => [];
  scoutSync.repoModes = (repo) => options.repoModes?.[repo.toLowerCase()] ?? [];
  for (const slug of Object.keys(items)) {
    const mode = options.modes?.[slug];
    writeBriefing(
      briefingsSourceDir,
      slug,
      mode === undefined ? undefined : { summary: "s", mode },
    );
  }

  const publishRuns = { inspected: [] as string[], owner: [] as string[] };
  const runner = new FakeSessionRunner();
  const chat = new FakeChatLauncher();
  const latex = new FakeLatexCompiler();
  const publicFetch = vi.fn<PublicFetch>(async () => {
    throw new PublicFetchError("unreachable");
  });
  runner.transcriptDir = transcripts;
  const clones = fakeClones();
  const terminalPty = new FakePtyFactory();
  const ownerPty = new FakePtyFactory();
  const secrets = options.credentials ?? {
    githubRead: "boundary-read-credential",
    githubDispatch: "boundary-dispatch-credential",
    ntfyToken: "boundary-ntfy-credential",
  };
  const credentials: Credentials = {
    githubRead: new Secret(secrets.githubRead),
    githubDispatch: new Secret(secrets.githubDispatch),
    ntfyToken: new Secret(secrets.ntfyToken),
  };

  const runsPoller = new RunsPoller({
    config: config.scout,
    credential: credentials.githubDispatch,
    logger: createLogger("info", capture.stream),
  });

  const server = await startServer(config, {
    env,
    availability: options.availability ?? EVERY_ISSUE_FREE,
    logStream: capture.stream,
    identity: createTailnetIdentity({
      ownerLogin: OWNER_LOGIN,
      socketPath: localApi.socketPath,
    }),
    webDistDir: fakeWebDist(root),
    scoutSync,
    runsPoller,
    pullReader: {
      read: () => Promise.reject(new Error("there is no GitHub in this test")),
      files: () => Promise.reject(new Error("there is no GitHub in this test")),
      forget: () => undefined,
      close: () => undefined,
    },
    agentctl: clones.runner,
    sessionRunner: runner,
    chatLauncher: chat,
    latexCompiler: latex,
    speechClient: createSpeechClient({ socketPath: join(root, "speech.sock") }),
    publicFetch,
    ...(options.priceCatalog === undefined ? {} : { priceCatalog: options.priceCatalog }),
    ...(options.approvalTimeoutMs === undefined
      ? {}
      : { approvalTimeoutMs: options.approvalTimeoutMs }),
    ptyFactory: terminalPty,
    ownerPtyFactory: ownerPty,
    briefingsSourceDir,
    credentials,
    cloneInspector: {
      preview: async (dir) => {
        publishRuns.inspected.push(`preview ${dir}`);
        throw new Error("there is no agentctl in this test");
      },
      record: async (dir) => {
        publishRuns.inspected.push(`record ${dir}`);
        throw new Error("there is no agentctl in this test");
      },
    },
    ownerctlRunner: async (call) => {
      publishRuns.owner.push(call.user);
      throw new Error("there is no ownerctl in this test");
    },
  });
  running.push(async () => {
    await server.close();
    await localApi.close();
  });

  const audit = createAudit({ db: server.db, logger: createLogger("error") });
  const headers = (cookie?: string): Record<string, string> => ({
    origin: ORIGIN,
    "x-forwarded-for": PHONE,
    ...(cookie === undefined ? {} : { cookie }),
  });
  const inject: FullApp["inject"] = (init, cookie) => {
    const merged: Record<string, string | undefined> = {
      ...headers(cookie),
      ...(init.headers as Record<string, string | undefined> | undefined),
    };
    for (const [name, value] of Object.entries(merged)) {
      if (value === undefined) delete merged[name];
    }
    return server.app.inject({ ...init, headers: merged as Record<string, string> });
  };
  const pairingCode = () =>
    formatPairingCode(createPairingCode(server.db, audit, "admin:test", {}).code);

  return {
    server,
    dataDir,
    routes: listRoutes(server.app),
    localApi,
    webSocket: config.listen.web_socket,
    agentSocket: config.listen.agent_socket,
    runner,
    chat,
    latex,
    publicFetch,
    clones,
    terminalPty,
    ownerPty,
    scoutSync,
    runsPoller,
    publishRuns,
    github,
    pairingCode,
    inject,
    pair: async () => {
      const response = await inject({
        method: "POST",
        url: "/api/pair",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ code: pairingCode(), device_label: "phone" }),
      });
      const cookie = String(response.headers["set-cookie"]).split(";")[0] ?? "";
      return { cookie, response };
    },
    pushPair: async (label = "laptop") => {
      const code = formatPairingCode(
        createPairingCode(server.db, audit, "admin:test", {}, Date.now(), {
          scope: "usage:push",
          deviceLabel: label,
        }).code,
      );
      const response = await inject({
        method: "POST",
        url: "/api/pair",
        headers: { "content-type": "application/json" },
        payload: JSON.stringify({ code, scope: "usage:push" }),
      });
      const cookie = String(response.headers["set-cookie"]).split(";")[0] ?? "";
      return { cookie, response };
    },
    logs: capture.text,
    audit: () => server.db.prepare("SELECT * FROM audit ORDER BY id").all() as AuditRow[],
  };
}

export interface SocketAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One request on a Unix socket. An accepted upgrade answers 101 and is dropped. */
export function overSocket(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  payload?: string,
): Promise<SocketAnswer> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("error", reject);
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 101, headers: res.headers, body: "" });
    });
    req.setTimeout(10_000, () => {
      req.destroy(new Error(`${method} ${path} did not answer`));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

export const UPGRADE_HEADERS = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
};
