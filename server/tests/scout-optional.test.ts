import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scoutSummaryResponseSchema } from "@holt/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insertSession } from "../src/auth/sessions.js";
import { runCli } from "../src/cli.js";
import { SCOUT_NOT_CONNECTED_ERROR } from "../src/config.js";
import { loadCredentials, type FetchLike } from "../src/credentials.js";
import { setExactSecrets } from "../src/redact.js";
import { startServer, type RunningServer } from "../src/runtime.js";
import { LAST_GOOD_FILE } from "../src/scout/last-good.js";
import { DATA_REPO_DIR, ScoutSync } from "../src/scout/sync.js";
import { TEST_SCOUT, allowEveryone, createLogCapture, makeConfig, makeTempDir } from "./helpers.js";
import { dashboard } from "./scout-helpers.js";

// Holt for someone who has no OSS Scout: nothing asks GitHub, nothing is a
// fault, and data an earlier setup synced is still there.

const NONE = { data_repo: "", data_branch: "", tool_repo: "", sync_interval_seconds: 120 };
const NTFY = ["tk", "_", "n".repeat(24)].join("");

const servers: RunningServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  setExactSecrets([]);
  vi.unstubAllGlobals();
});

/** A credential directory as systemd makes it when only ntfy has a token. */
function ntfyOnly(): string {
  const dir = makeTempDir();
  writeFileSync(join(dir, "ntfy-token"), `${NTFY}\n`);
  // What `SetCredential=` in holt.service leaves for a file that is missing.
  writeFileSync(join(dir, "github-read"), "\n");
  return dir;
}

/** What a Holt that was connected before has on disk. */
function leftovers(root: string): string {
  const saved = JSON.stringify({ commit: "a".repeat(40), payload: dashboard({ note: "saved" }) });
  writeFileSync(join(root, LAST_GOOD_FILE), saved);
  mkdirSync(join(root, DATA_REPO_DIR));
  writeFileSync(join(root, DATA_REPO_DIR, "kept"), "x");
  return saved;
}

async function start(root: string, scout: Record<string, unknown> = NONE) {
  const network = vi.fn<FetchLike>(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", network);
  const log = createLogCapture();
  const server = await startServer(makeConfig(root, { scout }), {
    env: { CREDENTIALS_DIRECTORY: ntfyOnly() },
    requireCredentials: true,
    startBackground: true,
    logStream: log.stream,
    identity: allowEveryone,
  });
  servers.push(server);
  const { secret } = insertSession(server.db, "phone", Date.now());
  const headers = {
    cookie: `__Host-holt_session=${secret}`,
    origin: "https://holt.example.ts.net",
  };
  const call = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
    server.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
  const github = () => network.mock.calls.filter(([url]) => String(url).includes("github.com"));
  return { server, log, call, github };
}

const warnings = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { level: number | string; msg: string })
    .filter(({ level }) => level === 40 || level === "warn");

describe("a Holt without Scout", () => {
  it("starts, asks GitHub nothing, and warns about nothing", async () => {
    const root = makeTempDir();
    const syncNow = vi.spyOn(ScoutSync.prototype, "syncNow");
    const { log, call, github } = await start(root);

    const summary = scoutSummaryResponseSchema.parse((await call("GET", "/api/scout")).json());
    expect(summary).toMatchObject({
      not_connected: { missing: ["data_repo", "data_branch", "tool_repo"], had_data: false },
      enabled_actions: [],
      generated_at: null,
      sync: { last_error: null },
    });
    expect(summary).not.toHaveProperty("submit_url");
    expect((await call("GET", "/api/runs")).statusCode).toBe(200);

    expect(github()).toEqual([]);
    expect(syncNow).not.toHaveBeenCalled();
    expect(existsSync(join(root, DATA_REPO_DIR))).toBe(false);
    expect(warnings(log.text()).filter(({ msg }) => /scout|github/i.test(msg))).toEqual([]);
    expect(log.text()).toContain("Scout is not connected; everything else works without it");
    syncNow.mockRestore();
  });

  it("says the GitHub tokens are not set up, never that they are fine", async () => {
    const { call, github } = await start(makeTempDir());
    const status = await vi.waitFor(async () => {
      const body = (await call("GET", "/api/status")).json() as {
        credentials: { state: string; checked_at: string | null; probes: { name: string }[] };
      };
      expect(body.credentials.checked_at).not.toBeNull();
      return body.credentials;
    });
    expect(status.state).toBe("unchecked");
    expect(status.probes.filter(({ name }) => name.startsWith("github"))).toEqual([
      expect.objectContaining({ state: "skip", detail: expect.stringContaining("not set up") }),
      expect.objectContaining({ state: "skip", detail: expect.stringContaining("not set up") }),
    ]);
    expect(github()).toEqual([]);
  });

  it("refuses what needs Scout and names the setting", async () => {
    const { call, github } = await start(makeTempDir());
    const sync = await call("POST", "/api/sync", {});
    expect(sync.statusCode).toBe(409);
    expect(sync.json()).toMatchObject({ error: SCOUT_NOT_CONNECTED_ERROR });
    for (const [url, payload] of [
      ["/api/actions", { action: "later", key: "o/r#7" }],
      ["/api/run-again", {}],
    ] as const) {
      const response = await call("POST", url, payload);
      expect([url, response.statusCode]).toEqual([url, 503]);
      expect(response.json()).toMatchObject({ error: SCOUT_NOT_CONNECTED_ERROR });
    }
    expect(github()).toEqual([]);
  });

  it("does not open the GitHub token files, and does open them once connected", () => {
    const env = { CREDENTIALS_DIRECTORY: ntfyOnly() };
    expect(loadCredentials(env, false)).toMatchObject({
      githubRead: undefined,
      githubDispatch: undefined,
    });
    expect(() => loadCredentials(env, true)).toThrow(/github-read/);
  });
});

describe("a Holt that lost its Scout setting", () => {
  it("keeps the data, still serves it, and says so in the log", async () => {
    const root = makeTempDir();
    const saved = leftovers(root);
    const { log, call, github } = await start(root);

    expect((await call("GET", "/api/scout")).json()).toMatchObject({
      note: "saved",
      not_connected: { had_data: true },
    });
    expect(warnings(log.text()).map(({ msg }) => msg)).toContainEqual(
      expect.stringContaining("has synced Scout data before"),
    );
    expect(github()).toEqual([]);
    expect(readFileSync(join(root, LAST_GOOD_FILE), "utf8")).toBe(saved);
    expect(existsSync(join(root, DATA_REPO_DIR, "kept"))).toBe(true);
  });
});

describe("the project modes without Scout", () => {
  const without = (root: string) => new ScoutSync({ config: undefined, dataDir: root });

  it("has no rules when there never was any data", async () => {
    const sync = without(makeTempDir());
    await sync.loadCached();
    expect(sync.repoModes("o/r")).toEqual([]);
  });

  it("does not treat data it cannot read as no rules", async () => {
    const root = makeTempDir();
    writeFileSync(join(root, LAST_GOOD_FILE), "not json");
    const sync = without(root);
    await sync.loadCached();
    expect(sync.repoModes("o/r")).toBeUndefined();
  });
});

describe("holt-admin check", () => {
  async function check(root: string, scout: string) {
    const path = join(root, "config.toml");
    writeFileSync(
      path,
      `public_origin = "https://holt.example.ts.net"\ndata_dir = "${root}"\n[listen]\n` +
        `web_socket = "${root}/web.sock"\nagent_socket = "${root}/agent.sock"\n${scout}`,
    );
    const out = createLogCapture();
    const run = (args: string[]) =>
      runCli(args, { env: { HOLT_CONFIG: path }, stdout: out.stream, stderr: out.stream });
    await run(["migrate"]);
    const code = await run(["check"]);
    const line = out
      .text()
      .split("\n")
      .find((text) => / scout: /.test(text));
    return { code, line };
  }

  it("skips Scout when nothing about it is set", async () => {
    const { code, line } = await check(makeTempDir(), "");
    expect(line).toMatch(/^SKIP scout: Scout is not connected/);
    expect(code).toBe(0);
  });

  it("warns when data was synced before, without failing", async () => {
    const root = makeTempDir();
    leftovers(root);
    const { code, line } = await check(root, "");
    expect(line).toMatch(/^WARN scout: this server has synced Scout data before.*scout\.data_repo/);
    expect(code).toBe(0);
  });

  it("warns about a half-done setup and names what is missing", async () => {
    const { line } = await check(makeTempDir(), '[scout]\ndata_repo = "o/data"\n');
    expect(line).toMatch(/^WARN scout: .*does not set scout\.data_branch, scout\.tool_repo$/);
  });

  it("names the data repository when connected", async () => {
    const { data_repo, data_branch, tool_repo } = TEST_SCOUT;
    const { line } = await check(
      makeTempDir(),
      `[scout]\ndata_repo = "${data_repo}"\ndata_branch = "${data_branch}"\ntool_repo = "${tool_repo}"\n`,
    );
    expect(line).toBe(`PASS scout: picks come from ${data_repo}`);
  });
});
