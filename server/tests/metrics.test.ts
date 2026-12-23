import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAudit } from "../src/audit.js";
import { formatPairingCode } from "../src/auth/codes.js";
import { createPairingCode } from "../src/auth/pairing.js";
import { Secret } from "../src/credentials.js";
import { openDatabase, type Db } from "../src/db.js";
import { ActionDispatcher } from "../src/dispatch/dispatcher.js";
import { PendingStore } from "../src/dispatch/pending.js";
import { createHoltMetrics, isoTimestampToUnixSeconds } from "../src/holt-metrics.js";
import { buildApp, type HoltApp } from "../src/http.js";
import { createTailnetIdentity } from "../src/identity/tailscale.js";
import { createLogger } from "../src/logger.js";
import { MetricsRegistry } from "../src/metrics/registry.js";
import { PROMETHEUS_CONTENT_TYPE } from "../src/metrics/routes.js";
import { migrate } from "../src/migrate.js";
import { createBriefingExporter } from "../src/sessions/briefing.js";
import { SessionCleanup } from "../src/sessions/cleanup.js";
import { HistoryStore } from "../src/sessions/history.js";
import { SessionManager } from "../src/sessions/manager.js";
import { loadProviders } from "../src/sessions/providers.js";
import { TerminalHub } from "../src/terminal/hub.js";
import { ActiveWorkStore } from "../src/workspaces/active-work.js";
import { WorkspaceManager, type StartWorkRequest } from "../src/workspaces/manager.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SharedTerminal } from "../src/terminal/shared-terminal.js";
import { FakeSink } from "./terminal-helpers.js";
import { OWNER_LOGIN, startFakeLocalApi, whoisBody, type FakeLocalApi } from "./fake-localapi.js";
import { createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { fakeClones, FakeSessionRunner, PROVIDERS, writeBriefing } from "./session-helpers.js";
import { FakePtyFactory } from "./terminal-helpers.js";

const ORIGIN = "https://holt.example.ts.net";
const PHONE = "100.64.0.2";
const OTHER = "100.64.0.3";

interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

interface ParsedFamily {
  name: string;
  help: string;
  type: "counter" | "gauge" | "histogram" | "summary" | "untyped";
  samples: ParsedSample[];
}

function unescapePromString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      throw new Error(`dangling backslash in label value: ${raw}`);
    }
    i += 1;
    if (next === "\\") out += "\\";
    else if (next === '"') out += '"';
    else if (next === "n") out += "\n";
    else throw new Error(`invalid escape \\${next} in label value`);
  }
  return out;
}

function parseLabels(raw: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let i = 0;
  while (i < raw.length) {
    const eq = raw.indexOf("=", i);
    if (eq === -1) throw new Error(`expected '=' in labels: ${raw}`);
    const key = raw.slice(i, eq).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      throw new Error(`invalid label name: ${key}`);
    }
    if (raw[eq + 1] !== '"') {
      throw new Error(`expected '"' after '=' in label ${key}`);
    }
    let j = eq + 2;
    let escaped = "";
    let closed = false;
    while (j < raw.length) {
      const ch = raw[j]!;
      if (ch === "\\") {
        if (j + 1 >= raw.length) throw new Error("unterminated escape in label value");
        escaped += ch + raw[j + 1]!;
        j += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        j += 1;
        break;
      }
      if (ch === "\n") {
        throw new Error("unescaped newline in label value");
      }
      escaped += ch;
      j += 1;
    }
    if (!closed) throw new Error(`unterminated label value for ${key}`);
    labels[key] = unescapePromString(escaped);
    if (j < raw.length) {
      if (raw[j] !== ",") throw new Error(`expected ',' after label ${key}`);
      i = j + 1;
    } else {
      break;
    }
  }
  return labels;
}

/**
 * Strict Prometheus text exposition format (0.0.4) parser & validator.
 */
function parsePrometheusText(body: string): Map<string, ParsedFamily> {
  expect(body.endsWith("\n")).toBe(true);
  const families = new Map<string, ParsedFamily>();
  let current: ParsedFamily | undefined;

  for (const rawLine of body.split("\n")) {
    if (rawLine === "") continue;
    if (rawLine.startsWith("# HELP ")) {
      const rest = rawLine.slice("# HELP ".length);
      const sp = rest.indexOf(" ");
      expect(sp).toBeGreaterThan(0);
      const name = rest.slice(0, sp);
      const help = rest.slice(sp + 1);
      expect(name).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*$/);
      expect(families.has(name)).toBe(false);
      current = { name, help, type: "untyped", samples: [] };
      families.set(name, current);
      continue;
    }
    if (rawLine.startsWith("# TYPE ")) {
      const rest = rawLine.slice("# TYPE ".length);
      const sp = rest.indexOf(" ");
      expect(sp).toBeGreaterThan(0);
      const name = rest.slice(0, sp);
      const type = rest.slice(sp + 1) as ParsedFamily["type"];
      expect(["counter", "gauge", "histogram", "summary", "untyped"]).toContain(type);
      expect(current?.name).toBe(name);
      current!.type = type;
      continue;
    }
    if (rawLine.startsWith("#")) {
      throw new Error(`unexpected comment line: ${rawLine}`);
    }

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\S+)$/.exec(rawLine);
    if (!match) {
      throw new Error(`invalid metric line: ${rawLine}`);
    }
    const sampleName = match[1]!;
    const rawLabels = match[2];
    const rawVal = match[3]!;
    const value = Number(rawVal);
    expect(Number.isFinite(value), rawLine).toBe(true);
    const labels = rawLabels === undefined || rawLabels === "" ? {} : parseLabels(rawLabels);
    expect(current).toBeDefined();
    families.get(current!.name)!.samples.push({ name: sampleName, labels, value });
  }

  for (const family of families.values()) {
    if (family.type !== "histogram") continue;
    const grouped = new Map<string, ParsedSample[]>();
    for (const sample of family.samples) {
      const baseLabels = { ...sample.labels };
      delete baseLabels["le"];
      const key = JSON.stringify(Object.entries(baseLabels).sort(([a], [b]) => a.localeCompare(b)));
      const list = grouped.get(key) ?? [];
      list.push(sample);
      grouped.set(key, list);
    }
    for (const group of grouped.values()) {
      const buckets = group.filter((s) => s.name === `${family.name}_bucket`);
      const sum = group.find((s) => s.name === `${family.name}_sum`);
      const count = group.find((s) => s.name === `${family.name}_count`);
      expect(buckets.length).toBeGreaterThan(0);
      expect(sum).toBeDefined();
      expect(count).toBeDefined();
      expect(sum!.value).toBeGreaterThanOrEqual(0);
      let prevCount = 0;
      let prevLe = -1;
      for (let i = 0; i < buckets.length; i += 1) {
        const b = buckets[i]!;
        const le = b.labels["le"];
        expect(le).toBeDefined();
        expect(b.value).toBeGreaterThanOrEqual(prevCount);
        prevCount = b.value;
        if (i === buckets.length - 1) {
          expect(le).toBe("+Inf");
          expect(b.value).toBe(count!.value);
        } else {
          const bound = Number(le);
          expect(Number.isFinite(bound)).toBe(true);
          expect(bound).toBeGreaterThan(prevLe);
          prevLe = bound;
        }
      }
    }
  }

  return families;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

interface TestEnv {
  app: HoltApp;
  db: Db;
  cookie: string;
  port: number;
  ptyFactory: FakePtyFactory;
  runner: FakeSessionRunner;
  setAgentRequest: (flag: boolean) => void;
  setLastSyncIso: (iso: string | null) => void;
  setGithubStatus: (status: number) => void;
  addItem: (key: string, mode?: "draft" | "pair" | "own") => void;
  openWs: (sessionId: string) => Promise<{
    ws: WebSocket;
    frames: ({ binary: true; data: Buffer } | { binary: false; json: Record<string, unknown> })[];
    until: (pred: () => boolean) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

async function setupFullMetricsApp(options: { webDistDir?: string } = {}): Promise<TestEnv> {
  const fake: FakeLocalApi = await startFakeLocalApi({
    nodes: {
      [`${PHONE}:0`]: whoisBody(OWNER_LOGIN),
      [`${OTHER}:0`]: whoisBody("someone-else@example.com", { stableId: "nOTHER" }),
    },
  });
  const root = makeTempDir();
  const db = openDatabase(root);
  migrate(db);
  const capture = createLogCapture();
  const logger = createLogger("info", capture.stream);
  const audit = createAudit({ db, logger });
  const identity = createTailnetIdentity({ ownerLogin: OWNER_LOGIN, socketPath: fake.socketPath });

  let agentFlag = false;
  let lastSyncIso: string | null = null;
  let githubStatus = 204;

  const contribDir = join(root, "contrib");
  const sourceDir = join(root, "briefings-src");
  const briefingsDir = join(root, "briefings-dst");
  const archiveDir = join(root, "archive");
  mkdirSync(contribDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(briefingsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const clones = fakeClones();
  const runner = new FakeSessionRunner();
  const ptyFactory = new FakePtyFactory();
  const items = new Map<string, Record<string, unknown>>();
  const activeWork = new ActiveWorkStore(db);
  const pendingStore = new PendingStore(db);

  const metrics = createHoltMetrics({
    db,
    wsViewers: () => terminals.totalViewers(),
    sessionsRunning: () => sessions.activeCount(),
    lastSyncTimestampSeconds: () => isoTimestampToUnixSeconds(lastSyncIso),
  });

  const dispatcher = new ActionDispatcher({
    store: pendingStore,
    audit,
    allowed: new Set(["later", "skip", "pair", "unpair", "summary"]),
    dataRepo: "secret-org/secret-data-repo",
    credential: new Secret(["ghp", "MetricsTestSecretToken0000000001"].join("_")),
    fetchFn: async () => new Response(null, { status: githubStatus }),
    onOutcome: (action, result) => {
      metrics.recordDispatch(action, result);
    },
    logger,
  });

  const workspaces = new WorkspaceManager({
    db,
    runner: clones.runner,
    dispatcher,
    audit,
    sessions: activeWork,
    contribDir,
  });

  const config = makeConfig(root, {
    sessions: { briefings_dir: briefingsDir, archive_dir: archiveDir },
    providers: PROVIDERS,
  });

  const sessions = new SessionManager({
    db,
    runner,
    workspaces,
    registry: activeWork,
    agentctl: clones.runner,
    items: { item: (slug) => items.get(slug), repoModes: () => [] },
    exporter: createBriefingExporter({ sourceRoot: sourceDir, destRoot: briefingsDir }),
    audit,
    config: config.sessions,
    providers: loadProviders(config.providers),
    contribDir,
    onStartToFirstOutput: (obs) => {
      metrics.recordStartToFirstOutput(obs);
    },
    logger,
  });

  const terminals = new TerminalHub({
    factory: ptyFactory,
    sessions,
    capture: async () => "",
    audit,
    ringBytes: 4096,
    maxViewers: 5,
    onFirstOutput: (sessionId) => {
      sessions.noteFirstOutput(sessionId);
    },
    onInputToEcho: (durationSeconds) => {
      metrics.recordInputToEcho(durationSeconds);
    },
    logger,
  });

  const history = new HistoryStore(db, archiveDir);
  const cleanupSvc = new SessionCleanup({
    db,
    history,
    manager: sessions,
    workspaces,
    agentctl: clones.runner,
    runner,
    pending: pendingStore,
    scout: {
      item: (slug) => items.get(slug),
      pullRequests: () => [],
      inFlightStatus: () => undefined,
    },
    dispatcher,
    exporter: createBriefingExporter({ sourceRoot: sourceDir, destRoot: briefingsDir }),
    audit,
    archiveDir,
  });

  const app = buildApp({
    db,
    logger,
    signIn: { publicOrigin: ORIGIN, identity, audit },
    ...(options.webDistDir === undefined ? {} : { webDistDir: options.webDistDir }),
    actions: { dispatcher, store: pendingStore },
    sessions: { manager: sessions, cleanup: cleanupSvc, history },
    terminal: {
      hub: terminals,
      onReconnectReplay: (seconds) => {
        metrics.recordReconnectReplay(seconds);
      },
    },
    metrics: {
      registry: metrics.registry,
      isAgentRequest: () => agentFlag,
    },
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as AddressInfo).port;

  const pairRes = await app.inject({
    method: "POST",
    url: "/api/pair",
    headers: { origin: ORIGIN, "content-type": "application/json", "x-forwarded-for": PHONE },
    payload: JSON.stringify({
      code: formatPairingCode(createPairingCode(db, audit, "admin:test", {}).code),
      device_label: "phone",
    }),
  });
  expect(pairRes.statusCode).toBe(200);
  const cookie = String(pairRes.headers["set-cookie"]).split(";")[0] ?? "";

  cleanup.push(async () => {
    await app.close();
    db.close();
    await fake.close();
  });

  const openWs: TestEnv["openWs"] = async (sessionId) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal/${sessionId}`, {
      headers: { cookie, origin: ORIGIN, "x-forwarded-for": PHONE },
    });
    const frames: (
      { binary: true; data: Buffer } | { binary: false; json: Record<string, unknown> }
    )[] = [];
    ws.on("message", (data: Buffer, isBinary) => {
      frames.push(
        isBinary
          ? { binary: true, data }
          : { binary: false, json: JSON.parse(data.toString("utf8")) as Record<string, unknown> },
      );
    });
    await once(ws, "open");
    cleanup.push(() => {
      ws.terminate();
    });
    return {
      ws,
      frames,
      until: (pred) =>
        new Promise((resolve, reject) => {
          const started = Date.now();
          const check = () => {
            if (pred()) resolve();
            else if (Date.now() - started > 3000) reject(new Error("ws timed out"));
            else setTimeout(check, 5);
          };
          check();
        }),
      close: () =>
        new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          ws.once("close", () => resolve());
          ws.close(1000);
        }),
    };
  };

  return {
    app,
    db,
    cookie,
    port,
    ptyFactory,
    runner,
    setAgentRequest: (flag) => {
      agentFlag = flag;
    },
    setLastSyncIso: (iso) => {
      lastSyncIso = iso;
    },
    setGithubStatus: (status) => {
      githubStatus = status;
    },
    addItem: (key, mode = "pair") => {
      const slug = key.replace("/", "__").replace("#", "__");
      items.set(slug, { key, slug, status: "claimed", briefing: { mode } });
      writeBriefing(sourceDir, slug, { summary: "s", mode });
    },
    openWs,
  };
}

describe("MetricsRegistry", () => {
  it("escapes help text and label values per Prometheus 0.0.4 and validates names", () => {
    const registry = new MetricsRegistry();
    const counter = registry.counter({
      name: "test_events_total",
      help: "Line one\\two\nLine two",
      labelNames: ["kind"],
    });
    counter.inc({ kind: 'a"b\\c\nd' }, 2);

    const rendered = registry.render();
    expect(rendered).toContain("# HELP test_events_total Line one\\\\two\\nLine two\n");
    expect(rendered).toContain("# TYPE test_events_total counter\n");
    expect(rendered).toContain('test_events_total{kind="a\\"b\\\\c\\nd"} 2\n');
    expect(() => parsePrometheusText(rendered)).not.toThrow();

    expect(() => registry.counter({ name: "test_events_total", help: "dup" })).toThrow();
    expect(() => registry.counter({ name: "bad-name", help: "bad" })).toThrow();
    expect(() =>
      registry.histogram({ name: "bad_hist", help: "h", labelNames: ["le"], buckets: [1] }),
    ).toThrow();
    expect(() => counter.inc({ kind: "x" }, -1)).toThrow();
  });
});

describe("GET /metrics auth, format, label hygiene, and metric updates", () => {
  it("enforces owner cookie, tailnet identity, Origin, agent-socket refusal, and cache-control: no-store", async () => {
    const env = await setupFullMetricsApp();

    // No cookie -> 401
    const noCookie = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: { "x-forwarded-for": PHONE },
    });
    expect(noCookie.statusCode).toBe(401);
    expect(noCookie.headers["cache-control"]).toBe("no-store");

    // Wrong tailnet identity -> 403
    const wrongIdentity = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: { cookie: env.cookie, "x-forwarded-for": OTHER },
    });
    expect(wrongIdentity.statusCode).toBe(403);
    expect(wrongIdentity.headers["cache-control"]).toBe("no-store");

    // Foreign Origin -> 403
    const foreignOrigin = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: {
        cookie: env.cookie,
        "x-forwarded-for": PHONE,
        origin: "https://evil.example",
      },
    });
    expect(foreignOrigin.statusCode).toBe(403);
    expect(foreignOrigin.headers["cache-control"]).toBe("no-store");

    // Agent socket -> 403
    env.setAgentRequest(true);
    const viaAgent = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: { cookie: env.cookie, "x-forwarded-for": PHONE },
    });
    expect(viaAgent.statusCode).toBe(403);
    expect(viaAgent.headers["cache-control"]).toBe("no-store");
    env.setAgentRequest(false);

    // Valid owner cookie + matching Origin -> 200
    const okWithOrigin = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: {
        cookie: env.cookie,
        "x-forwarded-for": PHONE,
        origin: ORIGIN,
      },
    });
    expect(okWithOrigin.statusCode).toBe(200);
    expect(okWithOrigin.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(okWithOrigin.headers["cache-control"]).toBe("no-store");

    // Valid owner cookie without Origin -> 200
    const okNoOrigin = await env.app.inject({
      method: "GET",
      url: "/metrics",
      headers: { cookie: env.cookie, "x-forwarded-for": PHONE },
    });
    expect(okNoOrigin.statusCode).toBe(200);
    expect(okNoOrigin.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(okNoOrigin.headers["cache-control"]).toBe("no-store");
    expect(() => parsePrometheusText(okNoOrigin.body)).not.toThrow();
  });

  it("updates all 8 metrics accurately and never leaks keys, repos, session IDs, user text, or secrets in labels", async () => {
    const env = await setupFullMetricsApp();
    const secretRepoKey = "secret-org/secret-repo#999";
    const secretUserText = "TOP_SECRET_USER_TEXT_DO_NOT_LEAK";
    const fakeToken = ["ghp", "SecretLeakFixture0000000001"].join("_");
    env.addItem(secretRepoKey, "pair");

    const scrape = async () => {
      const res = await env.app.inject({
        method: "GET",
        url: "/metrics",
        headers: { cookie: env.cookie, "x-forwarded-for": PHONE },
      });
      expect(res.statusCode).toBe(200);
      return { text: res.body, families: parsePrometheusText(res.body) };
    };

    // Baseline check before activity
    const initial = await scrape();
    expect(initial.families.get("holt_ws_viewers")?.samples[0]?.value).toBe(0);
    expect(initial.families.get("holt_sessions_running")?.samples[0]?.value).toBe(0);
    expect(initial.families.get("holt_sync_last_ok_timestamp_seconds")?.samples[0]?.value).toBe(0);
    const initialAuditCount = (
      env.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number }
    ).n;
    expect(initial.families.get("holt_audit_rows")?.samples[0]?.value).toBe(initialAuditCount);

    // 1. Dispatches: ok, refused (bad input + unknown action), error (502 from GitHub)
    const okDispatch = await env.app.inject({
      method: "POST",
      url: "/api/actions",
      headers: {
        cookie: env.cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        key: secretRepoKey,
        action: "summary",
        body: secretUserText,
      }),
    });
    expect(okDispatch.statusCode).toBe(200);

    const refusedUnknownAction = await env.app.inject({
      method: "POST",
      url: "/api/actions",
      headers: {
        cookie: env.cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        key: secretRepoKey,
        action: `${secretUserText}_${fakeToken}`,
      }),
    });
    expect(refusedUnknownAction.statusCode).toBe(400);

    env.setGithubStatus(422);
    const errorDispatch = await env.app.inject({
      method: "POST",
      url: "/api/actions",
      headers: {
        cookie: env.cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ key: "other-org/other-repo#42", action: "later" }),
    });
    expect(errorDispatch.statusCode).toBe(502);
    env.setGithubStatus(204);

    // 2. Start a session, connect WS viewers, drive PTY output & input-to-echo
    const startRes = await env.app.inject({
      method: "POST",
      url: "/api/sessions",
      headers: {
        cookie: env.cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ key: secretRepoKey, provider: "claude" }),
    });
    expect(startRes.statusCode).toBe(201);
    const sessionId = (startRes.json() as { session: { id: string } }).session.id;

    // While pending_attach -> holt_sessions_running === 1
    expect((await scrape()).families.get("holt_sessions_running")?.samples[0]?.value).toBe(1);

    const viewer1 = await env.openWs(sessionId);
    await viewer1.until(() => viewer1.frames.some((f) => !f.binary && f.json["type"] === "hello"));

    // Spontaneous PTY output (first byte -> records start_to_first_output once, does NOT record input_to_echo)
    const pty = env.ptyFactory.last;
    pty.print("ready> ");
    await viewer1.until(() =>
      viewer1.frames.some((f) => f.binary && f.data.toString().includes("ready>")),
    );

    // Second spontaneous PTY output must NOT increment start_to_first_output_seconds again
    pty.print("more\n");
    await viewer1.until(() =>
      viewer1.frames.some((f) => f.binary && f.data.toString().includes("more")),
    );

    const midWhileConnected = await scrape();
    expect(midWhileConnected.families.get("holt_ws_viewers")?.samples[0]?.value).toBe(1);
    expect(
      midWhileConnected.families
        .get("holt_terminal_input_to_echo_seconds")
        ?.samples.find((s) => s.name.endsWith("_count"))?.value,
    ).toBe(0);

    // Send input and echo back -> updates input_to_echo
    viewer1.ws.send(Buffer.from("x"), { binary: true });
    await vi.waitFor(() => {
      expect(pty.input).toContain("x");
    });
    pty.print("x");
    await viewer1.until(() =>
      viewer1.frames.some((f) => f.binary && f.data.toString("utf8") === "x"),
    );

    // Open a second viewer (reconnect with non-empty ring buffer!)
    const viewer2 = await env.openWs(sessionId);
    await viewer2.until(
      () =>
        viewer2.frames.some((f) => !f.binary && f.json["type"] === "hello") &&
        viewer2.frames.some((f) => f.binary && f.data.toString("utf8").includes("ready>")),
    );
    expect((await scrape()).families.get("holt_ws_viewers")?.samples[0]?.value).toBe(2);

    await viewer1.close();
    await viewer2.close();
    await vi.waitFor(async () => {
      expect((await scrape()).families.get("holt_ws_viewers")?.samples[0]?.value).toBe(0);
    });

    // Stop the session -> holt_sessions_running drops to 0
    const stopRes = await env.app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/stop`,
      headers: {
        cookie: env.cookie,
        origin: ORIGIN,
        "x-forwarded-for": PHONE,
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(stopRes.statusCode).toBe(200);

    // Update sync timestamp
    const syncIso = "2026-12-15T12:34:56.000Z";
    env.setLastSyncIso(syncIso);

    const final = await scrape();

    // Assert all 8 metric families & values
    const startHist = final.families.get("holt_session_start_to_first_output_seconds");
    expect(startHist).toBeDefined();
    const startCount = startHist!.samples.find(
      (s) =>
        s.name.endsWith("_count") &&
        s.labels["provider"] === "claude" &&
        s.labels["mode"] === "pair",
    );
    expect(startCount?.value).toBe(1);

    const reconnectCount = final.families
      .get("holt_terminal_reconnect_replay_seconds")
      ?.samples.find((s) => s.name.endsWith("_count"));
    expect(reconnectCount?.value).toBe(2);

    const echoCount = final.families
      .get("holt_terminal_input_to_echo_seconds")
      ?.samples.find((s) => s.name.endsWith("_count"));
    expect(echoCount?.value).toBe(1);

    expect(final.families.get("holt_ws_viewers")?.samples[0]?.value).toBe(0);
    expect(final.families.get("holt_sessions_running")?.samples[0]?.value).toBe(0);

    const dispatchSamples = final.families.get("holt_dispatch_total")?.samples ?? [];
    expect(
      dispatchSamples.find((s) => s.labels["action"] === "summary" && s.labels["result"] === "ok")
        ?.value,
    ).toBe(1);
    expect(
      dispatchSamples.find(
        (s) => s.labels["action"] === "unknown" && s.labels["result"] === "refused",
      )?.value,
    ).toBe(1);
    expect(
      dispatchSamples.find((s) => s.labels["action"] === "later" && s.labels["result"] === "error")
        ?.value,
    ).toBe(1);

    expect(final.families.get("holt_sync_last_ok_timestamp_seconds")?.samples[0]?.value).toBe(
      Date.parse(syncIso) / 1000,
    );

    const finalAuditCount = (
      env.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number }
    ).n;
    expect(final.families.get("holt_audit_rows")?.samples[0]?.value).toBe(finalAuditCount);
    expect(finalAuditCount).toBeGreaterThan(initialAuditCount);

    // Strict label hygiene check across the entire /metrics payload
    for (const forbidden of [
      "secret-org",
      "secret-repo",
      "other-org",
      "other-repo",
      "#999",
      "#42",
      sessionId,
      secretUserText,
      fakeToken,
      ["ghp", "MetricsTestSecretToken0000000001"].join("_"),
      env.cookie,
    ]) {
      expect(final.text).not.toContain(forbidden);
    }
  });

  it("exempts /metrics from 303 -> /pair redirect, enforces no-store on //metrics, and 404s /metrics/extra when webDistDir is set", async () => {
    const webDistDir = makeTempDir();
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><html><body>SPA</body></html>");
    const env = await setupFullMetricsApp({ webDistDir });

    // (a) Unauthenticated browser navigation to /metrics (and case/encoded variants) returns 401, not 303
    for (const url of ["/metrics", "/METRICS", "/%6detrics"]) {
      const nav = await env.app.inject({
        method: "GET",
        url,
        headers: {
          "x-forwarded-for": PHONE,
          accept: "text/html,application/xhtml+xml",
          "sec-fetch-mode": "navigate",
        },
      });
      expect(nav.statusCode, url).toBe(401);
      expect(nav.headers["location"], url).toBeUndefined();
      expect(nav.headers["cache-control"], url).toBe("no-store");
    }

    // (b) //metrics gets cache-control: no-store
    const doubleSlashUnauth = await env.app.inject({
      method: "GET",
      url: "//metrics",
      headers: {
        "x-forwarded-for": PHONE,
        accept: "text/html",
        "sec-fetch-mode": "navigate",
      },
    });
    expect(doubleSlashUnauth.statusCode).toBe(401);
    expect(doubleSlashUnauth.headers["location"]).toBeUndefined();
    expect(doubleSlashUnauth.headers["cache-control"]).toBe("no-store");

    const doubleSlashAuthed = await env.app.inject({
      method: "GET",
      url: "//metrics",
      headers: { cookie: env.cookie, "x-forwarded-for": PHONE },
    });
    expect(doubleSlashAuthed.headers["cache-control"]).toBe("no-store");

    // (c) Signed-in GET /metrics/extra returns 404 JSON instead of SPA index.html
    const extra = await env.app.inject({
      method: "GET",
      url: "/metrics/extra",
      headers: { cookie: env.cookie, "x-forwarded-for": PHONE, accept: "text/html" },
    });
    expect(extra.statusCode).toBe(404);
    expect(extra.json()).toEqual({ error: "not_found" });
    expect(extra.headers["cache-control"]).toBe("no-store");
  });
});

describe("pendingFirstOutput TTL, error cleanup, and SharedTerminal teardown guards", () => {
  it("drops stale >120s pendingFirstOutput entries without observing and cleans up on thrown startWork errors", async () => {
    const root = makeTempDir();
    const db = openDatabase(root);
    migrate(db);
    cleanup.push(() => {
      db.close();
    });

    const capture = createLogCapture();
    const logger = createLogger("info", capture.stream);
    const audit = createAudit({ db, logger });
    const contribDir = join(root, "contrib");
    const sourceDir = join(root, "briefings-src");
    const briefingsDir = join(root, "briefings-dst");
    const archiveDir = join(root, "archive");
    mkdirSync(contribDir, { recursive: true });
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(briefingsDir, { recursive: true });
    mkdirSync(archiveDir, { recursive: true });

    let nowMs = 1_700_000_000_000;
    let shouldThrowStartWork = false;
    const clones = fakeClones();
    const runner = new FakeSessionRunner();
    const activeWork = new ActiveWorkStore(db, () => nowMs);
    const items = new Map<string, Record<string, unknown>>();
    const observed: { provider: string; mode: string; durationSeconds: number }[] = [];

    const config = makeConfig(root, {
      sessions: { briefings_dir: briefingsDir, archive_dir: archiveDir },
      providers: PROVIDERS,
    });

    const pendingStore = new PendingStore(db, () => nowMs);
    const dispatcher = new ActionDispatcher({
      store: pendingStore,
      audit,
      allowed: new Set(["later", "skip", "pair", "unpair", "summary"]),
      dataRepo: "secret-org/secret-data-repo",
      credential: new Secret(["ghp", "MetricsTestSecretToken0000000001"].join("_")),
      fetchFn: async () => new Response(null, { status: 204 }),
      logger,
    });
    const workspaces = new WorkspaceManager({
      db,
      runner: clones.runner,
      dispatcher,
      audit,
      sessions: activeWork,
      contribDir,
      now: () => nowMs,
    });

    const manager = new SessionManager({
      db,
      runner,
      workspaces: Object.assign(Object.create(workspaces) as WorkspaceManager, {
        startWork: async (req: StartWorkRequest) => {
          if (shouldThrowStartWork) {
            throw new Error("boom in startWork");
          }
          return workspaces.startWork(req);
        },
      }),
      registry: activeWork,
      agentctl: clones.runner,
      items: { item: (slug) => items.get(slug), repoModes: () => [] },
      exporter: createBriefingExporter({ sourceRoot: sourceDir, destRoot: briefingsDir }),
      audit,
      config: config.sessions,
      providers: loadProviders(config.providers),
      contribDir,
      now: () => nowMs,
      onStartToFirstOutput: (obs) => observed.push(obs),
      logger,
    });

    const addItem = (key: string, mode: "draft" | "pair" = "pair") => {
      const slug = key.replace("/", "__").replace("#", "__");
      items.set(slug, { key, slug, status: "ready", briefing: { mode } });
      writeBriefing(sourceDir, slug, { summary: "s", mode });
    };

    // 1. Thrown startWork error must not leak pendingFirstOutput entry
    addItem("org/fail#1", "pair");
    shouldThrowStartWork = true;
    await expect(
      manager.start({ key: "org/fail#1", provider: "claude" }, { actor: "owner:phone" }),
    ).rejects.toThrow("boom in startWork");
    expect(manager.pendingFirstOutputCount).toBe(0);
    shouldThrowStartWork = false;

    // 2. Stale >120s entry is dropped by noteFirstOutput without observing
    addItem("org/stale1#2", "pair");
    const s1 = await manager.start(
      { key: "org/stale1#2", provider: "claude" },
      { actor: "owner:phone" },
    );
    expect(s1.ok).toBe(true);
    if (!s1.ok) throw new Error("unreachable");
    expect(manager.pendingFirstOutputCount).toBe(1);

    nowMs += 121_000;
    manager.noteFirstOutput(s1.session.id);
    expect(observed).toHaveLength(0);
    expect(manager.pendingFirstOutputCount).toBe(0);

    // 3. Stale >120s entry is also cleaned up by tick()
    addItem("org/stale2#3", "pair");
    const s2 = await manager.start(
      { key: "org/stale2#3", provider: "claude" },
      { actor: "owner:phone" },
    );
    expect(s2.ok).toBe(true);
    expect(manager.pendingFirstOutputCount).toBe(1);

    nowMs += 121_000;
    await manager.tick();
    expect(manager.pendingFirstOutputCount).toBe(0);
    expect(observed).toHaveLength(0);
  });

  it("ignores output and clears pendingInputAtNs once SharedTerminal has ended", async () => {
    const ptyFactory = new FakePtyFactory();
    let firstOutputs = 0;
    let echoes = 0;
    const terminal = new SharedTerminal({
      name: "holt-teardown",
      factory: ptyFactory,
      ringBytes: 1024,
      onLeave: () => undefined,
      onEnd: () => undefined,
      onFirstOutput: () => {
        firstOutputs += 1;
      },
      onInputToEcho: () => {
        echoes += 1;
      },
    });
    await terminal.start();
    const sink = new FakeSink();
    terminal.join({ id: "v1", sink, replaying: false, replayBytes: 0 });
    terminal.handle("v1", { type: "input", data: "a" });
    terminal.dispose("shutdown");

    // Late PTY data arriving after dispose() must be ignored.
    ptyFactory.last.print("late bytes");
    expect(firstOutputs).toBe(0);
    expect(echoes).toBe(0);
  });
});
