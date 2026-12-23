import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import {
  CredentialsError,
  Secret,
  checkCredentials,
  createCredentialStatus,
  expirationWarning,
  loadCredentials,
  redact,
  summarizeReport,
  type CredentialReport,
  type Credentials,
  type FetchLike,
} from "../src/credentials.js";
import {
  redact as redactObject,
  redactText,
  rememberSecret,
  setExactSecrets,
} from "../src/redact.js";
import { startServer } from "../src/runtime.js";
import { TEST_SCOUT, TEST_SCOUT_TOML, makeTempDir } from "./helpers.js";

const READ = ["ghp", "_", "a".repeat(24)].join("");
const DISPATCH = ["github", "_pat_", "b".repeat(22)].join("");
const NTFY = ["tk", "_", "c".repeat(24)].join("");
const NOW = new Date("2026-12-01T00:00:00Z");
const NTFY_CONFIG = { base_url: "http://127.0.0.1:2586", topic: "holt-topic" };

afterEach(() => {
  setExactSecrets([]);
});

function credentialDir(): string {
  const dir = join(makeTempDir(), "credentials");
  mkdirSync(dir);
  writeFileSync(join(dir, "github-read"), `${READ}\n`);
  writeFileSync(join(dir, "github-dispatch"), `${DISPATCH}\n`);
  writeFileSync(join(dir, "ntfy-token"), `${NTFY}\n`);
  return dir;
}

function loaded(): Credentials {
  return loadCredentials({ CREDENTIALS_DIRECTORY: credentialDir() }, true);
}

function message(env: Record<string, string>): string {
  try {
    loadCredentials(env, true);
  } catch (error) {
    expect(error).toBeInstanceOf(CredentialsError);
    return (error as Error).message;
  }
  throw new Error("expected loadCredentials to throw");
}

describe("Secret internals", () => {
  it("refuses an empty value and a foreign receiver", () => {
    expect(() => new Secret("")).toThrow("a credential value is empty");
    expect(() => Secret.prototype.reveal.call({} as Secret)).toThrow(
      "credential value is unavailable",
    );
  });

  it("shows nothing through keys, spread or inspect", () => {
    const secret = new Secret(READ);
    expect(Object.keys(secret)).toEqual([]);
    expect({ ...secret }).toEqual({});
    expect(inspect(secret, { customInspect: false })).not.toContain(READ);
    expect(redact({ nested: secret })).toEqual({ nested: "[redacted]" });
    expect(`${String(secret)}`).toBe("[redacted]");
  });
});

describe("credential file reading", () => {
  it("rejects a NUL in the directory, a missing directory and a file as directory", () => {
    expect(message({ CREDENTIALS_DIRECTORY: "/tmp/a\0b" })).toBe(
      "CREDENTIALS_DIRECTORY is not a valid directory",
    );
    const root = makeTempDir();
    expect(message({ CREDENTIALS_DIRECTORY: join(root, "absent") })).toBe(
      "CREDENTIALS_DIRECTORY cannot be read (ENOENT)",
    );
    writeFileSync(join(root, "plain"), "x");
    expect(message({ CREDENTIALS_DIRECTORY: join(root, "plain", "inner") })).toBe(
      "CREDENTIALS_DIRECTORY cannot be read (ENOTDIR)",
    );
    expect(message({ CREDENTIALS_DIRECTORY: join(root, "plain") })).toBe(
      "CREDENTIALS_DIRECTORY is not a directory",
    );
  });

  it("rejects a directory, a symlink, an oversize file and control characters", () => {
    const dir = credentialDir();
    const env = { CREDENTIALS_DIRECTORY: dir };
    const read = join(dir, "github-read");
    writeFileSync(read, "x".repeat(4097));
    expect(message(env)).toBe("credential file github-read is too large");
    writeFileSync(read, `${READ}\r${READ}`);
    expect(message(env)).toBe("credential file github-read is not a single line");
    writeFileSync(read, `${READ}\0`);
    expect(message(env)).toBe("credential file github-read is not a single line");
    writeFileSync(read, "  \n");
    expect(message(env)).toBe("credential file github-read is empty");

    const target = join(makeTempDir(), "target");
    writeFileSync(target, READ);
    unlinkSync(read);
    symlinkSync(target, read);
    expect(message(env)).toBe("credential file github-read is a symlink");
    unlinkSync(read);
    mkdirSync(read);
    expect(message(env)).toBe("credential file github-read is not a regular file");
  });

  it("rejects a FIFO without waiting for a writer", () => {
    const dir = credentialDir();
    const read = join(dir, "github-read");
    unlinkSync(read);
    execFileSync("mkfifo", [read]);
    expect(message({ CREDENTIALS_DIRECTORY: dir })).toBe(
      "credential file github-read is not a regular file",
    );
  });

  it("names an unreadable file by its code", () => {
    const dir = credentialDir();
    if (process.getuid?.() === 0) return;
    chmodSync(join(dir, "github-read"), 0o000);
    expect(message({ CREDENTIALS_DIRECTORY: dir })).toBe(
      "credential file github-read cannot be read (EACCES)",
    );
  });

  it("reports a missing file", () => {
    const empty = join(makeTempDir(), "c");
    mkdirSync(empty);
    expect(message({ CREDENTIALS_DIRECTORY: empty })).toBe(
      "credential file github-read is missing",
    );
  });
});

describe("expirationWarning offsets", () => {
  it.each([
    ["2026-12-11T00:00:00+0000", 10],
    ["2026-12-11T05:30:00+05:30", 10],
    ["2026-12-10T19:00:00-05:00", 10],
    ["2026-12-11 00:00:00.250 UTC", 10],
    ["2026-12-11T00:00:00z", 10],
    ["2026-12-11 00:00:00 utc", 10],
  ])("reads %s", (header, days) => {
    expect(expirationWarning(header, NOW).days).toBe(days);
  });

  it("applies the offset to the instant", () => {
    expect(expirationWarning("2026-12-01T12:00:00+02:00", NOW).days).toBe(0);
    expect(expirationWarning("2026-12-01T00:00:00+01:00", NOW).warning).toBe("token is expired");
  });

  it("rejects out-of-range offsets", () => {
    for (const zone of ["+2400", "+0060", "-24:00", "+12:60"]) {
      expect(expirationWarning(`2026-12-11T00:00:00${zone}`, NOW).warning).toBe(
        "expiration header is not a recognizable date",
      );
    }
  });

  it("uses the exact millisecond threshold", () => {
    expect(expirationWarning("2026-12-15T00:00:00Z", NOW).warning).toBe("expires in 14 days");
    expect(expirationWarning("2026-12-15T00:00:00.001Z", NOW).warning).toBeUndefined();
    expect(expirationWarning("2026-12-15T10:00:00Z", NOW).warning).toBeUndefined();
  });
});

describe("summarizeReport", () => {
  const probe = (state: "pass" | "warn" | "fail" | "skip") => ({
    name: "ntfy" as const,
    state,
    detail: "d",
  });
  const report = (...states: ("pass" | "warn" | "fail" | "skip")[]): CredentialReport => ({
    probes: states.map(probe),
    ok: !states.includes("fail"),
  });

  it("reports pass, warn and fail", () => {
    expect(summarizeReport(report("pass", "skip"), "t").state).toBe("pass");
    expect(summarizeReport(report("pass", "warn"), "t").detail).toBe("a token expires soon");
    expect(summarizeReport(report("warn", "fail"), "t")).toMatchObject({
      state: "fail",
      detail: "a credential check failed",
      checked_at: "t",
    });
  });
});

describe("request behaviour", () => {
  function run(fetchImpl: FetchLike, timeoutMs?: number) {
    return checkCredentials({
      scout: TEST_SCOUT,
      credentials: loaded(),
      ntfy: NTFY_CONFIG,
      fetch: fetchImpl,
      now: () => NOW,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  function recorder(expiry?: (n: number) => string | undefined) {
    const calls: { url: string; init: RequestInit }[] = [];
    let n = 0;
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({ url, init });
      const headers = new Headers();
      const value = expiry?.(n++);
      if (value !== undefined) headers.set("github-authentication-token-expiration", value);
      const status = url.includes("/contents/")
        ? init.headers && JSON.stringify(init.headers).includes(READ)
          ? 200
          : 403
        : url.includes("/v1/health")
          ? 200
          : url.includes("oss-scout-data/actions")
            ? JSON.stringify(init.headers).includes(READ)
              ? 403
              : 200
            : 200;
      return Promise.resolve(new Response(null, { status, headers }));
    };
    return { fetchImpl, calls };
  }

  it("never follows redirects, asks for one run and keeps GitHub headers off ntfy", async () => {
    const { fetchImpl, calls } = recorder();
    const report = await run(fetchImpl);
    expect(report.ok).toBe(true);
    for (const call of calls) expect(call.init.redirect).toBe("error");
    const actions = calls.filter((call) => call.url.includes("/actions/"));
    expect(actions).toHaveLength(3);
    for (const call of actions) expect(call.url).toContain("?per_page=1");
    const health = calls.find((call) => call.url.endsWith("/v1/health"));
    expect(health?.init.headers).toEqual({ "User-Agent": "holt" });
    expect(calls.map((call) => call.url).filter((url) => url.includes("/repos/"))).toEqual(
      expect.arrayContaining([
        "https://api.github.com/repos/someone/oss-scout-data/contents/state.json?ref=scout%2Fdata",
        "https://api.github.com/repos/someone/oss-scout/actions/workflows/nightly.yml/runs?per_page=1",
      ]),
    );
  });

  it("uses the soonest expiry across differing dates, including a whole-day tie at 14d+1ms vs 14d", async () => {
    const dates = ["2026-12-20T00:00:00Z", "2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z"];
    const { fetchImpl } = recorder((n) => dates[n % 3]);
    const report = await run(fetchImpl);
    const read = report.probes.find((item) => item.name === "github-read");
    expect(read?.state).toBe("warn");

    // 14 days + 1 ms (no warning) first, then exactly 14 days (warning): warning must win.
    const tieDates = ["2026-12-15T00:00:00.001Z", "2026-12-15T00:00:00.000Z"];
    const tie = recorder((n) => tieDates[n % 2]);
    const tieReport = await run(tie.fetchImpl);
    const tieRead = tieReport.probes.find((item) => item.name === "github-read");
    expect(tieRead?.state).toBe("warn");
    expect(tieRead?.detail).toContain("expires in 14 days");
  });

  it("registers and redacts short non-empty credentials in both text and object keys", () => {
    setExactSecrets([]);
    const shortSecret = "s3cr3t7";
    rememberSecret(shortSecret);
    expect(redactText(`failed for ${shortSecret}`)).toBe("failed for [redacted]");
    expect(redactObject({ [shortSecret]: shortSecret })).toEqual({ "[redacted]": "[redacted]" });
    setExactSecrets([]);
  });

  it("warns about an invalid header next to a valid distant one", async () => {
    const { fetchImpl } = recorder((n) => (n === 0 ? "2027-06-01T00:00:00Z" : "garbage"));
    const report = await run(fetchImpl);
    const read = report.probes.find((item) => item.name === "github-read");
    expect(read?.state).toBe("warn");
    expect(read?.detail).toContain("not a recognizable date");
    const dispatch = report.probes.find((item) => item.name === "github-dispatch");
    expect(dispatch?.detail).toContain("not a recognizable date");
  });

  it("times out a hanging request with a real abort signal", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason);
        });
      });
    const report = await run(hang, 30);
    expect(report.ok).toBe(false);
    expect(report.probes.find((item) => item.name === "github-read")?.detail).toContain(
      "timed out",
    );
  });

  it("describes a non-Error throw without leaking it", async () => {
    const report = await run(() => Promise.reject(`boom ${READ}`));
    const detail = JSON.stringify(report);
    expect(detail).toContain("boom [redacted]");
    expect(detail).not.toContain(READ);
  });

  it("reports a failed publish status", async () => {
    const credentials = loaded();
    const report = await checkCredentials({
      scout: TEST_SCOUT,
      credentials,
      ntfy: NTFY_CONFIG,
      sendTest: true,
      now: () => NOW,
      fetch: (url, init) => {
        if (init.method === "POST") return Promise.resolve(new Response(null, { status: 403 }));
        return recorder().fetchImpl(url, init);
      },
    });
    expect(report.probes.find((item) => item.name === "ntfy-publish")?.detail).toBe(
      "publish 403 (expected 200)",
    );
  });
});

describe("createCredentialStatus", () => {
  const healthy = (): FetchLike => (url, init) => {
    const reader = JSON.stringify(init.headers).includes(READ);
    const status = url.includes("/contents/")
      ? reader
        ? 200
        : 403
      : url.includes("oss-scout-data/actions")
        ? reader
          ? 403
          : 200
        : 200;
    return Promise.resolve(new Response(null, { status }));
  };

  it("logs probe names and survives a throwing logger", async () => {
    const logged: object[] = [];
    const ok = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials: loaded(),
      ntfy: NTFY_CONFIG,
      fetch: healthy(),
      now: () => NOW,
      log: { info: (fields) => void logged.push(fields) },
    });
    expect((await ok()).state).toBe("pass");
    expect(JSON.stringify(logged)).toContain("github-read");

    const throwing = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials: loaded(),
      ntfy: NTFY_CONFIG,
      fetch: healthy(),
      now: () => NOW,
      log: {
        info: () => {
          throw new Error("log down");
        },
      },
    });
    expect((await throwing()).state).toBe("pass");
  });

  it("turns an unexpected rejection into a redacted failure", async () => {
    const status = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials: loaded(),
      ntfy: { base_url: `not a url ${READ}`, topic: "t" },
      fetch: healthy(),
      now: () => NOW,
    });
    const summary = await status();
    expect(summary.state).toBe("fail");
    expect(JSON.stringify(summary)).not.toContain(READ);
  });

  it("refreshes an expired cache and falls back to the stale one while slow", async () => {
    let clock = NOW.getTime();
    let slow = false;
    const inner = healthy();
    const status = createCredentialStatus({
      scout: TEST_SCOUT,
      credentials: loaded(),
      ntfy: NTFY_CONFIG,
      now: () => new Date(clock),
      cacheMs: 1_000,
      budgetMs: 20,
      fetch: (url, init) => (slow ? new Promise<Response>(() => undefined) : inner(url, init)),
    });
    const first = await status();
    expect(first.state).toBe("pass");
    clock += 5_000;
    slow = true;
    const stale = await status();
    expect(stale).toEqual(first);
  });

  it("redacts token-shaped values in config diagnostics and fails closed in NODE_ENV=production", async () => {
    const dir = makeTempDir();
    const badPath = join(dir, `bad-${READ}.toml`);
    let errText = "";
    const code = await runCli(["check"], {
      env: { HOLT_CONFIG: badPath },
      stdout: { write: () => undefined },
      stderr: {
        write: (chunk) => {
          errText += chunk;
        },
      },
    });
    expect(code).toBe(78);
    expect(errText).toContain("[redacted]");
    expect(errText).not.toContain(READ);

    const cfgPath = join(dir, "config.toml");
    writeFileSync(
      cfgPath,
      [
        'public_origin = "https://holt.example.ts.net"',
        `data_dir = "${dir}"`,
        "[listen]",
        `web_socket = "${join(dir, "web.sock")}"`,
        `agent_socket = "${join(dir, "agent.sock")}"`,
        "[ntfy]",
        'base_url = "http://127.0.0.1:2586"',
        'topic = "holt-topic"',
        TEST_SCOUT_TOML,
      ].join("\n"),
    );
    const config = loadConfig(cfgPath, {});
    await expect(startServer(config, { env: { NODE_ENV: "production" } })).rejects.toThrow(
      CredentialsError,
    );
  });
});
