import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  CredentialsError,
  EXPIRY_WARN_DAYS,
  SECRET_PLACEHOLDER,
  Secret,
  UNCHECKED_CREDENTIALS,
  bearerAuthorization,
  checkCredentials,
  createCredentialStatus,
  expirationWarning,
  loadCredentials,
  type CredentialReport,
  type FetchLike,
  type Probe,
} from "../src/credentials.js";
import { openDatabase } from "../src/db.js";
import { buildApp } from "../src/http.js";
import { createLogger } from "../src/logger.js";
import { migrate } from "../src/migrate.js";
import { redact, setExactSecrets } from "../src/redact.js";
import { startServer } from "../src/runtime.js";
import { CHILD_TEST_TIMEOUT_MS, EXIT_TIMEOUT_MS, withDeadline } from "./child-helper.js";
import {
  TEST_SCOUT,
  TEST_SCOUT_TOML,
  createLogCapture,
  makeConfig,
  makeTempDir,
} from "./helpers.js";

const READ = ["ghp", "_", "a".repeat(24)].join("");
const DISPATCH = ["github", "_pat_", "b".repeat(22)].join("");
const NTFY = ["tk", "_", "c".repeat(24)].join("");
const LITERAL = `literal-${"z".repeat(18)}`;
const NOW = new Date("2026-12-01T00:00:00Z");

afterEach(() => {
  setExactSecrets([]);
});

function writeCredentialFiles(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), value);
  }
}

function fullFiles(dir: string, read = READ, dispatch = DISPATCH, ntfy = NTFY): string {
  writeCredentialFiles(dir, {
    "github-read": `${read}\n`,
    "github-dispatch": `${dispatch}\n`,
    "ntfy-token": `${ntfy}\n`,
  });
  return dir;
}

function configText(root: string, topic = "holt-topic"): string {
  return `public_origin = "https://holt.example.ts.net"
data_dir = "${root}"
[listen]
web_socket = "${root}/web.sock"
agent_socket = "${root}/agent.sock"
[ntfy]
topic = "${topic}"
${TEST_SCOUT_TOML}`;
}

function header(init: RequestInit, name: string): string | undefined {
  const headers = init.headers;
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (headers === undefined || Array.isArray(headers)) {
    return undefined;
  }
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

interface Script {
  readContents?: number;
  readActions?: number;
  dispatchData?: number;
  dispatchScout?: number;
  dispatchContents?: number;
  health?: number;
  publish?: number;
  expiration?: string;
  throwRead?: string;
  throwPublish?: string;
  throwHealth?: string;
}

function scripted(script: Script = {}): {
  fetch: FetchLike;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({ url, init });
    const auth = header(init, "Authorization");
    if (script.throwHealth !== undefined && url.endsWith("/v1/health")) {
      return Promise.reject(new Error(script.throwHealth));
    }
    if (script.throwPublish !== undefined && init.method === "POST") {
      return Promise.reject(new Error(script.throwPublish));
    }
    if (script.throwRead !== undefined && auth === `Bearer ${READ}`) {
      return Promise.reject(new Error(script.throwRead));
    }
    if (url.endsWith("/v1/health")) {
      return Promise.resolve(new Response("ok", { status: script.health ?? 200 }));
    }
    if (init.method === "POST") {
      return Promise.resolve(new Response("", { status: script.publish ?? 200 }));
    }
    const headers = new Headers();
    if (script.expiration !== undefined) {
      headers.set("github-authentication-token-expiration", script.expiration);
    }
    if (url.includes("/contents/")) {
      const status =
        auth === `Bearer ${READ}` ? (script.readContents ?? 200) : (script.dispatchContents ?? 403);
      return Promise.resolve(new Response(null, { status, headers }));
    }
    if (url.includes("/oss-scout-data/actions/")) {
      const status =
        auth === `Bearer ${READ}` ? (script.readActions ?? 403) : (script.dispatchData ?? 200);
      return Promise.resolve(new Response(null, { status, headers }));
    }
    if (url.includes(`/oss-scout/actions/`)) {
      return Promise.resolve(new Response(null, { status: script.dispatchScout ?? 200, headers }));
    }
    return Promise.reject(new Error(`unexpected ${url}`));
  };
  return { fetch: fetchImpl, calls };
}

async function runCheck(script: Script = {}, sendTest = false, topic = "holt-topic") {
  const root = makeTempDir();
  const credentials = loadCredentials(
    {
      CREDENTIALS_DIRECTORY: fullFiles(join(root, "credentials")),
    },
    true,
  );
  const { fetch, calls } = scripted(script);
  const report = await checkCredentials({
    scout: TEST_SCOUT,
    credentials,
    ntfy: { base_url: "http://127.0.0.1:2586", topic },
    sendTest,
    fetch,
    now: () => NOW,
  });
  return { report, calls, credentials };
}

function named(report: CredentialReport, name: Probe["name"]): Probe {
  const found = report.probes.find((item) => item.name === name);
  if (found === undefined) {
    throw new Error(`missing probe ${name}`);
  }
  return found;
}

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(READ);
  expect(text).not.toContain(DISPATCH);
  expect(text).not.toContain(NTFY);
  expect(text).not.toContain(LITERAL);
}

describe("Secret", () => {
  it("stringifies, inspects and serializes without the value", () => {
    const secret = new Secret(READ);
    expect(String(secret)).toBe(SECRET_PLACEHOLDER);
    expect(`${secret}`).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify(secret)).toBe(`"${SECRET_PLACEHOLDER}"`);
    expect(JSON.stringify({ wrapped: secret })).toBe(`{"wrapped":"${SECRET_PLACEHOLDER}"}`);
    expect(inspect(secret)).toBe(SECRET_PLACEHOLDER);
    expect(inspect(secret, { showHidden: true })).toBe(SECRET_PLACEHOLDER);
    expect(inspect({ wrapped: secret })).not.toContain(READ);
    expect(secret + "").toBe(SECRET_PLACEHOLDER);
    expect(secret.reveal()).toBe(READ);
    for (const text of [String(secret), `${secret}`, JSON.stringify(secret), inspect(secret)]) {
      expect(text).not.toContain(READ);
    }
  });

  it("builds an Authorization value from the one reveal call", () => {
    const secret = new Secret(READ);
    expect(bearerAuthorization(secret)).toBe(`Bearer ${READ}`);
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const hits = readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((name) => join(src, name))
      .filter(
        (path) => lstatSync(path).isFile() && readFileSync(path, "utf8").includes(".reveal("),
      );
    expect(hits.map((path) => path.slice(src.length + 1))).toEqual(["credentials.ts"]);
    expect(readFileSync(join(src, "credentials.ts"), "utf8").match(/\.reveal\(/g)).toHaveLength(1);
  });
});

describe("expirationWarning", () => {
  it("warns when the header is 10 days ahead", () => {
    const warning = expirationWarning("2026-12-11T00:00:00Z", NOW);
    expect(warning.days).toBe(10);
    expect(warning.warning).toBe("expires in 10 days");
  });

  it("warns at 14 days and uses the singular for one day", () => {
    expect(expirationWarning("2026-12-15T00:00:00Z", NOW).warning).toBe("expires in 14 days");
    expect(expirationWarning("2026-12-02 00:00:00 UTC", NOW).warning).toBe("expires in 1 day");
    expect(EXPIRY_WARN_DAYS).toBe(14);
  });

  it("does not warn when more than 14 days remain", () => {
    const warning = expirationWarning("2027-01-10T00:00:00Z", NOW);
    expect(warning.days).toBe(40);
    expect(warning.warning).toBeUndefined();
  });

  it("reports an expired token and an unreadable header without throwing", () => {
    expect(expirationWarning("2026-11-01 00:00:00 UTC", NOW)).toEqual({
      days: -30,
      warning: "token is expired",
    });
    expect(expirationWarning("not-a-date", NOW).warning).toBe(
      "expiration header is not a recognizable date",
    );
    expect(expirationWarning("2026-02-31T00:00:00Z", NOW).warning).toBe(
      "expiration header is not a recognizable date",
    );
    expect(expirationWarning(null, NOW)).toEqual({ days: null, warning: undefined });
    expect(expirationWarning("  ", NOW).warning).toBeUndefined();
  });
});

describe("loadCredentials", () => {
  it("trims the three files and redacts the exact values", () => {
    const dir = fullFiles(join(makeTempDir(), "credentials"), `  ${LITERAL}  `, DISPATCH, NTFY);
    const loaded = loadCredentials({ CREDENTIALS_DIRECTORY: `${dir}/` }, true);
    expect(loaded.githubRead?.reveal()).toBe(LITERAL);
    expect(loaded.githubDispatch?.reveal()).toBe(DISPATCH);
    expect(loaded.ntfyToken.reveal()).toBe(NTFY);
    expect(redact(`see ${LITERAL} and ${READ} and ${DISPATCH} and ${NTFY}`)).toBe(
      "see [redacted] and [redacted] and [redacted] and [redacted]",
    );
  });

  it("refuses an unset, empty or invalid directory and names no value", () => {
    const canary = "directory-canary-value";
    expect(() => loadCredentials({}, true)).toThrow(CredentialsError);
    expect(() => loadCredentials({}, true)).toThrow(/CREDENTIALS_DIRECTORY is not set/);
    expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: "" }, true)).toThrow(/is not set/);
    expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: "relative" }, true)).toThrow(
      /not a valid directory/,
    );
    expect(() =>
      loadCredentials({ CREDENTIALS_DIRECTORY: "/tmp/holt/../credentials" }, true),
    ).toThrow(/not a valid directory/);
    const root = makeTempDir();
    writeFileSync(join(root, "not-a-dir"), canary);
    expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: join(root, "not-a-dir") }, true)).toThrow(
      /not a directory/,
    );
    const link = join(root, "link");
    symlinkSync(root, link);
    expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: link }, true)).toThrow(/not a directory/);
    expect(String(new CredentialsError("x"))).not.toContain(canary);
  });

  it.each(["github-read", "github-dispatch", "ntfy-token"])(
    "names %s when that file is missing and does not repeat another file's value",
    (missing) => {
      const root = join(makeTempDir(), "credentials");
      const files: Record<string, string> = {
        "github-read": `${LITERAL}\n`,
        "github-dispatch": `${DISPATCH}\n`,
        "ntfy-token": `${NTFY}\n`,
      };
      delete files[missing];
      writeCredentialFiles(root, files);
      let caught: unknown;
      try {
        loadCredentials({ CREDENTIALS_DIRECTORY: root }, true);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CredentialsError);
      expect(caught).toMatchObject({ message: `credential file ${missing} is missing` });
      assertNoSecrets(String(caught));
    },
  );

  it.each(["github-read", "github-dispatch", "ntfy-token"])(
    "names %s when that file is empty",
    (empty) => {
      const root = join(makeTempDir(), "credentials");
      writeCredentialFiles(root, {
        "github-read": `${LITERAL}\n`,
        "github-dispatch": `${DISPATCH}\n`,
        "ntfy-token": `${NTFY}\n`,
        [empty]: " \n\t",
      });
      expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: root }, true)).toThrow(
        `credential file ${empty} is empty`,
      );
    },
  );

  it("refuses a symlink and a value that is not one line, without echoing it", () => {
    const root = join(makeTempDir(), "credentials");
    mkdirSync(root);
    const target = join(root, "elsewhere");
    writeFileSync(target, `${LITERAL}\n`);
    symlinkSync(target, join(root, "github-read"));
    writeCredentialFiles(root, { "github-dispatch": `${DISPATCH}\n`, "ntfy-token": `${NTFY}\n` });
    expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: root }, true)).toThrow(
      /credential file github-read is a symlink/,
    );
    const broken = join(makeTempDir(), "credentials");
    writeCredentialFiles(broken, {
      "github-read": `${LITERAL}\nsecond\n`,
      "github-dispatch": `${DISPATCH}\n`,
      "ntfy-token": `${NTFY}\n`,
    });
    let caught: unknown;
    try {
      loadCredentials({ CREDENTIALS_DIRECTORY: broken }, true);
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("credential file github-read is not a single line");
    assertNoSecrets(String(caught));
  });

  it("names an unreadable file by its error code", () => {
    const root = join(makeTempDir(), "credentials");
    fullFiles(root);
    chmodSync(join(root, "github-read"), 0);
    try {
      expect(() => loadCredentials({ CREDENTIALS_DIRECTORY: root }, true)).toThrow(
        /credential file github-read cannot be read \(EACCES\)/,
      );
    } finally {
      chmodSync(join(root, "github-read"), 0o600);
    }
  });
});

describe("checkCredentials", () => {
  it("passes the scoped calls and does not publish unless asked", async () => {
    const { report, calls } = await runCheck();
    expect(report.ok).toBe(true);
    expect(named(report, "github-read")).toEqual({
      name: "github-read",
      state: "pass",
      detail: "someone/oss-scout-data contents GET returned 200, actions GET returned 403",
    });
    expect(named(report, "github-dispatch").state).toBe("pass");
    expect(named(report, "github-dispatch").detail).toContain("someone/oss-scout-data actions 200");
    expect(named(report, "github-dispatch").detail).toContain("someone/oss-scout actions 200");
    expect(named(report, "github-dispatch").detail).toContain("contents 403");
    expect(named(report, "ntfy")).toEqual({ name: "ntfy", state: "pass", detail: "health 200" });
    expect(named(report, "ntfy-publish")).toEqual({
      name: "ntfy-publish",
      state: "skip",
      detail: "pass --send-test to publish a message",
    });
    expect(calls.some((call) => call.init.method === "POST")).toBe(false);
    const health = calls.find((call) => call.url.endsWith("/v1/health"));
    expect(health?.url).toBe("http://127.0.0.1:2586/v1/health");
    expect(header(health?.init ?? {}, "Authorization")).toBeUndefined();
    for (const call of calls) {
      expect(call.url).not.toContain(READ);
      expect(call.url).not.toContain(DISPATCH);
      expect(call.url).not.toContain(NTFY);
    }
    const readCall = calls.find(
      (call) =>
        call.url.includes("/contents/") && header(call.init, "Authorization") === `Bearer ${READ}`,
    );
    expect(readCall?.url).toContain("/contents/state.json?ref=scout%2Fdata");
  });

  it("warns at 10 days and stays quiet past 14", async () => {
    const soon = await runCheck({ expiration: "2026-12-11T00:00:00Z" });
    expect(named(soon.report, "github-read").state).toBe("warn");
    expect(named(soon.report, "github-read").detail).toContain("expires in 10 days");
    expect(soon.report.ok).toBe(true);
    const later = await runCheck({ expiration: "2027-01-10T00:00:00Z" });
    expect(named(later.report, "github-read").state).toBe("pass");
    expect(named(later.report, "github-read").detail).toContain("expires in 40 days");
    expect(named(later.report, "github-read").detail).not.toContain("expires in 10 days");
  });

  it("warns when the token is expired or the header is not a date", async () => {
    const expired = await runCheck({ expiration: "2026-11-01 00:00:00 UTC" });
    expect(named(expired.report, "github-read").state).toBe("warn");
    expect(named(expired.report, "github-read").detail).toContain("token is expired");
    const invalid = await runCheck({ expiration: "not-a-date" });
    expect(named(invalid.report, "github-read").detail).toContain("not a recognizable date");
    expect(invalid.report.ok).toBe(true);
  });

  it.each([
    [{ readContents: 404 }, "github-read", "expected 200"],
    [{ readActions: 200 }, "github-read", "expected 403"],
    [{ readActions: 401 }, "github-read", "expected 403"],
    [{ dispatchData: 403 }, "github-dispatch", "expected 200"],
    [{ dispatchScout: 404 }, "github-dispatch", "expected 200"],
    [{ dispatchContents: 200 }, "github-dispatch", "expected 403"],
    [{ health: 500 }, "ntfy", "expected 200"],
  ] as const)("fails an unexpected status %j", async (script, name, expected) => {
    const { report } = await runCheck(script);
    expect(report.ok).toBe(false);
    expect(named(report, name).state).toBe("fail");
    expect(named(report, name).detail).toContain(expected);
    assertNoSecrets(JSON.stringify(report));
  });

  it("redacts token patterns and the loaded literal from a fetch error", async () => {
    const message = `boom ${LITERAL} ${READ} ${DISPATCH} ${NTFY}`;
    const credentials = loadCredentials(
      {
        CREDENTIALS_DIRECTORY: fullFiles(
          join(makeTempDir(), "credentials"),
          LITERAL,
          DISPATCH,
          NTFY,
        ),
      },
      true,
    );
    const report = await checkCredentials({
      scout: TEST_SCOUT,
      credentials,
      ntfy: { base_url: "http://127.0.0.1:2586", topic: "holt-topic" },
      fetch: () => Promise.reject(new Error(message)),
      now: () => NOW,
    });
    const detail = named(report, "github-read").detail;
    expect(named(report, "github-read").state).toBe("fail");
    expect(detail).toContain("request failed");
    expect(detail).toContain("[redacted]");
    assertNoSecrets(detail);
    expect(redact(message)).toBe("boom [redacted] [redacted] [redacted] [redacted]");
  });

  it("redacts a health failure and a publish failure", async () => {
    const health = await runCheck({ throwHealth: `down ${NTFY}` });
    expect(named(health.report, "ntfy").detail).toContain("request failed");
    assertNoSecrets(named(health.report, "ntfy").detail);
    const publish = await runCheck({ throwPublish: `post ${NTFY}` }, true);
    expect(named(publish.report, "ntfy-publish").state).toBe("fail");
    assertNoSecrets(named(publish.report, "ntfy-publish").detail);
  });

  it("publishes only with --send-test and keeps the token out of the URL", async () => {
    const { report, calls } = await runCheck({}, true);
    expect(named(report, "ntfy-publish")).toEqual({
      name: "ntfy-publish",
      state: "pass",
      detail: "published",
    });
    const post = calls.filter((call) => call.init.method === "POST");
    expect(post).toHaveLength(1);
    expect(post[0]?.url).toBe("http://127.0.0.1:2586/holt-topic");
    expect(header(post[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${NTFY}`);
    expect(post[0]?.url).not.toContain(NTFY);
    expect(post[0]?.init.body).toBe("Test alert from Holt. Alerts reach this phone.");
    const refused = await runCheck({ publish: 403 }, true);
    expect(named(refused.report, "ntfy-publish").detail).toContain("publish 403 (expected 200)");
  });

  it("does not publish when the topic is empty", async () => {
    const { report, calls } = await runCheck({}, true, "");
    expect(named(report, "ntfy-publish")).toEqual({
      name: "ntfy-publish",
      state: "fail",
      detail: "ntfy.topic is empty",
    });
    expect(calls.some((call) => call.init.method === "POST")).toBe(false);
  });

  it("turns a timeout into a failure that drops the token", async () => {
    const fetchImpl: FetchLike = () => {
      const error = new Error(`aborted ${READ}`);
      error.name = "TimeoutError";
      return Promise.reject(error);
    };
    const timed = await checkCredentials({
      scout: TEST_SCOUT,
      credentials: loadCredentials(
        {
          CREDENTIALS_DIRECTORY: fullFiles(join(makeTempDir(), "credentials")),
        },
        true,
      ),
      ntfy: { base_url: "http://127.0.0.1:2586", topic: "holt-topic" },
      fetch: fetchImpl,
      now: () => NOW,
    });
    expect(named(timed, "github-read").detail).toContain("request failed: timed out");
    expect(named(timed, "github-read").detail).not.toContain(READ);
    assertNoSecrets(JSON.stringify(timed));
  });
});

describe("startup", () => {
  it("refuses to start when a credential file is missing or empty, before creating a database", async () => {
    const root = makeTempDir();
    const config = makeConfig(root);
    await expect(
      startServer(config, {
        env: {},
        requireCredentials: true,
        logStream: createLogCapture().stream,
      }),
    ).rejects.toThrow(/CREDENTIALS_DIRECTORY is not set/);
    expect(lstatSync(root).isDirectory()).toBe(true);

    const dir = join(root, "credentials");
    writeCredentialFiles(dir, { "github-read": `${LITERAL}\n`, "ntfy-token": `${NTFY}\n` });
    await expect(
      startServer(config, {
        env: { CREDENTIALS_DIRECTORY: dir },
        requireCredentials: true,
        logStream: createLogCapture().stream,
      }),
    ).rejects.toThrow("credential file github-dispatch is missing");

    writeCredentialFiles(dir, { "github-dispatch": " \n" });
    await expect(
      startServer(config, {
        env: { CREDENTIALS_DIRECTORY: dir },
        requireCredentials: true,
        logStream: createLogCapture().stream,
      }),
    ).rejects.toThrow("credential file github-dispatch is empty");
    expect(existsSync(join(root, "holt.db"))).toBe(false);
  });

  it("starts when the three files are present", async () => {
    const root = makeTempDir();
    const server = await startServer(makeConfig(root), {
      env: { CREDENTIALS_DIRECTORY: fullFiles(join(root, "credentials")) },
      requireCredentials: true,
      logStream: createLogCapture().stream,
    });
    try {
      expect(server.db.open).toBe(true);
    } finally {
      await server.close();
    }
  });

  it(
    "the process exits 78 and names the missing file, not a value",
    async () => {
      const root = makeTempDir();
      const configPath = join(root, "config.toml");
      writeFileSync(configPath, configText(root));
      const dir = join(root, "credentials");
      writeCredentialFiles(dir, { "github-read": `${LITERAL}\n`, "ntfy-token": `${NTFY}\n` });
      const child = spawn(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))],
        {
          env: {
            PATH: process.env["PATH"] ?? "",
            HOLT_CONFIG: configPath,
            CREDENTIALS_DIRECTORY: dir,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve) => {
        child.on("close", (code) => {
          resolve(code);
        });
      });
      try {
        const code = await withDeadline(exited, EXIT_TIMEOUT_MS, "the server did not exit");
        expect(code).toBe(78);
        expect(stderr).toContain("credential file github-dispatch is missing");
        assertNoSecrets(stderr);
        expect(existsSync(join(root, "holt.db"))).toBe(false);
      } finally {
        child.kill("SIGKILL");
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});

describe("holt-admin credentials check", () => {
  async function cli(
    args: string[],
    env: NodeJS.ProcessEnv,
    extra: { fetch?: FetchLike; euid?: number; now?: () => Date } = {},
  ) {
    const out = createLogCapture();
    const err = createLogCapture();
    const code = await runCli(args, {
      env,
      stdout: out.stream,
      stderr: err.stream,
      ...(extra.fetch !== undefined ? { fetch: extra.fetch } : {}),
      ...(extra.euid !== undefined ? { euid: extra.euid } : {}),
      ...(extra.now !== undefined ? { now: extra.now } : {}),
    });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  function envFor(topic = "holt-topic"): { env: NodeJS.ProcessEnv; root: string } {
    const root = makeTempDir();
    writeFileSync(join(root, "config.toml"), configText(root, topic));
    return {
      root,
      env: {
        HOLT_CONFIG: join(root, "config.toml"),
        CREDENTIALS_DIRECTORY: fullFiles(join(root, "credentials")),
      },
    };
  }

  it("rejects a bad command line", async () => {
    const { env } = envFor();
    for (const args of [
      ["credentials"],
      ["credentials", "check", "--nope"],
      ["credentials", "check", "--send-test", "x"],
    ]) {
      const result = await cli(args, env);
      expect(result.code).toBe(64);
      expect(result.stderr).toContain("usage: holt-admin");
    }
  });

  it("refuses to run as root before any request", async () => {
    const { env } = envFor();
    let called = false;
    const result = await cli(["credentials", "check"], env, {
      euid: 0,
      fetch: () => {
        called = true;
        return Promise.reject(new Error("should not be called"));
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("refusing to run as root");
    expect(called).toBe(false);
  });

  it("names a missing credential directory", async () => {
    const root = makeTempDir();
    writeFileSync(join(root, "config.toml"), configText(root));
    const result = await cli(["credentials", "check"], {
      HOLT_CONFIG: join(root, "config.toml"),
      CREDENTIALS_DIRECTORY: join(root, "missing"),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      "FAIL credentials: CREDENTIALS_DIRECTORY cannot be read (ENOENT)",
    );
    assertNoSecrets(result.stdout + result.stderr);
  });

  it("prints the probes and publishes only with --send-test", async () => {
    const { env } = envFor();
    const quiet = scripted();
    const result = await cli(["credentials", "check"], env, { fetch: quiet.fetch, now: () => NOW });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "PASS github-read: someone/oss-scout-data contents GET returned 200, actions GET returned 403",
    );
    expect(result.stdout).toContain("SKIP ntfy-publish:");
    expect(quiet.calls.some((call) => call.init.method === "POST")).toBe(false);
    assertNoSecrets(result.stdout);

    const sent = scripted({ expiration: "2026-12-11T00:00:00Z" });
    const warned = await cli(["credentials", "check", "--send-test"], env, {
      fetch: sent.fetch,
      now: () => NOW,
    });
    expect(warned.code).toBe(0);
    expect(warned.stdout).toContain("WARN github-read:");
    expect(warned.stdout).toContain("expires in 10 days");
    expect(warned.stdout).toContain("PASS ntfy-publish: published");
    expect(sent.calls.filter((call) => call.init.method === "POST")).toHaveLength(1);
    assertNoSecrets(warned.stdout + warned.stderr);
  });

  it("exits 1 when a scope check fails", async () => {
    const { env } = envFor();
    const { fetch } = scripted({ readActions: 200 });
    const result = await cli(["credentials", "check"], env, { fetch, now: () => NOW });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("FAIL github-read:");
    assertNoSecrets(result.stdout);
  });
});

describe("/api/status credentials", () => {
  it("stays unchecked when no credentials were loaded", async () => {
    const status = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials: undefined,
      ntfy: { base_url: "http://127.0.0.1:2586", topic: "holt-topic" },
      fetch: () => Promise.reject(new Error(`should not run ${READ}`)),
    });
    expect(await status()).toEqual(UNCHECKED_CREDENTIALS);
  });

  it("returns a cached summary and does not block on a slow check", async () => {
    const root = makeTempDir();
    const credentials = loadCredentials(
      {
        CREDENTIALS_DIRECTORY: fullFiles(join(root, "credentials")),
      },
      true,
    );
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = scripted({ expiration: "2026-12-11T00:00:00Z" });
    let calls = 0;
    const fetchImpl: FetchLike = (url, init) => {
      calls += 1;
      return gate.then(() => inner.fetch(url, init));
    };
    const status = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials,
      ntfy: { base_url: "http://127.0.0.1:2586", topic: "holt-topic" },
      fetch: fetchImpl,
      now: () => NOW,
      budgetMs: 40,
      cacheMs: 60_000,
    });
    const first = await status();
    expect(first.state).toBe("unchecked");
    expect(first.detail).toBe("credential check still running");
    assertNoSecrets(JSON.stringify(first));
    release();
    const second = await status();
    expect(second.state).toBe("warn");
    expect(second.detail).toBe("a token expires soon");
    expect(second.probes.find((item) => item.name === "github-read")?.detail).toContain(
      "expires in 10 days",
    );
    expect(second.probes.find((item) => item.name === "ntfy-publish")?.state).toBe("skip");
    assertNoSecrets(JSON.stringify(second));
    const after = calls;
    const third = await status();
    expect(third).toEqual(second);
    expect(calls).toBe(after);

    const db = openDatabase(makeTempDir());
    migrate(db);
    const capture = createLogCapture();
    const app = buildApp({
      db,
      logger: createLogger("info", capture.stream),
      signInGate: async () => undefined,
      credentialStatus: async () => second,
    });
    try {
      const response = await app.inject({ method: "GET", url: "/api/status" });
      expect(response.statusCode).toBe(200);
      expect(response.json().credentials.state).toBe("warn");
      assertNoSecrets(response.body);
    } finally {
      await app.close();
      db.close();
    }
  });
});
